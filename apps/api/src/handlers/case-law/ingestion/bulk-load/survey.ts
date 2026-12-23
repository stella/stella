import { panic, Result } from "better-result";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import type { VerdictKind } from "@stll/db-load-gate/health";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type {
  CaseLawBulkLoadExceptionKind,
  CaseLawBulkLoadWrites,
} from "@/api/db/schema";
import type { BulkLoadLog } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  type ChunkGovernor,
  type ChunkGrant,
  measuredMs,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import type {
  AdmittedBulkPart,
  BulkPartObjects,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { readAdmittedBulkShard } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import type {
  BulkChunkRecord,
  BulkPrecheckExceptionKind,
} from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { precheckBulkChunkTx } from "@/api/handlers/case-law/ingestion/bulk-load/precheck";
import { BULK_RECORD_WRITES } from "@/api/handlers/case-law/ingestion/bulk-load/record-writes";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  type PlannedReplacement,
  precheckReplaceChunkTx,
  type ReplaceChunkRecord,
} from "@/api/handlers/case-law/ingestion/bulk-load/replace-precheck";
import {
  readStoredTextDigests,
  storedDocumentOf,
  textDigest,
} from "@/api/handlers/case-law/ingestion/bulk-load/stored-document";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { bulkPackMemberBytes } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { SETTLED_DECISION_CHUNK_MAX } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type { SafeId } from "@/api/lib/branded-types";
import { zstdDecompressToStringBounded } from "@/api/lib/compression";
import { LIMITS } from "@/api/lib/limits";

type SurveyCounts<Kind extends string> = Partial<Record<Kind, number>>;

/** What a part would load, read without writing anything. */
export type BulkPartSurvey = {
  shards: number;
  decisions: number;
  /** Quarantined records, by `<stage>/<reason>`. */
  quarantined: Record<string, number>;
} & (
  | {
      writes: "insert";
      /** Decisions no stored key holds off. */
      loadable: number;
      /** Decisions the pre-check leaves to the online path, by kind. */
      exceptions: SurveyCounts<BulkPrecheckExceptionKind>;
    }
  | {
      writes: "replace";
      /** Stored decisions whose text the record changes. */
      textChanged: number;
      /** Some of them, drawn over the whole part, for a reader to compare. */
      textChangedSample: SafeId<"caseLawDecision">[];
      /**
       * Stored decisions with the same text whose document structure,
       * columns, identifiers, judges or warnings the record changes.
       */
      structureOnly: number;
      /** Stored decisions an older parser read exactly as the record states. */
      parserVersionOnly: number;
      unchanged: number;
      /** Lines a replacement leaves alone: the sum of `exceptions`. */
      held: number;
      exceptions: SurveyCounts<CaseLawBulkLoadExceptionKind>;
    }
);

type SurveyOutcome =
  | { type: "surveyed"; survey: BulkPartSurvey }
  /** The database's load held the survey past the governor's longest hold. */
  | { type: "governor-stopped"; verdict: VerdictKind };

type SurveyedChunk = {
  grant: ChunkGrant;
  members: Uint8Array;
  records: readonly BulkChunkRecord[];
};

type SurveyContext = {
  read: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  adapterKey: string;
  jurisdiction: string;
  signal: AbortSignal | undefined;
};

const count = <K>(counts: Map<K, number>, key: K, by = 1) =>
  counts.set(key, (counts.get(key) ?? 0) + by);

const replaceRecordsOf = (
  records: readonly BulkChunkRecord[],
): Result<ReplaceChunkRecord[], BulkLoadRefusedError> => {
  const read: ReplaceChunkRecord[] = [];
  for (const { line, record } of records) {
    const writes = v.safeParse(BULK_RECORD_WRITES, record);
    if (!writes.success) {
      return Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "chunk-invalid" },
          message: `Line ${line} holds identifiers, warnings, judges or parse evidence the online write cannot store`,
        }),
      );
    }
    read.push({ line, record, writes: writes.output });
  }
  return Result.ok(read);
};

/** A record's text as its pack would store it. */
const recordText = async (
  members: Uint8Array,
  { payload }: BulkDecisionRecord,
): Promise<string> => {
  const member =
    payload.type === "corpus"
      ? payload.members.find(({ kind }) => kind === "text")
      : undefined;
  return await zstdDecompressToStringBounded(
    bulkPackMemberBytes(
      members,
      member ?? panic("A compared record has a text member"),
    ),
    LIMITS.corpusPayloadMaxDecompressedBytes,
  );
};

/**
 * Whether a replacement changes the decision's text, where what the row and
 * the record state already says: the same document has the same text, and two
 * sizes are two texts. Null when only the stored text can tell.
 */
const textChangeStated = (
  { documentDiffers, storedFulltextBytes }: PlannedReplacement,
  { payload }: BulkDecisionRecord,
): boolean | null => {
  if (!documentDiffers) {
    return false;
  }
  const { fulltextBytes } = payload;
  return storedFulltextBytes !== null &&
    fulltextBytes !== null &&
    storedFulltextBytes !== fulltextBytes
    ? true
    : null;
};

