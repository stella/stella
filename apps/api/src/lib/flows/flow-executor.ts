import { panic, Result, TaggedError } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  lt,
  TransactionRollbackError,
} from "drizzle-orm";

import {
  FLOW_REVIEW_STEP_CHANGED_CODE,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { todayFor } from "@stll/time";

import type { rootDb, Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db";
import { abortTransaction, resultTx } from "@/api/db/safe-db";
import {
  entities,
  flowRuns,
  flowRunSteps,
  WORK_OBLIGATION_SOURCE,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { resolveCaching } from "@/api/lib/ai-config";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { orgAIConfigStatusError } from "@/api/lib/ai-config-response";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerTextDeps,
  generateCustomerText,
} from "@/api/lib/ai-execution/customer-completion";
import {
  aiWorkSettings,
  requireMemberAIAccess,
} from "@/api/lib/ai-execution/member-ai-access";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { FLOW_RUN_TRANSITIONS_V1 } from "@/api/lib/db/flow-run-transition-spec";
import {
  hasCurrentActiveWorkspaceMemberPermission,
  requireCurrentActiveWorkspaceMemberPermission,
} from "@/api/lib/db/member-authority";
import { transition } from "@/api/lib/db/transitions";
import {
  loadCurrentExtractedContents,
  loadCurrentExtractedSources,
} from "@/api/lib/document-content-provenance";
import { prepareAuthoredDocument } from "@/api/lib/docx-authoring/organization-letterhead";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { lockWorkspacesForEntityCap } from "@/api/lib/entity-cap-lock";
import { TASK_STATUS } from "@/api/lib/entity-constants";
import { applicationErrorMessage } from "@/api/lib/errors/application-error-message";
import { FlowStepError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import {
  flowRunCompletedNotification,
  resolveActorUserId,
} from "@/api/lib/flows/flow-run-actor";
import { flowRunAuditExecution } from "@/api/lib/flows/flow-run-audit-execution";
import { notifyFlowRunActorOfCompletion } from "@/api/lib/flows/flow-run-completion-notice";
import {
  broadcastFlowRunUpdate,
  type FlowRunUpdatePayload,
} from "@/api/lib/flows/flow-run-events";
import type { FlowStepJobData } from "@/api/lib/flows/flow-run-queue";
import { enqueueFlowStep } from "@/api/lib/flows/flow-run-queue";
import {
  advanceAfterStep,
  canReviewFlowRun,
  isTerminalFlowRunStatus,
  resolveReviewGateTransition,
} from "@/api/lib/flows/flow-run-transitions";
import {
  FLOW_AI_STEP_MAX_OUTPUT_TOKENS,
  FLOW_DOCUMENT_CONTEXT_CHAR_CAP,
  FLOW_STEP_OUTPUT_CONTEXT_CHAR_CAP,
  MAX_FLOW_STEPS,
} from "@/api/lib/flows/flow-types";
import type {
  FlowReviewDecision,
  FlowRunStatus,
  FlowStep,
  FlowStepOutput,
  FlowTriggerSource,
} from "@/api/lib/flows/flow-types";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import {
  createNotificationsInTransaction,
  pingNotificationRecipients,
} from "@/api/lib/notifications/notifications";
import type { NotificationPing } from "@/api/lib/notifications/notifications";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { readWorkspaceOrganizationTimeZone } from "@/api/lib/organization-time-zone";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { brandPersistedFlowRunId } from "@/api/lib/safe-id-boundaries";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { generateTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import { deployedTaskFeatures } from "@/api/lib/tasks/deployment-features";
import type { TaskDeploymentFeatures } from "@/api/lib/tasks/deployment-features";
import { workTask } from "@/api/lib/tasks/work-task";
import { lockWorkObligation } from "@/api/lib/work-obligations/lock-work-obligation";
import { settleWorkObligation } from "@/api/lib/work-obligations/settle-work-obligation";
import { WORK_OBLIGATION_SOURCE_SETTLEMENT } from "@/api/lib/work-obligations/transitions";
import {
  type AuthorizedWorkspaceIds,
  authorizedWorkspaceIds,
} from "@/api/lib/workspaces/authorized-workspace-ids";
/**
 * The flow run engine. `executeFlowStep` runs one step of one run per BullMQ
 * job (throwing to trigger the queue's retry/backoff, since the queue boundary
 * is where throw-to-retry is the framework contract). `resolveFlowReviewGate`
 * and `cancelFlowRun` are request-time services consumed by the API handlers.
 */

const FLOW_AI_GENERATION_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * The value of a step's failable call, or the step failure that carries its
 * error: the one place a step turns a `Result` into the throw-to-retry the
 * queue boundary expects.
 */
const unwrapOrFlowStepError = <T>(
  result: Result<T, unknown>,
  message: string,
): T => {
  if (Result.isError(result)) {
    throw new FlowStepError({ message, cause: result.error });
  }
  return result.value;
};

export { FlowStepError } from "@/api/lib/errors/tagged-errors";

/**
 * The completion notice for a run a reviewer finished could not be filed.
 * The review has already committed, so this is observed, not answered.
 */
class FlowRunCompletionNoticeError extends TaggedError(
  "FlowRunCompletionNoticeError",
)<{
  message: string;
  cause: unknown;
  organizationId: SafeId<"organization">;
  runId: SafeId<"flowRun">;
  workspaceId: SafeId<"workspace">;
}> {}

const FLOW_RUN_COMPLETION_NOTICE_SINK = failureSink({
  event: "flow_run.completion_notice_failed",
  expected: [],
});

// ── Per-job step execution (queue side) ─────────────────

/**
 * Execute one step of a run. Idempotent: a retry after a successful step (or a
 * run that has since been cancelled/failed) no-ops. Throws on failure so the
 * BullMQ worker retries; the run is only flipped to `failed` from the worker's
 * final-attempt `failed` handler (`failFlowRunFromWorker`).
 */
type FlowScopedDbOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceIds: SafeId<"workspace">[];
};
type MakeFlowScopedDb = (options: FlowScopedDbOptions) => ScopedDb;
type MakeFlowSafeDb = (options: FlowScopedDbOptions) => SafeDb;

export const executeFlowStep = async (
  { runId: rawRunId, stepIndex }: FlowStepJobData,
  signal: AbortSignal,
  {
    admission,
    database,
    generateTextForTask = generateTanStackTextForTask,
    completionDeps = customerCompletionDeps,
    makeScopedDb,
    makeSafeDb,
    inputDb,
    enqueueStep = enqueueFlowStep,
    broadcastUpdate = broadcastFlowRunUpdate,
    pingRecipients = pingNotificationRecipients,
    createEntity = createEntityFromBuffer,
    loadAISettings = loadOrgSettingsForAuth,
    taskFeatures = deployedTaskFeatures(),
    flushSearchRepairs = flushEntitySearchRepairs,
  }: {
    /**
     * The step job's admission. Null only when the worker found no tenant or
     * actor for the run, which the scope check below refuses before any step.
     */
    admission: ModelDispatchAdmission | null;
    /** The worker's connection, for the run, step and scope reads. */
    database: Pick<typeof rootDb, "query">;
    /** External model-dispatch boundary; supplied by focused integration tests. */
    generateTextForTask?: typeof generateTanStackTextForTask | undefined;
    /** Completion routing boundary; supplied by focused tests. */
    completionDeps?:
      | ((
          safeDb: SafeDb,
        ) => CustomerCompletionDeps &
          Partial<Pick<CustomerTextDeps, "generateText">>)
      | undefined;
    makeScopedDb: MakeFlowScopedDb;
    makeSafeDb?: MakeFlowSafeDb | undefined;
    /** Membership-scoped handle for reading input documents under the requester's current access. */
    inputDb?: ScopedDb | undefined;
    enqueueStep?: typeof enqueueFlowStep | undefined;
    broadcastUpdate?: typeof broadcastFlowRunUpdate | undefined;
    /** Delivers the notifications a step files once its write has committed. */
    pingRecipients?: typeof pingNotificationRecipients | undefined;
    createEntity?: typeof createEntityFromBuffer | undefined;
    loadAISettings?: typeof loadOrgSettingsForAuth | undefined;
    /** Which task features the deployment enables; tests pin it. */
    taskFeatures?: TaskDeploymentFeatures | undefined;
    flushSearchRepairs?: typeof flushEntitySearchRepairs | undefined;
  },
): Promise<void> => {
  const runId = brandPersistedFlowRunId(rawRunId);
  const run = await loadRun(runId, database);
  if (!run) {
    logger.warn("flow.run_missing", { runId, stepIndex: String(stepIndex) });
    return;
  }
  if (isTerminalFlowRunStatus(run.status)) {
    // Cancelled/failed/completed run: a queued step must not resurrect it.
    return;
  }

  const step = await loadStep(runId, stepIndex, database);
  if (!step) {
    return panic("flow run step row missing for an in-flight run");
  }
  if (step.status === "completed" || step.status === "skipped") {
    return; // A retry after this step already finished.
  }

  const stepDef = run.definitionSnapshot.steps.at(stepIndex);
  if (!stepDef) {
    return panic("flow step index out of snapshot bounds");
  }

  const scope = await resolveRunScope(run, database);
  if (scope.actorUserId === null) {
    // The trigger guarantees an actor before starting an automated run; a null
    // here means the definition's author was deleted mid-flight. Fail cleanly
    // with a TaggedError (never a panic) so the worker finalizes the run.
    throw new FlowStepError({
      message:
        "The user who owns this automated flow was removed; the run cannot continue.",
    });
  }
  const actorUserId = scope.actorUserId;
  const scopedDb = makeScopedDb({
    organizationId: scope.organizationId,
    userId: actorUserId,
    workspaceIds: [run.workspaceId],
  });

  signal.throwIfAborted();

  // Mark the step (and run) running. Broadcast so the UI shows progress.
  const startedPayload = await scopedDb(async (tx) => {
    const currentlyAuthorized = await hasCurrentActiveWorkspaceMemberPermission(
      {
        db: tx,
        organizationId: scope.organizationId,
        workspaceId: run.workspaceId,
        userId: actorUserId,
        permissions: { flow: ["run"] },
      },
    );
    if (!currentlyAuthorized) {
      abortTransaction(
        new FlowStepError({
          message: "The workflow actor is no longer authorized in this matter.",
        }),
      );
    }
    const current = await lockRunAndCurrentStep(tx, {
      workspaceId: run.workspaceId,
      runId,
    });
    if (
      current === undefined ||
      isTerminalFlowRunStatus(current.run.status) ||
      current.run.currentStepIndex !== stepIndex ||
      current.step?.status === "completed" ||
      current.step?.status === "skipped" ||
      current.step?.status === "awaiting_review"
    ) {
      return null;
    }
    const startedAt = new Date();
    await tx
      .update(flowRunSteps)
      .set({ status: "running", startedAt })
      .where(
        and(eq(flowRunSteps.runId, runId), eq(flowRunSteps.index, stepIndex)),
      );
    await tx
      .update(flowRuns)
      .set({
        status: "running",
        // A run starts when it leaves `pending`; later steps keep that time.
        ...(current.run.status === "pending" ? { startedAt } : {}),
      })
      .where(eq(flowRuns.id, runId));
    return await readRunProgress(tx, runId);
  });
  if (startedPayload === null) {
    return;
  }
  broadcastUpdate(run.workspaceId, startedPayload);

  switch (stepDef.kind) {
    case "review-gate":
      await pauseAtReviewGate({
        run,
        stepIndex,
        stepDef,
        organizationId: scope.organizationId,
        actorUserId,
        scopedDb,
        broadcastUpdate,
        pingRecipients,
        taskFeatures,
        flushSearchRepairs,
      });
      return;
    case "ai": {
      const output = await runAiStep({
        admission:
          admission ??
          panic("flow ai step reached without the step job's admission"),
        stepDef,
        stepIndex,
        run,
        organizationId: scope.organizationId,
        actorUserId,
        scopedDb,
        inputDb: inputDb ?? scopedDb,
        safeDb: (makeSafeDb ?? panic("flow ai step requires makeSafeDb"))({
          organizationId: scope.organizationId,
          userId: actorUserId,
          workspaceIds: [run.workspaceId],
        }),
        signal,
        dispatchText: async (options) => await generateTextForTask(options),
        completionDeps,
        loadAISettings,
      });
      await completeStepAndAdvance({
        runId,
        stepIndex,
        stepCount: run.definitionSnapshot.steps.length,
        output,
        workspaceId: run.workspaceId,
        organizationId: scope.organizationId,
        actorUserId,
        flowName: run.definitionSnapshot.name,
        scopedDb,
        broadcastUpdate,
        pingRecipients,
        enqueueStep,
      });
      return;
    }
    case "create-document": {
      await runCreateDocumentStep({
        stepDef,
        stepIndex,
        run,
        organizationId: scope.organizationId,
        actorUserId,
        scopedDb,
        createEntity,
        broadcastUpdate,
        pingRecipients,
        enqueueStep,
      });
      return;
    }
    default:
      return panic("unhandled flow step kind");
  }
};

type LoadedRun = {
  id: SafeId<"flowRun">;
  workspaceId: SafeId<"workspace">;
  definitionId: SafeId<"flowDefinition"> | null;
  status: FlowRunStatus;
  currentStepIndex: number;
  triggerSource: FlowTriggerSource;
  inputEntityIds: SafeId<"entity">[];
  definitionSnapshot: { name: string; steps: FlowStep[] };
};

const loadRun = async (
  runId: SafeId<"flowRun">,
  database: Pick<typeof rootDb, "query">,
): Promise<LoadedRun | null> => {
  const row = await database.query.flowRuns.findFirst({
    where: { id: { eq: runId } },
    columns: {
      id: true,
      workspaceId: true,
      definitionId: true,
      status: true,
      currentStepIndex: true,
      triggerSource: true,
      inputEntityIds: true,
      definitionSnapshot: true,
    },
  });
  return row ?? null;
};

const loadStep = (
  runId: SafeId<"flowRun">,
  stepIndex: number,
  database: Pick<typeof rootDb, "query">,
) =>
  database.query.flowRunSteps.findFirst({
    where: {
      runId: { eq: runId },
      index: { eq: stepIndex },
    },
    columns: { id: true, kind: true, status: true },
  });

type RunScope = {
  organizationId: SafeId<"organization">;
  // `null` only for an automated run whose definition author was deleted after
  // the run started; the trigger guarantees a non-null actor at start time.
  actorUserId: SafeId<"user"> | null;
};

const resolveRunScope = async (
  run: LoadedRun,
  database: Pick<typeof rootDb, "query">,
): Promise<RunScope> => {
  const workspace = await database.query.workspaces.findFirst({
    where: { id: { eq: run.workspaceId } },
    columns: { organizationId: true },
  });
  if (!workspace) {
    return panic("flow run references a workspace that no longer exists");
  }
  return {
    organizationId: workspace.organizationId,
    actorUserId: await resolveActorUserId(run, database),
  };
};

// ── Step executors ──────────────────────────────────────

/** An automated run has only the cloud, which the settings must allow. */
const requireCloudAIConfig = (
  status: OrgAIConfigStatus,
): Result<void, HandlerError> => {
  const refused = orgAIConfigStatusError(status);
  return refused === null ? Result.ok(undefined) : Result.err(refused);
};

type RunAiStepArgs = {
  admission: ModelDispatchAdmission;
  stepDef: Extract<FlowStep, { kind: "ai" }>;
  stepIndex: number;
  run: LoadedRun;
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
  scopedDb: ScopedDb;
  inputDb: ScopedDb;
  safeDb: SafeDb;
  signal: AbortSignal;
  dispatchText: typeof generateTanStackTextForTask;
  completionDeps: (
    safeDb: SafeDb,
  ) => CustomerCompletionDeps & Partial<Pick<CustomerTextDeps, "generateText">>;
  loadAISettings: typeof loadOrgSettingsForAuth;
};

const FLOW_AI_SYSTEM_PROMPT =
  "You are a legal-workflow step executor. Follow the step instruction using the provided prior outputs and documents. Respond in Markdown with only the requested content, no preamble.";

const runAiStep = async ({
  admission,
  stepDef,
  stepIndex,
  run,
  organizationId,
  actorUserId,
  scopedDb,
  inputDb,
  safeDb,
  signal,
  dispatchText,
  completionDeps,
  loadAISettings,
}: RunAiStepArgs): Promise<FlowStepOutput> => {
  const priorOutputs = await scopedDb(
    async (tx) => await readPriorAiMarkdown(tx, run.id, stepIndex),
  );
  const documents = stepDef.includeDocuments
    ? await loadInputDocuments({
        scopedDb: inputDb,
        organizationId,
        workspaceIds: await inputDb(async (tx) =>
          (
            await authorizedWorkspaceIds(tx, {
              organizationId,
              workspaceIds: [run.workspaceId],
            })
          ).unwrap("The scoped workspace authorization read must succeed"),
        ),
        entityIds: run.inputEntityIds,
      })
    : [];

  const prompt = buildAiStepPrompt({
    instruction: stepDef.prompt,
    priorOutputs,
    documents,
  });

  const { orgAIConfig, orgAIConfigStatus, managedAIResidency } = aiWorkSettings(
    await scopedDb(
      async (tx) =>
        await loadAISettings(tx, { organizationId, userId: actorUserId }),
    ),
  );
  const manual = run.triggerSource.type === "manual";
  // A manual run's step may run on the member's computer, which needs no
  // cloud model; an automated one has only the cloud.
  unwrapOrFlowStepError(
    manual
      ? await requireMemberAIAccess({
          organizationId,
          orgAIConfigStatus,
          safeDb,
          userId: actorUserId,
        })
      : requireCloudAIConfig(orgAIConfigStatus),
    "AI is not available for this organization.",
  );
  // Every step settles against the organization's usage as it runs; the
  // initiator pre-flighted the whole run's estimate under the same action
  // type before enqueueing it.
  const analytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    feature: "flows.ai-step",
    modelTask: "chat",
    orgAIConfig,
    modelTier: admission.modelTier,
    properties: {
      organization_id: organizationId,
      workspace_id: run.workspaceId,
      step_index: stepIndex,
    },
    traceId: Bun.randomUUIDv7(),
    usageMetering: {
      actionType: "background",
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId: actorUserId,
      workspaceId: run.workspaceId,
    },
  });

  // Inputs and configuration can take time to assemble. Recheck immediately
  // before the model boundary so a committed role, matter-access, or lifecycle
  // change since step claim prevents new model work.
  unwrapOrFlowStepError(
    await safeDb(async (tx) => {
      await requireCurrentActiveWorkspaceMemberPermission({
        db: tx,
        organizationId,
        workspaceId: run.workspaceId,
        userId: actorUserId,
        permissions: { flow: ["run"] },
      });
    }),
    "The workflow actor is no longer authorized in this matter.",
  );

  // Runs on the acting member's connected desktop for manually triggered runs,
  // falling back to cloud (`dispatchText`) when offline. Automated/scheduled
  // runs always use cloud so unattended jobs never consume the definition
  // author's personal desktop subscription. No tools are ever passed.
  const textOptions = {
    userId: admission.userId,
    dataClass: "customer" as const,
    task: "chat" as const,
    organizationId,
    admission,
    tenantWorkspaceIds: [run.workspaceId],
    orgAIConfig,
    orgAIConfigStatus,
    storedChat: null,
    managedAIResidency,
    analytics,
    system: FLOW_AI_SYSTEM_PROMPT,
    prompt,
    finishPolicy: "require-complete" as const,
    // Enforced, not advisory: the initiator's estimate assumes this per
    // step, so the run cannot settle above what it was admitted for.
    maxOutputTokens: FLOW_AI_STEP_MAX_OUTPUT_TOKENS,
    caching: resolveCaching({
      promptCachingEnabled: false,
      task: "chat",
      scopeKey: organizationId,
    }),
    serviceTier: "standard" as const,
    abortSignal: signal,
    deadlineMs: FLOW_AI_GENERATION_TIMEOUT_MS,
  };
  const markdown = manual
    ? (
        await generateCustomerText(textOptions, {
          generateText: async (cloud) => await dispatchText(cloud),
          ...completionDeps(safeDb),
        })
      ).text
    : await dispatchText(textOptions);

  return { kind: "ai", markdown };
};

type FlowStepDocument = { label: string; text: string };

const capText = (value: string, cap: number): string =>
  value.length <= cap ? value : value.slice(0, cap);

const buildAiStepPrompt = ({
  instruction,
  priorOutputs,
  documents,
}: {
  instruction: string;
  priorOutputs: string[];
  documents: FlowStepDocument[];
}): string => {
  const sections: string[] = [`# Instruction\n\n${instruction}`];

  if (priorOutputs.length > 0) {
    const rendered = priorOutputs
      .map(
        (markdown, i) =>
          `## Prior step ${String(i + 1)}\n\n${capText(markdown, FLOW_STEP_OUTPUT_CONTEXT_CHAR_CAP)}`,
      )
      .join("\n\n");
    sections.push(`# Prior step outputs\n\n${rendered}`);
  }

  if (documents.length > 0) {
    const rendered = documents
      .map(
        (doc) =>
          `## ${doc.label}\n\n${capText(doc.text, FLOW_DOCUMENT_CONTEXT_CHAR_CAP)}`,
      )
      .join("\n\n");
    sections.push(`# Input documents\n\n${rendered}`);
  }

  return sections.join("\n\n");
};

const readPriorAiMarkdown = async (
  tx: Transaction,
  runId: SafeId<"flowRun">,
  stepIndex: number,
): Promise<string[]> => {
  const rows = await tx
    .select({ output: flowRunSteps.output })
    .from(flowRunSteps)
    .where(
      and(
        eq(flowRunSteps.runId, runId),
        lt(flowRunSteps.index, stepIndex),
        eq(flowRunSteps.status, "completed"),
      ),
    )
    .orderBy(asc(flowRunSteps.index))
    // Bounded: a run has at most MAX_FLOW_STEPS step rows (unique (runId,
    // index), snapshot length capped at start).
    .limit(MAX_FLOW_STEPS);

  const markdown: string[] = [];
  for (const row of rows) {
    if (row.output?.kind === "ai") {
      markdown.push(row.output.markdown);
    }
  }
  return markdown;
};

type LoadInputDocumentsOptions = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceIds: AuthorizedWorkspaceIds;
  entityIds: SafeId<"entity">[];
};
export const loadInputDocuments = async ({
  scopedDb,
  organizationId,
  workspaceIds,
  entityIds,
}: LoadInputDocumentsOptions): Promise<FlowStepDocument[]> => {
  if (entityIds.length === 0) {
    return [];
  }

  const refuseUnavailable = async (loadedIds: ReadonlySet<string>) => {
    const missingIds = entityIds.filter((id) => !loadedIds.has(id));
    if (missingIds.length === 0) {
      return;
    }
    const missingEntities = await scopedDb((tx) =>
      tx.query.entities.findMany({
        where: {
          id: { in: missingIds },
          workspaceId: { in: [...workspaceIds] },
        },
        columns: { name: true },
        limit: missingIds.length,
      }),
    );
    const names = missingEntities
      .map((row) => row.name)
      .filter((name) => name.length > 0);
    const named = names.length > 0 ? `: ${names.join(", ")}` : "";
    throw new FlowStepError({
      message: `${missingIds.length} selected input document(s) could not be loaded because their content is not available yet (extraction is still pending or has failed)${named}. Re-run this workflow once the document(s) have finished processing.`,
    });
  };

  // Availability is decided from provenance alone; text is decrypted only for
  // a complete input set, and a document that became unavailable in between
  // gets the same refusal. A data-box file is read like any other input, from
  // its stored text.
  const options = { entityIds, organizationId, workspaceIds };
  const sources = await scopedDb(
    async (tx) => await loadCurrentExtractedSources(tx, options),
  );
  await refuseUnavailable(new Set(sources.map((row) => row.entityId)));
  const available = await scopedDb(
    async (tx) => await loadCurrentExtractedContents(tx, options),
  );
  await refuseUnavailable(new Set(available.map((row) => row.entityId)));
  // The prompt lists documents in the order the run selected them.
  const inputOrder = new Map(entityIds.map((id, index) => [id, index]));
  return available
    .toSorted(
      (a, b) =>
        (inputOrder.get(a.entityId) ?? 0) - (inputOrder.get(b.entityId) ?? 0),
    )
    .map((row) => ({ label: row.name, text: row.text }));
};

