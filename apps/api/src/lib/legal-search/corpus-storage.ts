import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  MAX_REJECTION_CAUSE_DEPTH,
  rejectionCause,
} from "@stll/errors/rejection-cause";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { persistedDecisionSectionsSchema } from "@stll/legal-ast/document-types";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import type { CaseLawDecisionResolutionColumn } from "@/api/db/case-law-decision-trigger-inputs";
import { CASE_LAW_CORPUS_MIRROR_STATUS } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  PayloadBudgetError,
  zstdCompressAsync,
  zstdCompressBound,
  zstdDecompressToStringBounded,
} from "@/api/lib/compression";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import {
  CorpusMemberDigestMismatchError,
  CorpusMemberTombstonedError,
  CorpusPayloadUnavailableError,
  STORED_CORPUS_VALIDATION_CODE,
  StoredCorpusValidationError,
} from "@/api/lib/errors/tagged-errors";
import {
  persistedCorpusAstSchema,
  prepareCorpusAst,
} from "@/api/lib/legal-search/corpus-ast";
import {
  corpusContentHash,
  EMPTY_CORPUS_CONTENT_HASHES,
  payloadCarriesDocument,
} from "@/api/lib/legal-search/corpus-content-hash";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import type {
  CorpusLocation,
  PackedCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import {
  corpusMemberDigest,
  packJurisdictionPrefix,
} from "@/api/lib/legal-search/corpus-pack";
import type {
  CorpusTombstoneReader,
  CorpusTombstoneWriter,
} from "@/api/lib/legal-search/corpus-tombstones";
import {
  reportStoredAstOutcome,
  type StoredAstReadOutcome,
  storedAstReadOutcome,
  type StoredAstReportContext,
} from "@/api/lib/legal-search/stored-ast-outcome";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { recordReadWork } from "@/api/lib/observability/request-work";
import {
  deleteCorpusS3ObjectWithSignal,
  isMissingCorpusObjectError,
  putCorpusS3ObjectWithSignal,
  readCorpusS3BytesBounded,
  readCorpusS3Range,
} from "@/api/lib/s3";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";
import { withTimeout } from "@/api/lib/with-timeout";

export { corpusContentHash, EMPTY_CORPUS_CONTENT_HASHES };
export type { CorpusPayload };

/**
 * Canonical corpus payloads (text, sections, AST) live in object
 * storage, not Postgres. Keys are content-addressed under a
 * jurisdiction partition so a re-parse produces a new immutable object
 * and the row's key columns point at the current version. Payloads are
 * zstd-compressed JSON.
 *
 * A row's key column may also hold a packed address (corpus-location.ts):
 * the same bytes as a member of a larger pack object (corpus-pack.ts),
 * read by byte range. Every reader below parses the stored value, so
 * callers pass the column through unchanged whichever form it holds.
 */

const CONTENT_TYPE = "application/zstd";

const CORPUS_IO_TIMEOUT_MS = LIMITS.corpusObjectIoTimeoutMs;

const PAYLOAD_MAX_BYTES = LIMITS.corpusPayloadMaxDecompressedBytes;

/**
 * Ceiling on the transferred (still-compressed) bytes of one payload. A
 * zstd frame can exceed what it decodes to by frame and block overhead, so
 * a frame whose output sits at the decompressed ceiling must still fit the
 * transfer; the bound is zstd's worst case over that ceiling. Both the
 * whole-object read and the packed range read are checked against it.
 */
export const CORPUS_TRANSFER_MAX_BYTES = zstdCompressBound(PAYLOAD_MAX_BYTES);

export const parsePersistedCorpusSections = (
  value: unknown,
): DecisionSection[] | null => v.parse(persistedDecisionSectionsSchema, value);

const dotPath = (path: readonly v.IssuePathItem[]): string | null => {
  const keys: string[] = [];
  for (const item of path) {
    if (typeof item.key !== "string" && typeof item.key !== "number") {
      return null;
    }
    keys.push(String(item.key));
  }
  return keys.length === 0 ? null : keys.join(".");
};

/** A validator issue without a path points at the validation root. */
const ROOT_VALIDATOR_ISSUE_PATH: readonly v.IssuePathItem[] = [];

const validatorIssuePath = (
  issue: v.BaseIssue<unknown>,
): readonly v.IssuePathItem[] => {
  if (issue.path === undefined) {
    return ROOT_VALIDATOR_ISSUE_PATH;
  }
  return issue.path;
};

/**
 * Dot paths of every issue, nested union issues included. A union's
 * sub-issues carry paths relative to the union's own input, so each is
 * joined to its parent's path. Issue messages and rejected values may
 * contain decision text, so only paths leave here.
 */
const issueDotPaths = (
  issues: readonly v.BaseIssue<unknown>[],
  parent: readonly v.IssuePathItem[],
): string[] =>
  issues.flatMap((issue) => {
    const path = [...parent, ...validatorIssuePath(issue)];
    const own = dotPath(path);
    const nested =
      issue.issues === undefined ? [] : issueDotPaths(issue.issues, path);
    return own === null ? nested : [own, ...nested];
  });

/** A stored AST as the persisted reader serves it, with what that read came to. */
export type ParsedStoredCorpusAst = {
  ast: DocumentAst | EmptyAst | null;
  outcome: StoredAstReadOutcome;
};

/**
 * Malformed stored ASTs raise a classified failure without retaining the payload.
 * Undeclared vocabulary is recoverable: the schema keeps what it cannot read
 * as written in a neutral shape and loses no text, and the read names that
 * in its `outcome` (`stored-ast-outcome.ts`). This parser reports nothing
 * about the outcome; the caller that owns the read does, once.
 *
 * Given `documentId`, this parser is the one reporter of a validation
 * failure. A `readCorpusPayloadOrFallback` read parses without it, because
 * that function reports a failed read itself.
 */
export const parseStoredCorpusAst = (
  value: unknown,
  documentId?: string,
): ParsedStoredCorpusAst => {
  recordReadWork("astParses");
  const parsed = v.safeParse(persistedCorpusAstSchema, value);
  if (!parsed.success) {
    const paths = new Set(issueDotPaths(parsed.issues, []));
    const error = new StoredCorpusValidationError({
      message: "Stored document AST failed validation",
      code: STORED_CORPUS_VALIDATION_CODE,
      paths: paths.size === 0 ? ["$"] : [...paths],
    });
    if (documentId !== undefined) {
      reportStoredCorpusValidation(error, documentId);
    }
    throw error;
  }
  return {
    ast: parsed.output,
    outcome: storedAstReadOutcome(value, parsed.output),
  };
};

/**
 * `parseStoredCorpusAst` for a caller that serves the AST and has no use for
 * the outcome: the outcome is reported here, once per parse, under the
 * document id when the caller knows it.
 */
export const parsePersistedCorpusAst = (
  value: unknown,
  documentId?: string,
): DocumentAst | EmptyAst | null => {
  const { ast, outcome } = parseStoredCorpusAst(value, documentId);
  reportStoredAstOutcome(outcome, { documentId });
  return ast;
};

const STORED_CORPUS_VALIDATION_SINK = failureSink({
  event: "case_law.decision.stored_payload_invalid",
  expected: [],
});

const MEMBER_STATUS_LOOKUP_SINK = failureSink({
  event: "case_law.corpus.member_status_unavailable",
  expected: [],
});

const reportedStoredValidationErrors = new WeakMap<
  StoredCorpusValidationError,
  Set<string>
>();

/** Correlate a rejected payload without logging its values or validator messages. */
const reportStoredCorpusValidation = (
  error: StoredCorpusValidationError,
  documentId: string,
): void => {
  // A row parser and its recovery boundary can observe the same rejection.
  const reportedDecisions =
    reportedStoredValidationErrors.get(error) ?? new Set<string>();
  if (reportedDecisions.has(documentId)) {
    return;
  }
  reportedDecisions.add(documentId);
  reportedStoredValidationErrors.set(error, reportedDecisions);
  observeFailure(error, {
    sink: STORED_CORPUS_VALIDATION_SINK,
    ctx: { decisionId: documentId },
  });
};

/** The corpus operations a timeout names, each its own telemetry label. */
const CORPUS_IO_TIMEOUT_LABEL = {
  "corpus-delete": "corpus-delete",
  "corpus-read-ast": "corpus-read-ast",
  "corpus-read-sections": "corpus-read-sections",
  "corpus-read-text": "corpus-read-text",
  "corpus-write-ast": "corpus-write-ast",
  "corpus-write-sections": "corpus-write-sections",
  "corpus-write-text": "corpus-write-text",
} as const;
type CorpusIoLabel = keyof typeof CORPUS_IO_TIMEOUT_LABEL;

/**
 * The single bounded boundary for every corpus object read/write/delete.
 * Bun's S3 convenience methods (`.file(key).bytes()`, `.write`, `.delete`)
 * accept no per-request AbortSignal, so a stalled socket would leave the await
 * pending forever and wedge whichever loop issued it. Racing each operation
 * against a wall-clock ceiling rejects instead. Operations are
 * content-addressed and idempotent, so an abandoned (not cancelled) operation
 * is safe to retry.
 */
const boundedCorpusIo = async <T>(
  label: CorpusIoLabel,
  operation: (signal: AbortSignal) => Promise<T>,
  {
    signal,
    timeoutMs = CORPUS_IO_TIMEOUT_MS,
  }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> =>
  await withTimeout(operation, {
    label: CORPUS_IO_TIMEOUT_LABEL[label],
    ...(signal === undefined ? {} : { signal }),
    timeoutMs,
  });

type CorpusKeyInput = {
  documentId: string;
  jurisdiction: string;
  contentHash: string;
};

type CorpusKeys = {
  textKey: string;
  sectionsKey: string;
  astKey: string;
};

export const corpusKeys = ({
  documentId,
  jurisdiction,
  contentHash,
}: CorpusKeyInput): CorpusKeys => {
  const base = `legal-corpus/documents/jurisdiction=${jurisdiction}/${documentId}/${contentHash}`;
  return {
    textKey: `${base}/text.zst`,
    sectionsKey: `${base}/sections.json.zst`,
    astKey: `${base}/ast.json.zst`,
  };
};

type WriteCorpusInput = CorpusPayload & {
  documentId: string;
  jurisdiction: string;
  /**
   * The corpus write the row currently records ({@link storedCorpusWrite}),
   * or null when it records none. A write whose derived keys and hash equal
   * this record is refused: the objects are content-addressed and a settled
   * record proves they were confirmed, so re-PUTting them buys nothing.
   * Required rather than optional so no call site can forget to state what
   * the row knows.
   */
  stored: WriteCorpusResult | null;
};

type CorpusIoOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
};

type StartedCorpusIo<T> = {
  result: Promise<T>;
  settle: () => Promise<void>;
};

type SettleCancellableCorpusIoGroupOptions = {
  controller: AbortController;
  operations: StartedCorpusIo<void>[];
};

/**
 * Keep a handle to the real cancellable operation as well as its bounded
 * result. `withTimeout` must return promptly when a deadline fires, but a
 * caller that will hand the keys to cleanup must first wait for the aborted
 * S3 request to settle: otherwise a late PUT could recreate an object after
 * cleanup deleted it.
 */
const startCancellableCorpusIo = <T>(
  label: CorpusIoLabel,
  operation: (signal: AbortSignal) => Promise<T>,
  options: CorpusIoOptions,
): StartedCorpusIo<T> => {
  let actual: Promise<T> | undefined;
  const result = boundedCorpusIo(
    label,
    async (operationSignal) => {
      const operationPromise = operation(operationSignal);
      actual = operationPromise;
      return await operationPromise;
    },
    options,
  );

  return {
    result,
    settle: async () => {
      if (actual !== undefined) {
        await Promise.allSettled([actual]);
      }
    },
  };
};

/** A failed sibling cannot return ownership until every aborted I/O settles. */
const settleCancellableCorpusIoGroup = async ({
  controller,
  operations,
}: SettleCancellableCorpusIoGroupOptions): Promise<void> => {
  try {
    await Promise.all(operations.map(async ({ result }) => await result));
  } catch (error) {
    controller.abort(error);
    await Promise.allSettled(
      operations.map(async ({ settle }) => await settle()),
    );
    throw error;
  }
};

export type WriteCorpusResult = CorpusKeys & { contentHash: string };

/** The corpus pointer columns as a decision or legislation row stores them. */
type StoredCorpusWriteColumns = {
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
  contentHash: string | null;
};

/** The complete corpus pointer tuple shared by row reads and writes. */
const storedCorpusWriteValues = <T>({
  textS3Key,
  normalizedS3Key,
  astS3Key,
  contentHash,
}: { [K in keyof StoredCorpusWriteColumns]: T }) => [
  textS3Key,
  normalizedS3Key,
  astS3Key,
  contentHash,
];

const storedCorpusWriteIsComplete = (
  row: StoredCorpusWriteColumns,
): row is { [K in keyof StoredCorpusWriteColumns]: string } =>
  storedCorpusWriteValues(row).every((value) => value !== null);

/** SQL twin of the complete pointer tuple required by `storedCorpusWrite`. */
export const storedCorpusWriteIsCompleteSql = (columns: {
  [K in keyof StoredCorpusWriteColumns]: Column | SQL;
}): SQL<boolean> =>
  sql<boolean>`(${sql.join(
    storedCorpusWriteValues(columns).map(
      (column) => sql`${column} is not null`,
    ),
    sql` and `,
  )})`;

/**
 * The corpus write a row records, in the shape {@link writeCorpusDocument}
 * compares against, or null when the row records none. All four columns
 * travel together — the mirror settles them in one statement — so a partial
 * set means no confirmed write.
 */
export const storedCorpusWrite = (
  row: StoredCorpusWriteColumns,
): WriteCorpusResult | null =>
  storedCorpusWriteIsComplete(row)
    ? {
        textKey: row.textS3Key,
        sectionsKey: row.normalizedS3Key,
        astKey: row.astS3Key,
        contentHash: row.contentHash,
      }
    : null;

export type CorpusWriteOutcome =
  /** All three objects were PUT under the derived keys. */
  | { type: "written"; written: WriteCorpusResult }
  /** The row already records this exact write; nothing was PUT. */
  | { type: "skipped-unchanged"; written: WriteCorpusResult }
  /**
   * The payload carries no document; nothing was PUT, and the caller
   * settles the row's mirror with null pointers to say so. The payload's
   * hash still travels, for a caller whose index staleness tracking keys
   * off a non-null content hash and must converge on the empty payload
   * rather than skip the row.
   */
  | { type: "skipped-empty"; written: null; contentHash: string };

type PlannedCorpusWrite =
  | { type: "put"; written: WriteCorpusResult }
  | Extract<
      CorpusWriteOutcome,
      { type: "skipped-unchanged" | "skipped-empty" }
    >;

/**
 * The redundancy decision behind {@link writeCorpusDocument}, separated
 * from the S3 I/O so it stays a pure unit and a test double can fake only
 * the PUTs while keeping the real decision.
 *
 * A payload with no text, sections or AST blocks stores nothing, including
 * an empty AST envelope carrying decision metadata. Hashes cannot classify
 * that envelope: its metadata makes the hash specific to the decision.
 * A payload whose derived keys and hash equal the write the row already records stores
 * nothing either — a settled record proves those exact objects were
 * confirmed. The comparison is over the keys, not the hash alone, because
 * the keys also carry the jurisdiction partition: an equal payload under a
 * moved jurisdiction must still land at its new keys.
 */
export const planCorpusDocumentWrite = ({
  documentId,
  jurisdiction,
  text,
  sections,
  ast,
  stored,
}: WriteCorpusInput): PlannedCorpusWrite => {
  const contentHash = corpusContentHash({ text, sections, ast });
  if (!payloadCarriesDocument({ text, sections, ast })) {
    return { type: "skipped-empty", written: null, contentHash };
  }
  const written = {
    ...corpusKeys({ documentId, jurisdiction, contentHash }),
    contentHash,
  };
  if (stored?.contentHash !== contentHash) {
    return { type: "put", written };
  }
  const storedKeys = [stored.textKey, stored.sectionsKey, stored.astKey];
  const atDerivedKeys =
    stored.textKey === written.textKey &&
    stored.sectionsKey === written.sectionsKey &&
    stored.astKey === written.astKey;
  // A row whose payloads were written as members of a pack does not carry
  // the derived object keys and never will; what the key comparison is
  // actually asking is whether the stored payload sits under this
  // jurisdiction's partition, which a pack address answers for itself.
  const packedUnderJurisdiction = storedKeys.every((key) => {
    const location = parseCorpusLocation(key);
    return (
      location.type === "packed" &&
      location.packKey.startsWith(packJurisdictionPrefix(jurisdiction))
    );
  });
  return atDerivedKeys || packedUnderJurisdiction
    ? { type: "skipped-unchanged", written: stored }
    : { type: "put", written };
};

/** The three payload kinds a corpus write stores, as stored bytes. */
export type CorpusPayloadFrames = {
  text: Uint8Array;
  sections: Uint8Array;
  ast: Uint8Array;
};

/**
 * The exact bytes of a document's three payloads.
 *
 * One definition for both writers: the standalone objects and the members of
 * a pack must be byte-identical, or a document read through one path would
 * not decode through the other — and the member digests recorded in a pack
 * would describe bytes no object ever held.
 */
export const corpusPayloadFrames = async ({
  text,
  sections,
  ast,
}: CorpusPayload): Promise<CorpusPayloadFrames> => ({
  text: await zstdCompressAsync(text ?? ""),
  sections: await zstdCompressAsync(JSON.stringify(sections ?? null)),
  ast: await zstdCompressAsync(JSON.stringify(ast ?? null)),
});

type CorpusMirrorState =
  | { status: typeof CASE_LAW_CORPUS_MIRROR_STATUS.PENDING }
  | {
      status: typeof CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED;
      written: WriteCorpusResult | null;
      /**
       * The UTF-8 size of the full text this settle stores (`fulltextBytesOf`),
       * or null when it stores none. Once the columns are trimmed it is the
       * only record of the text's size, so every settle declares it.
       */
      fulltextBytes: number | null;
    };

type CorpusMirrorColumns =
  | {
      corpusMirrorStatus: typeof CASE_LAW_CORPUS_MIRROR_STATUS.PENDING;
      textS3Key: null;
      normalizedS3Key: null;
      astS3Key: null;
      contentHash: null;
    }
  | {
      corpusMirrorStatus: typeof CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED;
      textS3Key: string | null;
      normalizedS3Key: string | null;
      astS3Key: string | null;
      contentHash: string | null;
      fulltextBytes: number | null;
    };

/**
 * The UTF-8 size a settling writer declares for the full text it stored, as
 * Postgres's `octet_length` measures the same text in the column.
 */
export const fulltextBytesOf = (text: string | null): number | null =>
  text === null ? null : Buffer.byteLength(text, "utf-8");

/**
 * The only application-level constructor for the decision mirror columns.
 * Its discriminated input prevents a pending state from carrying pointers;
 * the database CHECK enforces the same invariant for every SQL writer.
 */
export const corpusMirrorColumns = (
  state: CorpusMirrorState,
): CorpusMirrorColumns => {
  switch (state.status) {
    case CASE_LAW_CORPUS_MIRROR_STATUS.PENDING:
      return {
        corpusMirrorStatus: state.status,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
        contentHash: null,
      };
    case CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED:
      return {
        corpusMirrorStatus: state.status,
        textS3Key: state.written?.textKey ?? null,
        normalizedS3Key: state.written?.sectionsKey ?? null,
        astS3Key: state.written?.astKey ?? null,
        contentHash: state.written?.contentHash ?? null,
        fulltextBytes: state.fulltextBytes,
      };
    default: {
      state satisfies never;
      return panic(`Unhandled state: ${String(state)}`);
    }
  }
};

/** The three Postgres columns a decision's canonical payload occupies. */
export type CorpusPayloadColumns = {
  fulltext: string | null;
  sections: DecisionSection[] | null;
  documentAst: DocumentAst | EmptyAst | null;
};

/**
 * Absent: how a corpus-served decision carries its payload columns.
 *
 * One definition, because four writers produce this state — the ingestion
 * pipeline's mirror settlement, the deferred-document store, the corpus
 * backfill and the operator column trim — and a hand-kept copy in any of
 * them would let a column survive a cutover in one path and not another.
 */
export const TRIMMED_CORPUS_PAYLOAD_COLUMNS = {
  fulltext: null,
  sections: null,
  documentAst: null,
} as const satisfies CorpusPayloadColumns;

/** Every key of every member of a union, not only the keys they share. */
type UnionKeys<T> = T extends unknown ? keyof T : never;

// The write-owner lint trusts these column sets to leave every column
// citation resolution reads alone; a resolution column here, in any member,
// fails to compile.
true satisfies Extract<
  UnionKeys<CorpusMirrorColumns | CorpusPayloadColumns>,
  CaseLawDecisionResolutionColumn
> extends never
  ? true
  : never;

/** What a settling write does with the Postgres payload columns. */
const CORPUS_PAYLOAD_DISPOSITIONS = [
  /** Keep them: they are still what a read falls back to. */
  "retain",
  /** Null them: object storage is confirmed to hold the payload. */
  "trim",
] as const;

export type CorpusPayloadDisposition =
  (typeof CORPUS_PAYLOAD_DISPOSITIONS)[number];

type CorpusPayloadDispositionOptions = {
  mode: CorpusStorageMode;
  /**
   * The corpus write this settlement records, or null where nothing was
   * written. Only a confirmed write may drop the columns: until object
   * storage holds the payload, the columns are the whole of it.
   */
  written: WriteCorpusResult | null;
};

/**
 * Whether a write that has just settled a decision's corpus mirror may
 * drop the Postgres payload columns.
 *
 * Under `canonical` the columns are not a second copy, they are a stale
 * one: reads are served from object storage, so a write path that keeps
 * persisting them leaves the row in a state the deployed mode does not
 * describe, and an external pass that nulls them can only ever chase the
 * writers. Asking it here — once, off the storage mode and the write's
 * own result — is what makes the write paths converge on their own.
 *
 * Failure semantics are unchanged: a corpus write that did not confirm
 * carries `written: null`, and the columns stay exactly as the row
 * transaction wrote them.
 */
export const corpusPayloadDisposition = ({
  mode,
  written,
}: CorpusPayloadDispositionOptions): CorpusPayloadDisposition => {
  switch (mode) {
    case "off":
    case "dual-write":
      return "retain";
    case "canonical":
      return written === null ? "retain" : "trim";
    default: {
      mode satisfies never;
      return panic(`Unhandled corpus storage mode: ${String(mode)}`);
    }
  }
};

/**
 * One document, three standalone objects.
 *
 * Legislation ingests one document per call, with no batch to share a pack
 * with, so it keeps writing objects. Case law writes its payloads as members
 * of one pack per ingestion batch (corpus-pack-batch.ts); the one case-law
 * caller left here is the atlas runner's storage backfill, which cannot reach
 * the batch until that batch has a package owner the runner may import. The
 * planning rule above is shared by every one of them.
 */
export const writeCorpusDocument = async (
  uncheckedInput: WriteCorpusInput,
  { signal, s3Policy }: CorpusIoOptions = {},
): Promise<Result<CorpusWriteOutcome, StoredCorpusValidationError>> => {
  const prepared = prepareCorpusAst({
    ast: uncheckedInput.ast,
    fallbackText: uncheckedInput.text,
  });
  if (prepared.isErr()) {
    return prepared;
  }
  const input = { ...uncheckedInput, ast: prepared.value.ast };
  const plan = planCorpusDocumentWrite(input);
  if (plan.type !== "put") {
    return Result.ok(plan);
  }
  const { written } = plan;
  const frames = await corpusPayloadFrames(input);
  const keys = {
    textKey: written.textKey,
    sectionsKey: written.sectionsKey,
    astKey: written.astKey,
  };
  const writeController = new AbortController();
  const groupSignal =
    signal === undefined
      ? writeController.signal
      : AbortSignal.any([writeController.signal, signal]);
  const writeOptions = { signal: groupSignal };

  const writes = [
    startCancellableCorpusIo(
      "corpus-write-text",
      async (writeSignal) =>
        await putCorpusS3ObjectWithSignal({
          key: keys.textKey,
          bytes: frames.text,
          mimeType: CONTENT_TYPE,
          signal: writeSignal,
          ...(s3Policy === undefined ? {} : { s3Policy }),
        }),
      writeOptions,
    ),
    startCancellableCorpusIo(
      "corpus-write-sections",
      async (writeSignal) =>
        await putCorpusS3ObjectWithSignal({
          key: keys.sectionsKey,
          bytes: frames.sections,
          mimeType: CONTENT_TYPE,
          signal: writeSignal,
          ...(s3Policy === undefined ? {} : { s3Policy }),
        }),
      writeOptions,
    ),
    startCancellableCorpusIo(
      "corpus-write-ast",
      async (writeSignal) =>
        await putCorpusS3ObjectWithSignal({
          key: keys.astKey,
          bytes: frames.ast,
          mimeType: CONTENT_TYPE,
          signal: writeSignal,
          ...(s3Policy === undefined ? {} : { s3Policy }),
        }),
      writeOptions,
    ),
  ];

  await settleCancellableCorpusIoGroup({
    controller: writeController,
    operations: writes,
  });

  return Result.ok({ type: "written", written });
};

type BoundedObjectReader = (options: {
  key: string;
  maxBytes: number;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}) => Promise<Uint8Array>;

type RangeReader = (options: {
  key: string;
  offset: number;
  length: number;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}) => Promise<Uint8Array>;

type ReadCorpusBytesAtOptions = {
  location: CorpusLocation;
  /** Ceiling on the transferred (still-compressed) bytes. */
  maxBytes: number;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  /** Test seams; production reads through the corpus bucket client. */
  readObject?: BoundedObjectReader;
  readRange?: RangeReader;
  /**
   * Where this read asks whether a packed address is erased. Required rather
   * than defaulted, so no path can serve a packed payload without saying
   * where the denial is read — and so this module holds no database handle.
   */
  readTombstones: CorpusTombstoneReader;
};

/**
 * The bytes a corpus location names, transferred under `maxBytes`.
 *
 * An object location is a bounded whole-object GET: an erased object is
 * deleted, so its absence is the erasure. A packed location is a range GET of
 * exactly the member, and erasing one member deletes nothing — the pack
 * carries other decisions' payloads — so the read asks the tombstone table
 * first and answers as if the object were absent. What comes back is checked
 * against the digest the address carries: a range read that returns the
 * requested byte count still proves nothing about which bytes they are.
 */
type ReadPackedMemberOptions = {
  location: PackedCorpusLocation;
  maxBytes: number;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  readRange: RangeReader;
  readTombstones: CorpusTombstoneReader;
};

type ReadableCorpusMemberOptions<T> = {
  location: PackedCorpusLocation;
  readTombstones: CorpusTombstoneReader;
  read: () => Promise<T>;
};

/** Revalidate erasure before serving either stored bytes or an immutable cache entry. */
export const withReadableCorpusMember = async <T>({
  location,
  readTombstones,
  read,
}: ReadableCorpusMemberOptions<T>): Promise<
  Result<T, CorpusMemberTombstonedError>
> => {
  const address = formatCorpusLocation(location);
  const lookup = await Result.tryPromise(
    async () => await readTombstones([address]),
  );
  // Without an answer the member is not served: the read refuses it the same
  // way, so no caller reads another copy in its place.
  if (Result.isError(lookup)) {
    observeFailure(lookup.error, {
      sink: MEMBER_STATUS_LOOKUP_SINK,
      ctx: { step: "withReadableCorpusMember.lookup" },
    });
    return Result.err(
      new CorpusMemberTombstonedError({
        message: `Corpus member status could not be read; it is not served: ${address}`,
        location: address,
        refusal: "status-unread",
      }),
    );
  }
  if (lookup.value.has(address)) {
    return Result.err(
      new CorpusMemberTombstonedError({
        message: `Corpus member is erased and is no longer served: ${address}`,
        location: address,
        refusal: "erased",
      }),
    );
  }
  return Result.ok(await read());
};

type PackedMemberRefusal =
  | PayloadBudgetError
  | CorpusMemberTombstonedError
  | CorpusMemberDigestMismatchError;

/**
 * Transfer and integrity failures are returned to the storage boundary.
 * Erasure is enforced by the shared admission gate before the range read.
 */
const readPackedMember = async ({
  location,
  maxBytes,
  signal,
  s3Policy,
  readRange,
  readTombstones,
}: ReadPackedMemberOptions): Promise<
  Result<Uint8Array, PackedMemberRefusal>
> => {
  if (location.length > maxBytes) {
    return Result.err(
      new PayloadBudgetError({
        message: `Packed corpus member declares ${location.length} bytes, past the ${maxBytes}-byte ceiling`,
      }),
    );
  }
  const address = formatCorpusLocation(location);
  const admitted = await withReadableCorpusMember({
    location,
    readTombstones,
    read: async () => {
      const bytes = await readRange({
        key: location.packKey,
        offset: location.offset,
        length: location.length,
        signal,
        ...(s3Policy === undefined ? {} : { s3Policy }),
      });
      const digest = corpusMemberDigest(bytes);
      return digest === location.sha256
        ? Result.ok(bytes)
        : Result.err(
            new CorpusMemberDigestMismatchError({
              message: `Corpus member at ${address} hashes to ${digest}, not the digest its address records`,
              location: address,
              digest,
            }),
          );
    },
  });
  return admitted.andThen((member) => member);
};

/**
 * The packed read path's one failure site, shared by storage reads and cache
 * hits: a refused member rejects with its typed error unchanged, which is what
 * every corpus reader handles.
 */
export const unwrapPackedMemberRead = <T>(
  read: Result<T, PackedMemberRefusal>,
): T => {
  if (Result.isError(read)) {
    throw read.error;
  }
  return read.value;
};

export const readCorpusBytesAt = async ({
  location,
  maxBytes,
  signal,
  s3Policy,
  readObject = readCorpusS3BytesBounded,
  readRange = readCorpusS3Range,
  readTombstones,
}: ReadCorpusBytesAtOptions): Promise<Uint8Array> => {
  switch (location.type) {
    case "object":
      return await readObject({
        key: location.key,
        maxBytes,
        signal,
        ...(s3Policy === undefined ? {} : { s3Policy }),
      });
    case "packed": {
      const member = await readPackedMember({
        location,
        maxBytes,
        signal,
        ...(s3Policy === undefined ? {} : { s3Policy }),
        readRange,
        readTombstones,
      });
      return unwrapPackedMemberRead(member);
    }
    default: {
      location satisfies never;
      return panic(`Unhandled corpus location: ${String(location)}`);
    }
  }
};

/**
 * The byte sources behind one read. The two object-store seams are test
 * seams over the corpus bucket client; the denial reader is the caller's
 * answer to "where is this read's erasure list", and is required.
 */
export type CorpusByteSourceSeams = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  readObject?: BoundedObjectReader;
  readRange?: RangeReader;
  readTombstones: CorpusTombstoneReader;
};

