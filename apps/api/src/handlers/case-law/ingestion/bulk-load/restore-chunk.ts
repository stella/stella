import { panic, Result } from "better-result";
import * as v from "valibot";

import { mapWithConcurrency } from "@stll/concurrency";
import type { ReplacedBlockAnchor } from "@stll/legal-ast/anchor-redirects";
import { CitationDocument } from "@stll/legal-ast/document-ast";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { CASE_LAW_CORPUS_MIRROR_STATUS } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { generationRefusalOf } from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import {
  type ChunkGrant,
  measuredMs,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { markBulkPartRestoredTx } from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import type { PriorDecision } from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  readStoredRowsTx,
  removedRowKindOf,
} from "@/api/handlers/case-law/ingestion/bulk-load/replace-precheck";
import {
  hashStoredContent,
  readStoredSatellitesTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/stored-content";
import {
  readStoredAnchors,
  type StoredDocuments,
} from "@/api/handlers/case-law/ingestion/bulk-load/stored-document";
import { hasPreparedUsableAst } from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import { readDecisionsHoldingStateTx } from "@/api/handlers/case-law/ingestion/pipeline/prior-decision-state";
import {
  restoreSettledDecisions,
  type SettledDecisionRestoration,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-restorer";
import {
  allocateSourceObservationOrder,
  BULK_LOAD_OBSERVATION,
} from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransactionAfter,
} from "@/api/lib/case-law/citation-graph-transaction";
import { planDecisionAnchorMove } from "@/api/lib/case-law/decision-anchor-redirects";
import {
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawAst,
  readAdmittedCaseLawSections,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  areStillUnheldTx,
  askForUnheldCorpusAddresses,
  lockCorpusAddressesTx,
  type UnheldCorpusAddresses,
} from "@/api/lib/legal-search/corpus-address-holds";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { refuseWholeCorpusGenerationUpsertsTx } from "@/api/lib/legal-search/corpus-index-projected-generations";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  corpusReadFailureIsPermanent,
  parsePersistedCorpusAst,
  parsePersistedCorpusSections,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { LIMITS } from "@/api/lib/limits";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { corpusS3ObjectExists, headS3ObjectWithSignal } from "@/api/lib/s3";

type DecisionId = SafeId<"caseLawDecision">;

/** Saved documents read at once: three ranged object reads each. */
const SAVED_DOCUMENT_READ_CONCURRENCY = 8;

/** Why a replaced decision does not get its saved state back. */
export type RestoreLeftKind =
  | "not-stored"
  | NonNullable<ReturnType<typeof removedRowKindOf>>
  | "upload-pending"
  /** Someone wrote the decision other content since; their write stands. */
  | "changed-since"
  /** The store no longer serves every file the saved state names. */
  | "files-unreadable"
  /** The tables no longer take the saved state as it was. */
  | "state-refused";

export type RestoreLeft = {
  decisionId: DecisionId;
  sourceDocumentId: string;
  kind: RestoreLeftKind;
};

type RestorableDecision = {
  save: PriorDecision;
  /** The document the replacement left, whose anchors the return moves. */
  storedContentHash: string | null;
  /** What lets the saved files be read: the row, which shows its text. */
  owner: CaseLawPayloadOwner;
};

type RestorePlan = {
  restorable: RestorableDecision[];
  /** Decisions that hold their saved state already. */
  alreadyPrior: DecisionId[];
  left: RestoreLeft[];
};

const moved = (decisions: number, message: string) =>
  new BulkLoadRefusedError({
    refusal: { type: "stored-moved", decisions },
    message,
  });

const stateRefused = (
  decisions: number,
  message: string,
  failures: readonly unknown[] = [],
) =>
  new BulkLoadRefusedError({
    refusal: { type: "prior-refused", decisions },
    message,
    failures,
  });

/**
 * Decide for each saved decision whether its state is written back: only
 * over the very content and parser version its replacement left. Its order
 * says nothing: an earlier restore of a later run wrote it under another.
 * So a later observation of that same content is undone with the
 * replacement, down to the raw envelope it stored.
 */
const planRestoreTx = async (
  tx: Pick<Transaction, "execute" | "select">,
  {
    sourceId,
    saves,
    grant,
  }: Pick<RestoreChunkOptions, "sourceId" | "saves" | "grant">,
): Promise<RestorePlan> => {
  const decisionIds = saves.map(({ decisionId }) => decisionId);
  const rows = new Map(
    (await readStoredRowsTx(tx, decisionIds, grant)).map((row) => [
      row.id,
      row,
    ]),
  );
  const satellitesOf = await readStoredSatellitesTx(tx, decisionIds, grant);
  const holding = await readDecisionsHoldingStateTx(tx, saves);
  const plan: RestorePlan = { restorable: [], alreadyPrior: [], left: [] };
  for (const save of saves) {
    const { decisionId, sourceDocumentId, writes, written } = save;
    const leave = (kind: RestoreLeftKind) => {
      plan.left.push({ decisionId, sourceDocumentId, kind });
    };
    const row = rows.get(decisionId);
    if (row === undefined || row.sourceId !== sourceId) {
      leave("not-stored");
      continue;
    }
    const removed = removedRowKindOf(row);
    if (removed !== null) {
      leave(removed);
      continue;
    }
    if (holding.has(decisionId)) {
      plan.alreadyPrior.push(decisionId);
      continue;
    }
    if (row.corpusMirrorStatus !== CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED) {
      leave("upload-pending");
      continue;
    }
    const stored = hashStoredContent({
      decisionId,
      stored: row,
      satellites: satellitesOf(decisionId),
      writes,
    });
    if (
      stored !== written.hash ||
      row.parserVersion !== written.parserVersion
    ) {
      leave("changed-since");
      continue;
    }
    const { contentHash, generation, redactedAt, textWithdrawnAt } = row;
    plan.restorable.push({
      save,
      storedContentHash: contentHash,
      owner: caseLawPayloadOwnerFromRow({
        decisionId,
        generation,
        redactedAt,
        textWithdrawnAt,
      }),
    });
  }
  return plan;
};

const ADDRESS = v.nullable(v.string());

/** Where a saved state keeps its document and raw envelopes, or the document itself. */
const SAVED_FILES = v.object({
  row: v.object({
    textS3Key: ADDRESS,
    normalizedS3Key: ADDRESS,
    astS3Key: ADDRESS,
    sourceRawS3Key: ADDRESS,
    parsedSourceRawS3Key: ADDRESS,
    contentHash: v.nullable(v.string()),
    fulltext: v.nullable(v.string()),
    sections: v.unknown(),
    documentAst: v.unknown(),
  }),
});

type SavedFiles = v.InferOutput<typeof SAVED_FILES>["row"];

const addressesOf = (files: SavedFiles): string[] =>
  [
    files.textS3Key,
    files.normalizedS3Key,
    files.astS3Key,
    files.sourceRawS3Key,
    files.parsedSourceRawS3Key,
  ].filter((address) => address !== null);

/** The object an address lies in: the whole pack, for a packed one. */
const objectKeyOf = (address: string): string => {
  const location = parseCorpusLocation(address);
  return location.type === "packed" ? location.packKey : location.key;
};

/**
 * Whether a file of its own is a raw envelope, which lies in the documents
 * bucket. Every pack, and a document's own files, lie in the corpus bucket.
 */
const isLooseEnvelope = (files: SavedFiles, address: string): boolean =>
  (address === files.sourceRawS3Key ||
    address === files.parsedSourceRawS3Key) &&
  parseCorpusLocation(address).type !== "packed";

type SavedDecisionFiles = { save: PriorDecision; files: SavedFiles };

const savedFilesOf = (save: PriorDecision): SavedFiles =>
  v.parse(SAVED_FILES, JSON.parse(save.state)).row;

const tombstoneReader =
  (scopedDb: ScopedDb): ReturnType<typeof corpusTombstoneReaderForTx> =>
  async (locations) =>
    await scopedDb(
      async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
    );

/**
 * The decisions whose saved state names a file the store lacks or readers
 * refuse. Rejects when the store or the database does not answer.
 */
const findUnservedDecisions = async (
  { scopedDb, signal }: Pick<RestoreChunkOptions, "scopedDb" | "signal">,
  decisions: readonly SavedDecisionFiles[],
): Promise<ReadonlySet<DecisionId>> => {
  const refused = await tombstoneReader(scopedDb)(
    decisions.flatMap(({ files }) => addressesOf(files)),
  );
  // Asked once per object: a chunk's envelopes mostly share its packs.
  const objects = new Map(
    decisions.flatMap(({ files }) =>
      addressesOf(files).map((address) => [
        objectKeyOf(address),
        isLooseEnvelope(files, address),
      ]),
    ),
  );
  const lost = new Set<string>();
  await mapWithConcurrency({
    items: [...objects],
    limit: SAVED_DOCUMENT_READ_CONCURRENCY,
    operation: async ([key, isLoose]) => {
      const bounded = AbortSignal.any([
        signal,
        AbortSignal.timeout(LIMITS.corpusObjectIoTimeoutMs),
      ]);
      const policy = { mode: "maintenance-strict", signal: bounded } as const;
      const isThere = isLoose
        ? (await headS3ObjectWithSignal(key, bounded, policy)) !== null
        : await corpusS3ObjectExists(key, bounded, policy);
      if (!isThere) {
        lost.add(key);
      }
    },
  });
  return new Set(
    decisions
      .filter(({ files }) =>
        addressesOf(files).some(
          (address) => refused.has(address) || lost.has(objectKeyOf(address)),
        ),
      )
      .map(({ save }) => save.decisionId),
  );
};

const readSavedPayload = async (
  { save: { decisionId }, owner }: RestorableDecision,
  files: SavedFiles,
  options: NonNullable<Parameters<typeof readAdmittedCaseLawText>[2]>,
): Promise<SettledDecisionRestoration["payload"]> => {
  const [text, sections, ast] = await Promise.all([
    files.textS3Key === null
      ? files.fulltext
      : readAdmittedCaseLawText(owner, files.textS3Key, options),
    files.normalizedS3Key === null
      ? parsePersistedCorpusSections(files.sections)
      : readAdmittedCaseLawSections(owner, files.normalizedS3Key, options),
    files.astS3Key === null
      ? parsePersistedCorpusAst(files.documentAst, decisionId)
      : readAdmittedCaseLawAst(owner, files.astS3Key, {
          ...options,
          report: { documentId: decisionId },
        }),
  ]);
  return {
    text,
    sections,
    ast,
    contentHash:
      files.contentHash ?? corpusContentHash({ text, sections, ast }),
  };
};

type RestoreChunkOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  jurisdiction: string;
  /** The load whose replacement is undone, as its ledger names it. */
  load: { runId: string; extract: string; part: string };
  /** Each decision's newest save of the run, one per decision. */
  saves: readonly PriorDecision[];
  grant: ChunkGrant;
  clock: () => number;
  signal: AbortSignal;
};

