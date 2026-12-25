import { Result, TaggedError } from "better-result";

import { declareFingerprintFields } from "@stll/errors";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { flowRuns, flowRunSteps } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { authorizeHandlerRunSize } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { enqueueFlowStep } from "@/api/lib/flows/flow-run-queue";
import type {
  FlowDefinitionSnapshot,
  FlowRunStatus,
  FlowStep,
  FlowTriggerSource,
} from "@/api/lib/flows/flow-types";
import { snapshotOperationInput } from "@/api/lib/proofs/checked-transaction";
import { ActionAdmissionError } from "@/api/lib/rate-limit/action-admission";
import { QUEUED_ACTION_KIND } from "@/api/lib/rate-limit/action-kinds";
import { runQueuedKickoff } from "@/api/lib/rate-limit/queued-action-admission";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/**
 * Start a flow run: snapshot the definition, insert the run + all its step
 * rows (pending), and enqueue step 0. The single entry point for every trigger
 * mode — the manual start endpoint (Phase 2) and, server-side, the scheduler
 * and file-upload triggers (Phase 3) construct a root-scoped `safeDb` and call
 * this directly.
 *
 * Ownership invariants are the caller's responsibility: `workspaceId` must
 * belong to `organizationId` and `inputEntityIds` must belong to `workspaceId`
 * (the manual endpoint validates the entities; automated callers pass a
 * workspace they already own). `safeDb` must be scoped to `organizationId` and
 * `workspaceId` so its RLS enforces the definition read + run insert.
 */
export class FlowRunStartError extends TaggedError("FlowRunStartError")<{
  message: string;
  reason:
    | "definition-not-found"
    | "definition-disabled"
    | "admission-refused"
    | "enqueue-failed"
    | "run-id-reused";
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

type RunSizeAuthorization =
  Awaited<ReturnType<typeof authorizeHandlerRunSize>> extends Result<
    infer TAuthorization,
    unknown
  >
    ? TAuthorization
    : never;

export type StartFlowRunOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  definitionId: SafeId<"flowDefinition">;
  triggerSource: FlowTriggerSource;
  inputEntityIds: SafeId<"entity">[];
  /**
   * Optional delay (ms) before step 0 becomes visible to the worker. Used by
   * the file-upload trigger to defer the first step past async extraction so an
   * `ai` step with `includeDocuments` sees populated `extractedContent`.
   */
  enqueueDelayMs?: number;
  /**
   * The caller's own id for the run. A repeat with the same id returns the run
   * it already started instead of starting another.
   */
  runId?: SafeId<"flowRun"> | undefined;
  /** Records the start in the transaction that writes the run. */
  recordStart?: (tx: Transaction, runId: SafeId<"flowRun">) => Promise<void>;
  /**
   * Runs once the definition is loaded and before any row is written.
   * A checked authorization admits execution; a refusal returns
   * `admission-refused` with the checking error as its cause; the manual entry
   * point uses this for what needs the definition's steps: whether anything can
   * run its AI steps now, and the whole-run usage pre-flight.
   */
  admit: (definition: {
    steps: FlowStep[];
  }) => Promise<Result<RunSizeAuthorization, HandlerError>>;
  enqueueStep?: typeof enqueueFlowStep;
  kickoff?: typeof runQueuedKickoff;
};

type StartFlowRunResult = {
  runId: SafeId<"flowRun">;
  status: FlowRunStatus;
};

/** Snapshot fields a run freezes from its definition at start. */
type FlowRunDefinitionSnapshotInput = {
  name: string;
  steps: FlowStep[];
};

export type BuildFlowRunRowsInput = {
  runId: SafeId<"flowRun">;
  workspaceId: SafeId<"workspace">;
  definitionId: SafeId<"flowDefinition">;
  definition: FlowRunDefinitionSnapshotInput;
  triggerSource: FlowTriggerSource;
  inputEntityIds: SafeId<"entity">[];
};

/** The run row plus its pending step rows, ready to insert in one transaction. */
export type FlowRunRows = {
  run: typeof flowRuns.$inferInsert & { id: SafeId<"flowRun"> };
  steps: (typeof flowRunSteps.$inferInsert)[];
};

/**
 * Build the `flow_runs` row and its pending `flow_run_steps` rows from a
 * definition snapshot. Shared by the manual entry point (RLS-scoped insert) and
 * the automated triggers (cap-gated insert), so both write identical row shapes.
 */