type ReadStoredCorpusBytesOptions = CorpusByteSourceSeams & {
  storedKey: string;
  signal: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
};

const readStoredCorpusBytes = async ({
  storedKey,
  signal,
  s3Policy,
  ...seams
}: ReadStoredCorpusBytesOptions): Promise<Uint8Array> =>
  await readCorpusBytesAt({
    location: parseCorpusLocation(storedKey),
    maxBytes: CORPUS_TRANSFER_MAX_BYTES,
    signal,
    ...(s3Policy === undefined ? {} : { s3Policy }),
    ...seams,
  });

type ReadCorpusTextOptions = CorpusByteSourceSeams & {
  timeoutMs?: number;
};

/**
 * Every reader takes the row's key column as stored: a plain object key or a
 * packed address (see {@link parseCorpusLocation}). The seams replace only
 * the byte source behind that routing, never the routing or the wall-clock
 * bound.
 */
export const readCorpusText = async (
  storedKey: string,
  { timeoutMs = CORPUS_IO_TIMEOUT_MS, signal, ...seams }: ReadCorpusTextOptions,
): Promise<string> => {
  const bytes = await boundedCorpusIo(
    "corpus-read-text",
    async (requestSignal) =>
      await readStoredCorpusBytes({
        storedKey,
        signal: requestSignal,
        ...seams,
      }),
    { timeoutMs, ...(signal === undefined ? {} : { signal }) },
  );
  return await zstdDecompressToStringBounded(bytes, PAYLOAD_MAX_BYTES);
};

