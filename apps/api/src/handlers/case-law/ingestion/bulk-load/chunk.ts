import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import { DECISION_JUDGE_ROLES } from "@stll/api-contract/case-law-judges";
import type { DecisionJudgeInput } from "@stll/case-law-ingestion-core/ingestion-types";
import { SHARED_TEXT_RULE_IDS } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionIdentifiers,
  caseLawDecisionSourceIdentities,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { CASE_LAW_DECISION_RETIRED_SLUGS_PKEY } from "@/api/handlers/case-law/decisions/retired-slugs";
import { generationRefusalOf } from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import {
  type BulkLoadDecisionException,
  type BulkLoadShardKey,
  type BulkLoadShardProgress,
  claimBulkLoadChunkTx,
  recordBulkLoadChunkTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  type BulkChunkRecord,
  type BulkPrecheck,
  precheckBulkChunkTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import {
  bulkRawPackMember,
  RAW_PACK_MEMBER_KIND,
} from "@/api/handlers/case-law/ingestion/bulk-load/raw-member";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { bulkPackMemberBytes } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { insertedIdentifierRows } from "@/api/handlers/case-law/ingestion/pipeline/decision-row";
import { parseProofOf } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import {
  type SettledDecisionRow,
  writeSettledDecisions,
  type WriteSettledDecisionsResult,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import {
  allocateSourceObservationOrder,
  BULK_LOAD_OBSERVATION,
} from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { replaceDecisionJudges } from "@/api/handlers/case-law/judges/decision-judges";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { zstdDecompressToStringBounded } from "@/api/lib/compression";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { storedCorpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { refuseWholeCorpusGenerationUpsertsTx } from "@/api/lib/legal-search/corpus-index-projected-generations";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  type FramedCorpusStageEntry,
  type LandedStage,
  stageFramedCorpusPayloads,
} from "@/api/lib/legal-search/corpus-pack-batch";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import {
  type CorpusPayloadColumns,
  parsePersistedCorpusAst,
  parsePersistedCorpusSections,
} from "@/api/lib/legal-search/corpus-storage";
import { LIMITS } from "@/api/lib/limits";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

/** Identifier rows inserted per statement: 5 columns, far under the parameter bound. */
const IDENTIFIER_INSERT_BATCH = 2000;

/** A judge as a decision record names one: the online observation's shape. */
const DECISION_JUDGE = v.union([
  v.strictObject({
    role: v.picklist(DECISION_JUDGE_ROLES),
    nameAsPrinted: v.string(),
  }),
  v.strictObject({
    role: v.picklist(DECISION_JUDGE_ROLES),
    czechDeclinedName: v.string(),
  }),
]) satisfies v.GenericSchema<unknown, DecisionJudgeInput>;

/**
 * The fields the contract carries loosely, read as the columns and owners
 * the loader hands them to take them.
 */
const RECORD_WRITES = v.looseObject({
  identifierRows: v.array(
    v.strictObject({
      type: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
      value: v.string(),
      normalizedValue: v.string(),
    }),
  ),
  extractionWarnings: v.optional(extractionWarningsSchema),
  judges: v.optional(v.array(DECISION_JUDGE), []),
  parseProof: v.looseObject({
    sharedTextRuleEvidence: v.optional(
      v.nullable(
        v.record(
          v.picklist(SHARED_TEXT_RULE_IDS),
          v.picklist(["present", "absent", "unknown"]),
        ),
      ),
    ),
  }),
});

/** One decision of a chunk, ready for its pack and its row. */
type PreparedBulkDecision = {
  line: number;
  record: BulkDecisionRecord;
  /** The row's id, which its upload reservation is taken under. */
  decisionId: SafeId<"caseLawDecision">;
  /** Its payload decoded, as the settled writer takes it beside the pack. */
  payload: CorpusPayloadColumns;
  writes: v.InferOutput<typeof RECORD_WRITES>;
  /** Its pack's members: text, sections, ast and its raw envelope. */
  framed: FramedCorpusStageEntry;
};

/** Only `prepareBulkChunk` makes a chunk loadable. */
const preparedBulkChunkBrand = Symbol("stella.preparedBulkChunk");

/**
 * Lines `fromRecord` to `toRecord` (exclusive) of one shard, ready to load:
 * every decision with its raw envelope among its pack's members. Only
 * `prepareBulkChunk` builds one, so no chunk loads without its raw envelopes.
 */
export type PreparedBulkChunk = {
  readonly [preparedBulkChunkBrand]: true;
  fromRecord: number;
  toRecord: number;
  decisions: readonly PreparedBulkDecision[];
};

const refused = (refusal: BulkLoadRefusedError["refusal"], message: string) =>
  new BulkLoadRefusedError({ message, refusal });

const decodedPayload = async (
  members: Uint8Array,
  payload: Extract<BulkDecisionRecord["payload"], { type: "corpus" }>,
  decisionId: SafeId<"caseLawDecision">,
): Promise<{
  frames: Uint8Array[];
  textBytes: number;
  contentHash: string;
  payload: CorpusPayloadColumns;
}> => {
  // Each range is checked against its digest before it is decoded.
  const frames = payload.members.map((member) =>
    bulkPackMemberBytes(members, member),
  );
  const [text, sections, ast] = await Promise.all(
    frames.map(
      async (frame) =>
        await zstdDecompressToStringBounded(
          frame,
          LIMITS.corpusPayloadMaxDecompressedBytes,
        ),
    ),
  );
  if (text === undefined || sections === undefined || ast === undefined) {
    return panic("A corpus payload carries the text, sections and ast members");
  }
  return {
    frames,
    textBytes: Buffer.byteLength(text, "utf-8"),
    // Over the stored strings, before any parse could reshape them.
    contentHash: storedCorpusContentHash({ text, sections, ast }),
    payload: {
      fulltext: payload.fulltextBytes === null ? null : text,
      sections: parsePersistedCorpusSections(JSON.parse(sections)),
      documentAst: parsePersistedCorpusAst(JSON.parse(ast), decisionId),
    },
  };
};

export type BulkChunkInput = {
  /** The shard's member file, as `readAdmittedBulkShard` read it. */
  members: Uint8Array;
  /** Exactly the lines `fromRecord` to `toRecord`, in line order. */
  records: readonly BulkChunkRecord[];
  fromRecord: number;
  toRecord: number;
  jurisdiction: string;
};

/**
 * Ready lines `fromRecord` to `toRecord` of one admitted shard for loading,
 * the only way a chunk becomes loadable: each decision takes a new id, its
 * payload is decoded from the members the transform framed (each range
 * checked against its digest first) and must hash to the content hash its
 * record states, the fields the contract carries loosely must read as what
 * the online write stores, and its raw envelope joins its pack's members
 * (`bulkRawPackMember`). Refused whole for a decision with no document,
 * whose raw envelope has no pack to ride in: a raw envelope is never stored
 * one object per decision.
 */
export const prepareBulkChunk = async ({
  members,
  records,
  fromRecord,
  toRecord,
  jurisdiction,
}: BulkChunkInput): Promise<
  Result<PreparedBulkChunk, BulkLoadRefusedError>
> => {
  if (
    records.length !== toRecord - fromRecord ||
    records.some(({ line }, index) => line !== fromRecord + index)
  ) {
    return panic(
      `A chunk of lines ${fromRecord}..${toRecord} holds other lines`,
    );
  }
  const decisions: PreparedBulkDecision[] = [];
  for (const { line, record } of records) {
    const decisionId = createSafeId<"caseLawDecision">();
    const writes = v.safeParse(RECORD_WRITES, record);
    if (!writes.success) {
      return Result.err(
        refused(
          { type: "chunk-invalid" },
          `Line ${line} holds identifiers, warnings, judges or parse evidence the online write cannot store`,
        ),
      );
    }
    const { payload } = record;
    if (payload.type === "inline") {
      return Result.err(
        refused(
          { type: "raw-unpackable", reason: "no-document" },
          `Line ${line} has no document, so its raw envelope has no pack to ride in`,
        ),
      );
    }
    // One record's members and raw envelope decode at a time, bounding memory.
    const decoded = await decodedPayload(members, payload, decisionId);
    if (decoded.contentHash !== payload.contentHash) {
      return Result.err(
        refused(
          { type: "chunk-invalid" },
          `Line ${line}'s members do not hash to the content hash its record states`,
        ),
      );
    }
    if (decoded.textBytes !== (payload.fulltextBytes ?? 0)) {
      return Result.err(
        refused(
          { type: "chunk-invalid" },
          `Line ${line}'s text frame does not match its declared byte count`,
        ),
      );
    }
    decisions.push({
      line,
      record,
      decisionId,
      payload: decoded.payload,
      writes: writes.output,
      framed: {
        decisionId,
        jurisdiction,
        contentHash: payload.contentHash,
        fulltextBytes: payload.fulltextBytes,
        members: [
          ...payload.members.map((member, index) => ({
            kind: member.kind,
            contentHash: payload.contentHash,
            bytes: decoded.frames[index] ?? panic("A member has its frame"),
            sha256: member.sha256,
          })),
          await bulkRawPackMember(members, record.raw),
        ],
      },
    });
  }
  return Result.ok({
    [preparedBulkChunkBrand]: true,
    fromRecord,
    toRecord,
    decisions,
  });
};

/**
 * Reserve each inserted decision's publisher document for it, as the online
 * identity resolution reserves a new decision's, in one statement, and check
 * that every reservation is the chunk's. One an online write took since the
 * chunk's pre-check names another decision: the chunk's transaction aborts
 * whole (`identity-raced`) and its next attempt finds the document reserved.
 */
const reserveSourceIdentitiesTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  decisions: readonly PreparedBulkDecision[],
): Promise<void> => {
  const owners = new Map(
    decisions.map(({ record, decisionId }) => [
      record.sourceDocumentId,
      decisionId,
    ]),
  );
  // audit: skip — background publisher-identity ownership; public data
  await tx
    .insert(caseLawDecisionSourceIdentities)
    .values(
      [...owners].map(([sourceDocumentId, decisionId]) => ({
        sourceId,
        sourceDocumentId,
        decisionId,
      })),
    )
    .onConflictDoNothing();
  const held = await tx
    .select({
      sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
      decisionId: caseLawDecisionSourceIdentities.decisionId,
    })
    .from(caseLawDecisionSourceIdentities)
    .where(
      and(
        eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
        inArray(caseLawDecisionSourceIdentities.sourceDocumentId, [
          ...owners.keys(),
        ]),
      ),
    );
  const holders = new Map(
    held.map(({ sourceDocumentId, decisionId }) => [
      sourceDocumentId,
      decisionId,
    ]),
  );
  const raced = [...owners]
    .filter(([document, decisionId]) => holders.get(document) !== decisionId)
    .map(([document]) => document);
  if (raced.length > 0) {
    abortTransaction(
      refused(
        { type: "identity-raced", sourceDocumentIds: raced },
        `Another write reserved ${raced.length} publisher documents this chunk was writing`,
      ),
    );
  }
};

/**
 * What belongs to the inserted decisions besides their rows, as the online
 * insert writes it for a new decision: the publisher document's reservation,
 * the identifiers (set-based) and the judges. Citations: the loader admits
 * only jurisdictions whose citations are annotations, which a new row
 * stores none of; reviews: the transform admits no decision that has any.
 */
const writeDependentsTx = async (
  tx: DecisionResolutionWriteTransaction<
    ExclusiveCitationGraphTransaction<Transaction>
  >,
  sourceId: SafeId<"caseLawSource">,
  decisions: readonly PreparedBulkDecision[],
): Promise<void> => {
  // audit: skip — bulk load of public case-law decisions, no user action
  if (decisions.length === 0) {
    return;
  }
  await reserveSourceIdentitiesTx(tx, sourceId, decisions);
  const identifiers = decisions.flatMap(({ decisionId, writes }) =>
    insertedIdentifierRows(decisionId, writes.identifierRows),
  );
  for (const batch of chunkItems(identifiers, IDENTIFIER_INSERT_BATCH)) {
    await tx.insert(caseLawDecisionIdentifiers).values(batch);
  }
  for (const {
    decisionId,
    writes: { judges },
  } of decisions) {
    if (judges.length > 0) {
      // db-await-in-loop: the judge owner keys each decision's judges against its court's roster.
      await replaceDecisionJudges(tx, { decisionId, judges });
    }
  }
};

/** What a committed chunk wrote, and how long it held the graph. */
export type LoadedBulkChunk = {
  progress: BulkLoadShardProgress;
  inserted: number;
  /** In line order: the pre-check's and the writer's. */
  exceptions: BulkLoadDecisionException[];
  timings: {
    stageMs: number;
    gateWaitMs: number;
    gateHoldMs: number;
    phases: {
      observationOrderMs: number;
      claimMs: number;
      projectionLockMs: number;
      generationRefusalMs: number;
      precheckMs: number;
      writeMs: number;
      /** Included in writeMs. */
      dependentsMs: number;
      recordMs: number;
      commitMs: number;
    };
  };
};

const rowOf = (
  decision: PreparedBulkDecision,
  landed: LandedStage,
  observation: {
    sourceId: SafeId<"caseLawSource">;
    order: bigint;
    observedAt: Date;
  },
): SettledDecisionRow => {
  const { record, decisionId, payload, writes } = decision;
  // Derived by the writer from the reference, never taken from the record.
  const { citationKey: _key, docketFamilyKey: _family, ...row } = record.row;
  const sourceRawS3Key = formatCorpusLocation(
    landed.locations[RAW_PACK_MEMBER_KIND] ??
      // A prepared chunk stages every decision's raw envelope with its pack.
      panic(`Decision ${decisionId} was staged without its raw envelope`),
  );
  return {
    row: {
      ...row,
      id: decisionId,
      sourceId: observation.sourceId,
      sourceRaw: null,
      sourceRawS3Key,
      sourceObservedAt: observation.observedAt,
      sourceObservationOrder: observation.order,
      reviewExtractionVersion: null,
      ...(writes.extractionWarnings === undefined
        ? {}
        : { extractionWarnings: writes.extractionWarnings }),
    },
    payload,
    corpus: { type: "staged", staged: landed.write },
    proof: parseProofOf({
      sourceHash: record.row.sourceHash,
      sourceHashVersion: record.row.sourceHashVersion,
      sourceRawS3Key,
      sharedTextRuleEvidence: writes.parseProof.sharedTextRuleEvidence,
    }),
  };
};

/**
 * The settled writer's declines as the chunk's exceptions. A reservation
 * cleanup took is no fact about the record: it refuses the chunk whole
 * (`payloads-unstaged`), and the next attempt stages the payload again.
 */
const declinedExceptions = (
  byId: ReadonlyMap<SafeId<"caseLawDecision">, PreparedBulkDecision>,
  declined: WriteSettledDecisionsResult["declined"],
): Result<BulkLoadDecisionException[], BulkLoadRefusedError> => {
  const lapsed = declined.filter(
    ({ reason }) => reason === "reservation-lapsed",
  ).length;
  if (lapsed > 0) {
    return Result.err(
      refused(
        { type: "payloads-unstaged", decisions: lapsed },
        `${lapsed} of the chunk's upload reservations lapsed before its write`,
      ),
    );
  }
  return Result.ok(
    declined.map(({ decisionId, reason }) => {
      const decision =
        byId.get(decisionId) ?? panic("A declined row is the chunk's");
      return {
        line: decision.line,
        sourceDocumentId: decision.record.sourceDocumentId,
        kind:
          reason === "reservation-lapsed"
            ? panic("A lapsed reservation refuses its chunk")
            : reason,
      };
    }),
  );
};

/** Where a run's events go: their fields never hold a record's text. */
export type BulkLoadLog = (
  event: string,
  fields: Record<string, unknown>,
) => void;

/**
 * Name each bound a set-aside record's text exceeds. Called before the chunk
 * commits, so the ledger never holds such a record the log does not explain;
 * a chunk tried again names it again, under the same line.
 */
const logOverlongRecords = (
  log: BulkLoadLog,
  shardId: string,
  exceptions: BulkPrecheck["exceptions"],
): void => {
  for (const exception of exceptions) {
    if (exception.kind !== "field-overlong") {
      continue;
    }
    for (const overflow of exception.overflows) {
      log("case_law.bulk_load.record_overlong", {
        shardId,
        line: exception.line,
        ...overflow,
      });
    }
  }
};

type LoadBulkChunkOptions = {
  scopedDb: ScopedDb;
  putPacks: typeof putCorpusPacks;
  key: BulkLoadShardKey;
  adapterKey: string;
  jurisdiction: string;
  chunk: PreparedBulkChunk;
  mode: CorpusStorageMode;
  log: BulkLoadLog;
  signal?: AbortSignal;
  clock?: () => number;
};

/**
 * The refusal a chunk transaction aborted with. A slug another decision gave
 * up after the writer read the retired slugs is `slug-raced`: the trigger
 * refused the row, and the next attempt skips the slug or declines the row.
 * Anything else means the database or a store failed the chunk, and the load
 * stops loudly.
 */
const chunkRefusalOf = (cause: unknown) => {
  if (BulkLoadRefusedError.is(cause)) {
    return cause;
  }
  const refusal = generationRefusalOf(cause);
  if (refusal !== null) {
    return refusal;
  }
  if (
    isPgConstraintError(
      cause,
      PG_ERROR.UNIQUE_VIOLATION,
      CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
    )
  ) {
    return refused(
      { type: "slug-raced" },
      "A decision gave up a slug this chunk was taking",
    );
  }
  return panic("A bulk load chunk failed to run", cause);
};

/**
 * Load one prepared chunk of a shard the ledger opened.
 *
 * Outside the graph: the read-only pre-check, so only decisions nothing
 * holds are staged; the stage, which packs, reserves and transfers their
 * members through the pack owner; and the chunk's observation order. A
 * payload that did not land refuses the chunk (`payloads-unstaged`): its
 * reservations lapse to cleanup and the next attempt stages again.
 *
 * Then one exclusive graph transaction, in the gate's lock order: the
 * ledger claim (`ledger-moved` when another load moved the shard), the
 * source's projection lock, the whole-generation check, the pre-check again
 * (what it now holds off is an exception), the settled insert with its
 * dependents, and the ledger move with every exception. Any refusal aborts
 * the transaction whole: nothing of the chunk commits but all of it. A
 * reservation cleanup took before the write is `payloads-unstaged` too.
 *
 * A refused chunk's reservations stay active until their lease ends, under
 * the decision ids its preparation drew: the next attempt prepares the
 * chunk again from its shard, never reloads the same prepared chunk.
 */
export const loadBulkChunk = async ({
  scopedDb,
  putPacks,
  key,
  adapterKey,
  jurisdiction,
  chunk,
  mode,
  log,
  signal,
  clock = () => performance.now(),
}: LoadBulkChunkOptions): Promise<
  Result<LoadedBulkChunk, BulkLoadRefusedError>
> => {
  if (citationModeOf(jurisdiction) !== CITATION_MODE.ANNOTATION_ONLY) {
    return panic(
      `A bulk load writes no citation graph rows, which ${jurisdiction} decisions need`,
    );
  }
  const { sourceId } = key;
  const records = chunk.decisions.map(({ line, record }) => ({ line, record }));
  const outside = await scopedDb(
    async (tx) =>
      await precheckBulkChunkTx(tx, {
        sourceId,
        adapterKey,
        jurisdiction,
        records,
      }),
  );
  if (outside.isErr()) {
    return Result.err(outside.error);
  }
  const loadable = new Set(outside.value.loadable.map(({ line }) => line));
  const entries = chunk.decisions.flatMap(({ line, framed }) =>
    loadable.has(line) ? [framed] : [],
  );
  const stageStarted = clock();
  const { staged, packFailures } = await stageFramedCorpusPayloads({
    scopedDb,
    putPacks,
    entries,
    ...(signal === undefined ? {} : { signal }),
  });
  const stageMs = clock() - stageStarted;
  if (staged.size !== entries.length) {
    return Result.err(
      new BulkLoadRefusedError({
        refusal: {
          type: "payloads-unstaged",
          decisions: entries.length - staged.size,
        },
        message: `${entries.length - staged.size} of the chunk's ${entries.length} payloads did not land in a pack`,
        packFailures,
      }),
    );
  }
  const observationStarted = clock();
  const order = await allocateSourceObservationOrder({
    leaseToken: BULK_LOAD_OBSERVATION,
    scopedDb,
    sourceId,
  });
  const observationOrderMs = clock() - observationStarted;
  const observation = { sourceId, order, observedAt: new Date() };
  const byLine = new Map(
    chunk.decisions.map((decision) => [decision.line, decision]),
  );
  const gateAsked = clock();
  const committed = await Result.tryPromise({
    try: async () =>
      await runExclusiveCitationGraphTransaction(
        scopedDb,
        async (tx: ExclusiveCitationGraphTransaction<Transaction>) => {
          const gateHeld = clock();
          await claimBulkLoadChunkTx(tx, { key, fromRecord: chunk.fromRecord });
          const claimed = clock();
          const projectionLock = await lockActiveCorpusProjectionSourceByIdTx(
            tx,
            { family: "case_law", sourceId },
          );
          const projectionLocked = clock();
          await refuseWholeCorpusGenerationUpsertsTx(
            tx,
            "case_law",
            jurisdiction,
          );
          const generationChecked = clock();
          const inside = await precheckBulkChunkTx(tx, {
            sourceId,
            adapterKey,
            jurisdiction,
            records,
          });
          const prechecked = clock();
          if (inside.isErr()) {
            return abortTransaction(inside.error);
          }
          logOverlongRecords(log, key.shardId, inside.value.exceptions);
          const writing = inside.value.loadable.map(({ line }) => {
            const decision =
              byLine.get(line) ?? panic("A loadable line is the chunk's");
            const landed = staged.get(decision.decisionId);
            if (landed === undefined) {
              // Held off outside the gate, free inside it: staged next attempt.
              return abortTransaction(
                refused(
                  { type: "payloads-unstaged", decisions: 1 },
                  `Line ${line} became loadable after its chunk was staged`,
                ),
              );
            }
            return rowOf(decision, landed, observation);
          });
          const byId = new Map(
            chunk.decisions.map((decision) => [decision.decisionId, decision]),
          );
          let dependentsMs = 0;
          const writeStarted = clock();
          const written = await writeSettledDecisions({
            tx,
            sourceId,
            projectionLock,
            rows: writing,
            mode,
            dependents: async (dependentsTx, inserted) => {
              const dependentsStarted = clock();
              await writeDependentsTx(
                dependentsTx,
                sourceId,
                inserted.map(
                  (id) =>
                    byId.get(id) ?? panic("An inserted row is the chunk's"),
                ),
              );
              dependentsMs += clock() - dependentsStarted;
            },
            ...(signal === undefined ? {} : { signal }),
          });
          const writeMs = clock() - writeStarted;
          const declined = declinedExceptions(byId, written.declined);
          if (declined.isErr()) {
            return abortTransaction(declined.error);
          }
          const exceptions = [
            ...inside.value.exceptions,
            ...declined.value,
          ].toSorted((left, right) => left.line - right.line);
          const recordStarted = clock();
          const progress = await recordBulkLoadChunkTx(tx, {
            key,
            fromRecord: chunk.fromRecord,
            toRecord: chunk.toRecord,
            inserted: written.inserted.length,
            exceptions,
          });
          const recorded = clock();
          return {
            progress,
            inserted: written.inserted.length,
            exceptions,
            gateHeld,
            phases: {
              observationOrderMs,
              claimMs: claimed - gateHeld,
              projectionLockMs: projectionLocked - claimed,
              generationRefusalMs: generationChecked - projectionLocked,
              precheckMs: prechecked - generationChecked,
              writeMs,
              dependentsMs,
              recordMs: recorded - recordStarted,
            },
            commitStarted: recorded,
          };
        },
      ),
    catch: (cause: unknown) => cause,
  });
  if (committed.isErr()) {
    return Result.err(chunkRefusalOf(committed.error));
  }
  const committedAt = clock();
  const { gateHeld, phases, commitStarted, ...loaded } = committed.value;
  return Result.ok({
    ...loaded,
    timings: {
      stageMs,
      gateWaitMs: gateHeld - gateAsked,
      gateHoldMs: committedAt - gateHeld,
      phases: { ...phases, commitMs: committedAt - commitStarted },
    },
  });
};
