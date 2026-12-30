import { EventType } from "@ag-ui/core";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { NO_RUN_AGENT_PERMISSIONS } from "@stll/api-contract/chat-agent-permission-subject";
import {
  CHAT_CONSULT_ERROR_CODE,
  type ChatConsultErrorCode,
  type ChatConsultLocalTarget,
} from "@stll/api-contract/chat-consult";
import type { SafeId } from "@stll/api-contract/safe-id";
import { Temporal } from "@stll/time";

import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import type {
  DesktopRunnerControl,
  MessageFileAttachment,
  StartLocalRunInput,
} from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import {
  MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER,
  type RunOwner,
} from "@/api/lib/desktop-runner/store";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  desktopUsageFromMessage,
  recordDesktopUsage,
} from "@/api/lib/usage/desktop-usage";

import type {
  ConsultEvidenceSnapshot,
  ConsultWorkerProgressUpdate,
} from "./multi-model-consult";

const LOCAL_CONSULT_CANCEL_SINK = failureSink({
  event: "chat.consult.local_cancel_failed",
  expected: [],
});

const LOCAL_CONSULT_POLL_MS = 2000;
const LOCAL_CONSULT_EVENT_PAGE_LIMIT = 200;

const textChunkSchema = v.object({
  chunk: v.object({
    type: v.literal(EventType.TEXT_MESSAGE_CONTENT),
    messageId: v.string(),
    delta: v.string(),
  }),
});

const createIncrementalTextReader = () => {
  const texts = new Map<string, string>();
  let lastMessageId: string | null = null;
  let afterSeq = 0;
  let usage: ReturnType<typeof desktopUsageFromMessage>;

  const consumeMessage = (message: unknown): boolean => {
    const parsed = v.safeParse(textChunkSchema, message);
    if (!parsed.success) {
      return false;
    }
    const { messageId, delta } = parsed.output.chunk;
    if (delta.length === 0) {
      return false;
    }
    texts.set(messageId, `${texts.get(messageId) ?? ""}${delta}`);
    lastMessageId = messageId;
    return true;
  };

  const drain = async (
    deps: LocalConsultDeps,
    runId: string,
    abortSignal: AbortSignal,
  ): Promise<
    Result<{ readonly changed: boolean; readonly text: string }, unknown>
  > => {
    let changed = false;
    for (;;) {
      if (abortSignal.aborted) {
        return Result.ok({
          changed,
          text: lastMessageId === null ? "" : (texts.get(lastMessageId) ?? ""),
        });
      }
      const page = await deps.control.readEvents({
        owner: deps.owner,
        runId,
        afterSeq,
        limit: LOCAL_CONSULT_EVENT_PAGE_LIMIT,
      });
      if (page.isErr()) {
        return page;
      }
      for (const item of page.value.items) {
        if (item.seq > afterSeq) {
          afterSeq = item.seq;
          usage = desktopUsageFromMessage(item.message) ?? usage;
          if (consumeMessage(item.message)) {
            changed = true;
          }
        }
      }
      if (page.value.nextAfterSeq === null) {
        return Result.ok({
          changed,
          text: lastMessageId === null ? "" : (texts.get(lastMessageId) ?? ""),
        });
      }
      if (page.value.nextAfterSeq > afterSeq) {
        afterSeq = page.value.nextAfterSeq;
      }
    }
  };

  return { drain, usage: () => usage };
};

export type LocalConsultAuditRecord = {
  role: "worker" | "synthesizer";
  executionMode?: "completion" | "tools" | undefined;
  linkedFolderId?: string | null | undefined;
  harness: ChatConsultLocalTarget["harness"];
  modelId: string;
  desktopId: string | null;
  runId: string | null;
  outcome: "completed" | ChatConsultErrorCode;
};

export type LocalConsultToolRunConfig = {
  mcp: StartLocalRunInput["mcp"];
  workspaceIds: readonly SafeId<"workspace">[];
  readNetworkPolicy: () => Promise<
    Result<StartLocalRunInput["network"], unknown>
  >;
};

