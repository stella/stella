import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import * as v from "valibot";

import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { compareCodeUnit } from "@stll/collation";
import { mapWithConcurrency } from "@stll/concurrency";
import { decisionParagraphNumbering } from "@stll/legal-ast/court-paragraph-number";
import { extractCourtParagraphNumbers } from "@stll/legal-ast/court-paragraph-numbers";
import {
  type Block,
  hasUsableAst,
  persistedDocumentAstSchema,
} from "@stll/legal-ast/document-ast";
import { emptyAstSchema } from "@stll/legal-ast/document-types";

import {
  caseLawDecisions,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { SafeId } from "@/api/lib/branded-types";
import {
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import {
  decisionTextReadableSql,
  whileDecisionTextShownSql,
} from "@/api/lib/case-law/decision-text-availability";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  type AdmittedPayloadReaders,
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
  readAdmittedCaseLawSizedAst,
  readAdmittedCaseLawStoredRaw,
} from "@/api/lib/case-law/payload-read-admission";
import { zstdDecompressToStringBounded } from "@/api/lib/compression";
import {
  caseLawNoteCallProjectionChanges,
  ChunkBudgetError,
} from "@/api/lib/corpus-index/chunking";
import { CorpusMemberTombstonedError } from "@/api/lib/errors/tagged-errors";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { isRedistributable } from "@/api/lib/legal-search/corpus-source";
import { CORPUS_TRANSFER_MAX_BYTES } from "@/api/lib/legal-search/corpus-storage";
import {
  prefetchCorpusTombstones,
  sessionTombstoneReader,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import {
  tombstonesBeforeDeadline,
  withPayloadDeadline,
} from "@/api/lib/legal-search/payload-deadline";
import {
  COURT_PARAGRAPH_NUMBERING_CONVENTIONS,
  type CourtParagraphReader,
} from "@/api/lib/legal-search/processed-field-inventory";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

const CENSUS_BATCH_SIZE = 50;
const CENSUS_PAUSE_MS = 250;
const CENSUS_PAYLOAD_TIMEOUT_MS = 30_000;
const RAW_CENSUS_PAGE_SIZE = 32;
const RAW_CENSUS_READ_TIMEOUT_MS = 3000;

class CorpusAstCensusPayloadError extends TaggedError(
  "CorpusAstCensusPayloadError",
)<{
  message: string;
  cause: unknown;
}> {}

type CorpusAstCensusRow = {
  id: string;
  adapterKey: string;
  parserVersion: number | null;
  astS3Key: string | null;
  documentAst: unknown;
};

/**
 * The court paragraph numbers of the valid stored decisions, one generic
 * measure for every source: whether the stored paragraphs carry the court's
 * numbers (`court`), carry none (`none`), and of those, how many still print
 * a numbering in their text that the shared extractor would read
 * (`noneButPrinted`): labels a reparse with the current parser restores. A
 * source whose `reader` reads numbers and whose `none` dominates an older
 * parser version holds decisions stored before its parser read them.
 */
type CorpusParagraphNumberingCounts = {
  /** The source's declared reader, or null for a key no source declares. */
  reader: CourtParagraphReader | null;
  court: number;
  none: number;
  noneButPrinted: number;
};

type CorpusAstCensusCounts = {
  adapterKey: string;
  parserVersion: number | null;
  published: number;
  valid: number;
  invalid: number;
  withoutAst: number;
  unreadable: number;
  paragraphNumbering: CorpusParagraphNumberingCounts;
};

const DECLARED_READERS: ReadonlyMap<string, CourtParagraphReader> = new Map(
  Object.entries(COURT_PARAGRAPH_NUMBERING_CONVENTIONS),
);

const declaredReader = (adapterKey: string): CourtParagraphReader | null =>
  DECLARED_READERS.get(adapterKey) ?? null;

/** Count one valid stored decision's paragraph numbering. */
const countParagraphNumbering = (
  counts: CorpusParagraphNumberingCounts,
  blocks: readonly Block[],
): void => {
  if (decisionParagraphNumbering(blocks) === "court") {
    counts.court++;
    return;
  }
  counts.none++;
  if (extractCourtParagraphNumbers(blocks).type === "numbered") {
    counts.noneButPrinted++;
  }
};

/** Each census read is one bounded page; a slow page fails rather than piling up. */
const CENSUS_STATEMENT_TIMEOUT_MS = 5000;

export const readCorpusAstCensusBatch = async (
  ingestionDb: CaseLawIngestionHandle,
  after: string | undefined,
): Promise<CorpusAstCensusRow[]> =>
  await ingestionDb(async (tx) => {
    await setSharedStatementTimeout(tx, CENSUS_STATEMENT_TIMEOUT_MS);
    return await tx
      .select({
        id: publishedCaseLawDecisions.id,
        adapterKey: caseLawSources.adapterKey,
        parserVersion: publishedCaseLawDecisions.parserVersion,
        astS3Key: whileDecisionTextShownSql(
          publishedCaseLawDecisions,
          sql<string>`${publishedCaseLawDecisions.astS3Key}`,
        ),
        documentAst: whileDecisionTextShownSql(
          publishedCaseLawDecisions,
          sql<
            CorpusAstCensusRow["documentAst"]
          >`${publishedCaseLawDecisions.documentAst}`,
        ),
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(
        after === undefined
          ? undefined
          : sql`${publishedCaseLawDecisions.id} > ${after}::uuid`,
      )
      .orderBy(asc(publishedCaseLawDecisions.id))
      .limit(CENSUS_BATCH_SIZE);
  });

export const censusTombstoneReader = (
  ingestionDb: CaseLawIngestionHandle,
): CorpusTombstoneReader =>
  sessionTombstoneReader(
    async (work) =>
      await ingestionDb(async (tx) => {
        await setSharedStatementTimeout(tx, CENSUS_STATEMENT_TIMEOUT_MS);
        return await work(tx);
      }),
  );

type SourceRawCensusScope = {
  ingestionDb: CaseLawIngestionHandle;
  sourceKey: string;
  after: SafeId<"caseLawDecision"> | undefined;
};

const readSourceRawCensusRows = async ({
  ingestionDb,
  sourceKey,
  after,
}: SourceRawCensusScope) =>
  await ingestionDb(async (tx) => {
    const source = (
      await tx
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, sourceKey))
        .limit(1)
    ).at(0);
    if (source === undefined) {
      return panic("The requested case-law source is not registered");
    }
    return await tx
      .select({
        id: caseLawDecisions.id,
        sourceId: caseLawDecisions.sourceId,
        shown: sql<boolean>`${decisionTextReadableSql(caseLawDecisions)}`,
        contentType: caseLawDecisions.sourceRawContentType,
        key: sql<
          string | null
        >`CASE WHEN ${decisionTextReadableSql(caseLawDecisions)}
          THEN ${caseLawDecisions.sourceRawS3Key} END`,
        hasInlineRaw: sql<boolean>`${caseLawDecisions.sourceRaw} IS NOT NULL`,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, source.id),
          after === undefined ? undefined : gt(caseLawDecisions.id, after),
        ),
      )
      .orderBy(asc(caseLawDecisions.id))
      .limit(RAW_CENSUS_PAGE_SIZE);
  });

type SourceRawCensusRow = Awaited<
  ReturnType<typeof readSourceRawCensusRows>
>[number];

const readInlineCensusRaw = async (
  ingestionDb: CaseLawIngestionHandle,
  { id, sourceId }: SourceRawCensusRow,
) =>
  (
    await ingestionDb((tx) =>
      tx
        .select({ raw: caseLawDecisions.sourceRaw })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            eq(caseLawDecisions.id, id),
            decisionTextReadableSql(caseLawDecisions),
            isNull(caseLawDecisions.sourceRawS3Key),
            eq(
              caseLawDecisions.sourceRawContentType,
              SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
            ),
            sql`octet_length(${caseLawDecisions.sourceRaw}) <= ${LIMITS.corpusPayloadMaxDecompressedBytes}`,
          ),
        )
        .limit(1),
    )
  ).at(0)?.raw;