export const readCorpusSections = async (
  storedKey: string,
  { signal, ...seams }: CorpusByteSourceSeams,
): Promise<DecisionSection[] | null> => {
  const bytes = await boundedCorpusIo(
    "corpus-read-sections",
    async (requestSignal) =>
      await readStoredCorpusBytes({
        storedKey,
        signal: requestSignal,
        ...seams,
      }),
    { ...(signal === undefined ? {} : { signal }) },
  );
  const parsed: unknown = JSON.parse(
    await zstdDecompressToStringBounded(bytes, PAYLOAD_MAX_BYTES),
  );
  return parsePersistedCorpusSections(parsed);
};

/**
 * A parsed AST together with the length of the JSON it was parsed from, which
 * is what a reader that keeps the result has to budget: the parsed graph's
 * heap footprint scales with it, and nothing cheaper measures it afterwards.
 * `outcome` is what the read came to; it is already reported.
 */
export type SizedCorpusAst = {
  ast: DocumentAst | EmptyAst | null;
  decodedLength: number;
  outcome: StoredAstReadOutcome;
};

/**
 * The read's document, for its one report. A caller that knows the document
 * passes it; a read without it is still reported, without the id.
 */
export type CorpusAstReadOptions = CorpusByteSourceSeams & {
  report?: StoredAstReportContext;
};