export const buildFlowRunRows = ({
  runId,
  workspaceId,
  definitionId,
  definition,
  triggerSource,
  inputEntityIds,
}: BuildFlowRunRowsInput): FlowRunRows => {
  const snapshot: FlowDefinitionSnapshot = {
    name: definition.name,
    steps: definition.steps,
  };
  return {
    run: {
      id: runId,
      workspaceId,
      definitionId,
      definitionSnapshot: snapshot,
      status: "pending",
      currentStepIndex: 0,
      triggerSource,
      inputEntityIds,
      startedAt: new Date(),
    },
    steps: definition.steps.map((step, index) => ({
      id: createSafeId<"flowRunStep">(),
      workspaceId,
      runId,
      index,
      kind: step.kind,
      status: "pending" as const,
    })),
  };
};

type ResumeStartedFlowRunOptions = Pick<
  StartFlowRunOptions,
  "safeDb" | "workspaceId" | "definitionId" | "inputEntityIds"
> & {
  runId: SafeId<"flowRun">;
  triggerSource: FlowTriggerSource;
  enqueueStep?: typeof enqueueFlowStep;
};

const runIdReused = () =>
  new FlowRunStartError({
    reason: "run-id-reused",
    message: "This run id already belongs to a different start.",
  });

/**
 * The run an earlier request started under this id, or null when there is
 * none. A run still waiting for its first step is queued again: the earlier
 * request may have ended between its commit and the queue, and the queue
 * keeps one job per step.
 */
export const resumeStartedFlowRun = async ({
  safeDb,
  workspaceId,
  definitionId,
  inputEntityIds,
  runId,
  triggerSource,
  enqueueStep = enqueueFlowStep,
}: ResumeStartedFlowRunOptions): Promise<
  Result<StartFlowRunResult | null, FlowRunStartError | SafeDbError>
> =>
  await Result.gen(async function* () {
    const run = yield* Result.await(
      safeDb((tx) =>
        tx.query.flowRuns.findFirst({
          where: { id: { eq: runId }, workspaceId: { eq: workspaceId } },
          columns: {
            definitionId: true,
            inputEntityIds: true,
            triggerSource: true,
            status: true,
            currentStepIndex: true,
          },
        }),
      ),
    );
    if (!run) {
      return Result.ok(null);
    }
    const sameStart =
      // Deleting a definition clears the reference its runs keep.
      (run.definitionId === null || run.definitionId === definitionId) &&
      Bun.deepEquals(run.triggerSource, triggerSource) &&
      Bun.deepEquals(run.inputEntityIds.toSorted(), inputEntityIds.toSorted());
    if (!sameStart) {
      return Result.err(runIdReused());
    }
    if (run.status === "pending" && run.currentStepIndex === 0) {
      yield* Result.await(queueFirstStep({ enqueueStep, runId }));
    }
    return Result.ok({ runId, status: run.status });
  });

type QueueFirstStepOptions = {
  enqueueStep: typeof enqueueFlowStep;
  runId: SafeId<"flowRun">;
  enqueueDelayMs?: number | undefined;
};

const queueFirstStep = async ({
  enqueueStep,
  runId,
  enqueueDelayMs,
}: QueueFirstStepOptions): Promise<Result<void, FlowRunStartError>> =>
  await Result.tryPromise({
    try: async () =>
      await enqueueStep({
        runId,
        stepIndex: 0,
        ...(enqueueDelayMs !== undefined && { delayMs: enqueueDelayMs }),
      }),
    catch: (cause) =>
      new FlowRunStartError({
        reason: "enqueue-failed",
        message: "Could not enqueue the flow run.",
        cause,
      }),
  });

type StartFlowRunOutcome = Result<
  StartFlowRunResult,
  FlowRunStartError | SafeDbError | ActionAdmissionError
>;