export type LocalConsultDeps = {
  metering?: AIUsageMetering;
  control: Pick<
    DesktopRunnerControl,
    | "readMemberRunners"
    | "startCompletionRun"
    | "readRun"
    | "readEvents"
    | "cancelRun"
  > & {
    startRun?: DesktopRunnerControl["startRun"];
  };
  runBell: Pick<DesktopRunnerRunBell, "listen">;
  owner: RunOwner;
  /** Audited attachments forwarded to harnesses that report `completion_attachments` or tool subagents. */
  attachments?: readonly MessageFileAttachment[] | undefined;
  /** Matters whose content or attachments the local consult draws on. */
  workspaceIds?: readonly SafeId<"workspace">[] | undefined;
  /** Optional config enabling detached read-only (`plan`) tool-using local subagents. */
  toolRun?: LocalConsultToolRunConfig | undefined;
  recordAudit?: (record: LocalConsultAuditRecord) => Promise<void> | void;
  now?: () => number;
  pollMs?: number;
};

export type LocalConsultExecutionResult =
  | {
      outcome: "completed";
      text: string;
      desktopId: string;
      actualModelId: string;
      runId: string;
    }
  | {
      outcome: "failed";
      errorCode: ChatConsultErrorCode;
      message: string;
      desktopId?: string | undefined;
      runId?: string | undefined;
    };

const toCompletionMessages = (
  evidence: ConsultEvidenceSnapshot,
): { role: "user" | "assistant"; content: string }[] => {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const message of evidence.messages) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }
    const text = message.parts
      .filter((part) => part.type === "text")
      .map((part) => part.content)
      .join("\n")
      .trim();
    if (text.length > 0) {
      out.push({ role: message.role, content: text });
    }
  }
  return out;
};

export const createDefaultLocalConsultDeps = ({
  metering,
  owner,
  attachments,
  workspaceIds,
  toolRun,
  recordAudit,
}: {
  metering: AIUsageMetering;
  owner: RunOwner;
  attachments?: readonly MessageFileAttachment[] | undefined;
  workspaceIds?: readonly SafeId<"workspace">[] | undefined;
  toolRun?: LocalConsultToolRunConfig | undefined;
  recordAudit?: (record: LocalConsultAuditRecord) => Promise<void> | void;
}): LocalConsultDeps => {
  const { control, runBell } = getDesktopRunnerControl();
  return {
    control,
    runBell,
    metering,
    owner,
    ...(attachments === undefined ? {} : { attachments }),
    ...(workspaceIds === undefined ? {} : { workspaceIds }),
    ...(toolRun === undefined ? {} : { toolRun }),
    ...(recordAudit === undefined ? {} : { recordAudit }),
  };
};

const pickReadyCompletionDesktop = async ({
  deps,
  target,
  preferAttachments = false,
  excludeDesktopIds,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  preferAttachments?: boolean | undefined;
  excludeDesktopIds?: ReadonlySet<string> | undefined;
}): Promise<
  | {
      ok: true;
      desktopId: string;
      harnessVersion: string;
      supportsAttachments: boolean;
    }
  | { ok: false; message: string }