export const readSizedCorpusAst = async (
  storedKey: string,
  { signal, report, ...seams }: CorpusAstReadOptions,
): Promise<SizedCorpusAst> => {
  const bytes = await boundedCorpusIo(
    "corpus-read-ast",
    async (requestSignal) =>
      await readStoredCorpusBytes({
        storedKey,
        signal: requestSignal,
        ...seams,
      }),
    { ...(signal === undefined ? {} : { signal }) },
  );
  const decoded = await zstdDecompressToStringBounded(bytes, PAYLOAD_MAX_BYTES);
  const parsed = Result.try((): unknown => JSON.parse(decoded));
  if (!Result.isOk(parsed)) {
    const error = new StoredCorpusValidationError({
      message: "Stored document AST failed validation",
      code: STORED_CORPUS_VALIDATION_CODE,
      paths: ["$"],
    });
    throw error;
  }
  const { ast, outcome } = parseStoredCorpusAst(parsed.value);
  reportStoredAstOutcome(outcome, report);
  return { ast, decodedLength: decoded.length, outcome };
};

export const readCorpusAst = async (
  storedKey: string,
  options: CorpusAstReadOptions,
): Promise<DocumentAst | EmptyAst | null> =>
  (await readSizedCorpusAst(storedKey, options)).ast;

