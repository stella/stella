import { panic, Result } from "better-result";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { CHAT_TITLE_SOURCE } from "@/api/db/schema";
import type { FlushChatSearchRepairs } from "@/api/handlers/chat/chat-message-persistence";
import { readThreadTitleInput } from "@/api/handlers/chat/thread-title-input";
import {
  buildThreadTitlePrompt,
  cleanGeneratedTitle,
  TITLE_FINISH_POLICY,
  TITLE_MAX_OUTPUT_TOKENS,
} from "@/api/handlers/chat/thread-title-prompt";
import {
  type ChatSideModels,
  recordSkippedSideWork,
} from "@/api/handlers/chat/turn-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { type OrgAIConfig, resolveCaching } from "@/api/lib/ai-config";
import { isUnanticipatedAIFailure } from "@/api/lib/ai-error";
import type { CallCloudOptions } from "@/api/lib/ai-execution/action-place";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerTextDeps,
  generateCustomerText,
} from "@/api/lib/ai-execution/customer-completion";
import { recordAIExecution } from "@/api/lib/ai-execution/execution-records";
import {
  generateArtefact,
  projectArtefactText,
  writeThreadArtefactTitle,
} from "@/api/lib/ai-generation/provenance";
import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DEFAULT_MANAGED_AI_RESIDENCY,
  type ManagedAIResidency,
} from "@/api/lib/chat/ai-data-policy";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { generateTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";
import { noMatter } from "@/api/lib/usage/usage-attribution";

const TITLE_GENERATION_TIMEOUT_MS = 10_000;

/**
 * A title runs on the standard tier: the reader sees it the moment the first
 * turn ends, and a deferred tier bounds no latency at all, so a title queued
 * there outlives its deadline and is never written. Read by the
 * structured-output request settings test.
 *
 * @public
 */
export const TITLE_SERVICE_TIER = "standard";

const SEND_MODE_READ_FAILED_SINK = failureSink({
  event: "chat.thread_title.send_mode_read_failed",
  expected: [],
});

const TITLE_ADMISSION_FAILED = failureSink({
  event: "chat.thread_title.admission_failed",
  expected: [],
});

type GenerateThreadTitleProps = {
  /** Refreshes the thread's search document once the title changed; the
   *  caller supplies it so the title's database access stays with its own. */
  flushSearchRepairs: FlushChatSearchRepairs;
  initialTitle: string;
  messages: [ChatMessage, ChatMessage]; // [userMessage, AIMessage]
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  /** The organization's scope, read for the title's managed model tier. */
  organizationStateDb: ScopedDb;
  threadId: SafeId<"chatThread">;
  threadWorkspaceId: SafeId<"workspace"> | null;
  userId: SafeId<"user">;
  /** Where the title is generated; the running service's own by default. */
  completionDeps?:
    | ((
        safeDb: SafeDb,
      ) => CustomerCompletionDeps &
        Partial<Pick<CustomerTextDeps, "generateText">>)
    | undefined;
};

export const generateAdmittedThreadTitle = async ({
  cloud,
  generateTextForTask = generateTanStackTextForTask,
  completionDeps = customerCompletionDeps,
  admissionSignal,
  modelAdmission,
  flushSearchRepairs,
  initialTitle,
  messages,
  organizationId,
  orgAIConfig,
  managedAIResidency,
  promptCachingEnabled,
  recordAuditEvent,
  safeDb,
  threadId,
  threadWorkspaceId,
  userId,
}: GenerateThreadTitleProps & {
  /** Whether stella's models may write a title no computer writes. */
  cloud: Pick<CallCloudOptions, "cloudRefusal" | "orgAIConfigStatus">;
  generateTextForTask?: typeof generateTanStackTextForTask;
  admissionSignal: AbortSignal;
  modelAdmission: ModelDispatchAdmission;
}): Promise<void> => {
  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "background",
      organizationId,
      safeDb,
      serviceTier: TITLE_SERVICE_TIER,
      userId,
      workspaceId: threadWorkspaceId ?? noMatter("unscoped_chat"),
    },
    feature: "chat.thread_title",
    modelTask: "short-text",
    orgAIConfig,
    modelTier: modelAdmission.modelTier,
    properties: threadWorkspaceId ? { workspace_id: threadWorkspaceId } : {},
    traceId: Bun.randomUUIDv7(),
  });

  // Queued by a raw turn; read again before sending, since the thread may
  // have switched to anonymized mode since.
  const input = await readThreadTitleInput({
    safeDb,
    threadId,
    userId,
    messages,
  });
  if (input.isErr()) {
    observeFailure(input.error, { sink: SEND_MODE_READ_FAILED_SINK });
    return;
  }
  const titleInput = input.value;
  switch (titleInput.type) {
    case "anonymized":
    case "withdrawn":
      return;
    case "available":
      break;
    default:
      titleInput satisfies never;
      panic("Unhandled title input status");
  }

  // Where the title was produced, kept with it once it is stored.
  const ran: { execution: AIExecutionRecord | null } = { execution: null };
  const generated = await Result.tryPromise({
    try: async () =>
      await generateArtefact({
        generator: "apps/api/src/handlers/chat/generate-thread-title.ts",
        sources: titleInput.sources,
        generate: async () => {
          const answered = await generateCustomerText(
            {
              userId,
              dataClass: "customer",
              abortSignal: admissionSignal,
              deadlineMs: TITLE_GENERATION_TIMEOUT_MS,
              finishPolicy: TITLE_FINISH_POLICY,
              maxOutputTokens: TITLE_MAX_OUTPUT_TOKENS,
              task: "short-text",
              serviceTier: TITLE_SERVICE_TIER,
              orgAIConfig,
              ...cloud,
              storedChat: titleInput.sendMode,
              managedAIResidency,
              organizationId,
              admission: modelAdmission,
              analytics: aiAnalytics,
              caching: resolveCaching({
                promptCachingEnabled,
                task: "short-text",
                scopeKey: threadId,
              }),
              tenantWorkspaceIds: threadWorkspaceId ? [threadWorkspaceId] : [],
              prompt: buildThreadTitlePrompt(titleInput.messages),
            },
            {
              // The focused tests' model stands in for the cloud.
              generateText: async (request) =>
                await generateTextForTask(request),
              ...completionDeps(safeDb),
            },
          );
          ran.execution = answered.execution;
          return cleanGeneratedTitle(answered.text);
        },
      }),
    catch: (cause) => cause,
  });
  const outcome = Result.flatten(generated);
  if (Result.isError(outcome)) {
    if (outcome.error instanceof ActionUnavailableError) {
      recordSkippedSideWork({
        reason: outcome.error,
        threadId,
        work: "thread-title",
      });
      return;
    }
    aiAnalytics.captureError(outcome.error);
    if (
      Result.isError(generated) &&
      isUnanticipatedAIFailure(generated.error)
    ) {
      captureError(
        generated.error,
        handlerErrorContext(
          "chat.generateAdmittedThreadTitle.generated_error",
          { threadId },
        ),
      );
    }
    return;
  }
  const artefact = outcome.value;
  const title = projectArtefactText({
    artefact,
    projection: titleInput.projection,
  });
  if (!title) {
    return;
  }

  const ranOn = ran.execution;
  const updateResult = await safeDb(async (tx) => {
    const written = await writeThreadArtefactTitle({
      tx,
      threadId,
      artefact,
      recordAuditEvent,
      expected: { title: initialTitle, source: CHAT_TITLE_SOURCE.DEFAULT },
    });
    // The stored title keeps where it was produced.
    if (written && ranOn !== null) {
      await recordAIExecution(tx, {
        organizationId,
        subject: {
          type: "chat_thread",
          id: threadId,
          workspaceId: threadWorkspaceId,
        },
        record: ranOn,
      });
    }
    return written;
  });

  if (Result.isError(updateResult)) {
    captureError(
      updateResult.error,
      handlerErrorContext(
        "chat.generateAdmittedThreadTitle.updateResult_error",
        { threadId },
      ),
    );
    return;
  }

  // Acceleration only: the title committed its search mark, and the standing
  // drain repairs whatever a lost flush leaves behind.
  if (updateResult.value) {
    afterCommit(() => {
      // recovered-by: search.repairProjections
      detached(
        async () =>
          flushSearchRepairs([threadId]).catch(
            createErrorCapture(
              handlerErrorContext(
                "generateAdmittedThreadTitle.flushSearchRepairs",
              ),
            ),
          ),
        "generate-thread-title.flush-search-repairs",
      );
    });
  }
};