> => {
  const runnersResult = await deps.control.readMemberRunners({
    owner: deps.owner,
  });
  if (runnersResult.isErr()) {
    return {
      ok: false,
      message: "Unable to read connected computers for local consult.",
    };
  }

  let fallbackWithoutAttachments: {
    ok: true;
    desktopId: string;
    harnessVersion: string;
    supportsAttachments: false;
  } | null = null;

  for (const runner of runnersResult.value) {
    if (excludeDesktopIds?.has(runner.desktopId) === true) {
      continue;
    }
    if (
      target.desktopId !== undefined &&
      runner.desktopId !== target.desktopId
    ) {
      continue;
    }
    if (!runner.connected) {
      continue;
    }
    const harness = runner.harnesses.find(
      (candidate) => candidate.id === target.harness,
    );
    if (harness?.state !== "ready") {
      continue;
    }
    if (!harness.capabilities.includes("completion")) {
      continue;
    }
    const hasModel = harness.models.some(
      (model) => model.id === target.modelId,
    );
    if (!hasModel) {
      continue;
    }
    const supportsAttachments = harness.capabilities.includes(
      "completion_attachments",
    );
    if (
      preferAttachments &&
      target.desktopId === undefined &&
      !supportsAttachments
    ) {
      fallbackWithoutAttachments ??= {
        ok: true,
        desktopId: runner.desktopId,
        harnessVersion: harness.version,
        supportsAttachments: false,
      };
      continue;
    }
    return {
      ok: true,
      desktopId: runner.desktopId,
      harnessVersion: harness.version,
      supportsAttachments,
    };
  }

  if (fallbackWithoutAttachments !== null) {
    return fallbackWithoutAttachments;
  }

  return {
    ok: false,
    message: `No connected computer is ready with ${target.harness}:${target.modelId} for local completion.`,
  };
};

const mapFailedFinishedOutcome = (
  outcome:
    | "completed"
    | "limit_reached"
    | "needs_login"
    | "interrupted"
    | "cancelled"
    | "failed"
    | null,
): { errorCode: ChatConsultErrorCode; message: string } | null => {
  switch (outcome) {
    case "completed":
      return null;
    case "interrupted":
    case "cancelled":
      return {
        errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
        message: "Cancelled.",
      };
    case "needs_login":
      return {
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
        message: "The local harness requires sign-in on your computer.",
      };
    case "limit_reached":
      return {
        errorCode: CHAT_CONSULT_ERROR_CODE.harnessLimited,
        message: "The local harness reached its usage limit.",
      };
    case "failed":
    case null:
      return {
        errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
        message: "The local harness failed to complete the response.",
      };
    default: {
      outcome satisfies never;
      return panic(`Unknown desktop runner outcome: ${String(outcome)}`);
    }
  }
};

const finalizeFinishedLocalRun = async ({
  deps,
  target,
  desktopId,
  runId,
  outcome,
  abortSignal,
  deadline,
  now,
  reader,
  emitAudit,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  desktopId: string;
  runId: string;
  outcome: Parameters<typeof mapFailedFinishedOutcome>[0];
  abortSignal: AbortSignal;
  deadline: number;
  now: () => number;
  reader: ReturnType<typeof createIncrementalTextReader>;
  emitAudit: (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => Promise<void>;
}): Promise<LocalConsultExecutionResult> => {
  const failedOutcome = mapFailedFinishedOutcome(outcome);
  if (failedOutcome !== null) {
    await emitAudit(failedOutcome.errorCode, desktopId, runId);
    return {
      outcome: "failed",
      errorCode: failedOutcome.errorCode,
      message: failedOutcome.message,
      desktopId,
      runId,
    };
  }
  const drained = await reader.drain(deps, runId, abortSignal);
  if (abortSignal.aborted) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.cancelled, desktopId, runId);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
      message: "Cancelled.",
      desktopId,
      runId,
    };
  }
  if (now() >= deadline) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.timeout, desktopId, runId);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.timeout,
      message: "Timed out waiting for local harness response.",
      desktopId,
      runId,
    };
  }
  if (drained.isErr()) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.providerError, desktopId, runId);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
      message: "Unable to read local completion response.",
      desktopId,
      runId,
    };
  }
  const text = drained.value.text.trim();
  if (text.length === 0) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.emptyResponse, desktopId, runId);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.emptyResponse,
      message: "The local harness returned an empty response.",
      desktopId,
      runId,
    };
  }
  if (deps.metering) {
    recordDesktopUsage({
      metering: deps.metering,
      modelTask: "chat",
      model: target.modelId,
      runId,
      traceId: runId,
      usage: reader.usage(),
    });
  }
  await emitAudit("completed", desktopId, runId);
  return {
    outcome: "completed",
    text,
    desktopId,
    actualModelId: target.modelId,
    runId,
  };
};