type SourceRawCensusSkip =
  "legacyRaw" | "noPayload" | "withheld" | "unreadable";

type SourceRawCensusRead =
  { type: SourceRawCensusSkip } | { type: "raw"; bytes: Uint8Array };

const utf8Encoder = new TextEncoder();

const readCensusRaw = async (
  ingestionDb: CaseLawIngestionHandle,
  row: SourceRawCensusRow,
  signal: AbortSignal,
): Promise<SourceRawCensusRead> => {
  signal.throwIfAborted();
  const { id, shown, contentType, key, hasInlineRaw } = row;
  if (!shown) {
    return { type: "withheld" };
  }
  if (key === null && !hasInlineRaw) {
    return { type: "noPayload" };
  }
  if (contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return { type: "legacyRaw" };
  }
  if (key === null) {
    const inline = await readInlineCensusRaw(ingestionDb, row);
    return inline === undefined || inline === null
      ? { type: "unreadable" }
      : { type: "raw", bytes: utf8Encoder.encode(inline) };
  }

  const owner = caseLawPayloadOwnerFromSelection({
    decisionId: id,
    generation: key,
  });
  const raw = await checkedPayloadReader(
    async (asked) =>
      await readAdmittedCaseLawStoredRaw(
        owner,
        asked,
        LIMITS.corpusPayloadMaxDecompressedBytes,
        signal,
        {
          mode: "maintenance-strict",
          timeoutMs: RAW_CENSUS_READ_TIMEOUT_MS,
        },
      ),
  ).read(key);
  signal.throwIfAborted();
  if (raw.isErr()) {
    if (isStoredPayloadMismatch(raw.error)) {
      logger.warn("case_law.source_raw_census.payload_mismatched", {
        decisionId: id,
        key,
      });
    }
    const { cause } = raw.error;
    return CorpusMemberTombstonedError.is(cause) && cause.refusal === "erased"
      ? { type: "withheld" }
      : { type: "unreadable" };
  }
  return raw.value === null
    ? { type: "noPayload" }
    : { type: "raw", bytes: raw.value };
};