/** Records what a run does as its flow, on the author's behalf. */
const flowRunAuditRecorder = ({
  run,
  organizationId,
  actorUserId,
}: {
  run: LoadedRun;
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
}): AuditRecorder =>
  createAuditRecorder({
    execution: {
      ...flowRunAuditExecution({
        triggerSource: run.triggerSource,
        runId: run.id,
        definitionId: run.definitionId,
        definitionName: run.definitionSnapshot.name,
        actorUserId,
      }),
      runId: run.id,
    },
    organizationId,
    workspaceId: run.workspaceId,
    userId: actorUserId,
    request: new Request("http://flow-run.internal/"),
    server: null,
  });

type ReviewTaskSettlement = keyof typeof WORK_OBLIGATION_SOURCE_SETTLEMENT;

/**
 * Settle the task a review gate raised once the gate is decided or the run
 * is cancelled. Under governed workflow the obligation carries the task and
 * is closed from whatever open status it holds; without it the task alone
 * records the outcome. A task already closed (or deleted) is left as it is.
 */
const settleReviewTask = async ({
  tx,
  taskEntityId,
  workspaceId,
  actorUserId,
  action,
  reason,
  recordAuditEvent,
}: {
  tx: Transaction;
  taskEntityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  actorUserId: SafeId<"user">;
  action: ReviewTaskSettlement;
  reason: string | null;
  recordAuditEvent: AuditRecorder;
}): Promise<void> => {
  const settlement = WORK_OBLIGATION_SOURCE_SETTLEMENT[action];
  const obligation = await lockWorkObligation(tx, {
    entityId: taskEntityId,
    workspaceId,
  });
  if (obligation === undefined) {
    await tx
      .update(entities)
      .set({ status: settlement.taskStatus, updatedAt: new Date() })
      .where(
        and(
          eq(entities.id, taskEntityId),
          eq(entities.workspaceId, workspaceId),
          workTask(entities),
          inArray(entities.status, [
            TASK_STATUS.OPEN,
            TASK_STATUS.IN_PROGRESS,
            TASK_STATUS.IN_REVIEW,
          ]),
        ),
      );
    return;
  }
  if (!settlement.from.some((status) => status === obligation.status)) {
    return;
  }
  await settleWorkObligation({
    tx,
    entityId: taskEntityId,
    workspaceId,
    actorUserId,
    action,
    transition: settlement,
    previousStatus: obligation.status,
    reason,
    recordAuditEvent,
  });
};

