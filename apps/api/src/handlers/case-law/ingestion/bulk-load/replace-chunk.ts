import { panic, Result } from "better-result";

import type { ReplacedBlockAnchor } from "@stll/legal-ast/anchor-redirects";
import {
  CitationDocument,
  isDocumentAstInAnyBlockOrder,
} from "@stll/legal-ast/document-ast";
import { Temporal } from "@stll/time";

import {
  type LoadBulkChunkOptions,
  logOverlongRecords,
  type PreparedBulkDecision,
  settledRowOf,
  stagedRawAddress,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  commitBulkChunk,
  type LoadedBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-gate";
import {
  PRIOR_SAVE_SEND_WITHIN_MS,
  type PriorDecision,
} from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  type PlannedReplacement,
  precheckReplaceChunkTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/replace-precheck";
import {
  readStoredAnchors,
  storedDocumentOf,
  type StoredDocuments,
} from "@/api/handlers/case-law/ingestion/bulk-load/stored-document";
import { readDecisionStatesTx } from "@/api/handlers/case-law/ingestion/pipeline/prior-decision-state";
import {
  type ReplacementJudges,
  replaceSettledDecisions,
  type SettledDecisionReplacement,
} from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-replacer";
import {
  allocateSourceObservationOrder,
  BULK_LOAD_OBSERVATION,
} from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";
import {
  type DecisionAnchorMove,
  planDecisionAnchorMove,
} from "@/api/lib/case-law/decision-anchor-redirects";
import { recordCaseLawSavedStatesTx } from "@/api/lib/case-law/dropped-copies";
import { shareUnredactedCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { errorTag } from "@/api/lib/errors/error-tag";
import {
  enqueueCaseLawCorpusUploadIntentCleanups,
  releaseCaseLawCorpusUploadIntentsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  type LandedStage,
  stageFramedCorpusPayloads,
} from "@/api/lib/legal-search/corpus-pack-batch";

type DecisionId = SafeId<"caseLawDecision">;

const storedMoved = (decisions: number) =>
  new BulkLoadRefusedError({
    refusal: { type: "stored-moved", decisions },
    message: `${decisions} stored decisions changed after the chunk compared them`,
  });

/** The chunk's records as the comparison reads them. */
const comparedRecords = ({
  key,
  adapterKey,
  jurisdiction,
  chunk,
}: LoadBulkChunkOptions) => ({
  sourceId: key.sourceId,
  adapterKey,
  jurisdiction,
  records: chunk.decisions.map(({ line, record, writes }) => ({
    line,
    record,
    writes,
  })),
});

/** The chunk's decision each line of its shard holds. */
const decisionsByLine = ({ chunk }: LoadBulkChunkOptions) => {
  const decisions = new Map(
    chunk.decisions.map((decision) => [decision.line, decision]),
  );
  return (line: number): PreparedBulkDecision =>
    decisions.get(line) ?? panic(`Line ${line} is not the chunk's`);
};

/** What a chunk means to replace, decided before it stages anything. */
type ReplacementPlan = {
  planned: ReadonlyMap<DecisionId, PlannedReplacement>;
  /**
   * Where the anchors of each stored document a new one replaces go, null
   * where either holds none. A decision whose stored document cannot be read
   * is left alone: the links into its blocks could not be carried over.
   */
  anchorMoves: StoredDocuments<DecisionAnchorMove | null>;
};

const isUnreadable = (
  { anchorMoves }: ReplacementPlan,
  decisionId: DecisionId,
): boolean => anchorMoves.get(decisionId)?.type === "unreadable";

/** What staging the planned replacements came to. */
type ReplacementStage = {
  staged: ReadonlyMap<DecisionId, LandedStage>;
  /** Decisions whose new files would lie at addresses readers refuse. */
  refused: ReadonlySet<DecisionId>;
};

/** Keeps what one chunk is about to write over. */
type SavePriorDecisions = {
  /** Where the save of a replacement under this order lies. */
  keyOf: (observation: { order: bigint }) => string;
  /**
   * Throws where the save could not be stored, and sends nothing from
   * `sendBeforeMs` on.
   */
  put: (
    saveKey: string,
    decisions: readonly PriorDecision[],
    options: { sendBeforeMs: number },
  ) => Promise<void>;
};

export type ReplaceBulkChunkOptions = LoadBulkChunkOptions & {
  savePrior: SavePriorDecisions;
};

/** The state of each decision the chunk writes over, as it was saved. */
type SavedStates = ReadonlyMap<DecisionId, string>;

/** Why a decision the comparison would replace is left alone, or null. */
const leftAloneKindOf = (
  plan: ReplacementPlan,
  { refused }: ReplacementStage,
  decisionId: DecisionId,
) => {
  if (isUnreadable(plan, decisionId)) {
    return "stored-unreadable" as const;
  }
  return refused.has(decisionId) ? ("upload-refused" as const) : null;
};

/** Planned here, outside the graph: it reads both documents whole. */
const anchorMoveOf = (
  decisionId: DecisionId,
  replaced: readonly ReplacedBlockAnchor[] | null,
  { payload: { documentAst } }: PreparedBulkDecision,
): DecisionAnchorMove | null =>
  replaced !== null && isDocumentAstInAnyBlockOrder(documentAst)
    ? planDecisionAnchorMove({
        decisionId,
        replaced,
        current: new CitationDocument(documentAst),
      })
    : null;

const planReplacement = async (
  options: LoadBulkChunkOptions,
): Promise<Result<ReplacementPlan, BulkLoadRefusedError>> => {
  const { scopedDb, signal } = options;
  const compared = await scopedDb(
    async (tx) =>
      await precheckReplaceChunkTx(tx, {
        ...comparedRecords(options),
        lock: false,
        grant: options.grant,
      }),
  );
  if (compared.isErr()) {
    return Result.err(compared.error);
  }
  const { replaceable } = compared.value;
  const anchors = await readStoredAnchors({
    scopedDb,
    decisionIds: replaceable.flatMap(({ decisionId, documentDiffers }) =>
      documentDiffers ? [decisionId] : [],
    ),
    grant: options.grant,
    ...(signal === undefined ? {} : { signal }),
  });
  if (anchors.isErr()) {
    return Result.err(anchors.error);
  }
  const decisionAt = decisionsByLine(options);
  const planned = new Map(replaceable.map((plan) => [plan.decisionId, plan]));
  const anchorMoves = new Map<
    DecisionId,
    { type: "read"; value: DecisionAnchorMove | null } | { type: "unreadable" }
  >();
  for (const [decisionId, read] of anchors.value) {
    if (read.type === "unreadable") {
      anchorMoves.set(decisionId, read);
      continue;
    }
    const { line } =
      planned.get(decisionId) ??
      panic("Only a planned replacement's document is read");
    anchorMoves.set(decisionId, {
      type: "read",
      value: anchorMoveOf(decisionId, read.value, decisionAt(line)),
    });
  }
  return Result.ok({ planned, anchorMoves });
};

/**
 * Where a replacement's files live: the stage's, or the row's own, which a
 * decision that was not staged still points at under its lock.
 */
const filesOf = (
  { reusableFiles }: PlannedReplacement,
  landed: LandedStage | undefined,
): Pick<SettledDecisionReplacement, "corpus"> & { sourceRawS3Key: string } => {
  if (landed !== undefined) {
    return {
      corpus: { type: "staged", staged: landed.write },
      sourceRawS3Key: stagedRawAddress(landed),
    };
  }
  const { written, fulltextBytes, sourceRawS3Key } =
    reusableFiles ?? panic("A replaced decision was staged or keeps its files");
  return { corpus: { type: "stored", written, fulltextBytes }, sourceRawS3Key };
};

/** Where the stored anchors go, or null when the new document is the stored one. */
const plannedAnchorMove = (
  { decisionId, documentDiffers }: PlannedReplacement,
  anchorMoves: ReplacementPlan["anchorMoves"],
) => {
  if (!documentDiffers) {
    return null;
  }
  const read = storedDocumentOf(anchorMoves, decisionId);
  return read.type === "read"
    ? read.value
    : panic("A decision whose document cannot be read is not replaced");
};

const replacementJudgesOf = (
  { judgesDiffer, courtDiffers }: PlannedReplacement,
  { judges }: PreparedBulkDecision["writes"],
): ReplacementJudges => {
  if (judges === undefined) {
    return { type: courtDiffers ? "court-changed" : "kept" };
  }
  // Named again under another court, the same judges are other roster entries.
  return judgesDiffer || courtDiffers
    ? { type: "stated", judges }
    : { type: "kept" };
};

const replacementOf = ({
  planned,
  decision,
  landed,
  anchorMoves,
  observation,
}: {
  planned: PlannedReplacement;
  decision: PreparedBulkDecision;
  landed: LandedStage | undefined;
  anchorMoves: ReplacementPlan["anchorMoves"];
  observation: Parameters<typeof settledRowOf>[2];
}): SettledDecisionReplacement => {
  const { writes } = decision;
  const { extractionWarnings = [] } = writes;
  const { corpus, sourceRawS3Key } = filesOf(planned, landed);
  const { row, payload, proof } = settledRowOf(
    { ...decision, decisionId: planned.decisionId },
    sourceRawS3Key,
    observation,
  );
  return {
    row: {
      ...row,
      parserVersion: decision.record.row.parserVersion,
      sourceHashVersion: decision.record.row.sourceHashVersion,
      sourceObservationOrder: observation.order,
      extractionWarnings,
    },
    payload,
    corpus,
    proof: proof ?? panic("A bulk record states what it was parsed from"),
    storedContentHash: planned.storedContentHash,
    contentChanged: planned.change === "content",
    anchorMove: plannedAnchorMove(planned, anchorMoves),
    identifiers: planned.identifiersDiffer ? writes.identifierRows : null,
    judges: replacementJudgesOf(planned, writes),
  };
};

/**
 * Save the state of every decision the chunk is about to write over, before
 * it asks for the gate. A chunk that could not save it writes nothing.
 *
 * The transaction that reads the states records which save will hold them,
 * and commits before the upload: an erasure either comes first and its
 * decision is not saved, or finds the save on record.
 */
const savePriorStates = async (
  options: ReplaceBulkChunkOptions,
  {
    plan,
    stage,
    order,
  }: { plan: ReplacementPlan; stage: ReplacementStage; order: bigint },
): Promise<Result<SavedStates, BulkLoadRefusedError>> => {
  const { scopedDb, savePrior, signal } = options;
  const writing = [...plan.planned.values()].filter(
    ({ decisionId }) => leftAloneKindOf(plan, stage, decisionId) === null,
  );
  if (writing.length === 0) {
    return Result.ok(new Map());
  }
  const decisionIds = writing.map(({ decisionId }) => decisionId);
  const saveKey = savePrior.keyOf({ order });
  // Read before the record is written, so the record is never older.
  const sendBeforeMs =
    Temporal.Now.instant().epochMilliseconds + PRIOR_SAVE_SEND_WITHIN_MS;
  const read = await scopedDb(async (tx) => {
    const live = await shareUnredactedCaseLawDecisionRows({ tx, decisionIds });
    if (live.size !== writing.length) {
      return { type: "moved" as const, decisions: writing.length - live.size };
    }
    await recordCaseLawSavedStatesTx(tx, { decisionIds, saveKey });
    return {
      type: "read" as const,
      states: await readDecisionStatesTx(tx, decisionIds),
    };
  });
  if (read.type === "moved") {
    return Result.err(storedMoved(read.decisions));
  }
  const { states } = read;
  const decisionAt = decisionsByLine(options);
  const saved = await Result.tryPromise({
    try: async () =>
      await savePrior.put(
        saveKey,
        writing.map(({ line, decisionId, sourceDocumentId, incomingHash }) => {
          const { record, writes } = decisionAt(line);
          return {
            decisionId,
            sourceDocumentId,
            writes,
            written: {
              hash: incomingHash,
              parserVersion: record.row.parserVersion,
            },
            state:
              states.get(decisionId) ??
              panic("Every decision's state was read"),
          };
        }),
        { sendBeforeMs },
      ),
    catch: (cause: unknown) => cause,
  });
  signal?.throwIfAborted();
  return saved.isErr()
    ? Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "prior-unsaved", decisions: writing.length },
          message: `The prior state of ${writing.length} decisions could not be saved`,
          failures: [saved.error],
        }),
      )
    : Result.ok(states);
};