const awaitLocalCompletionRun = async ({
  deps,
  target,
  desktopId,
  runId,
  abortSignal,
  timeoutMs,
  deadlineMs,
  attempt = 1,
  onProgress,
  emitAudit,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  desktopId: string;
  runId: string;
  abortSignal: AbortSignal;
  timeoutMs: number;
  deadlineMs?: number | undefined;
  attempt?: number | undefined;
  onProgress?: ((update: ConsultWorkerProgressUpdate) => void) | undefined;
  emitAudit: (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => Promise<void>;
}): Promise<LocalConsultExecutionResult> => {
  const now = deps.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  const pollMs = deps.pollMs ?? LOCAL_CONSULT_POLL_MS;
  const deadline = deadlineMs ?? now() + timeoutMs;
  const listener = deps.runBell.listen(runId);
  const reader = createIncrementalTextReader();
  const isAborted = () => abortSignal.aborted;

  const cancelQuietly = async () => {
    const cancelResult = await deps.control.cancelRun({
      owner: deps.owner,
      runId,
    });
    if (cancelResult.isErr()) {
      observeFailure(cancelResult.error, {
        sink: LOCAL_CONSULT_CANCEL_SINK,
        ctx: { runId },
      });
    }
  };

  try {
    for (;;) {
      if (isAborted()) {
        await cancelQuietly();
        await emitAudit(CHAT_CONSULT_ERROR_CODE.cancelled, desktopId, runId);
        return {
          outcome: "failed",
          errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
          message: "Cancelled.",
          desktopId,
          runId,
        };
      }
      if (now() >= deadline) {
        await cancelQuietly();
        await emitAudit(CHAT_CONSULT_ERROR_CODE.timeout, desktopId, runId);
        return {
          outcome: "failed",
          errorCode: CHAT_CONSULT_ERROR_CODE.timeout,
          message: "The local harness timed out before completing a response.",
          desktopId,
          runId,
        };
      }

      const readResult = await deps.control.readRun({
        owner: deps.owner,
        runId,
      });
      const run = readResult.isOk() ? readResult.value : null;
      if (run === null) {
        await cancelQuietly();
        await emitAudit(
          CHAT_CONSULT_ERROR_CODE.providerError,
          desktopId,
          runId,
        );
        return {
          outcome: "failed",
          errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
          message: "Unable to read local completion run state.",
          desktopId,
          runId,
        };
      }

      if (run.state === "finished") {
        return await finalizeFinishedLocalRun({
          deps,
          target,
          desktopId,
          runId,
          outcome: run.outcome,
          abortSignal,
          deadline,
          now,
          reader,
          emitAudit,
        });
      }

      if (run.state === "lost" || run.state === "rejected") {
        let code: ChatConsultErrorCode = CHAT_CONSULT_ERROR_CODE.providerError;
        let message = "The local harness rejected the completion request.";
        if (run.state === "lost" && run.lostReason === "access_removed") {
          code = CHAT_CONSULT_ERROR_CODE.entitlementDenied;
          message =
            "Access to a matter used by this run ended before it finished.";
        } else if (run.state === "lost") {
          code = CHAT_CONSULT_ERROR_CODE.desktopUnavailable;
          message =
            "The connected computer disconnected before finishing the response.";
        }
        await emitAudit(code, desktopId, runId);
        return {
          outcome: "failed",
          errorCode: code,
          message,
          desktopId,
          runId,
        };
      }

      if (onProgress !== undefined) {
        const drained = await reader.drain(deps, runId, abortSignal);
        if (drained.isOk() && drained.value.changed) {
          onProgress({ attempt, preview: drained.value.text });
        }
      }

      const remaining = deadline - now();
      if (remaining > 0) {
        await listener.wait({
          timeoutMs: Math.min(pollMs, remaining),
          signal: abortSignal,
        });
      }
    }
  } finally {
    listener.close();
  }
};

const failLocalConsultAttempt = async ({
  emitAudit,
  errorCode,
  message,
  desktopId,
}: {
  emitAudit: (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => Promise<void>;
  errorCode: ChatConsultErrorCode;
  message: string;
  desktopId: string | null;
}): Promise<LocalConsultExecutionResult> => {
  await emitAudit(errorCode, desktopId, null);
  return {
    outcome: "failed",
    errorCode,
    message,
    ...(desktopId === null ? {} : { desktopId }),
  };
};

/**
 * Only retry on another desktop for device/harness usage limits; `desktopBusy`
 * reflects an account-wide open-completion cap across all computers.
 */
const isFailoverEligibleError = (errorCode: ChatConsultErrorCode): boolean =>
  errorCode === CHAT_CONSULT_ERROR_CODE.harnessLimited;

const executeLocalConsultCompletionOnce = async ({
  deps,
  role,
  target,
  instructions,
  evidence,
  abortSignal,
  timeoutMs,
  deadlineMs,
  attempt,
  onProgress,
  excludeDesktopIds,
}: {
  deps: LocalConsultDeps;
  role: "worker" | "synthesizer";
  target: ChatConsultLocalTarget;
  instructions: string;
  evidence: ConsultEvidenceSnapshot;
  abortSignal: AbortSignal;
  timeoutMs: number;
  deadlineMs: number;
  attempt: number;
  onProgress?: ((update: ConsultWorkerProgressUpdate) => void) | undefined;
  excludeDesktopIds?: ReadonlySet<string> | undefined;
}): Promise<LocalConsultExecutionResult> => {
  const emitAudit = async (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => {
    await deps.recordAudit?.({
      role,
      executionMode: "completion",
      linkedFolderId: null,
      harness: target.harness,
      modelId: target.modelId,
      desktopId,
      runId,
      outcome,
    });
  };

  const isAborted = () => abortSignal.aborted;

  if (isAborted()) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.cancelled, null, null);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
      message: "Cancelled.",
    };
  }

  let binaryEvidenceCount = 0;
  for (const message of evidence.messages) {
    for (const part of message.parts) {
      if (part.type === "image" || part.type === "document") {
        binaryEvidenceCount += 1;
      }
    }
  }
  const hasAttachments =
    binaryEvidenceCount > 0 ||
    evidence.hasImages ||
    evidence.documentMimeTypes.length > 0;
  const requiredAttachments = Math.max(
    binaryEvidenceCount,
    hasAttachments ? 1 : 0,
  );
  const picked = await pickReadyCompletionDesktop({
    deps,
    target,
    preferAttachments: hasAttachments,
    excludeDesktopIds,
  });
  if (isAborted()) {
    await emitAudit(
      CHAT_CONSULT_ERROR_CODE.cancelled,
      picked.ok ? picked.desktopId : null,
      null,
    );
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
      message: "Cancelled.",
      ...(picked.ok ? { desktopId: picked.desktopId } : {}),
    };
  }
  if (!picked.ok) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.desktopUnavailable, null, null);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
      message: picked.message,
    };
  }

  // Forward audited attachments only to harnesses that advertise
  // `completion_attachments`, and require complete coverage of every binary
  // evidence part so uncovered fallback PDFs/images are never silently dropped.
  if (
    hasAttachments &&
    (!picked.supportsAttachments ||
      (deps.attachments?.length ?? 0) < requiredAttachments)
  ) {
    await emitAudit(
      CHAT_CONSULT_ERROR_CODE.unsupportedAttachment,
      picked.desktopId,
      null,
    );
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.unsupportedAttachment,
      message: `Local ${target.harness} consult does not support image or document attachments.`,
      desktopId: picked.desktopId,
    };
  }

  const started = await deps.control.startCompletionRun({
    owner: deps.owner,
    desktopId: picked.desktopId,
    harness: target.harness,
    harnessVersion: picked.harnessVersion,
    model: target.modelId,
    reasoningEffort: null,
    instructions,
    messages: toCompletionMessages(evidence),
    ...(hasAttachments && deps.attachments !== undefined
      ? { attachments: deps.attachments }
      : {}),
    ...(deps.workspaceIds !== undefined && deps.workspaceIds.length > 0
      ? { workspaceIds: deps.workspaceIds }
      : {}),
    maxOpenCompletions: MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER,
  });

  if (started.isErr()) {
    await emitAudit(
      CHAT_CONSULT_ERROR_CODE.providerError,
      picked.desktopId,
      null,
    );
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
      message: "Failed to start local completion run.",
      desktopId: picked.desktopId,
    };
  }

  const startOutcome = started.value;
  switch (startOutcome.type) {
    case "assigned":
      return await awaitLocalCompletionRun({
        deps,
        target,
        desktopId: picked.desktopId,
        runId: startOutcome.runId,
        abortSignal,
        timeoutMs,
        deadlineMs,
        attempt,
        onProgress,
        emitAudit,
      });
    case "completion_busy":
      return await failLocalConsultAttempt({
        emitAudit,
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopBusy,
        message: "Connected computer is busy with other local completions.",
        desktopId: picked.desktopId,
      });
    case "no_computer":
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
      return await failLocalConsultAttempt({
        emitAudit,
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
        message: `Local harness ${target.harness}:${target.modelId} is unavailable on the selected computer.`,
        desktopId: picked.desktopId,
      });
    case "too_large":
      return await failLocalConsultAttempt({
        emitAudit,
        errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
        message: "Consult input exceeds the desktop runner frame limit.",
        desktopId: picked.desktopId,
      });
    default: {
      startOutcome satisfies never;
      return panic(`Unknown completion start outcome: ${String(startOutcome)}`);
    }
  }
};