type RunCreateDocumentArgs = {
  stepDef: Extract<FlowStep, { kind: "create-document" }>;
  stepIndex: number;
  run: LoadedRun;
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
  scopedDb: ScopedDb;
  createEntity: typeof createEntityFromBuffer;
  broadcastUpdate: typeof broadcastFlowRunUpdate;
  pingRecipients: typeof pingNotificationRecipients;
  enqueueStep: typeof enqueueFlowStep;
};

const runCreateDocumentStep = async ({
  stepDef,
  stepIndex,
  run,
  organizationId,
  actorUserId,
  scopedDb,
  createEntity,
  broadcastUpdate,
  pingRecipients,
  enqueueStep,
}: RunCreateDocumentArgs): Promise<void> => {
  const priorMarkdown = await scopedDb(
    async (tx) => await readPriorAiMarkdown(tx, run.id, stepIndex),
  );
  const markdown = priorMarkdown.at(-1);
  if (markdown === undefined) {
    throw new FlowStepError({
      message:
        "The create-document step needs a preceding AI step output to render.",
    });
  }

  const compiled = unwrapOrFlowStepError(
    await markdownToStellaDocx(markdown),
    "The generated content could not be rendered to a document.",
  );
  const docx = unwrapOrFlowStepError(
    await prepareAuthoredDocument({
      scopedDb,
      organizationId,
      document: compiled,
      kind: "generated",
    }),
    "The organization letterhead could not be applied.",
  );

  const recordAuditEvent = flowRunAuditRecorder({
    run,
    organizationId,
    actorUserId,
  });

  const completion: {
    result: Awaited<ReturnType<typeof completeStepInTransaction>> | undefined;
  } = { result: undefined };
  const completionArgs = {
    runId: run.id,
    stepIndex,
    stepCount: run.definitionSnapshot.steps.length,
    workspaceId: run.workspaceId,
    organizationId,
    actorUserId,
    flowName: run.definitionSnapshot.name,
    scopedDb,
    broadcastUpdate,
    pingRecipients,
    enqueueStep,
  };
  const created = await Result.tryPromise({
    try: async () =>
      await createEntity({
        scopedDb,
        organizationId,
        workspaceId: run.workspaceId,
        userId: actorUserId,
        recordAuditEvent,
        buffer: docx,
        // Pass the raw title: `createEntityFromBuffer` sanitizes with
        // `sanitizeFilenamePreservingExtension`, which truncates the base name
        // rather than the extension. Pre-sanitizing with the plain
        // `sanitizeFilename` here would drop the `.docx` for near-max-length titles
        // before the extension-preserving pass could protect it.
        fileName: `${stepDef.documentTitle}.docx`,
        mimeType: DOCX_MIME_TYPE,
        encryption: serverBuiltFileEncryption(),
        authority: {
          type: "current-member",
          authorize: async (tx) => {
            await requireCurrentActiveWorkspaceMemberPermission({
              db: tx,
              organizationId,
              workspaceId: run.workspaceId,
              userId: actorUserId,
              permissions: { entity: ["create"] },
            });
          },
        },
        afterCreate: async (tx, document) => {
          // The entity creator holds the workspace cap lock before this run lock.
          // Keep the artifact and its owning step in the same commit: cancellation
          // or another worker winning the run lock rolls both back.
          completion.result = await completeStepInTransaction(tx, {
            ...completionArgs,
            output: { kind: "create-document", entityId: document.entityId },
          });
          if (completion.result === null) {
            tx.rollback();
          }
        },
      }),
    catch: (cause) => cause,
  });
  if (
    completion.result === null &&
    created.isErr() &&
    created.error instanceof TransactionRollbackError
  ) {
    return;
  }
  unwrapOrFlowStepError(
    Result.flatten(created),
    "The document could not be created for this workspace (entity limit reached or missing file property).",
  );
  if (completion.result === null || completion.result === undefined) {
    panic("Created flow document without its owning step completion");
  }
  await publishCompletedStep(completionArgs, completion.result);
};

