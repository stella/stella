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
import { BLIND_TEST_TOKEN_CEILING } from "@/api/lib/skill-blind-tests/contract";
import type {
  BlindStepEnd,
  FrozenSkill,
  StoredAnswer,
} from "@/api/lib/skill-blind-tests/contract";
import {
  loadBlindTestSkill,
  matterRefusal,
} from "@/api/lib/skill-blind-tests/eligibility";
import {
  answerBlind,
  compareAnswers,
  listOutcomePoints,
} from "@/api/lib/skill-blind-tests/model";
import type { BlindTestModelDeps } from "@/api/lib/skill-blind-tests/model";
import {
  claimBlindTest,
  completeBlindTest,
  failBlindTest,
  offerBlindTestPoints,
  readBlindTestState,
  readBlindTestStep,
  requireStep,
  saveBlindTestAnswer,
  saveReservedTokens,
} from "@/api/lib/skill-blind-tests/store";
import type {
  BlindTestState,
  BlindTestStep,
  StepValue,
} from "@/api/lib/skill-blind-tests/store";
import { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";

type RunActor = RootRunActor<"skillBlindTest">;

/** Trusted process-local boundaries; never sourced from queued data. */
type BlindTestQueueContext = {
  resolveTextModel: typeof resolveTanStackTextModel;
  random: () => number;
};

const WORKER_CONTEXT: BlindTestQueueContext = {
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

const failRun = async (
  actor: RunActor,
  errorCode: SkillBlindTestErrorCode,
): Promise<void> => {
  await actor.writeDb(
    async (tx) => await failBlindTest(tx, keyOf(actor), errorCode),
  );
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
const saveAnswer = async (
  actor: RunActor,
  step: "skillAnswer" | "plainAnswer",
  answer: StoredAnswer,
): Promise<Result<void, BlindStepEnd>> =>
  await actor.writeDb(async (tx) => {
    const refusal = await matterRefusal(tx, keyOf(actor));
    if (refusal !== null) {
      return Result.err(refusal);
    }
    await saveBlindTestAnswer(tx, keyOf(actor), { answer, step });
    return Result.ok();
  });

type StepArgs = {
  actor: RunActor;
  deps: BlindTestModelDeps;
  state: BlindTestState;
  random: () => number;
};

/** Lists the outcome's points and leaves the rest to the author. */
const proposePoints = async ({
  actor,
  deps,
}: StepArgs): Promise<Result<void, BlindStepEnd>> =>
  await Result.gen(async function* () {
    const outcome = yield* Result.await(readStep(actor, "outcome"));
    const points = yield* Result.await(listOutcomePoints(outcome.text, deps));
    yield* Result.await(
      actor.writeDb(async (tx): Promise<Result<void, BlindStepEnd>> => {
        const allowed = await checkRunning(tx, actor);
        if (Result.isError(allowed)) {
          return allowed;
        }
        return (await offerBlindTestPoints(tx, keyOf(actor), points))
          ? allowed
          : Result.err("stopped");
      }),
    );
    return Result.ok();
  });

/** Both answers from the packet, then their comparison with the outcome. */
const answerAndCompare = async ({
  actor,
  deps,
  random,
  state,
}: StepArgs): Promise<Result<void, BlindStepEnd>> =>
  await Result.gen(async function* () {
    const skill = yield* Result.await(freezeSkill(actor, state));
    const documents = yield* Result.await(readBlindDocuments(actor));
    if (!state.hasSkillAnswer) {
      const answer = yield* Result.await(
        answerBlind({ documents, skill }, deps),
      );
      yield* Result.await(saveAnswer(actor, "skillAnswer", answer));
    }
    // A step of its own: a test compares one answer as well as two.
    if (!state.hasPlainAnswer) {
      const answer = yield* Result.await(
        answerBlind({ documents, skill: null }, deps),
      );
      yield* Result.await(saveAnswer(actor, "plainAnswer", answer));
    }
    const outcome = yield* Result.await(readStep(actor, "outcome"));
    const comparison = yield* Result.await(
      compareAnswers(
        {
          documents,
          outcome: outcome.text,
          points: yield* Result.await(readStep(actor, "points")),
          skill,
          skillAnswer: yield* Result.await(readStep(actor, "skillAnswer")),
          plainAnswer: yield* Result.await(readStep(actor, "plainAnswer")),
          random,
        },
        deps,
      ),
    );
    yield* Result.await(
      actor.writeDb(async (tx): Promise<Result<void, BlindStepEnd>> => {
        const allowed = await checkRunning(tx, actor);
        if (Result.isError(allowed)) {
          return allowed;
        }
        return (await completeBlindTest(tx, keyOf(actor), comparison))
          ? allowed
          : Result.err("stopped");
      }),
    );
    return Result.ok();
  });

const executeRun: DocumentRunExecute<
  "skillBlindTest",
  BlindTestState,
  SkillBlindTestErrorCode,
  BlindTestQueueContext
> = async ({ actor, admission, context, deadline, run: state }) => {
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
  let reservedTokens = state.reservedTokens;
  const deps: BlindTestModelDeps = {
    abortSignal: deadline(),
    actor,
    admission,
    orgAIConfig: config.value.orgAIConfig,
    managedAIResidency: config.value.managedAIResidency,
    reserveTokens: (tokens) => {
      if (reservedTokens + tokens > BLIND_TEST_TOKEN_CEILING) {
        return false;
      }
      reservedTokens += tokens;
      return true;
    },
    mayContinue: async () =>
      await actor.inputDb(async (tx) => await checkRunning(tx, actor)),
    resolveTextModel: context.resolveTextModel,
  };
  const step = { actor, deps, random: context.random, state };
  const ended = await Result.tryPromise({
    try: async () =>
      state.pointsConfirmedAt === null
        ? await proposePoints(step)
        : await answerAndCompare(step),
    catch: (cause) => cause,
  });
  // Kept whatever the steps came to: a repeat counts against the same ceiling.
  await actor.writeDb(
    async (tx) => await saveReservedTokens(tx, keyOf(actor), reservedTokens),
  );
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

const claimRun = async (actor: RunActor): Promise<BlindTestState | null> =>
  await actor.writeDb(async (tx) => {
    const refusal = await matterRefusal(tx, keyOf(actor));
    if (refusal !== null) {
      await failBlindTest(tx, keyOf(actor), refusal);
      return null;
    }
    if (!(await claimBlindTest(tx, keyOf(actor)))) {
      return null;
    }
    return (
      (await readBlindTestState(tx, keyOf(actor))) ??
      panic("A claimed blind test is missing")
    );
  });

const runCursorCodec = createTimestampIdCursorCodec({
  column: skillBlindTests.createdAt,
  brandId: brandPersistedSkillBlindTestId,
});

type ReconcileDb = Pick<SchedulerDb, "transaction">;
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
  claim: async ({ actor }) => await claimRun(actor),
  execute: executeRun,
  fail: async ({ actor, errorCode }) => await failRun(actor, errorCode),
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