type SourceRawCensusOptions<T> = SourceRawCensusScope & {
  signal: AbortSignal;
  inspect: (bytes: Uint8Array) => T;
};

type SourceRawCensusObservation<T> =
  { type: SourceRawCensusSkip } | { type: "inspected"; inspection: T };

/** Inspect one source's stored envelopes, without retaining their raw bytes. */
export const readSourceRawCensusPage = async <T>({
  signal,
  inspect,
  ...scope
}: SourceRawCensusOptions<T>) => {
  const rows = await readSourceRawCensusRows(scope);
  const observations = await mapWithConcurrency({
    items: rows,
    limit: 2,
    operation: async (row): Promise<SourceRawCensusObservation<T>> => {
      const raw = await readCensusRaw(scope.ingestionDb, row, signal);
      signal.throwIfAborted();
      return raw.type === "raw"
        ? { type: "inspected", inspection: inspect(raw.bytes) }
        : raw;
    },
  });
  return {
    observations,
    nextAfter:
      rows.length === RAW_CENSUS_PAGE_SIZE ? (rows.at(-1)?.id ?? null) : null,
  };
};

// Read the bounded raw payload: readCorpusAst already rejects the values being counted.
const readCorpusAstCensusPayload = async ({
  storedKey,
  readTombstones,
  readCorpusBytesAt,
}: {
  storedKey: string;
  readTombstones: CorpusTombstoneReader;
  readCorpusBytesAt: AdmittedPayloadReaders["readCorpusBytesAt"];
}): Promise<unknown> => {
  const answered = await tombstonesBeforeDeadline({
    readTombstones,
    storedKey,
    signal: undefined,
  });
  return await withPayloadDeadline(
    async (signal) => {
      const bytes = await readCorpusBytesAt({
        location: parseCorpusLocation(storedKey),
        maxBytes: CORPUS_TRANSFER_MAX_BYTES,
        signal,
        readTombstones: answered,
      });
      const decoded = await zstdDecompressToStringBounded(
        bytes,
        LIMITS.corpusPayloadMaxDecompressedBytes,
      );
      const parsed: unknown = JSON.parse(decoded);
      return parsed;
    },
    { label: "corpus-ast-census", timeoutMs: CENSUS_PAYLOAD_TIMEOUT_MS },
  );
};

