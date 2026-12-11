import { EventType } from "@ag-ui/core";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_MAX_ANSWER_CHARS,
  type ChatConsultErrorCode,
  type ChatConsultLocalTarget,
} from "@stll/api-contract/chat-consult";
import { Temporal } from "@stll/time";

import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import type {
  DesktopRunnerControl,
  LocalRunAttachment,
} from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import {
  MAX_OPEN_CONSULT_COMPLETIONS_PER_MEMBER,
  type RunOwner,
} from "@/api/lib/desktop-runner/store";

import type { ConsultEvidenceSnapshot } from "./multi-model-consult";

const LOCAL_CONSULT_POLL_MS = 2000;
const LOCAL_CONSULT_EVENT_PAGE_LIMIT = 200;

const textChunkSchema = v.object({
  chunk: v.object({
    type: v.literal(EventType.TEXT_MESSAGE_CONTENT),
    messageId: v.string(),
    delta: v.string(),
  }),
});

const extractFinalTextFromEvents = (messages: readonly unknown[]): string => {
  const texts = new Map<string, string>();
  let last: string | null = null;
  for (const message of messages) {
    const parsed = v.safeParse(textChunkSchema, message);
    if (!parsed.success) {
      continue;
    }
    const { messageId, delta } = parsed.output.chunk;
    texts.set(messageId, `${texts.get(messageId) ?? ""}${delta}`);
    last = messageId;
  }
  return last === null ? "" : (texts.get(last) ?? "");
};

export type LocalConsultAuditRecord = {
  role: "worker" | "synthesizer";
  harness: ChatConsultLocalTarget["harness"];
  modelId: string;
  desktopId: string | null;
  runId: string | null;
  outcome: "completed" | ChatConsultErrorCode;
};