/**
 * The chunk's part of its gate transaction: compare again under the
 * decisions' row locks, then replace. A decision that became replaceable
 * since the plan, whose row was modified since it was compared, or that no
 * longer holds what was saved of it, aborts it (`stored-moved`). A
 * reservation a held decision no longer needs goes with the commit.
 */
const replaceInGate =
  ({
    options,
    plan,
    stage,
    saved,
    observation,
    clock,
  }: {
    options: LoadBulkChunkOptions;
    plan: ReplacementPlan;
    stage: ReplacementStage;
    saved: SavedStates;
    observation: Parameters<typeof settledRowOf>[2];
    clock: () => number;
  }): Parameters<typeof commitBulkChunk>[0]["work"] =>
  async (tx, projectionLock, entered) => {
    const { key, mode, log, signal } = options;
    const inside = await precheckReplaceChunkTx(tx, {
      ...comparedRecords(options),
      lock: true,
      grant: options.grant,
    });
    const compared = clock();
    if (inside.isErr()) {
      return abortTransaction(inside.error);
    }
    const { replaceable, unchanged, exceptions } = inside.value;
    logOverlongRecords(log, key.shardId, exceptions);
    const moved = replaceable.filter((now) => {
      const before = plan.planned.get(now.decisionId);
      return (
        before === undefined ||
        before.generation !== now.generation ||
        before.storedContentHash !== now.storedContentHash ||
        // Not staged, because the row's files served: they still must.
        (before.reusableFiles !== null && now.reusableFiles === null)
      );
    });
    if (moved.length > 0) {
      return abortTransaction(storedMoved(moved.length));
    }
    const decisionAt = decisionsByLine(options);
    const writing = replaceable.filter(
      ({ decisionId }) => leftAloneKindOf(plan, stage, decisionId) === null,
    );
    const held = await readDecisionStatesTx(
      tx,
      writing.map(({ decisionId }) => decisionId),
    );
    // The rows' modification times do not move with every satellite.
    const unsaved = writing.filter(
      ({ decisionId }) => saved.get(decisionId) !== held.get(decisionId),
    );
    if (unsaved.length > 0) {
      return abortTransaction(storedMoved(unsaved.length));
    }
    const written = await replaceSettledDecisions({
      tx,
      sourceId: key.sourceId,
      projectionLock,
      replacements: writing.map((planned) =>
        replacementOf({
          planned,
          decision: decisionAt(planned.line),
          landed: stage.staged.get(planned.decisionId),
          anchorMoves: plan.anchorMoves,
          observation,
        }),
      ),
      mode,
      ...(signal === undefined ? {} : { signal }),
    });
    switch (written.type) {
      case "replaced":
        break;
      case "reservations-lapsed":
        return abortTransaction(
          new BulkLoadRefusedError({
            refusal: {
              type: "payloads-unstaged",
              decisions: written.decisions,
            },
            message: `${written.decisions} of the chunk's upload reservations lapsed before its write`,
          }),
        );
      case "rows-moved":
        return abortTransaction(storedMoved(written.decisionIds.length));
      default:
        written satisfies never;
        return panic("Unhandled replacement outcome");
    }
    const replaced = new Set(writing.map(({ decisionId }) => decisionId));
    await releaseCaseLawCorpusUploadIntentsTx(
      tx,
      [...stage.staged].flatMap(([decisionId, { write }]) =>
        replaced.has(decisionId) ? [] : [write.intentId],
      ),
    );
    return {
      counts: {
        inserted: 0,
        replaced: writing.length,
        unchanged: unchanged.length,
      },
      exceptions: [
        ...exceptions.map(({ line, sourceDocumentId, kind }) => ({
          line,
          sourceDocumentId,
          kind,
        })),
        ...replaceable.flatMap(({ line, sourceDocumentId, decisionId }) => {
          const kind = leftAloneKindOf(plan, stage, decisionId);
          return kind === null ? [] : [{ line, sourceDocumentId, kind }];
        }),
      ].toSorted((left, right) => left.line - right.line),
      phases: {
        precheckMs: compared - entered,
        writeMs: clock() - compared,
        dependentsMs: 0,
      },
    };
  };