// ── Shared transition writers ───────────────────────────

type CompleteStepArgs = {
  runId: SafeId<"flowRun">;
  stepIndex: number;
  stepCount: number;
  output: FlowStepOutput;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
  flowName: string;
  scopedDb: ScopedDb;
  broadcastUpdate: typeof broadcastFlowRunUpdate;
  pingRecipients: typeof pingNotificationRecipients;
  enqueueStep: typeof enqueueFlowStep;
};

const completeStepInTransaction = async (
  tx: Transaction,
  {
    runId,
    stepIndex,
    stepCount,
    output,
    workspaceId,
    organizationId,
    actorUserId,
    flowName,
  }: CompleteStepArgs,
) => {
  const advance = advanceAfterStep({ stepIndex, stepCount });
  const now = new Date();

  const current = await lockRunAndCurrentStep(tx, { workspaceId, runId });
  if (
    current === undefined ||
    isTerminalFlowRunStatus(current.run.status) ||
    current.run.currentStepIndex !== stepIndex ||
    current.step?.status !== "running"
  ) {
    return null;
  }
  await tx
    .update(flowRunSteps)
    .set({ status: "completed", output, finishedAt: now })
    .where(
      and(eq(flowRunSteps.runId, runId), eq(flowRunSteps.index, stepIndex)),
    );

  if (advance.kind !== "finish") {
    await tx
      .update(flowRuns)
      .set({ status: "running", currentStepIndex: advance.nextStepIndex })
      .where(eq(flowRuns.id, runId));
    return { payload: await readRunProgress(tx, runId), pings: [] };
  }

  await tx
    .update(flowRuns)
    .set({ status: "completed", finishedAt: now })
    .where(eq(flowRuns.id, runId));
  // Filed in the same transaction as the terminal status, so the badge and
  // the run can never disagree, and keyed on the run so a redelivered
  // worker job cannot raise it twice.
  const runPings = await createNotificationsInTransaction(
    [
      flowRunCompletedNotification({
        actorUserId,
        flowName,
        organizationId,
        runId,
        workspaceId,
      }),
    ],
    tx,
  );
  return { payload: await readRunProgress(tx, runId), pings: runPings };
};