export type LocalConsultDeps = {
  control: Pick<
    DesktopRunnerControl,
    | "readMemberRunners"
    | "startCompletionRun"
    | "readRun"
    | "readEvents"
    | "cancelRun"
  >;
  runBell: Pick<DesktopRunnerRunBell, "listen">;
  owner: RunOwner;
  /** Audited attachments forwarded to harnesses that report `completion_attachments`. */
  attachments?: readonly LocalRunAttachment[] | undefined;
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

const readStoredCompletionEvents = async (
  deps: LocalConsultDeps,
  runId: string,
): Promise<Result<unknown[], unknown>> => {
  const messages: unknown[] = [];
  let afterSeq = 0;
  for (;;) {
    const page = await deps.control.readEvents({
      owner: deps.owner,
      runId,
      afterSeq,
      limit: LOCAL_CONSULT_EVENT_PAGE_LIMIT,
    });
    if (page.isErr()) {
      return Result.err(page.error);
    }
    messages.push(...page.value.items.map(({ message }) => message));
    if (page.value.nextAfterSeq === null) {
      return Result.ok(messages);
    }
    afterSeq = page.value.nextAfterSeq;
  }
};

export const createDefaultLocalConsultDeps = ({
  owner,
  attachments,
  recordAudit,
}: {
  owner: RunOwner;
  attachments?: readonly LocalRunAttachment[] | undefined;
  recordAudit?: (record: LocalConsultAuditRecord) => Promise<void> | void;
}): LocalConsultDeps => {
  const { control, runBell } = getDesktopRunnerControl();
  return {
    control,
    runBell,
    owner,
    ...(attachments === undefined ? {} : { attachments }),
    ...(recordAudit === undefined ? {} : { recordAudit }),
  };
};

const pickReadyCompletionDesktop = async ({
  deps,
  target,
  preferAttachments = false,
}: {
  deps: LocalConsultDeps;
  target: ChatConsultLocalTarget;
  preferAttachments?: boolean | undefined;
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
        errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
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

const awaitLocalCompletionRun = async ({
  deps,
  role,
  target,
  desktopId,
  runId,
  abortSignal,
  timeoutMs,
  emitAudit,
}: {
  deps: LocalConsultDeps;
  role: "worker" | "synthesizer";
  target: ChatConsultLocalTarget;
  desktopId: string;
  runId: string;
  abortSignal: AbortSignal;
  timeoutMs: number;
  emitAudit: (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => Promise<void>;
}): Promise<LocalConsultExecutionResult> => {
  const now = deps.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  const pollMs = deps.pollMs ?? LOCAL_CONSULT_POLL_MS;
  const deadline = now() + timeoutMs;
  const listener = deps.runBell.listen(runId);
  const isAborted = () => abortSignal.aborted;

  const cancelQuietly = async () => {
    const cancelResult = await deps.control.cancelRun({
      owner: deps.owner,
      runId,
    });
    if (cancelResult.isErr()) {
      // Best-effort cancellation on timeout or abort; the run may have already settled.
      return;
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
        const failedOutcome = mapFailedFinishedOutcome(run.outcome);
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
        const events = await readStoredCompletionEvents(deps, runId);
        if (isAborted()) {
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
        if (events.isErr()) {
          await emitAudit(
            CHAT_CONSULT_ERROR_CODE.providerError,
            desktopId,
            runId,
          );
          return {
            outcome: "failed",
            errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
            message: "Unable to read local completion response.",
            desktopId,
            runId,
          };
        }
        const rawText = extractFinalTextFromEvents(events.value).trim();
        if (rawText.length === 0) {
          await emitAudit(
            CHAT_CONSULT_ERROR_CODE.emptyResponse,
            desktopId,
            runId,
          );
          return {
            outcome: "failed",
            errorCode: CHAT_CONSULT_ERROR_CODE.emptyResponse,
            message: "The local harness returned an empty response.",
            desktopId,
            runId,
          };
        }
        const text =
          role === "worker" && rawText.length > CHAT_CONSULT_MAX_ANSWER_CHARS
            ? rawText.slice(0, CHAT_CONSULT_MAX_ANSWER_CHARS)
            : rawText;
        await emitAudit("completed", desktopId, runId);
        return {
          outcome: "completed",
          text,
          desktopId,
          actualModelId: target.modelId,
          runId,
        };
      }

      if (run.state === "lost" || run.state === "rejected") {
        const code =
          run.state === "lost"
            ? CHAT_CONSULT_ERROR_CODE.desktopUnavailable
            : CHAT_CONSULT_ERROR_CODE.providerError;
        await emitAudit(code, desktopId, runId);
        return {
          outcome: "failed",
          errorCode: code,
          message:
            run.state === "lost"
              ? "The connected computer disconnected before finishing the response."
              : "The local harness rejected the completion request.",
          desktopId,
          runId,
        };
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

export const executeLocalConsultCompletion = async ({
  deps,
  role,
  target,
  instructions,
  evidence,
  abortSignal,
  timeoutMs,
}: {
  deps: LocalConsultDeps;
  role: "worker" | "synthesizer";
  target: ChatConsultLocalTarget;
  instructions: string;
  evidence: ConsultEvidenceSnapshot;
  abortSignal: AbortSignal;
  timeoutMs: number;
}): Promise<LocalConsultExecutionResult> => {
  const emitAudit = async (
    outcome: LocalConsultAuditRecord["outcome"],
    desktopId: string | null,
    runId: string | null,
  ) => {
    await deps.recordAudit?.({
      role,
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
        role,
        target,
        desktopId: picked.desktopId,
        runId: startOutcome.runId,
        abortSignal,
        timeoutMs,
        emitAudit,
      });
    case "completion_busy":
      await emitAudit(
        CHAT_CONSULT_ERROR_CODE.desktopBusy,
        picked.desktopId,
        null,
      );
      return {
        outcome: "failed",
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopBusy,
        message: "Connected computer is busy with other local completions.",
        desktopId: picked.desktopId,
      };
    case "no_computer":
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
      await emitAudit(
        CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
        picked.desktopId,
        null,
      );
      return {
        outcome: "failed",
        errorCode: CHAT_CONSULT_ERROR_CODE.desktopUnavailable,
        message: `Local harness ${target.harness}:${target.modelId} is unavailable on the selected computer.`,
        desktopId: picked.desktopId,
      };
    case "too_large":
      await emitAudit(
        CHAT_CONSULT_ERROR_CODE.providerError,
        picked.desktopId,
        null,
      );
      return {
        outcome: "failed",
        errorCode: CHAT_CONSULT_ERROR_CODE.providerError,
        message: "Consult input exceeds the desktop runner frame limit.",
        desktopId: picked.desktopId,
      };
    default: {
      startOutcome satisfies never;
      return panic(`Unknown completion start outcome: ${String(startOutcome)}`);
    }
  }
};

/**
 * Runs the consult synthesizer on a connected local harness (`codex` or
 * `claude-code`) and emits standard text message chunks so 100% local-only
 * multi-model consults work with zero cloud models.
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
