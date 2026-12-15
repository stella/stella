import { panic, Result } from "better-result";

import type { ReplacedBlockAnchor } from "@stll/legal-ast/anchor-redirects";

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
import {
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

/** What a chunk means to replace, decided before it stages anything. */
type ReplacementPlan = {
  planned: ReadonlyMap<DecisionId, PlannedReplacement>;
  /**
   * The anchors of each stored document a new one replaces, null where the
   * stored one held none. A decision whose stored document cannot be read is
   * left alone: the links into its blocks could not be carried over.
   */
  anchors: StoredDocuments<readonly ReplacedBlockAnchor[] | null>;
};

const isUnreadable = (
  { anchors }: ReplacementPlan,
  decisionId: DecisionId,
): boolean => anchors.get(decisionId)?.type === "unreadable";

const planReplacement = async (
  options: LoadBulkChunkOptions,
): Promise<Result<ReplacementPlan, BulkLoadRefusedError>> => {
  const { scopedDb, signal } = options;
  const compared = await scopedDb(
    async (tx) =>
      await precheckReplaceChunkTx(tx, {
        ...comparedRecords(options),
        lock: false,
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
    ...(signal === undefined ? {} : { signal }),
  });
  if (anchors.isErr()) {
    return Result.err(anchors.error);
  }
  return Result.ok({
    planned: new Map(replaceable.map((plan) => [plan.decisionId, plan])),
    anchors: anchors.value,
  });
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

/** The anchors a new document replaces, or null when it is the stored one. */
const replacedAnchorsOf = (
  { decisionId, documentDiffers }: PlannedReplacement,
  anchors: ReplacementPlan["anchors"],
) => {
  if (!documentDiffers) {
    return null;
  }
  const read = storedDocumentOf(anchors, decisionId);
  return read.type === "read"
    ? read.value
    : panic("A decision whose document cannot be read is not replaced");
};

const replacementOf = ({
  planned,
  decision,
  landed,
  anchors,
  observation,
}: {
  planned: PlannedReplacement;
  decision: PreparedBulkDecision;
  landed: LandedStage | undefined;
  anchors: ReplacementPlan["anchors"];
  observation: Parameters<typeof settledRowOf>[2];
}): SettledDecisionReplacement => {
  const { writes } = decision;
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
      sourceObservationOrder: observation.order,
    },
    payload,
    corpus,
    proof: proof ?? panic("A bulk record states what it was parsed from"),
    storedContentHash: planned.storedContentHash,
    contentChanged: planned.change === "content",
    replacedAnchors: replacedAnchorsOf(planned, anchors),
    identifiers: planned.identifiersDiffer ? writes.identifierRows : null,
    judges:
      planned.judgesDiffer && writes.judges !== undefined
        ? writes.judges
        : null,
  };
};

/**
 * The chunk's part of its gate transaction: compare again under the
 * decisions' row locks, then replace. A decision that became replaceable
 * since the plan, or whose row was modified since it was compared, aborts it
 * (`stored-moved`). A reservation a held decision no longer needs goes with
 * the commit.
 */
const replaceInGate =
  ({
    options,
    plan,
    staged,
    observation,
    clock,
  }: {
    options: LoadBulkChunkOptions;
    plan: ReplacementPlan;
    staged: ReadonlyMap<DecisionId, LandedStage>;
    observation: Parameters<typeof settledRowOf>[2];
    clock: () => number;
  }): Parameters<typeof commitBulkChunk>[0]["work"] =>
  async (tx, projectionLock, entered) => {
    const { key, chunk, mode, log, signal } = options;
    const inside = await precheckReplaceChunkTx(tx, {
      ...comparedRecords(options),
      lock: true,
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
        // Not staged, because the row's files were the record's: they still are.
        (before.reusableFiles !== null && now.reusableFiles === null)
      );
    });
    if (moved.length > 0) {
      return abortTransaction(storedMoved(moved.length));
    }
    const decisions = new Map(
      chunk.decisions.map((decision) => [decision.line, decision]),
    );
    const writing = replaceable.filter(
      ({ decisionId }) => !isUnreadable(plan, decisionId),
    );
    const written = await replaceSettledDecisions({
      tx,
      sourceId: key.sourceId,
      projectionLock,
      replacements: writing.map((planned) =>
        replacementOf({
          planned,
          decision:
            decisions.get(planned.line) ??
            panic(`Line ${planned.line} is not the chunk's`),
          landed: staged.get(planned.decisionId),
          anchors: plan.anchors,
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
      [...staged].flatMap(([decisionId, { write }]) =>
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
        ...replaceable.flatMap(({ line, sourceDocumentId, decisionId }) =>
          isUnreadable(plan, decisionId)
            ? [{ line, sourceDocumentId, kind: "stored-unreadable" as const }]
            : [],
        ),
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

/** Order the chunk's observation, then commit it through the graph gate. */
const commitReplacement = async (
  options: LoadBulkChunkOptions,
  plan: ReplacementPlan,
  stage: { staged: ReadonlyMap<DecisionId, LandedStage>; stageMs: number },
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
  return await commitBulkChunk({
    scopedDb,
    key,
    jurisdiction,
    fromRecord: chunk.fromRecord,
    toRecord: chunk.toRecord,
    outside: { stageMs: stage.stageMs, observationOrderMs: clock() - started },
    clock,
    work: replaceInGate({
      options,
      plan,
      staged: stage.staged,
      observation: { sourceId: key.sourceId, order, observedAt: new Date() },
      clock,
    }),
  });
};

/**
 * Replace the stored decisions of one prepared chunk whose content differs
 * from their records, or an older parser wrote. Never inserts: a line with
 * no stored decision is an exception, as is one whose stored decision is
 * held (`precheckReplaceChunkTx`). An unchanged decision is not written.
 *
 * Outside the graph: the comparison; the stored documents new ones replace,
 * whose block anchors the write redirects (one the store cannot answer for
 * is the exception `stored-unreadable`); the stage, under the stored ids, of
 * every decision whose files the row does not hold already; and the chunk's
 * observation order. Then one exclusive graph transaction (`replaceInGate`).
 * A chunk refused because the rows moved is tried again whole.
 */
export const replaceBulkChunk = async (
  options: LoadBulkChunkOptions,
): Promise<Result<LoadedBulkChunk, BulkLoadRefusedError>> => {
  const {
    scopedDb,
    putPacks,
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
  const { staged, packFailures } = await stageFramedCorpusPayloads({
    scopedDb,
    putPacks,
    rows: "stored",
    entries,
    ...(signal === undefined ? {} : { signal }),
  });
  const stageMs = clock() - started;
  const unstaged = entries.length - staged.size;
  const outcome = { committed: false };
  try {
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