type ReadyRestorations = {
  restorations: SettledDecisionRestoration[];
  left: RestoreLeft[];
};

/**
 * Read every file the saved states name, outside any lock. A file the store
 * will never serve again leaves its decision as it is; any other failure
 * refuses the chunk, which is tried again.
 */
const readSavedFiles = async (
  { scopedDb, signal }: RestoreChunkOptions,
  planned: readonly (RestorableDecision & { files: SavedFiles })[],
  anchors: StoredDocuments<readonly ReplacedBlockAnchor[] | null>,
): Promise<Result<ReadyRestorations, BulkLoadRefusedError>> => {
  const asked = await Result.tryPromise({
    try: async () => await findUnservedDecisions({ scopedDb, signal }, planned),
    catch: (cause: unknown) => cause,
  });
  signal.throwIfAborted();
  if (asked.isErr()) {
    return Result.err(
      new BulkLoadRefusedError({
        refusal: { type: "stored-unread", decisions: planned.length },
        message: `Whether the store serves the files of ${planned.length} saved decisions could not be asked`,
        failures: [asked.error],
      }),
    );
  }
  const unserved = asked.value;
  const readTombstones = tombstoneReader(scopedDb);
  const ready: ReadyRestorations = { restorations: [], left: [] };
  const unread: unknown[] = [];
  const reads = await mapWithConcurrency({
    items: planned,
    limit: SAVED_DOCUMENT_READ_CONCURRENCY,
    operation: async ({ files, ...decision }) => ({
      save: decision.save,
      read: await Result.tryPromise({
        try: async (): Promise<SettledDecisionRestoration | null> => {
          const {
            save: { decisionId, state },
            storedContentHash,
          } = decision;
          if (unserved.has(decisionId)) {
            return null;
          }
          const payload = await readSavedPayload(decision, files, {
            readTombstones,
            signal,
          });
          if (storedContentHash === files.contentHash) {
            return { decisionId, state, payload, redirects: { type: "kept" } };
          }
          // A document in between that cannot be read keeps no state from
          // returning: only the links into its own blocks are lost.
          const replaced = anchors.get(decisionId);
          return {
            decisionId,
            state,
            payload,
            redirects: {
              type: "restored",
              move:
                replaced?.type === "read" &&
                replaced.value !== null &&
                hasPreparedUsableAst(payload.ast)
                  ? planDecisionAnchorMove({
                      decisionId,
                      replaced: replaced.value,
                      current: new CitationDocument(payload.ast),
                    })
                  : null,
            },
          };
        },
        catch: (cause: unknown) => cause,
      }),
    }),
  });
  signal.throwIfAborted();
  for (const {
    save: { decisionId, sourceDocumentId },
    read,
  } of reads) {
    if (read.isOk() && read.value !== null) {
      ready.restorations.push(read.value);
    } else if (read.isOk() || corpusReadFailureIsPermanent(read.error)) {
      ready.left.push({
        decisionId,
        sourceDocumentId,
        kind: "files-unreadable",
      });
    } else {
      unread.push(read.error);
    }
  }
  return unread.length === 0
    ? Result.ok(ready)
    : Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "stored-unread", decisions: unread.length },
          message: `The files of ${unread.length} saved decisions could not be read`,
          failures: unread,
        }),
      );
};