type ReadCorpusAtAuthoritativePointerOptions<T> = {
  storedKey: string;
  read: (storedKey: string) => Promise<T>;
  rereadStoredKey: () => Promise<string | null>;
};

/**
 * Recover the one legitimate read/repoint race. Only a confirmed absent
 * object permits one authoritative pointer reread and one replacement read.
 */
export const readCorpusAtAuthoritativePointer = async <T>({
  storedKey,
  read,
  rereadStoredKey,
}: ReadCorpusAtAuthoritativePointerOptions<T>): Promise<T> => {
  const first = await Result.tryPromise({
    try: async () => await read(storedKey),
    catch: (cause) => cause,
  });
  if (first.isOk()) {
    return first.value;
  }
  if (!isMissingCorpusObjectError(first.error)) {
    throw first.error;
  }
  const replacement = await rereadStoredKey();
  if (replacement === null || replacement === storedKey) {
    throw first.error;
  }
  return await read(replacement);
};

const causeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "cause" in error
    ? error.cause
    : undefined;

/** Decoder failures determined by the stored frame. */
const INVALID_ZSTD_FRAME_CODES = new Set([
  "ZSTD_error_prefix_unknown",
  "ZSTD_error_version_unsupported",
  "ZSTD_error_frameParameter_unsupported",
  "ZSTD_error_corruption_detected",
  "ZSTD_error_checksum_wrong",
  "ZSTD_error_literals_headerWrong",
  "ZSTD_error_dictionary_wrong",
  "ZSTD_error_srcSize_wrong",
]);