export const executeLocalConsultCompletion = async (options: {
  deps: LocalConsultDeps;
  role: "worker" | "synthesizer";
  target: ChatConsultLocalTarget;
  instructions: string;
  evidence: ConsultEvidenceSnapshot;
  abortSignal: AbortSignal;
  timeoutMs: number;
  onProgress?: ((update: ConsultWorkerProgressUpdate) => void) | undefined;
}): Promise<LocalConsultExecutionResult> => {
  const now =
    options.deps.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  const deadlineMs = now() + options.timeoutMs;
  const first = await executeLocalConsultCompletionOnce({
    ...options,
    deadlineMs,
    attempt: 1,
  });
  if (
    first.outcome === "completed" ||
    options.target.desktopId !== undefined ||
    options.abortSignal.aborted ||
    first.desktopId === undefined ||
    !isFailoverEligibleError(first.errorCode)
  ) {
    return first;
  }
  const remainingMs = deadlineMs - now();
  if (remainingMs <= 0) {
    return first;
  }
  options.onProgress?.({ attempt: 2, preview: "" });
  const second = await executeLocalConsultCompletionOnce({
    ...options,
    timeoutMs: remainingMs,
    deadlineMs,
    attempt: 2,
    excludeDesktopIds: new Set([first.desktopId]),
  });
  return second.outcome === "failed" &&
    second.errorCode === CHAT_CONSULT_ERROR_CODE.desktopUnavailable
    ? first
    : second;
};