type ReadyChunk = {
  planned: ReadonlyMap<DecisionId, RestorableDecision>;
  restorations: readonly SettledDecisionRestoration[];
  /** Every address the restorations' states name. */
  addresses: readonly string[];
  unheld: UnheldCorpusAddresses;
  order: bigint;
};

/**
 * The gate transaction's work: decide again under the decisions' row locks,
 * and ask again that the store keeps what the states name. Anything that
 * moved since the plan aborts it.
 */
const restoreInGateTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  { sourceId, jurisdiction, grant, signal }: RestoreChunkOptions,
  { planned, restorations, addresses, unheld, order }: ReadyChunk,
): Promise<void> => {
  const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
    family: "case_law",
    sourceId,
  });
  await refuseWholeCorpusGenerationUpsertsTx(tx, "case_law", jurisdiction);
  await lockCaseLawDecisionRowsForRemoval({
    tx,
    decisionIds: restorations.map(({ decisionId }) => decisionId),
  });
  const saves = restorations.map(
    ({ decisionId }) =>
      planned.get(decisionId)?.save ??
      panic(`Decision ${decisionId} was not planned`),
  );
  const again = await planRestoreTx(tx, { sourceId, saves, grant });
  const still = again.restorable.filter(
    ({ save: { decisionId }, storedContentHash }) =>
      planned.get(decisionId)?.storedContentHash === storedContentHash,
  );
  if (still.length < restorations.length) {
    const changed = restorations.length - still.length;
    return abortTransaction(
      moved(changed, `${changed} decisions changed after they were compared`),
    );
  }
  const refused = await corpusTombstoneReaderForTx(tx)(addresses);
  if (refused.size > 0 || !(await areStillUnheldTx(tx, unheld))) {
    return abortTransaction(
      moved(
        restorations.length,
        "The files of saved decisions were removed after they were read",
      ),
    );
  }
  const written = await restoreSettledDecisions({
    tx,
    sourceId,
    projectionLock,
    order,
    restorations,
    signal,
  });
  switch (written.type) {
    case "restored":
      return undefined;
    case "rows-moved": {
      const { length } = written.decisionIds;
      return abortTransaction(
        moved(length, `${length} decisions took a newer observation`),
      );
    }
    case "rows-differ": {
      const { length } = written.decisionIds;
      return abortTransaction(
        stateRefused(length, `${length} rows did not keep their saved state`),
      );
    }
    default:
      written satisfies never;
      return panic("Unhandled restoration outcome");
  }
};