type CorpusAstCensusOptions = {
  readBatch: (after: string | undefined) => Promise<CorpusAstCensusRow[]>;
  readPayload?: (
    storedKey: string,
    readTombstones: CorpusTombstoneReader,
  ) => Promise<unknown>;
  readTombstones: CorpusTombstoneReader;
  pause?: () => Promise<void>;
};

export const corpusAstCensus = async ({
  readBatch,
  readPayload,
  readTombstones,
  pause = async () => {
    await sleep(CENSUS_PAUSE_MS);
  },
}: CorpusAstCensusOptions): Promise<CorpusAstCensusCounts[]> => {
  const counts = new Map<string, CorpusAstCensusCounts>();
  let after: string | undefined;
  for (;;) {
    const rows = await readBatch(after);
    const last = rows.at(-1);
    if (last === undefined) {
      return [...counts.values()].toSorted(
        (left, right) =>
          compareCodeUnit(left.adapterKey, right.adapterKey) ||
          (left.parserVersion ?? -1) - (right.parserVersion ?? -1),
      );
    }
    const batchTombstones = await prefetchCorpusTombstones(
      rows.flatMap(({ astS3Key }) => (astS3Key === null ? [] : [astS3Key])),
      readTombstones,
    );
    for (const row of rows) {
      const key = JSON.stringify([row.adapterKey, row.parserVersion]);
      let count = counts.get(key);
      if (count === undefined) {
        count = {
          adapterKey: row.adapterKey,
          parserVersion: row.parserVersion,
          published: 0,
          valid: 0,
          invalid: 0,
          withoutAst: 0,
          unreadable: 0,
          paragraphNumbering: {
            reader: declaredReader(row.adapterKey),
            court: 0,
            none: 0,
            noneButPrinted: 0,
          },
        };
        counts.set(key, count);
      }
      count.published++;
      const { astS3Key } = row;
      // Asked outside the payload's deadline: the answer may wait for the load
      // verdict, and a wait must not make a readable payload unreadable.
      const rowTombstones =
        astS3Key === null
          ? batchTombstones
          : await prefetchCorpusTombstones([astS3Key], batchTombstones);
      const payload = await Result.tryPromise({
        try: async () =>
          astS3Key === null
            ? row.documentAst
            : await readAdmittedCaseLawPayload(
                caseLawPayloadOwnerFromSelection({
                  decisionId: row.id,
                  generation: astS3Key,
                }),
                async ({ readCorpusBytesAt }) =>
                  readPayload === undefined
                    ? await readCorpusAstCensusPayload({
                        storedKey: astS3Key,
                        readTombstones: rowTombstones,
                        readCorpusBytesAt,
                      })
                    : await readPayload(astS3Key, rowTombstones),
              ),
        catch: (cause) =>
          new CorpusAstCensusPayloadError({
            message: "Cannot read census AST payload",
            cause,
          }),
      });
      if (Result.isError(payload)) {
        count.unreadable++;
        continue;
      }
      if (payload.value === null || v.is(emptyAstSchema, payload.value)) {
        count.withoutAst++;
        continue;
      }
      const ast = v.safeParse(persistedDocumentAstSchema, payload.value);
      if (ast.success) {
        count.valid++;
        countParagraphNumbering(count.paragraphNumbering, ast.output.blocks);
      } else {
        count.invalid++;
      }
    }
    after = last.id;
    await pause();
  }
};

export const CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE = 32;

type CorpusNoteCallRefreshCandidate = {
  decisionId: string;
  expectedEpoch: string;
  expectedContentHash: string;
};

type CorpusNoteCallRefreshSelection =
  | { type: "page"; after: string | undefined; source: string | undefined }
  | { type: "plan"; candidates: readonly CorpusNoteCallRefreshCandidate[] };