/**
 * Returns the `harness:modelId` keys currently advertised with
 * `completion_attachments` by connected ready runners for `deps.owner`.
 */
export const readAttachmentCapableLocalTargets = async (
  deps: LocalConsultDeps,
) => {
  const runnersResult = await deps.control.readMemberRunners({
    owner: deps.owner,
  });
  return runnersResult.map((runners): ReadonlySet<string> => {
    const capable = new Set<string>();
    for (const runner of runners) {
      if (!runner.connected) {
        continue;
      }
      for (const harness of runner.harnesses) {
        if (
          harness.state !== "ready" ||
          !harness.capabilities.includes("completion") ||
          !harness.capabilities.includes("completion_attachments")
        ) {
          continue;
        }
        for (const model of harness.models) {
          capable.add(`${harness.id}:${model.id}`);
        }
      }
    }
    return capable;
  });
};

const pickReadyToolDesktop = async ({
  deps,
  target,
  linkedFolderId,
  excludeDesktopIds,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  linkedFolderId?: string | undefined;
  excludeDesktopIds?: ReadonlySet<string> | undefined;
}): Promise<
  | { ok: true; desktopId: string; harnessVersion: string }
  | { ok: false; message: string }
> => {
  const runnersResult = await deps.control.readMemberRunners({
    owner: deps.owner,
  });
  if (runnersResult.isErr()) {
    return {
      ok: false,
      message: "Unable to read connected computers for local consult.",
    };
  }

  for (const runner of runnersResult.value) {
    if (excludeDesktopIds?.has(runner.desktopId) === true) {
      continue;
    }
    if (
      target.desktopId !== undefined &&
      runner.desktopId !== target.desktopId
    ) {
      continue;
    }
    if (!runner.connected) {
      continue;
    }
    if (linkedFolderId !== undefined) {
      const folderApproved = runner.approvedFolderIds.includes(linkedFolderId);
      const folderAvailable = runner.linkedFolders.some(
        (folder) =>
          folder.id === linkedFolderId && folder.state === "available",
      );
      if (!folderApproved || !folderAvailable) {
        continue;
      }
    }
    const harness = runner.harnesses.find(
      (candidate) => candidate.id === target.harness,
    );
    if (harness?.state !== "ready") {
      continue;
    }
    // Monotonic read-only ceiling: tool-using consult subagents require `plan`
    // mode so they can read files and run read-only tools without mutating.
    if (!harness.approvalModes.includes("plan")) {
      continue;
    }
    const hasModel = harness.models.some(
      (model) => model.id === target.modelId,
    );
    if (!hasModel) {
      continue;
    }
    return {
      ok: true,
      desktopId: runner.desktopId,
      harnessVersion: harness.version,
    };
  }

  return {
    ok: false,
    message: `No connected computer is ready with ${target.harness}:${target.modelId} in read-only plan mode.`,
  };
};