/** SQLSTATE class 23: the row breaks a constraint or a guard of the tables. */
const INTEGRITY_VIOLATION_CLASS = "23";

const refusalOfFailedGate = (
  cause: unknown,
  decisions: number,
): BulkLoadRefusedError | null => {
  if (BulkLoadRefusedError.is(cause)) {
    return cause;
  }
  return getPgErrorCode(cause)?.startsWith(INTEGRITY_VIOLATION_CLASS) === true
    ? stateRefused(decisions, "The tables refuse a saved state of the chunk", [
        cause,
      ])
    : generationRefusalOf(cause);
};

export type RestoredChunk = {
  restored: DecisionId[];
  alreadyPrior: DecisionId[];
  left: RestoreLeft[];
  /** How long the chunk held the graph, or null when it only read. */
  gateHoldMs: number | null;
};

/**
 * What restoring a chunk would come to, as far as reading shows: whether the
 * files are there, not what they hold, nor whether the tables take the rows.
 */
export const surveyRestoreChunk = async (
  options: Pick<
    RestoreChunkOptions,
    "scopedDb" | "sourceId" | "saves" | "grant" | "signal"
  >,
): Promise<{
  restorable: number;
  alreadyPrior: number;
  left: RestoreLeft[];
}> => {
  const { scopedDb, sourceId, saves, grant } = options;
  const { restorable, alreadyPrior, left } = await scopedDb(
    async (tx) => await planRestoreTx(tx, { sourceId, saves, grant }),
  );
  const unserved = await findUnservedDecisions(
    options,
    restorable.map(({ save }) => ({ save, files: savedFilesOf(save) })),
  );
  return {
    restorable: restorable.length - unserved.size,
    alreadyPrior: alreadyPrior.length,
    left: [
      ...left,
      ...restorable.flatMap(
        ({ save: { decisionId, sourceDocumentId } }): RestoreLeft[] =>
          unserved.has(decisionId)
            ? [{ decisionId, sourceDocumentId, kind: "files-unreadable" }]
            : [],
      ),
    ],
  };
};