const isInvalidCorpusFrameError = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  typeof error.code === "string" &&
  INVALID_ZSTD_FRAME_CODES.has(error.code);

const corpusValidationErrorOf = (
  error: unknown,
): StoredCorpusValidationError | null => {
  if (StoredCorpusValidationError.is(error)) {
    return error;
  }
  return isInvalidCorpusFrameError(error)
    ? new StoredCorpusValidationError({
        message: "Stored corpus payload has an invalid compressed frame",
        code: STORED_CORPUS_VALIDATION_CODE,
        paths: ["$"],
      })
    : null;
};

/**
 * A failed corpus read, classified by the errors behind it. `raised` is the
 * rejection with the `Result.tryPromise` wrappers removed. A direct decoder
 * frame failure is normalized to the validation error a caller reports.
 */
export type CorpusReadFailure =
  /**
   * A member the store does not serve. Also the answer when the cause chain
   * is cyclic or longer than the classifier follows, so no depth of wrapping
   * makes such a member read like an ordinary failure.
   */
  | { kind: "unserved"; raised: unknown }
  /** A stored copy failed validation; its reporter already recorded it. */
  | {
      kind: "invalid";
      raised: unknown;
      error: StoredCorpusValidationError;
    }
  /** The object is unreadable and the row has no copy to serve instead. */
  | { kind: "unavailable"; raised: CorpusPayloadUnavailableError }
  /** Not a corpus storage outcome: a defect in the read. */
  | { kind: "other"; raised: unknown };