/**
 * Runs a single local consult worker as a detached read-only (`plan`) local
 * subagent (`chat: null`) so it can inspect attached files, an approved linked
 * folder, and Stella workspace MCP tools without conflicting on the thread's
 * chat turn lock.
 */
export const executeLocalConsultToolSubagent = async ({
  deps,
  target,
  instructions,
  evidence,
  linkedFolderId,
  abortSignal,
  timeoutMs,
  onProgress,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  instructions: string;
  evidence: ConsultEvidenceSnapshot;
  linkedFolderId?: string | undefined;
  abortSignal: AbortSignal;
  timeoutMs: number;
  onProgress?: ((update: ConsultWorkerProgressUpdate) => void) | undefined;
}): Promise<LocalConsultExecutionResult> => {
  const emitAudit = async (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => {
    await deps.recordAudit?.({
      role: "worker",
      executionMode: "tools",
      linkedFolderId: linkedFolderId ?? null,
      harness: target.harness,
      modelId: target.modelId,
      desktopId,
      runId,
      outcome,
    });
  };
  const isAborted = () => abortSignal.aborted;

  if (isAborted()) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.cancelled, null, null);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
      message: "Cancelled.",
    };
  }

  if (deps.toolRun === undefined || deps.control.startRun === undefined) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.desktopUnavailable, null, null);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
      message: "Tool-using local consult subagents are not available.",
    };
  }

  const picked = await pickReadyToolDesktop({ deps, target, linkedFolderId });
  if (isAborted()) {
    await emitAudit(
      CHAT_CONSULT_ERROR_CODE.cancelled,
      picked.ok ? picked.desktopId : null,
      null,
    );
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
      message: "Cancelled.",
      ...(picked.ok ? { desktopId: picked.desktopId } : {}),
    };
  }
  if (!picked.ok) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.desktopUnavailable, null, null);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
      message: picked.message,
    };
  }

  const networkResult = await deps.toolRun.readNetworkPolicy();
  if (networkResult.isErr()) {
    await emitAudit(
      CHAT_CONSULT_ERROR_CODE.providerError,
      picked.desktopId,
      null,
    );
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
      message: "Unable to read organization network policy for local consult.",
      desktopId: picked.desktopId,
    };
  }
  if (isAborted()) {
    await emitAudit(CHAT_CONSULT_ERROR_CODE.cancelled, picked.desktopId, null);
    return {
      outcome: "failed",
      errorCode: CHAT_CONSULT_ERROR_CODE.cancelled,
      message: "Cancelled.",
      desktopId: picked.desktopId,
    };
  }

  const started = await deps.control.startRun({
    owner: deps.owner,
    desktopId: picked.desktopId,
    harness: target.harness,
    harnessVersion: picked.harnessVersion,
    model: target.modelId,
    reasoningEffort: null,
    approvals: "plan",
    browserSiteGrants: [],
    agentPermissions: NO_RUN_AGENT_PERMISSIONS,
    network: networkResult.value,
    session: { type: "fresh" },
    instructions,
    messages: toCompletionMessages(evidence),
    attachments: deps.attachments === undefined ? [] : [...deps.attachments],
    mcp: deps.toolRun.mcp,
    workspaceIds: deps.toolRun.workspaceIds,
    linkedFolderId: linkedFolderId ?? null,
    chat: null,
  });

  if (started.isErr()) {
    return await failLocalConsultAttempt({
      emitAudit,
      errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
      message: "Failed to start local consult subagent run.",
      desktopId: picked.desktopId,
    });
  }

  const startOutcome = started.value;
  switch (startOutcome.type) {
    case "assigned":
      return await awaitLocalCompletionRun({
        deps,
        target,
        desktopId: picked.desktopId,
        runId: startOutcome.runId,
        abortSignal,
        timeoutMs,
        attempt: 1,
        onProgress,
        emitAudit,
      });
    case "folder_busy":
      return await failLocalConsultAttempt({
        emitAudit,
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopBusy,
        message: "Connected computer folder is currently busy.",
        desktopId: picked.desktopId,
      });
    case "no_computer":
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
    case "approvals_unavailable":
    case "network_policy_unavailable":
    case "folder_unavailable":
      return await failLocalConsultAttempt({
        emitAudit,
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
        message: `Local harness ${target.harness}:${target.modelId} is unavailable for read-only tool consult.`,
        desktopId: picked.desktopId,
      });
    case "too_large":
      return await failLocalConsultAttempt({
        emitAudit,
        errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
        message: "Consult input exceeds the desktop runner frame limit.",
        desktopId: picked.desktopId,
      });
    default: {
      startOutcome satisfies never;
      return panic(`Unknown local run start outcome: ${String(startOutcome)}`);
    }
  }
};