export const readCorpusNoteCallRefreshCandidates = async (
  ingestionDb: CaseLawIngestionHandle,
  {
    signal,
    selection,
  }: {
    signal: AbortSignal;
    selection: CorpusNoteCallRefreshSelection;
  },
) => {
  const decisions = publishedCaseLawDecisions;
  const rows = await ingestionDb(async (tx) => {
    await setSharedStatementTimeout(tx, CENSUS_STATEMENT_TIMEOUT_MS);
    return await tx
      .select({
        id: decisions.id,
        astS3Key: whileDecisionTextShownSql(
          decisions,
          sql<string>`${decisions.astS3Key}`,
        ),
        contentHash: decisions.contentHash,
        epoch: decisions.projectionEpoch,
        jurisdiction: decisions.country,
        source: caseLawSources.descriptor,
      })
      .from(decisions)
      .innerJoin(caseLawSources, eq(decisions.sourceId, caseLawSources.id))
      .where(
        and(
          isNotNull(decisions.astS3Key),
          isNotNull(decisions.textS3Key),
          isNotNull(decisions.contentHash),
          selection.type === "page"
            ? and(
                selection.after === undefined
                  ? undefined
                  : gt(
                      decisions.id,
                      brandPersistedCaseLawDecisionId(selection.after),
                    ),
                selection.source === undefined
                  ? undefined
                  : eq(caseLawSources.adapterKey, selection.source),
              )
            : inArray(
                decisions.id,
                selection.candidates.map(({ decisionId }) =>
                  brandPersistedCaseLawDecisionId(decisionId),
                ),
              ),
        ),
      )
      .orderBy(asc(decisions.id))
      .limit(CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE);
  });
  const expected =
    selection.type === "plan"
      ? new Map(
          selection.candidates.map((candidate) => [
            candidate.decisionId,
            candidate,
          ]),
        )
      : null;
  const page = rows.flatMap(
    ({ id, astS3Key, contentHash, epoch, jurisdiction, source }) => {
      if (
        astS3Key === null ||
        contentHash === null ||
        !isRedistributable(source)
      ) {
        return [];
      }
      const candidate = {
        decisionId: id,
        expectedEpoch: epoch.toString(),
        expectedContentHash: contentHash,
      };
      const previous = expected?.get(id);
      return expected === null ||
        (previous?.expectedEpoch === candidate.expectedEpoch &&
          previous.expectedContentHash === contentHash)
        ? [{ candidate, astS3Key, jurisdiction }]
        : [];
    },
  );
  const pageTombstones = await prefetchCorpusTombstones(
    page.map(({ astS3Key }) => astS3Key),
    censusTombstoneReader(ingestionDb),
  );
  const candidates: CorpusNoteCallRefreshCandidate[] = [];
  const unavailable: {
    decisionId: string;
    reason: "chunk-budget" | "unreadable";
  }[] = [];
  for (const { candidate, astS3Key, jurisdiction } of page) {
    signal.throwIfAborted();
    // Asked out here: a refused question ends the run, and must not count the
    // payload as unreadable.
    const readTombstones = await prefetchCorpusTombstones(
      [astS3Key],
      pageTombstones,
    );
    const changed = await Result.tryPromise(async () => {
      const { ast } = await readAdmittedCaseLawSizedAst(
        caseLawPayloadOwnerFromSelection({
          decisionId: candidate.decisionId,
          generation: astS3Key,
        }),
        astS3Key,
        {
          signal,
          readTombstones,
          report: { documentId: candidate.decisionId, jurisdiction },
        },
      );
      return hasUsableAst(ast) && caseLawNoteCallProjectionChanges(ast);
    });
    signal.throwIfAborted();
    if (changed.isErr()) {
      unavailable.push({
        decisionId: candidate.decisionId,
        reason:
          changed.error.cause instanceof ChunkBudgetError
            ? "chunk-budget"
            : "unreadable",
      });
    } else if (changed.value) {
      candidates.push(candidate);
    }
  }
  return {
    scanned: rows.length,
    nextAfter:
      rows.length === CORPUS_NOTE_CALL_REFRESH_PAGE_SIZE
        ? (rows.at(-1)?.id ?? null)
        : null,
    candidates,
    unavailable,
  };
};