type ReplaceOutcome =
  "textChanged" | "structureOnly" | "parserVersionOnly" | "unchanged";

const TEXT_CHANGED_SAMPLE_MAX = 30;

type ReplaceTally = {
  outcomes: Map<ReplaceOutcome, number>;
  /** The lowest draws so far, lowest first. */
  textChangedSample: { draw: string; decisionId: SafeId<"caseLawDecision"> }[];
  exceptions: Map<CaseLawBulkLoadExceptionKind, number>;
};

/**
 * Count one compared document. The sample is drawn by the hash of the
 * decision's id, so it spreads over the part and a rerun names the same ones.
 */
const countDocument = (
  { outcomes, textChangedSample }: ReplaceTally,
  decisionId: SafeId<"caseLawDecision">,
  changed: boolean,
): void => {
  count(outcomes, changed ? "textChanged" : "structureOnly");
  if (!changed) {
    return;
  }
  textChangedSample.push({ draw: sha256Hex(decisionId), decisionId });
  textChangedSample.sort((left, right) =>
    compareCodeUnit(left.draw, right.draw),
  );
  textChangedSample.splice(TEXT_CHANGED_SAMPLE_MAX);
};

/**
 * Count what a replacement would do with one chunk. Reads a stored text only
 * where the sizes agree and the documents do not. A load reads each replaced
 * document's AST instead, so it can also hold a decision whose text reads
 * and whose AST does not, or one whose new files readers would refuse, which
 * only packing them tells.
 */
const surveyReplaceChunk = async (
  { read, signal, ...source }: SurveyContext,
  { grant, members, records }: SurveyedChunk,
  tally: ReplaceTally,
): Promise<Result<void, BulkLoadRefusedError>> => {
  const { outcomes, exceptions } = tally;
  const comparable = replaceRecordsOf(records);
  if (comparable.isErr()) {
    return Result.err(comparable.error);
  }
  const checked = await read(
    async (tx) =>
      await precheckReplaceChunkTx(tx, {
        ...source,
        records: comparable.value,
        lock: false,
        grant,
      }),
  );
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  count(outcomes, "unchanged", checked.value.unchanged.length);
  for (const { kind } of checked.value.exceptions) {
    count(exceptions, kind);
  }
  const byLine = new Map(records.map(({ line, record }) => [line, record]));
  const untold: { plan: PlannedReplacement; record: BulkDecisionRecord }[] = [];
  for (const plan of checked.value.replaceable) {
    const record =
      byLine.get(plan.line) ?? panic("A compared line is the chunk's");
    if (plan.change === "parser-version") {
      count(outcomes, "parserVersionOnly");
      continue;
    }
    const changed = textChangeStated(plan, record);
    if (changed === null) {
      untold.push({ plan, record });
    } else {
      countDocument(tally, plan.decisionId, changed);
    }
  }
  const texts = await readStoredTextDigests({
    scopedDb: read,
    decisionIds: untold.map(({ plan }) => plan.decisionId),
    grant,
    ...(signal === undefined ? {} : { signal }),
  });
  if (texts.isErr()) {
    return Result.err(texts.error);
  }
  for (const { plan, record } of untold) {
    signal?.throwIfAborted();
    const stored = storedDocumentOf(texts.value, plan.decisionId);
    if (stored.type === "unreadable") {
      count(exceptions, "stored-unreadable");
      continue;
    }
    // One text is decoded at a time, bounding memory.
    const changed =
      stored.value !== textDigest(await recordText(members, record));
    countDocument(tally, plan.decisionId, changed);
  }
  return Result.ok(undefined);
};

/**
 * Read every shard of an admitted part and pre-check its decisions chunk by
 * chunk, writing nothing: the numbers a load of the part would start from,
 * and every shard's files checked against its manifest. A publisher document
 * named twice anywhere in the part refuses it, as one named twice in a chunk
 * does: the load would insert the first and except the second as stored, or
 * replace one decision twice.
 *
 * Every chunk's reads are admitted by the shared load governor, as a load's
 * writes are. After each shard the decisions read so far are logged, so a
 * survey stopped before its end still tells how fast it read.
 */