/**
 * Runs the consult synthesizer on a connected local harness (`codex`,
 * `claude-code`, or `antigravity`) and emits standard text message chunks so
 * 100% local-only multi-model consults work with zero cloud models.
 */
export const streamLocalConsultSynthesis = async function* ({
  deps,
  target,
  instructions,
  evidence,
  runId,
  threadId,
  abortSignal,
  timeoutMs,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  instructions: string;
  evidence: ConsultEvidenceSnapshot;
  runId: string;
  threadId: string;
  abortSignal: AbortSignal;
  timeoutMs: number;
}): AsyncGenerator<PublicStreamChunk> {
  const result = await executeLocalConsultCompletion({
    deps,
    role: "synthesizer",
    target,
    instructions,
    evidence,
    abortSignal,
    timeoutMs,
  });

  const timestamp = Temporal.Now.instant().epochMilliseconds;
  if (result.outcome === "failed") {
    yield {
      type: EventType.RUN_ERROR,
      code: result.errorCode,
      message: result.message,
      timestamp,
    };
    return;
  }

  const messageId = `consult-synthesis-${runId}`;
  yield {
    type: EventType.TEXT_MESSAGE_START,
    messageId,
    role: "assistant",
    timestamp,
  };
  yield {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId,
    delta: result.text,
    timestamp,
  };
  yield {
    type: EventType.TEXT_MESSAGE_END,
    messageId,
    timestamp,
  };
  yield {
    type: EventType.RUN_FINISHED,
    runId,
    threadId,
    timestamp,
  };
};
