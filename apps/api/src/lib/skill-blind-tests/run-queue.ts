/**
 * Blind tests on the document run queue (`@/api/lib/queue/document-run-queue`).
 * One job does every step the test still lacks and ends where the author has
 * to act: once the outcome's points are listed, and once the answers are
 * compared. Each step is stored when it finishes, so a test that failed or was
 * stopped continues instead of paying for its answers again.
 */

import { panic, Result } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import { SKILL_BLIND_TEST_ACTIVE_STATUSES } from "@stll/api-contract/skill-blind-test";
import type { SkillBlindTestErrorCode } from "@stll/api-contract/skill-blind-test";
import { Temporal } from "@stll/time";

import { endSkillBlindTestAsSystem } from "@/api/db/root";
import { skillBlindTests } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadOrgAISettings } from "@/api/lib/ai-config-loader";
import { requeueDeterministicJob } from "@/api/lib/bullmq-requeue";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  RECONCILE_SCAN_PAGE_SIZE,
  reconcileCursorTimestamp,
  scanPendingRows,
} from "@/api/lib/queue-reconcile-scan";
import {
  createDocumentRunJobs,
  createDocumentRunQueue,
  STANDARD_DOCUMENT_RUN_LIMITS,
} from "@/api/lib/queue/document-run-queue";
import type {
  DocumentRunExecute,
  EnqueueDocumentRunArgs,
  StuckRunAges,
} from "@/api/lib/queue/document-run-queue";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import {
  brandPersistedSkillBlindTestId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { pointsNeedingCause } from "@/api/lib/skill-blind-tests/comparison";
import type {
  BlindStepEnd,
  FrozenSkill,
} from "@/api/lib/skill-blind-tests/contract";
import {
  loadBlindTestSkill,
  matterRefusal,
} from "@/api/lib/skill-blind-tests/eligibility";
import {
  answerBlind,
  explainMisses,
  listOutcomePoints,
  matchAnswers,
  settleAnswerModel,
} from "@/api/lib/skill-blind-tests/model";
import type { BlindTestModelDeps } from "@/api/lib/skill-blind-tests/model";
import {
  claimBlindTest,
  completeBlindTest,
  failBlindTest,
  offerBlindTestPoints,
  readBlindTestState,
  readBlindTestStep,
  releaseBlindTest,
  requireStep,
  reserveBlindTestTokens,
  savePaidStep,
  settleBlindTestTokens,
  stopUnreachableBlindTest,
} from "@/api/lib/skill-blind-tests/store";
import type {
  BlindTestState,
  BlindTestStep,
  HeldBlindTestKey,
  PaidStep,
  StepValue,
} from "@/api/lib/skill-blind-tests/store";
import { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";

type RunActor = RootRunActor<"skillBlindTest">;
type ReconcileDb = Pick<SchedulerDb, "transaction">;

/** Trusted process-local boundaries; never sourced from queued data. */
type BlindTestQueueContext = {
  /** Ends a test its author can no longer open; nothing else uses it. */
  endAsSystem: typeof endSkillBlindTestAsSystem;
  resolveTextModel: typeof resolveTanStackTextModel;
  random: () => number;
};

const WORKER_CONTEXT: BlindTestQueueContext = {
  endAsSystem: endSkillBlindTestAsSystem,
  resolveTextModel: resolveTanStackTextModel,
  random: Math.random,
};

const CONFIG_FAILED_SINK = failureSink({
  event: "skill_blind_test.config_failed",
  expected: [],
});

const SKILL_READ_FAILED_SINK = failureSink({
  event: "skill_blind_test.skill_read_failed",
  expected: [],
});
const SETTLE_FAILED_SINK = failureSink({
  event: "skill_blind_test.settle_failed",
  expected: [],
});
const STEP_FAILED_SINK = failureSink({
  event: "skill_blind_test.step_failed",
  expected: [],
});

const keyOf = ({ organizationId, runId, userId, workspaceId }: RunActor) => ({
  id: runId,
  organizationId,
  userId,
  workspaceId,
});

/**
 * An author who lost the skill reads and writes the test no more, and neither
 * does the run that acts for them. The owner then ends it, so that it does not
 * hold the organization's one running test.
 */
const stopIfUnreachable = async (
  actor: RunActor,
  { endAsSystem }: BlindTestQueueContext,
  runToken: string | null,
): Promise<void> => {
  const state = await actor.writeDb(
    async (tx) => await readBlindTestState(tx, keyOf(actor)),
  );
  if (state !== null) {
    return;
  }
  await endAsSystem(async (tx) => {
    await stopUnreachableBlindTest(tx, keyOf(actor));
    if (runToken !== null) {
      await releaseBlindTest(tx, { ...keyOf(actor), runToken });
    }
  });
};

const failRun = async (
  actor: RunActor,
  errorCode: SkillBlindTestErrorCode,
  context: BlindTestQueueContext,
): Promise<void> => {
  const failed = await actor.writeDb(
    async (tx) => await failBlindTest(tx, keyOf(actor), errorCode),
  );
  if (!failed) {
    await stopIfUnreachable(actor, context, null);
  }
};

/**
 * Whether the test may still use the matter: the author did not stop it, is
 * still named on the matter, and no hold was placed on it.
 */
const checkRunning = async (
  tx: Transaction,
  actor: RunActor,
): Promise<Result<void, BlindStepEnd>> => {
  const state = await readBlindTestState(tx, keyOf(actor));
  if (state?.status !== "running") {
    return Result.err("stopped");
  }
  const refusal = await matterRefusal(tx, keyOf(actor));
  return refusal === null ? Result.ok() : Result.err(refusal);
};

/** One stored step, read under the author's access as it stands now. */
const readStep = async <Step extends BlindTestStep>(
  actor: RunActor,
  step: Step,
): Promise<Result<StepValue[Step], BlindStepEnd>> =>
  await actor.inputDb(async (tx) => {
    const allowed = await checkRunning(tx, actor);
    return Result.isError(allowed)
      ? Result.err(allowed.error)
      : Result.ok(
          requireStep(await readBlindTestStep(tx, keyOf(actor), step), step),
        );
  });

/** The skill as it stands now, if it is still the one the test began with. */
const freezeSkill = async (
  actor: RunActor,
  { skillContentHash, skillId }: BlindTestState,
): Promise<Result<FrozenSkill, BlindStepEnd>> => {
  if (skillId === null) {
    return Result.err("skill_unavailable");
  }
  const loaded = await loadBlindTestSkill(actor.inputSafeDb, {
    ...keyOf(actor),
    skillId,
  });
  if (Result.isError(loaded)) {
    observeFailure(loaded.error, {
      sink: SKILL_READ_FAILED_SINK,
      ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
    });
    return Result.err("internal");
  }
  if (loaded.value.type === "refused") {
    return Result.err(loaded.value.refusal);
  }
  return loaded.value.contentHash === skillContentHash
    ? Result.ok(loaded.value.skill)
    : Result.err("skill_changed");
};

/** The packet's texts alone: no name, no id, nothing of the matter. */
const readBlindDocuments = async (actor: RunActor) =>
  (await readStep(actor, "packet")).map(({ documents }) =>
    documents.map(({ text }) => text),
  );

/** Stored even when the author stopped the test: it was paid for. */
const savePaid = async (
  actor: RunActor,
  held: HeldBlindTestKey,
  paid: PaidStep,
): Promise<Result<void, BlindStepEnd>> =>
  await actor.writeDb(async (tx) => {
    const refusal = await matterRefusal(tx, keyOf(actor));
    if (refusal !== null) {
      return Result.err(refusal);
    }
    return (await savePaidStep(tx, held, paid))
      ? Result.ok()
      : Result.err("stopped");
  });

type StepArgs = {
  actor: RunActor;
  deps: BlindTestModelDeps;
  held: HeldBlindTestKey;
  state: BlindTestState;
  random: () => number;
};

/** Moves a test that may still use the matter to where it now stands. */
const moveOn = async (
  actor: RunActor,
  change: (tx: Transaction) => Promise<boolean>,
): Promise<Result<void, BlindStepEnd>> =>
  await actor.writeDb(async (tx) => {
    const allowed = await checkRunning(tx, actor);
    if (Result.isError(allowed)) {
      return allowed;
    }
    return (await change(tx)) ? allowed : Result.err("stopped");
  });

/** Lists the outcome's points and leaves the rest to the author. */
const proposePoints = async ({
  actor,
  deps,
  held,
  state,
}: StepArgs): Promise<Result<void, BlindStepEnd>> =>
  await Result.gen(async function* () {
    if (!state.hasPoints) {
      const outcome = yield* Result.await(readStep(actor, "outcome"));
      const value = yield* Result.await(listOutcomePoints(outcome.text, deps));
      yield* Result.await(savePaid(actor, held, { step: "points", value }));
    }
    const { length } = yield* Result.await(readStep(actor, "points"));
    return await moveOn(
      actor,
      async (tx) => await offerBlindTestPoints(tx, keyOf(actor), length),
    );
  });

/** The answers the test still lacks, both from one model. */
const answerFromPacket = async (
  { documents, skill }: { documents: string[]; skill: FrozenSkill },
  { actor, deps, held, state }: StepArgs,
): Promise<Result<void, BlindStepEnd>> =>
  await Result.gen(async function* () {
    if (state.hasSkillAnswer && state.hasPlainAnswer) {
      return Result.ok();
    }
    const answeredWith = state.hasSkillAnswer ? state.modelRef : null;
    const model = yield* Result.await(settleAnswerModel(answeredWith, deps));
    if (model.modelRef !== answeredWith) {
      const value = yield* Result.await(
        answerBlind({ documents, skill }, model, deps),
      );
      yield* Result.await(
        savePaid(actor, held, {
          step: "skillAnswer",
          value,
          modelRef: model.modelRef,
        }),
      );
    }
    const value = yield* Result.await(
      answerBlind({ documents, skill: null }, model, deps),
    );
    yield* Result.await(savePaid(actor, held, { step: "plainAnswer", value }));
    return Result.ok();
  });

/** Both answers from the packet, then their comparison with the outcome. */
const answerAndCompare = async (
  step: StepArgs,
): Promise<Result<void, BlindStepEnd>> =>
  await Result.gen(async function* () {
    const { actor, deps, held, random, state } = step;
    const skill = yield* Result.await(freezeSkill(actor, state));
    const documents = yield* Result.await(readBlindDocuments(actor));
    yield* Result.await(answerFromPacket({ documents, skill }, step));
    const skillAnswer = yield* Result.await(readStep(actor, "skillAnswer"));
    if (!state.hasComparison) {
      const outcome = yield* Result.await(readStep(actor, "outcome"));
      const value = yield* Result.await(
        matchAnswers(
          {
            outcome: outcome.text,
            points: yield* Result.await(readStep(actor, "points")),
            skillAnswer,
            plainAnswer: yield* Result.await(readStep(actor, "plainAnswer")),
            random,
          },
          deps,
        ),
      );
      yield* Result.await(savePaid(actor, held, { step: "comparison", value }));
    }
    const comparison = yield* Result.await(readStep(actor, "comparison"));
    if (pointsNeedingCause(comparison).length > 0) {
      const value = yield* Result.await(
        explainMisses({ comparison, documents, skill, skillAnswer }, deps),
      );
      yield* Result.await(savePaid(actor, held, { step: "comparison", value }));
    }
    return await moveOn(
      actor,
      async (tx) =>
        await completeBlindTest(tx, keyOf(actor), comparison.results.length),
    );
  });

type ClaimedRun = { runToken: string; state: BlindTestState };
type BlindTestExecute = DocumentRunExecute<
  "skillBlindTest",
  ClaimedRun,
  SkillBlindTestErrorCode,
  BlindTestQueueContext
>;

const runSteps: BlindTestExecute = async ({
  actor,
  admission,
  context,
  deadline,
  run: { runToken, state },
}) => {
  const settings = await Result.tryPromise({
    try: async () =>
      await actor.writeDb(async (tx) => await loadOrgAISettings(tx, actor)),
    catch: (cause) => cause,
  });
  const config = Result.flatten(settings);
  if (Result.isError(config)) {
    observeFailure(config.error, {
      sink: CONFIG_FAILED_SINK,
      ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
    });
    return "ai_unavailable";
  }
  const held = { ...keyOf(actor), runToken };
  const deps: BlindTestModelDeps = {
    abortSignal: deadline(),
    actor,
    admission,
    orgAIConfig: config.value.orgAIConfig,
    managedAIResidency: config.value.managedAIResidency,
    reserveTokens: async (tokens) =>
      await actor.writeDb(async (tx): Promise<Result<void, BlindStepEnd>> => {
        const allowed = await checkRunning(tx, actor);
        if (Result.isError(allowed)) {
          return allowed;
        }
        return (await reserveBlindTestTokens(tx, held, tokens))
          ? allowed
          : Result.err("token_limit");
      }),
    // An unsettled call only counts for more than it used, which must not cost
    // the answer it returned.
    settleTokens: async (call) => {
      const settled = await Result.tryPromise({
        try: async () =>
          await actor.writeDb(
            async (tx) => await settleBlindTestTokens(tx, held, call),
          ),
        catch: (cause) => cause,
      });
      if (Result.isError(settled)) {
        observeFailure(settled.error, {
          sink: SETTLE_FAILED_SINK,
          ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
        });
      }
    },
    mayContinue: async () =>
      await actor.inputDb(async (tx) => await checkRunning(tx, actor)),
    resolveTextModel: context.resolveTextModel,
  };
  const step = { actor, deps, held, random: context.random, state };
  const ended = await Result.tryPromise({
    try: async () =>
      state.pointsConfirmedAt === null
        ? await proposePoints(step)
        : await answerAndCompare(step),
    catch: (cause) => cause,
  });
  if (Result.isError(ended)) {
    observeFailure(ended.error, {
      sink: STEP_FAILED_SINK,
      ctx: { runId: actor.runId, workspaceId: actor.workspaceId },
    });
    return "internal";
  }
  if (Result.isOk(ended.value)) {
    return null;
  }
  // The author's own stop already closed the row.
  return ended.value.error === "stopped" ? null : ended.value.error;
};

/** The run holds the test until its last call is over, however it ended. */
const executeRun: BlindTestExecute = async (args) => {
  const { actor, context, run } = args;
  try {
    return await runSteps(args);
  } finally {
    await actor.writeDb(
      async (tx) =>
        await releaseBlindTest(tx, { ...keyOf(actor), runToken: run.runToken }),
    );
    await stopIfUnreachable(actor, context, run.runToken);
  }
};

const claimRun = async (
  actor: RunActor,
  context: BlindTestQueueContext,
): Promise<ClaimedRun | null> => {
  const claimed = await actor.writeDb(async (tx) => {
    const refusal = await matterRefusal(tx, keyOf(actor));
    if (refusal !== null) {
      await failBlindTest(tx, keyOf(actor), refusal);
      return null;
    }
    const runToken = await claimBlindTest(tx, keyOf(actor));
    if (runToken === null) {
      return null;
    }
    return {
      runToken,
      state:
        (await readBlindTestState(tx, keyOf(actor))) ??
        panic("A claimed blind test is missing"),
    };
  });
  if (claimed === null) {
    await stopIfUnreachable(actor, context, null);
  }
  return claimed;
};

const runCursorCodec = createTimestampIdCursorCodec({
  column: skillBlindTests.createdAt,
  brandId: brandPersistedSkillBlindTestId,
});

type ActiveRow = Awaited<ReturnType<typeof readActivePage>>[number];

const readActivePage = async (
  db: ReconcileDb,
  cursor: { createdCursor: string; id: ActiveRowId } | null,
  statuses: readonly ("queued" | "running")[],
) =>
  await withAggregateTransaction(
    db,
    async (tx) =>
      await tx
        .select({
          createdCursor: runCursorCodec.cursorValue,
          id: skillBlindTests.id,
          organizationId: skillBlindTests.organizationId,
          requestedBy: skillBlindTests.userId,
          startedAt: skillBlindTests.startedAt,
          status: skillBlindTests.status,
          updatedAt: skillBlindTests.updatedAt,
          workspaceId: skillBlindTests.workspaceId,
        })
        .from(skillBlindTests)
        .where(
          and(
            inArray(skillBlindTests.status, [...statuses]),
            cursor === null
              ? undefined
              : runCursorCodec.keysetAfter({
                  cursor: {
                    timestamp: reconcileCursorTimestamp(cursor.createdCursor),
                    id: cursor.id,
                  },
                  idColumn: skillBlindTests.id,
                  direction: "ascending",
                }),
          ),
        )
        .orderBy(asc(skillBlindTests.createdAt), asc(skillBlindTests.id))
        .limit(RECONCILE_SCAN_PAGE_SIZE),
  );
type ActiveRowId = RunActor["runId"];

/** Fails the tests whose worker or job is gone: a test waiting for its author
 *  is not active, so its age counts from when it was last queued. */
const failStuckRuns = async ({
  db,
  stuck,
}: {
  db: ReconcileDb;
  stuck: StuckRunAges;
}): Promise<number> => {
  let failed = 0;
  await scanPendingRows({
    readPage: async (cursor: ActiveRow | null) =>
      await readActivePage(db, cursor, SKILL_BLIND_TEST_ACTIVE_STATUSES),
    handle: async (row) => {
      const now = Temporal.Now.instant().epochMilliseconds;
      /** The state a test is stuck in; null for one that is not. */
      const stuckIn = ({
        startedAt,
        status,
        updatedAt,
      }: Pick<ActiveRow, "startedAt" | "status" | "updatedAt">) => {
        switch (status) {
          case "running":
            return startedAt !== null &&
              startedAt.getTime() < now - stuck.runningMs
              ? status
              : null;
          case "queued":
            return updatedAt.getTime() < now - stuck.queuedMs ? status : null;
          case "awaiting_points":
          case "completed":
          case "failed":
          case "stopped":
            return null;
          default:
            status satisfies never;
            return panic("Unhandled blind test status");
        }
      };
      if (stuckIn(row) !== null) {
        const closed = await withAggregateTransaction(db, async (tx) => {
          const current = (
            await tx
              .select({
                startedAt: skillBlindTests.startedAt,
                status: skillBlindTests.status,
                updatedAt: skillBlindTests.updatedAt,
              })
              .from(skillBlindTests)
              .where(eq(skillBlindTests.id, row.id))
              .limit(1)
          ).at(0);
          const status = current === undefined ? null : stuckIn(current);
          return (
            status !== null &&
            (await failBlindTest(
              tx,
              {
                id: row.id,
                organizationId: row.organizationId,
                userId: brandPersistedUserId(row.requestedBy),
                workspaceId: row.workspaceId,
              },
              "internal",
              [status],
            ))
          );
        });
        failed += closed ? 1 : 0;
      }
      return false;
    },
  });
  return failed;
};

const JOBS = createDocumentRunJobs<"skill-blind-tests", "skillBlindTest">({
  name: "skill-blind-tests",
  jobName: "run-skill-blind-test",
});

export const skillBlindTestQueue = createDocumentRunQueue({
  jobs: JOBS,
  actionKind: "skill-blind-tests.background",
  limits: STANDARD_DOCUMENT_RUN_LIMITS,
  workerContext: WORKER_CONTEXT,
  actor: (data): RunActor =>
    createRootRunActor(data, brandPersistedSkillBlindTestId),
  claim: async ({ actor, context }) => await claimRun(actor, context),
  execute: executeRun,
  fail: async ({ actor, context, errorCode }) =>
    await failRun(actor, errorCode, context),
  readQueuedPage: async (db: ReconcileDb, cursor: ActiveRow | null) =>
    await readActivePage(db, cursor, ["queued"]),
  failStuck: failStuckRuns,
});

/**
 * Hand a queued test to its worker. A test is queued more than once under one
 * job id, so the finished job of its earlier part gives way first.
 */
export const enqueueSkillBlindTest = async (
  args: EnqueueDocumentRunArgs<"skillBlindTest">,
): Promise<void> => {
  const { data, name, opts } = JOBS.runJob(args);
  await requeueDeterministicJob({
    data,
    jobId: opts.jobId,
    name,
    queue: JOBS.getQueue(),
  });
};

export const initSkillBlindTestWorker = () => skillBlindTestQueue.initWorker();