export const surveyBulkLoadPart = async ({
  objects,
  outputPrefix,
  part,
  read,
  sourceId,
  jurisdiction,
  chunkSize,
  writes,
  chunks,
  pause,
  clock,
  signal,
  log,
}: {
  objects: BulkPartObjects;
  outputPrefix: string;
  part: AdmittedBulkPart;
  /**
   * Read-only transactions, one per chunk's pre-check: a survey reads a
   * part's shards between them, so it holds no snapshot across that work.
   */
  read: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  jurisdiction: string;
  chunkSize: number;
  /** What the surveyed load would do with the part's decisions. */
  writes: CaseLawBulkLoadWrites;
  chunks: ChunkGovernor;
  /** Waits out the gap the governor puts after a chunk. */
  pause: (milliseconds: number) => Promise<void>;
  clock: () => number;
  signal: AbortSignal | undefined;
  log: BulkLoadLog;
}): Promise<Result<SurveyOutcome, BulkLoadRefusedError>> => {
  if (
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < 1 ||
    chunkSize > SETTLED_DECISION_CHUNK_MAX
  ) {
    return panic(
      `A chunk size is 1 to ${SETTLED_DECISION_CHUNK_MAX} decisions, not ${chunkSize}`,
    );
  }
  const context = {
    read,
    sourceId,
    adapterKey: part.sourceKey,
    jurisdiction,
    signal,
  };
  let decisions = 0;
  let loadable = 0;
  const insertExceptions = new Map<BulkPrecheckExceptionKind, number>();
  const replace: ReplaceTally = {
    outcomes: new Map(),
    textChangedSample: [],
    exceptions: new Map(),
  };
  const quarantined = new Map<string, number>();
  const surveyInsertChunk = async ({
    grant,
    records,
  }: SurveyedChunk): Promise<Result<void, BulkLoadRefusedError>> => {
    const { read: transact, ...source } = context;
    const checked = await transact(
      async (tx) =>
        await precheckBulkChunkTx(tx, { ...source, records, grant }),
    );
    if (checked.isErr()) {
      return Result.err(checked.error);
    }
    loadable += checked.value.loadable.length;
    for (const { kind } of checked.value.exceptions) {
      count(insertExceptions, kind);
    }
    return Result.ok(undefined);
  };
  const seen = new Set<string>();
  const startedAt = clock();
  for (const shard of part.shards) {
    signal?.throwIfAborted();
    const loaded = await readAdmittedBulkShard({
      objects,
      outputPrefix,
      runId: part.claim.runId,
      shard,
    });
    if (loaded.isErr()) {
      return Result.err(loaded.error);
    }
    const { members } = loaded.value;
    for (const { stage, reason } of loaded.value.quarantined) {
      count(quarantined, `${stage}/${reason}`);
    }
    const records: BulkChunkRecord[] = loaded.value.decisions.map(
      (record, line) => ({ record, line }),
    );
    for (const { record } of records) {
      if (seen.has(record.sourceDocumentId)) {
        return Result.err(
          new BulkLoadRefusedError({
            message: `Part ${part.extract}/${part.part} names publisher document ${record.sourceDocumentId} twice (again in shard ${shard.shardId})`,
            refusal: { type: "chunk-invalid" },
          }),
        );
      }
      seen.add(record.sourceDocumentId);
    }
    let next = 0;
    while (next < records.length) {
      const admission = await chunks.admit();
      if (admission.type === "stopped") {
        return Result.ok({
          type: "governor-stopped",
          verdict: admission.verdict,
        });
      }
      const end = Math.min(
        records.length,
        next + Math.min(admission.size, chunkSize),
      );
      const surveyed = {
        grant: admission.grant,
        members,
        records: records.slice(next, end),
      };
      const readingAt = clock();
      const checked = await (writes === "insert"
        ? surveyInsertChunk(surveyed)
        : surveyReplaceChunk(context, surveyed, replace));
      if (checked.isErr()) {
        return Result.err(checked.error);
      }
      chunks.surveyed(measuredMs(clock, readingAt));
      next = end;
      await pause(admission.sleepMs);
    }
    decisions += records.length;
    log("case_law.bulk_load.survey_progress", {
      shardId: shard.shardId,
      decisions,
      partDecisions: part.decisions,
      elapsedMs: Math.max(0, clock() - startedAt),
    });
  }
  const surveyedPart = {
    shards: part.shards.length,
    decisions,
    quarantined: Object.fromEntries(quarantined),
  };
  switch (writes) {
    case "insert":
      return Result.ok({
        type: "surveyed",
        survey: {
          ...surveyedPart,
          writes,
          loadable,
          exceptions: Object.fromEntries(insertExceptions),
        },
      });
    case "replace": {
      const counted = (outcome: ReplaceOutcome) =>
        replace.outcomes.get(outcome) ?? 0;
      return Result.ok({
        type: "surveyed",
        survey: {
          ...surveyedPart,
          writes,
          textChanged: counted("textChanged"),
          textChangedSample: replace.textChangedSample.map(
            ({ decisionId }) => decisionId,
          ),
          structureOnly: counted("structureOnly"),
          parserVersionOnly: counted("parserVersionOnly"),
          unchanged: counted("unchanged"),
          held: [...replace.exceptions.values()].reduce(
            (total, held) => total + held,
            0,
          ),
          exceptions: Object.fromEntries(replace.exceptions),
        },
      });
    }
    default:
      writes satisfies never;
      return panic("Unhandled bulk load writes");
  }
};