/**
 * Classify a corpus read failure by the errors behind it. Follows the cause
 * chain through each wrapper to the underlying error.
 */
export const classifyCorpusReadFailure = (
  error: unknown,
): CorpusReadFailure => {
  const raised = rejectionCause(error);
  const seen = new Set<unknown>();
  let invalid: StoredCorpusValidationError | null = null;
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null; depth += 1) {
    if (depth === MAX_REJECTION_CAUSE_DEPTH || seen.has(current)) {
      return { kind: "unserved", raised };
    }
    seen.add(current);
    if (CorpusMemberTombstonedError.is(current)) {
      return { kind: "unserved", raised };
    }
    invalid ??= corpusValidationErrorOf(current);
    current = causeOf(current);
  }
  if (invalid !== null) {
    return {
      kind: "invalid",
      raised: isInvalidCorpusFrameError(raised) ? invalid : raised,
      error: invalid,
    };
  }
  return CorpusPayloadUnavailableError.is(raised)
    ? { kind: "unavailable", raised }
    : { kind: "other", raised };
};

/** A failure the stored copy itself decides, whenever it is read. */
const failedForGood = (error: unknown): boolean =>
  (CorpusMemberTombstonedError.is(error) && error.refusal === "erased") ||
  StoredCorpusValidationError.is(error) ||
  isInvalidCorpusFrameError(error) ||
  PayloadBudgetError.is(error) ||
  CorpusMemberDigestMismatchError.is(error) ||
  isMissingCorpusObjectError(error);

/**
 * Whether a corpus read failed for good: an erased member, a stored copy
 * that failed validation, one past its byte ceiling or whose bytes do not
 * match the digest its address records, or an object the store no longer
 * holds. Reading again gives the same answer until the row is stored again.
 * A member whose status could not be read is not one: the lookup may answer
 * next time. Only an error that says so counts: a cause chain that is cyclic
 * or deeper than the walk follows proves nothing, so it is not permanent.
 * A missing object is final only when the read followed the row's current
 * pointer (see {@link readCorpusAtAuthoritativePointer}).
 */
export const corpusReadFailureIsPermanent = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_REJECTION_CAUSE_DEPTH &&
    current !== undefined &&
    current !== null &&
    !seen.has(current);
    depth += 1
  ) {
    if (failedForGood(current)) {
      return true;
    }
    seen.add(current);
    current = causeOf(current);
  }
  return false;
};

/**
 * The validation failure behind a corpus read error: raised directly by a
 * row parse, or the cause of the unavailable payload an invalid stored
 * object left. Its reporter has already recorded it (the parser given a
 * document id, or `readCorpusPayloadOrFallback`), so a caller that contains
 * the read must not report it again.
 */
export const storedCorpusValidationFailure = (
  error: unknown,
): StoredCorpusValidationError | null => {
  const failure = classifyCorpusReadFailure(error);
  return failure.kind === "invalid" ? failure.error : null;
};

type RecoverableCorpusReadOptions<T> = {
  documentId: string;
  read: () => Promise<T>;
};

/** Classified validation failures are recoverable; other read failures propagate. */
export const readCorpusForRecovery = async <T>({
  documentId,
  read,
}: RecoverableCorpusReadOptions<T>): Promise<
  Result<T, StoredCorpusValidationError>
> => {
  const outcome = await Result.tryPromise(read);
  if (Result.isOk(outcome)) {
    return Result.ok(outcome.value);
  }
  const failure = classifyCorpusReadFailure(outcome.error);
  const { raised } = failure;
  if (failure.kind !== "invalid") {
    throw raised;
  }
  if (StoredCorpusValidationError.is(raised)) {
    reportStoredCorpusValidation(failure.error, documentId);
  }
  return Result.err(failure.error);
};

type CorpusReadWithFallbackInput<T> = {
  documentId: string;
  /** The row's key column as stored (object key or packed address). */
  key: string;
  /** Telemetry label for the degraded (fallback-served) path. */
  step: string;
  read: () => Promise<T>;
  /**
   * The Postgres copy that would serve this request instead. `null` means
   * the columns were never written (canonical storage) or have since been
   * trimmed, so there is nothing to degrade to. Evaluated only when the
   * object read fails, since it usually costs a query.
   */
  fallback: () => Promise<T | null> | T | null;
  /**
   * What a member the store does not serve reads as. By default it is an
   * unavailable payload, which a decision read shows as a read that failed.
   * A read that can show its result without the text (a search preview)
   * takes `"absent"` and gets `null`. `fallback` is not called for it.
   */
  whenUnserved?: "unavailable" | "absent";
};

/**
 * Read a corpus object, degrading to the row's Postgres copy when object
 * storage fails — but only when that copy exists. Without it the payload is
 * simply gone for the duration of the outage, and returning an empty
 * document would render as a valid, bodyless decision.
 */