/**
 * What the title's request to stella's models runs with, or why none may
 * write it: a title no computer of the member's writes is then skipped.
 */
const titleModels = (
  sideModels: ChatSideModels,
): Pick<
  Parameters<typeof generateAdmittedThreadTitle>[0],
  "cloud" | "managedAIResidency" | "orgAIConfig" | "promptCachingEnabled"
> => {
  if (sideModels.type === "available") {
    const { orgAIConfigStatus, ...models } = sideModels.models;
    return { cloud: { orgAIConfigStatus }, ...models };
  }
  return {
    cloud: {
      orgAIConfigStatus: sideModels.orgAIConfigStatus,
      cloudRefusal: sideModels.reason,
    },
    managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    orgAIConfig: null,
    promptCachingEnabled: false,
  };
};

type GenerateChatThreadTitleProps = Omit<
  GenerateThreadTitleProps,
  "managedAIResidency" | "orgAIConfig" | "promptCachingEnabled"
> & {
  /** stella's models, for a title no computer of the member's writes. */
  sideModels: ChatSideModels;
};

// A detached title outlives the chat attempt and therefore owns a fresh lease.
export const generateThreadTitle = async ({
  sideModels,
  ...props
}: GenerateChatThreadTitleProps): Promise<void> => {
  const admitted = await startExecutionAdmission({
    mode: "concurrency-only",
    actionKind: "chat.generate-thread-title",
    organizationId: props.organizationId,
    userId: props.userId,
    organizationStateDb: props.organizationStateDb,
  });
  if (Result.isError(admitted)) {
    observeFailure(admitted.error, {
      sink: TITLE_ADMISSION_FAILED,
      ctx: { threadId: props.threadId },
    });
    return;
  }
  try {
    await generateAdmittedThreadTitle({
      ...props,
      ...titleModels(sideModels),
      admissionSignal: admitted.value.signal,
      modelAdmission: admitted.value.modelAdmission,
    });
  } finally {
    await admitted.value.release();
  }
};