/**
 * Hand the reservations of a chunk that did not commit to cleanup. A staged
 * reservation blocks every other upload of its decision, so it does not wait
 * for its lease to end. A failure is logged, never raised: what stopped the
 * chunk is the answer, and the reservations still lapse.
 */
const releaseStaged = async (
  { scopedDb, key, chunk, log }: LoadBulkChunkOptions,
  staged: ReadonlyMap<DecisionId, LandedStage>,
): Promise<void> => {
  if (staged.size === 0) {
    return;
  }
  const released = await Result.tryPromise({
    try: async () =>
      await enqueueCaseLawCorpusUploadIntentCleanups({
        intentIds: [...staged.values()].map(({ write }) => write.intentId),
        scopedDb,
      }),
    catch: (cause: unknown) => cause,
  });
  if (released.isErr()) {
    log("case_law.bulk_load.reservations_unreleased", {
      shardId: key.shardId,
      fromRecord: chunk.fromRecord,
      reservations: staged.size,
      errorType: errorTag(released.error),
    });
  }
};

/**
 * Order the chunk's observation, save what it writes over, then commit it
 * through the graph gate.
 */
const commitReplacement = async (
  options: ReplaceBulkChunkOptions,
  plan: ReplacementPlan,
  stage: ReplacementStage & { stageMs: number },
): Promise<Result<LoadedBulkChunk, BulkLoadRefusedError>> => {
  const {
    scopedDb,
    key,
    jurisdiction,
    chunk,
    clock = () => performance.now(),
  } = options;
  const started = clock();
  const order = await allocateSourceObservationOrder({
    leaseToken: BULK_LOAD_OBSERVATION,
    scopedDb,
    sourceId: key.sourceId,
  });
  const ordered = clock();
  const saved = await savePriorStates(options, { plan, stage, order });
  if (saved.isErr()) {
    return Result.err(saved.error);
  }
  return await commitBulkChunk({
    scopedDb,
    key,
    jurisdiction,
    fromRecord: chunk.fromRecord,
    toRecord: chunk.toRecord,
    outside: {
      stageMs: stage.stageMs + (clock() - ordered),
      observationOrderMs: ordered - started,
    },
    clock,
    work: replaceInGate({
      options,
      plan,
      stage,
      saved: saved.value,
      observation: { sourceId: key.sourceId, order, observedAt: new Date() },
      clock,
    }),
  });
};