const publishCompletedStep = async (
  {
    stepCount,
    stepIndex,
    workspaceId,
    runId,
    broadcastUpdate,
    pingRecipients,
    enqueueStep,
  }: Omit<CompleteStepArgs, "output">,
  completed: Awaited<ReturnType<typeof completeStepInTransaction>>,
): Promise<void> => {
  const advance = advanceAfterStep({ stepIndex, stepCount });

  if (completed === null) {
    return;
  }
  const { payload, pings } = completed;
  broadcastUpdate(workspaceId, payload);
  pingRecipients(pings);

  if (advance.kind === "advance") {
    await enqueueStep({ runId, stepIndex: advance.nextStepIndex });
  }
};

const completeStepAndAdvance = async (
  args: CompleteStepArgs,
): Promise<void> => {
  const completed = await args.scopedDb(
    async (tx) => await completeStepInTransaction(tx, args),
  );
  await publishCompletedStep(args, completed);
};

/**
 * Raise the task a review gate hands its reviewer. A manual run's launcher is
 * a member of the matter; the author of an automated definition need not be
 * a member of every matter its trigger reaches. The task can only be
 * assigned to a member, so an outside author gets an unassigned task and the
 * bell notification the gate sends anyway.
 */
const raiseReviewTask = async ({
  tx,
  run,
  stepDef,
  actorUserId,
  features,
  recordAuditEvent,
}: {
  tx: Transaction;
  run: LoadedRun;
  stepDef: Extract<FlowStep, { kind: "review-gate" }>;
  actorUserId: SafeId<"user">;
  features: TaskDeploymentFeatures;
  recordAuditEvent: AuditRecorder;
}): Promise<SafeId<"entity">> => {
  const workspaceId = run.workspaceId;
  const membership = await tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, actorUserId),
      ),
    )
    .limit(1);
  const actorIsMember = membership.length > 0;
  const workingTargetDate = features.governedWorkflow
    ? todayFor(
        await readWorkspaceOrganizationTimeZone(tx, workspaceId),
      ).toString()
    : null;
  const task = await Result.gen(() =>
    createTaskEntityHandler({
      tx,
      workspaceId,
      userId: actorUserId,
      recordAuditEvent,
      body: {
        name: `${run.definitionSnapshot.name} · ${stepDef.name}`,
        assigneeIds: actorIsMember ? [actorUserId] : [],
        ...(features.governedWorkflow
          ? {
              ...(actorIsMember ? { ownerUserId: actorUserId } : {}),
              // A gate is due the moment the run reaches it, on the
              // organization's day.
              workingTargetDate,
            }
          : {}),
      },
      features,
      ...(features.governedWorkflow
        ? {
            workObligationSource: {
              type: WORK_OBLIGATION_SOURCE.FLOW,
              description: null,
            },
          }
        : {}),
    }),
  );
  return unwrapOrFlowStepError(
    task,
    "The review task for this gate could not be created.",
  ).entityId;
};