export const readCorpusPayloadOrFallback = async <T>({
  documentId,
  key,
  step,
  read,
  fallback,
  whenUnserved = "unavailable",
}: CorpusReadWithFallbackInput<T>): Promise<T | null> => {
  const payload = await Result.tryPromise(read);
  if (Result.isOk(payload)) {
    return payload.value;
  }
  // This function is the one reporter of a stored copy that failed
  // validation, whether or not a Postgres copy then serves the read.
  const failure = classifyCorpusReadFailure(payload.error);
  const { raised } = failure;
  const invalid = StoredCorpusValidationError.is(raised);
  if (invalid) {
    reportStoredCorpusValidation(raised, documentId);
  }
  // An erased member is not an outage, so it has no fallback: degrading to
  // another copy of the payload is exactly what the tombstone prevents.
  const unserved = failure.kind === "unserved";
  if (unserved && whenUnserved === "absent") {
    return null;
  }
  const postgresCopy = unserved ? null : await fallback();
  if (postgresCopy === null) {
    throw new CorpusPayloadUnavailableError({
      message: unserved
        ? `Corpus member is not served: ${key}`
        : `Corpus object is unreadable and the row has no Postgres copy: ${key}`,
      documentId,
      key,
      cause: payload.error,
    });
  }

  if (!invalid) {
    captureError(
      payload.error,
      handlerErrorContext(
        "legalsearch.readCorpusPayloadOrFallback.payload_error",
        { documentId, step },
      ),
    );
  }
  return postgresCopy;
};

export type CorpusDeleteOutcome =
  /** Every present pointer named a standalone object; each DELETE settled. */
  | { type: "deleted"; keys: string[] }
  /**
   * At least one pointer addressed a member of a pack. The pack carries
   * other decisions' payloads, so it stays; the member's address is
   * tombstoned and no reader serves it again. Standalone siblings were
   * deleted.
   */
  | {
      type: "tombstoned";
      deletedKeys: string[];
      tombstoned: PackedCorpusLocation[];
    };

type DeleteCorpusDocumentOptions = CorpusIoOptions & {
  /**
   * Where the addresses of packed members are recorded as unreadable.
   * Required rather than defaulted: a caller that erases a payload must say
   * where the denial is written, because for a packed member the denial is
   * the whole of the erasure.
   */
  tombstone: CorpusTombstoneWriter;
  /** The decision the erased payloads belong to; recorded with the denial. */
  decisionId: SafeId<"caseLawDecision">;
  /** Test seam; production deletes through the corpus bucket client. */
  deleteObject?: (key: string, signal: AbortSignal) => Promise<void>;
};

type StoredKeys = {
  textKey: string | null;
  sectionsKey: string | null;
  astKey: string | null;
};

const storedLocations = (keys: StoredKeys): CorpusLocation[] =>
  [keys.textKey, keys.sectionsKey, keys.astKey]
    .filter((storedKey): storedKey is string => storedKey !== null)
    .map(parseCorpusLocation);

type DeleteObjectsOptions = {
  keys: readonly string[];
  signal: AbortSignal | undefined;
  deleteObject: (key: string, signal: AbortSignal) => Promise<void>;
};

const deleteCorpusObjects = async ({
  keys,
  signal,
  deleteObject,
}: DeleteObjectsOptions): Promise<void> => {
  const deleteController = new AbortController();
  const groupSignal =
    signal === undefined
      ? deleteController.signal
      : AbortSignal.any([deleteController.signal, signal]);
  const operations = keys.map((key) =>
    startCancellableCorpusIo(
      "corpus-delete",
      async (deleteSignal) => await deleteObject(key, deleteSignal),
      { signal: groupSignal },
    ),
  );
  await settleCancellableCorpusIoGroup({
    controller: deleteController,
    operations,
  });
};

/**
 * What an abandoned upload reservation leaves behind, and what may be done
 * about it.
 *
 * This is not an erasure. The reservation named addresses before its transfer
 * ran, so those addresses either hold bytes nobody was ever told about, or
 * hold nothing at all — and the retry of the same batch re-derives exactly
 * them. Denying them would make that retry's rows unreadable for good, so a
 * reclaim never writes a tombstone: it deletes the standalone objects it
 * named, and deletes the pack object only when nothing references it.
 */
export type CorpusReclaimOutcome =
  /** Every object the reservation named is gone. */
  | { type: "released"; keys: string[] }
  /**
   * The reservation named members of a pack other rows still reach into, so
   * the object stays exactly as it is. There is nothing left for the
   * reservation to own.
   */
  | { type: "retained"; packKeys: string[] };

type ReclaimCorpusUploadOptions = CorpusIoOptions & {
  keys: StoredKeys;
  /**
   * Packs this reservation may delete: the caller has established, under its
   * own lock, that no decision row and no other reservation reaches into
   * them. A pack outside this set is left alone.
   */
  releasablePackKeys: ReadonlySet<string>;
  /** Test seam; production deletes through the corpus bucket client. */
  deleteObject?: (key: string, signal: AbortSignal) => Promise<void>;
};

export const reclaimCorpusUpload = async ({
  keys,
  releasablePackKeys,
  signal,
  deleteObject = deleteCorpusS3ObjectWithSignal,
}: ReclaimCorpusUploadOptions): Promise<CorpusReclaimOutcome> => {
  const objectKeys: string[] = [];
  const packKeys = new Set<string>();
  for (const location of storedLocations(keys)) {
    if (location.type === "packed") {
      packKeys.add(location.packKey);
    } else {
      objectKeys.push(location.key);
    }
  }
  const releasable = [...packKeys].filter((packKey) =>
    releasablePackKeys.has(packKey),
  );
  const retained = [...packKeys].filter(
    (packKey) => !releasablePackKeys.has(packKey),
  );
  await deleteCorpusObjects({
    keys: [...objectKeys, ...releasable],
    signal,
    deleteObject,
  });
  return retained.length === 0
    ? { type: "released", keys: [...objectKeys, ...releasable] }
    : { type: "retained", packKeys: retained };
};

export const deleteCorpusDocument = async (
  keys: StoredKeys,
  {
    signal,
    tombstone,
    decisionId,
    deleteObject = deleteCorpusS3ObjectWithSignal,
  }: DeleteCorpusDocumentOptions,
): Promise<CorpusDeleteOutcome> => {
  const objectKeys: string[] = [];
  const packed: PackedCorpusLocation[] = [];
  for (const location of storedLocations(keys)) {
    if (location.type === "packed") {
      packed.push(location);
    } else {
      objectKeys.push(location.key);
    }
  }
  // Denial first: a failed object delete leaves the caller retrying, and a
  // retry must not find the packed members still readable in between.
  await tombstone(packed.map((location) => ({ location, decisionId })));
  await deleteCorpusObjects({ keys: objectKeys, signal, deleteObject });
  return packed.length === 0
    ? { type: "deleted", keys: objectKeys }
    : { type: "tombstoned", deletedKeys: objectKeys, tombstoned: packed };
};