/**
 * The shard a chunk's uploads are reserved for. Not the chunk: a shard resumed
 * at its ledger's record may cut its chunks elsewhere. One load writes a
 * source at a time (the maintenance lane), so the shard's reservations are
 * this load's or a stopped one's.
 */
const stagedBy = ({
  sourceId,
  runId,
  shardId,
}: LoadBulkChunkOptions["key"]): string =>
  `bulk-load/${sourceId}/${runId}/${shardId}`;

/**
 * Replace the stored decisions of one prepared chunk whose content differs
 * from their records, or an older parser wrote. Never inserts: a line with
 * no stored decision is an exception, as is one whose stored decision is
 * held (`precheckReplaceChunkTx`). An unchanged decision is not written.
 *
 * Outside the graph: the comparison; the stored documents new ones replace,
 * whose block anchors the write redirects (one the store cannot answer for
 * is the exception `stored-unreadable`); the stage, under the stored ids, of
 * every decision whose row does not already hold the files, readable (one
 * whose new addresses readers refuse is the exception `upload-refused`); the
 * chunk's observation order; and the save of every decision's prior state
 * (`savePrior`), which a restore writes back. Then one exclusive graph
 * transaction (`replaceInGate`).
 * A chunk refused because the rows moved is tried again whole.
 */