/**
 * Pause the run at a review gate. The gate raises a task for the run's actor
 * (the launcher, or the definition's author for an automated run) so the
 * decision sits in their task list and, under governed workflow, in My Work;
 * the bell notification stays as the ping. The step keeps the task it raised,
 * and settling either side settles the other.
 */
const pauseAtReviewGate = async ({
  run,
  stepIndex,
  stepDef,
  organizationId,
  actorUserId,
  scopedDb,
  broadcastUpdate,
  pingRecipients,
  taskFeatures,
  flushSearchRepairs,
}: {
  run: LoadedRun;
  stepIndex: number;
  stepDef: Extract<FlowStep, { kind: "review-gate" }>;
  organizationId: SafeId<"organization">;
  actorUserId: SafeId<"user">;
  scopedDb: ScopedDb;
  broadcastUpdate: typeof broadcastFlowRunUpdate;
  pingRecipients: typeof pingNotificationRecipients;
  taskFeatures: TaskDeploymentFeatures;
  flushSearchRepairs: typeof flushEntitySearchRepairs;
}): Promise<void> => {
  const runId = run.id;
  const workspaceId = run.workspaceId;
  const flowName = run.definitionSnapshot.name;
  const recordAuditEvent = flowRunAuditRecorder({
    run,
    organizationId,
    actorUserId,
  });
  const features = taskFeatures;
  const paused = await scopedDb(async (tx) => {
    await lockWorkspacesForEntityCap(tx, [workspaceId]);
    const current = await lockRunAndCurrentStep(tx, { workspaceId, runId });
    if (
      current === undefined ||
      isTerminalFlowRunStatus(current.run.status) ||
      current.run.currentStepIndex !== stepIndex ||
      current.step?.status !== "running"
    ) {
      return null;
    }
    // A redelivered job must not raise a second task: the step keeps the one
    // it already raised and only the status writes below are repeated.
    const stepRows = await tx
      .select({ reviewTaskEntityId: flowRunSteps.reviewTaskEntityId })
      .from(flowRunSteps)
      .where(
        and(eq(flowRunSteps.runId, runId), eq(flowRunSteps.index, stepIndex)),
      )
      .limit(1);
    const existingTaskEntityId = stepRows.at(0)?.reviewTaskEntityId;
    const task = existingTaskEntityId
      ? { type: "reused" as const, entityId: existingTaskEntityId }
      : {
          type: "created" as const,
          entityId: await raiseReviewTask({
            tx,
            run,
            stepDef,
            actorUserId,
            features,
            recordAuditEvent,
          }),
        };
    await tx
      .update(flowRunSteps)
      .set({ status: "awaiting_review", reviewTaskEntityId: task.entityId })
      .where(
        and(eq(flowRunSteps.runId, runId), eq(flowRunSteps.index, stepIndex)),
      );
    await tx
      .update(flowRuns)
      .set({ status: "awaiting_review" })
      .where(eq(flowRuns.id, runId));
    const gatePings = await createNotificationsInTransaction(
      [
        {
          kind: NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL,
          metadata: { flowName },
          entityType: "flow_run",
          entityId: runId,
          workspaceId,
          organizationId,
          userId: actorUserId,
          idempotencyKey: `flow-run-review-gate:${runId}:${stepIndex}`,
        },
      ],
      tx,
    );
    return {
      payload: await readRunProgress(tx, runId),
      pings: gatePings,
      task,
    };
  });
  if (paused === null) {
    return;
  }
  const { payload, pings, task } = paused;
  switch (task.type) {
    case "created":
      broadcastWorkspaceResourceUpdated(
        workspaceId,
        resourceRef({ type: RESOURCE_TYPE.ENTITY, id: task.entityId }),
      );
      break;
    case "reused":
      break;
    default:
      task satisfies never;
      panic(`Unhandled review task: ${String(task)}`);
  }
  broadcastUpdate(workspaceId, payload);
  pingRecipients(pings);
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () =>
        flushSearchRepairs([task.entityId]).catch(
          createErrorCapture(
            handlerErrorContext("pauseAtReviewGate.flushSearchRepairs"),
          ),
        ),
      "flow-executor.flush-search-repairs",
    );
  });
};

const readRunProgress = async (
  tx: Transaction,
  runId: SafeId<"flowRun">,
): Promise<FlowRunUpdatePayload> => {
  const run = await tx
    .select({
      id: flowRuns.id,
      status: flowRuns.status,
      currentStepIndex: flowRuns.currentStepIndex,
    })
    .from(flowRuns)
    .where(eq(flowRuns.id, runId));
  const runRow = run.at(0) ?? panic("flow run vanished mid-transaction");

  const steps = await tx
    .select({ index: flowRunSteps.index, status: flowRunSteps.status })
    .from(flowRunSteps)
    .where(eq(flowRunSteps.runId, runId))
    .orderBy(asc(flowRunSteps.index))
    // Bounded: at most MAX_FLOW_STEPS step rows per run.
    .limit(MAX_FLOW_STEPS);

  return {
    runId: runRow.id,
    status: runRow.status,
    currentStepIndex: runRow.currentStepIndex,
    steps: steps.map((s) => ({ index: s.index, status: s.status })),
  };
};

// ── Worker failure finalization ─────────────────────────

const FLOW_STEP_FAILED_MESSAGE = "Flow step failed";

/**
 * Flip a run (and its current step) to `failed` after the worker exhausts its
 * retries. Reads the run on the worker's connection to recover its
 * workspace/org, then writes through the RLS-scoped handle. A no-op if the run
 * is already terminal.
 */