export const startFlowRun = async (
  options: StartFlowRunOptions,
): Promise<StartFlowRunOutcome> => {
  const {
    safeDb,
    organizationId,
    workspaceId,
    definitionId,
    triggerSource,
    inputEntityIds,
    enqueueDelayMs,
    runId: chosenRunId,
    recordStart,
    admit,
    enqueueStep = enqueueFlowStep,
    kickoff = runQueuedKickoff,
  } = snapshotOperationInput(options);
  return await Result.gen(async function* () {
    const loadedDefinition = yield* Result.await(
      safeDb((tx) =>
        tx.query.flowDefinitions.findFirst({
          where: {
            id: { eq: definitionId },
            organizationId: { eq: organizationId },
          },
          columns: {
            id: true,
            name: true,
            steps: true,
            enabled: true,
            createdByUserId: true,
          },
        }),
      ),
    );
    if (!loadedDefinition) {
      return Result.err(
        new FlowRunStartError({
          reason: "definition-not-found",
          message: "Flow definition not found",
        }),
      );
    }
    const definition = snapshotOperationInput(loadedDefinition);
    if (!definition.enabled) {
      return Result.err(
        new FlowRunStartError({
          reason: "definition-disabled",
          message: "This flow is disabled and cannot be run.",
        }),
      );
    }

    const authorization = await admit({ steps: definition.steps });
    if (Result.isError(authorization)) {
      return Result.err(
        new FlowRunStartError({
          reason: "admission-refused",
          message: authorization.error.message,
          cause: authorization.error,
        }),
      );
    }
    return await authorization.value.execute(
      async (): Promise<StartFlowRunOutcome> =>
        await Result.gen(async function* () {
          const runId = chosenRunId ?? createSafeId<"flowRun">();
          const actorId =
            triggerSource.type === "manual"
              ? triggerSource.userId
              : definition.createdByUserId;
          const createAndEnqueue = async (
            signal?: AbortSignal,
          ): Promise<StartFlowRunOutcome> =>
            await Result.gen(async function* () {
              const rows = buildFlowRunRows({
                runId,
                workspaceId,
                definitionId,
                definition,
                triggerSource,
                inputEntityIds,
              });

              signal?.throwIfAborted();
              const written = yield* Result.await(
                safeDb(async (tx) => {
                  const insertRun = tx.insert(flowRuns).values(rows.run);
                  if (chosenRunId === undefined) {
                    await insertRun;
                  } else {
                    // Waits for a start under the same id that has yet to commit.
                    const inserted = await insertRun
                      .onConflictDoNothing({ target: flowRuns.id })
                      .returning({ id: flowRuns.id });
                    if (inserted.length === 0) {
                      return "already-started" as const;
                    }
                  }
                  await tx.insert(flowRunSteps).values(rows.steps);
                  await recordStart?.(tx, runId);
                  return "started" as const;
                }),
              );
              if (written === "already-started") {
                const earlier = yield* Result.await(
                  resumeStartedFlowRun({
                    safeDb,
                    workspaceId,
                    definitionId,
                    inputEntityIds,
                    runId,
                    triggerSource,
                    enqueueStep,
                  }),
                );
                return earlier === null
                  ? Result.err(runIdReused())
                  : Result.ok(earlier);
              }

              // Enqueue after the rows commit. A failure here leaves the run `pending`;
              // the worker's boot reconciler re-enqueues its current step, so the run is
              // never permanently stranded.
              yield* Result.await(
                queueFirstStep({ enqueueStep, runId, enqueueDelayMs }),
              );

              return Result.ok({ runId, status: "pending" as const });
            });
          if (!actorId) {
            // No caller to admit or count: run only while admission is off.
            if (!isDeploymentFeatureEnabled("FEATURE_ACTION_ADMISSION")) {
              return await createAndEnqueue();
            }
            return Result.err(
              new FlowRunStartError({
                reason: "admission-refused",
                message: "Flow run actor is unavailable",
              }),
            );
          }
          const started = yield* Result.await(
            Result.tryPromise({
              try: async () =>
                await kickoff({
                  organizationId,
                  userId: brandPersistedUserId(actorId),
                  organizationStateDb: async (run) =>
                    (await safeDb(run)).unwrap(
                      "Flow run admission state database must be available.",
                    ),
                  actionKind: QUEUED_ACTION_KIND.flow,
                  logicalPhaseId: runId,
                  run: createAndEnqueue,
                }),
              catch: (cause) =>
                ActionAdmissionError.is(cause)
                  ? cause
                  : new FlowRunStartError({
                      reason: "admission-refused",
                      message: "Flow action admission refused",
                      cause,
                    }),
            }),
          );
          return started;
        }),
    );
  });
};