export const replaceBulkChunk = async (
  options: ReplaceBulkChunkOptions,
): Promise<Result<LoadedBulkChunk, BulkLoadRefusedError>> => {
  const {
    scopedDb,
    putPacks,
    key,
    jurisdiction,
    chunk,
    signal,
    clock = () => performance.now(),
  } = options;
  if (citationModeOf(jurisdiction) !== CITATION_MODE.ANNOTATION_ONLY) {
    return panic(
      `A bulk load writes no citation graph rows, which ${jurisdiction} decisions need`,
    );
  }
  const plan = await planReplacement(options);
  if (plan.isErr()) {
    return Result.err(plan.error);
  }
  const staging = new Map(
    [...plan.value.planned.values()].flatMap(
      ({ line, decisionId, reusableFiles }) =>
        reusableFiles === null && !isUnreadable(plan.value, decisionId)
          ? [[line, decisionId] as const]
          : [],
    ),
  );
  const entries = chunk.decisions.flatMap(({ line, framed }) => {
    const decisionId = staging.get(line);
    return decisionId === undefined ? [] : [{ ...framed, decisionId }];
  });
  const started = clock();
  const { staged, refused, heldForMs, packFailures } =
    await stageFramedCorpusPayloads({
      scopedDb,
      putPacks,
      rows: { type: "stored", reservedFor: stagedBy(key) },
      entries,
      ...(signal === undefined ? {} : { signal }),
    });
  const stageMs = clock() - started;
  const unstaged = entries.length - staged.size - refused.size;
  const outcome = { committed: false };
  try {
    // A failed transfer answers first: it may be a cancellation.
    if (unstaged > 0 && heldForMs !== null && packFailures.length === 0) {
      return Result.err(
        new BulkLoadRefusedError({
          refusal: {
            type: "upload-held",
            decisions: unstaged,
            forMs: heldForMs,
          },
          message: `Another writer holds upload reservations of the chunk's decisions for up to ${heldForMs} ms`,
        }),
      );
    }
    if (unstaged > 0) {
      return Result.err(
        new BulkLoadRefusedError({
          refusal: { type: "payloads-unstaged", decisions: unstaged },
          message: `${unstaged} of the chunk's ${entries.length} payloads did not land in a pack`,
          failures: packFailures,
        }),
      );
    }
    const loaded = await commitReplacement(options, plan.value, {
      staged,
      refused,
      stageMs,
    });
    outcome.committed = loaded.isOk();
    return loaded;
  } finally {
    if (!outcome.committed) {
      await releaseStaged(options, staged);
    }
  }
};