export const failFlowRunFromWorker = async (
  { runId: rawRunId, stepIndex }: FlowStepJobData,
  error: unknown,
  {
    database,
    makeScopedDb,
    broadcastUpdate = broadcastFlowRunUpdate,
    pingRecipients = pingNotificationRecipients,
  }: {
    /** The worker's connection: the run and scope reads, and the write when the run has no actor left. */
    database: Pick<typeof rootDb, "query" | "transaction">;
    makeScopedDb: MakeFlowScopedDb;
    broadcastUpdate?: typeof broadcastFlowRunUpdate | undefined;
    /** Delivers the failure notification once the write has committed. */
    pingRecipients?: typeof pingNotificationRecipients | undefined;
  },
): Promise<void> => {
  const runId = brandPersistedFlowRunId(rawRunId);
  const run = await loadRun(runId, database);
  if (!run || isTerminalFlowRunStatus(run.status)) {
    return;
  }
  const scope = await resolveRunScope(run, database);
  const message = applicationErrorMessage(error, FLOW_STEP_FAILED_MESSAGE);
  const now = new Date();

  const writeFailure = async (
    tx: Transaction,
  ): Promise<{
    payload: FlowRunUpdatePayload;
    pings: NotificationPing[];
  } | null> => {
    const current = await lockRunAndCurrentStep(tx, {
      workspaceId: run.workspaceId,
      runId,
    });
    if (
      current === undefined ||
      isTerminalFlowRunStatus(current.run.status) ||
      current.run.currentStepIndex !== stepIndex ||
      current.run.status === "awaiting_review" ||
      current.step?.status === "awaiting_review"
    ) {
      return null;
    }
    await tx
      .update(flowRunSteps)
      .set({ status: "failed", error: message, finishedAt: now })
      .where(
        and(eq(flowRunSteps.runId, runId), eq(flowRunSteps.index, stepIndex)),
      );
    await tx
      .update(flowRuns)
      .set({ status: "failed", error: message, finishedAt: now })
      .where(eq(flowRuns.id, runId));
    const actorUserId = scope.actorUserId;
    const pings =
      actorUserId === null
        ? []
        : await createNotificationsInTransaction(
            [
              {
                kind: NOTIFICATION_KIND.FLOW_RUN_FAILED,
                metadata: { flowName: run.definitionSnapshot.name },
                entityType: "flow_run",
                entityId: runId,
                workspaceId: run.workspaceId,
                organizationId: scope.organizationId,
                userId: actorUserId,
                idempotencyKey: `flow-run-failed:${runId}`,
              },
            ],
            tx,
          );
    return { payload: await readRunProgress(tx, runId), pings };
  };

  // A null actor (automated run whose author was deleted) has no RLS-scoped
  // handle to write through; write on the worker's own connection so the run
  // still finalizes instead of being stranded non-terminal.
  const failed =
    scope.actorUserId === null
      ? await database.transaction(writeFailure)
      : await makeScopedDb({
          organizationId: scope.organizationId,
          userId: scope.actorUserId,
          workspaceIds: [run.workspaceId],
        })(writeFailure);
  if (failed === null) {
    return;
  }
  const { payload, pings } = failed;
  broadcastUpdate(run.workspaceId, payload);
  pingRecipients(pings);
};

// ── Request-time services (handler side) ────────────────

/** Run status a review gate resolves the run to, by transition kind. */
const reviewGateNextStatus = (
  kind: "cancel" | "finish" | "advance",
): FlowRunStatus => {
  if (kind === "cancel") {
    return "cancelled";
  }
  if (kind === "finish") {
    return "completed";
  }
  return "running";
};

export type FlowRunActionResult = {
  runId: SafeId<"flowRun">;
  status: FlowRunStatus;
};

export type ResolveFlowReviewGateOptions = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  runId: SafeId<"flowRun">;
  /** The step decided; refused unless the run waits on it. */
  stepIndex: number;
  userId: SafeId<"user">;
  decision: FlowReviewDecision;
  note: string | null;
  /** Records the review task's settlement as the reviewer's own act. */
  recordAuditEvent: AuditRecorder;
};

type LockRunAndCurrentStepOptions = {
  workspaceId: SafeId<"workspace">;
  runId: SafeId<"flowRun">;
};

/**
 * Existing workflow rows lock workspace → run → current step → obligation →
 * entity. Taking the workspace FK lock first also covers repeated entity
 * updates and field inserts inside an outer Kanban transaction. KEY SHARE
 * allows independent runs in one workspace to progress concurrently; creators
 * already hold the stronger workspace cap lock before entering this helper.
 */
const lockRunAndCurrentStep = async (
  tx: Transaction,
  { workspaceId, runId }: LockRunAndCurrentStepOptions,
) => {
  await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1)
    .for("key share");
  const runs = await tx
    .select()
    .from(flowRuns)
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.workspaceId, workspaceId)))
    .limit(1)
    .for("update");
  const run = runs.at(0);
  if (!run) {
    return undefined;
  }
  const steps = await tx
    .select()
    .from(flowRunSteps)
    .where(
      and(
        eq(flowRunSteps.runId, runId),
        eq(flowRunSteps.workspaceId, workspaceId),
        eq(flowRunSteps.index, run.currentStepIndex),
      ),
    )
    .limit(1)
    .for("update");
  return { run, step: steps.at(0) };
};

const reviewStepChanged = (message: string) =>
  new HandlerError({
    status: 409,
    code: FLOW_REVIEW_STEP_CHANGED_CODE,
    message,
    hint:
      "Read the run with flows.runs.get. If it is awaiting review, check its " +
      "current step and send that step's index as stepIndex.",
  });

/**
 * Record a reviewer's decision on the run's current review gate and either
 * advance to the next step (approved) or cancel the run (rejected). Scoped to
 * the caller's workspace via the handler's `safeDb`.
 */