/**
 * Write the saved state of a chunk's decisions back, all in one exclusive
 * graph transaction or not at all, and mark the load restored with them. A
 * decision anyone wrote since its replacement is left alone and named, as is
 * one that was taken down.
 *
 * Outside any lock: the comparison, and every file the saved states name,
 * read whole. Their addresses are asked about before they are read and again
 * in the transaction (`corpus-address-holds`), so no row returns to an object
 * that is being removed.
 */
export const restoreBulkChunk = async (
  options: RestoreChunkOptions,
): Promise<Result<RestoredChunk, BulkLoadRefusedError>> => {
  const { scopedDb, sourceId, load, saves, grant, clock, signal } = options;
  const plan = await scopedDb(
    async (tx) => await planRestoreTx(tx, { sourceId, saves, grant }),
  );
  const { alreadyPrior } = plan;
  if (plan.restorable.length === 0) {
    return Result.ok({
      restored: [],
      alreadyPrior,
      left: plan.left,
      gateHoldMs: null,
    });
  }
  const restorable = plan.restorable.map((decision) => ({
    ...decision,
    files: savedFilesOf(decision.save),
  }));
  const unheld = await askForUnheldCorpusAddresses(scopedDb, [
    ...new Set(
      restorable.flatMap(({ files }) => addressesOf(files).map(objectKeyOf)),
    ),
  ]);
  if (unheld === null) {
    return Result.err(
      new BulkLoadRefusedError({
        refusal: { type: "stored-unread", decisions: restorable.length },
        message: "A file of the chunk's saved decisions is being removed",
      }),
    );
  }
  const anchors = await readStoredAnchors({
    scopedDb,
    decisionIds: restorable.flatMap(({ save, storedContentHash, files }) =>
      storedContentHash === files.contentHash ? [] : [save.decisionId],
    ),
    grant,
    signal,
  });
  if (anchors.isErr()) {
    return Result.err(anchors.error);
  }
  const ready = await readSavedFiles(options, restorable, anchors.value);
  if (ready.isErr()) {
    return Result.err(ready.error);
  }
  const { restorations } = ready.value;
  const left = [...plan.left, ...ready.value.left];
  if (restorations.length === 0) {
    return Result.ok({ restored: [], alreadyPrior, left, gateHoldMs: null });
  }
  const returning = new Set(restorations.map(({ decisionId }) => decisionId));
  const order = await allocateSourceObservationOrder({
    leaseToken: BULK_LOAD_OBSERVATION,
    scopedDb,
    sourceId,
  });
  let gateHeld = 0;
  const committed = await Result.tryPromise({
    try: async () =>
      await runExclusiveCitationGraphTransactionAfter(
        scopedDb,
        async (tx: Transaction) =>
          await lockCorpusAddressesTx(tx, unheld.addresses),
        async (tx) => {
          gateHeld = clock();
          await restoreInGateTx(tx, options, {
            planned: new Map(
              restorable.map((decision) => [
                decision.save.decisionId,
                decision,
              ]),
            ),
            restorations,
            addresses: restorable.flatMap(({ save, files }) =>
              returning.has(save.decisionId) ? addressesOf(files) : [],
            ),
            unheld,
            order,
          });
          await markBulkPartRestoredTx(tx, { sourceId, ...load });
        },
      ),
    catch: (cause: unknown) => cause,
  });
  if (committed.isErr()) {
    const cause = committed.error;
    const refusal = refusalOfFailedGate(cause, restorations.length);
    // No refusal: the database failed the chunk. The run decides.
    return refusal === null
      ? panic("A bulk restore chunk failed to run", cause)
      : Result.err(refusal);
  }
  return Result.ok({
    restored: [...returning],
    alreadyPrior,
    left,
    gateHoldMs: measuredMs(clock, gateHeld),
  });
};