export const resolveFlowReviewGate = async (
  {
    safeDb,
    workspaceId,
    organizationId,
    runId,
    stepIndex,
    userId,
    decision,
    note,
    recordAuditEvent,
  }: ResolveFlowReviewGateOptions,
  {
    broadcastUpdate = broadcastFlowRunUpdate,
    enqueueStep = enqueueFlowStep,
    notifyRunCompleted = notifyFlowRunActorOfCompletion,
  }: {
    broadcastUpdate?: typeof broadcastFlowRunUpdate;
    enqueueStep?: typeof enqueueFlowStep;
    /**
     * Files the completion pointer for the run's actor, who is usually not the
     * reviewer: a cross-user operation the caller's scope cannot perform.
     * An enclosing transaction collects the notice and files it after commit.
     */
    notifyRunCompleted?: (
      notice: Parameters<typeof notifyFlowRunActorOfCompletion>[0],
    ) => void | Promise<void>;
  } = {},
): Promise<Result<FlowRunActionResult, HandlerError | SafeDbError>> =>
  await Result.gen(async function* () {
    const result = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const current = await lockRunAndCurrentStep(tx, { workspaceId, runId });
        if (current === undefined) {
          return Result.err(
            new HandlerError({
              status: 404,
              message: "Flow run not found",
            }),
          );
        }
        const { run, step } = current;
        if (!canReviewFlowRun(run.status)) {
          return Result.err(
            reviewStepChanged("This run is not awaiting review."),
          );
        }
        if (
          !step ||
          step.kind !== "review-gate" ||
          step.status !== "awaiting_review" ||
          step.index !== stepIndex
        ) {
          return Result.err(
            reviewStepChanged("This review step is no longer open."),
          );
        }
        const resolution = resolveReviewGateTransition({
          decision,
          stepIndex,
          stepCount: run.definitionSnapshot.steps.length,
        });
        const output: FlowStepOutput = {
          kind: "review-gate",
          decision,
          userId,
          note,
        };
        const now = new Date();
        await tx
          .update(flowRunSteps)
          .set({ status: "completed", output, finishedAt: now })
          .where(
            and(
              eq(flowRunSteps.runId, runId),
              eq(flowRunSteps.index, stepIndex),
            ),
          );

        if (step.reviewTaskEntityId !== null) {
          // Either decision fulfils the task the gate raised; the decision
          // itself lives on the step.
          await settleReviewTask({
            tx,
            taskEntityId: step.reviewTaskEntityId,
            workspaceId,
            actorUserId: userId,
            action: "complete",
            reason: note,
            recordAuditEvent,
          });
        }

        const nextStatus = reviewGateNextStatus(resolution.kind);

        await tx
          .update(flowRuns)
          .set({
            status: nextStatus,
            ...(resolution.kind === "advance"
              ? { currentStepIndex: resolution.nextStepIndex }
              : { finishedAt: now }),
          })
          .where(eq(flowRuns.id, runId));

        // Mark abandoned steps skipped when the decision is terminal. The
        // just-resolved gate is completed above and therefore excluded.
        if (resolution.kind !== "advance") {
          await tx
            .update(flowRunSteps)
            .set({ status: "skipped", finishedAt: now })
            .where(
              and(
                eq(flowRunSteps.runId, runId),
                inArray(flowRunSteps.status, [
                  "pending",
                  "running",
                  "awaiting_review",
                ]),
              ),
            );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.REVIEW,
          resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
          resourceId: runId,
          changes: { review: { old: null, new: { decision } } },
        });

        return Result.ok({
          run,
          resolution,
          nextStatus,
          payload: await readRunProgress(tx, runId),
        });
      }),
    );

    const { run, resolution } = result;
    broadcastUpdate(workspaceId, result.payload);

    // Approving the last gate is the run's other terminal path: the worker
    // never sees it, so without this the advertised completion pointer would
    // exist only for runs whose last step was not a review gate. Addressed to
    // the run's actor, who is usually not the reviewer, so it cannot be
    // written under the reviewer's own scope; the run-derived key makes it a
    // no-op if `completeStepAndAdvance` also reaches it. The review and its
    // audit event commit before the notice is filed (an outer transaction
    // defers its callback until commit), so a notice that cannot be filed is
    // observed and the reviewer still gets the completed run: failing here
    // would answer an error for a decision that stands, and a retry would find
    // the run no longer awaiting review.
    if (resolution.kind === "finish") {
      const noticeFiled = await Result.tryPromise({
        try: async () =>
          await notifyRunCompleted({
            run,
            flowName: run.definitionSnapshot.name,
            organizationId,
            runId,
            workspaceId,
          }),
        catch: (cause) =>
          new FlowRunCompletionNoticeError({
            message: "Could not file the completion notice for a reviewed run",
            cause,
            organizationId,
            runId,
            workspaceId,
          }),
      });
      if (Result.isError(noticeFiled)) {
        observeFailure(noticeFiled.error, {
          sink: FLOW_RUN_COMPLETION_NOTICE_SINK,
          ctx: { organizationId, runId, workspaceId },
        });
      }
    }

    if (resolution.kind === "advance") {
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await enqueueStep({
              runId,
              stepIndex: resolution.nextStepIndex,
            }),
          catch: (cause) =>
            new HandlerError({
              status: 500,
              message: "Could not enqueue the next flow step.",
              cause,
            }),
        }),
      );
    }

    return Result.ok({ runId, status: result.nextStatus });
  });

export type CancelFlowRunOptions = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  runId: SafeId<"flowRun">;
  userId: SafeId<"user">;
  /** Records cancellation of the run and any open review task as the caller's act. */
  recordAuditEvent: AuditRecorder;
};

/**
 * Cancel a non-terminal run. Any queued step job is not removed here; the
 * executor's terminal-status guard makes it a no-op when it dequeues.
 */
export const cancelFlowRun = async ({
  safeDb,
  workspaceId,
  runId,
  userId,
  recordAuditEvent,
}: CancelFlowRunOptions): Promise<
  Result<FlowRunActionResult, HandlerError | SafeDbError>
> =>
  await Result.gen(async function* () {
    const run = yield* Result.await(
      safeDb((tx) =>
        tx.query.flowRuns.findFirst({
          where: { id: { eq: runId }, workspaceId: { eq: workspaceId } },
          columns: { id: true, status: true, currentStepIndex: true },
        }),
      ),
    );
    if (!run) {
      return Result.err(
        new HandlerError({ status: 404, message: "Flow run not found" }),
      );
    }
    if (isTerminalFlowRunStatus(run.status)) {
      return Result.err(
        new HandlerError({
          status: 409,
          message: "This run has already finished.",
        }),
      );
    }

    const now = new Date();
    const payload = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const current = await lockRunAndCurrentStep(tx, { workspaceId, runId });
        if (current === undefined) {
          return Result.err(
            new HandlerError({
              status: 404,
              message: "Flow run not found",
            }),
          );
        }
        const changedBeforeCancellation = new HandlerError({
          status: 409,
          message: "This run changed before it could be cancelled.",
        });
        // Progressing work remains cancellable. A request that observed an
        // open gate cannot replace a decision committed while it waited.
        if (
          isTerminalFlowRunStatus(current.run.status) ||
          (run.status === "awaiting_review" &&
            current.run.status !== "awaiting_review")
        ) {
          return Result.err(changedBeforeCancellation);
        }
        const cancellation = await transition({
          tx,
          spec: FLOW_RUN_TRANSITIONS_V1,
          id: runId,
          options: {
            from: [current.run.status],
            to: "cancelled",
            set: { finishedAt: now },
          },
          recordTransitionAuditEvent: async (auditTx, row) => {
            await recordAuditEvent(auditTx, {
              action: AUDIT_ACTION.CANCEL,
              resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
              resourceId: row.id,
            });
          },
        });
        if (cancellation.type === "stale") {
          return Result.err(changedBeforeCancellation);
        }
        // Any not-yet-terminal step is abandoned, and the task an open gate
        // raised is withdrawn with it.
        const abandoned = await tx
          .update(flowRunSteps)
          .set({ status: "skipped", finishedAt: now })
          .where(
            and(
              eq(flowRunSteps.runId, runId),
              inArray(flowRunSteps.status, [
                "pending",
                "running",
                "awaiting_review",
              ]),
            ),
          )
          .returning({ reviewTaskEntityId: flowRunSteps.reviewTaskEntityId });
        for (const step of abandoned) {
          if (step.reviewTaskEntityId === null) {
            continue;
          }
          // db-await-in-loop: each review task takes its own work-obligation row lock inside the transaction
          await settleReviewTask({
            tx,
            taskEntityId: step.reviewTaskEntityId,
            workspaceId,
            actorUserId: userId,
            action: "cancel",
            reason: null,
            recordAuditEvent,
          });
        }
        return Result.ok(await readRunProgress(tx, runId));
      }),
    );

    broadcastFlowRunUpdate(workspaceId, payload);
    return Result.ok({ runId, status: "cancelled" as const });
  });
