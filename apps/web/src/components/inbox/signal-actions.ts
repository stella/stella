import type { QueryKey } from "@tanstack/react-query";
import { Result } from "better-result";

import { SUGGESTION_KIND } from "@stll/api-contract/signals";
import type { SuggestionKind } from "@stll/api-contract/signals";

import { createChatComposerDocument } from "@/components/chat-editor-markdown.logic";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { startChatThread } from "@/features/chat/chat-started-here";
import {
  INBOX_SIGNAL_VIEW,
  inboxSignalTabId,
} from "@/features/inbox/signal-inspector.logic";
import { api } from "@/lib/api";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { unwrapApiResponse } from "@/lib/errors/api";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { InboxSignal } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

type SignalClient = ReturnType<typeof api.signals>;

const signalClient = (signalId: string): SignalClient =>
  api.signals({ signalId: toSafeId<"signal">(signalId) });

type SignalMutationArgs = { signalId: string };

export type ClientSignalAcceptanceResult = {
  type: "workspace";
  workspaceId: string;
};

const reopenSignal = async (
  { signalId }: SignalMutationArgs,
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    unwrapApiResponse(
      await signalClient(signalId).reopenings.post(undefined, request),
    );
  });

const snoozeSignal = async (
  { signalId, until }: SignalMutationArgs & { until: Date },
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    unwrapApiResponse(
      await signalClient(signalId).snoozes.post(
        { until: until.toISOString() },
        request,
      ),
    );
  });

const dismissSignal = async (
  { signalId, reason }: SignalMutationArgs & { reason: string | null },
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    unwrapApiResponse(
      await signalClient(signalId).dismissals.post({ reason }, request),
    );
  });

const assignSignal = async (
  {
    signalId,
    assigneeUserId,
  }: SignalMutationArgs & { assigneeUserId: string | null },
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    unwrapApiResponse(
      await signalClient(signalId).assignments.post(
        {
          assigneeUserId:
            assigneeUserId === null ? null : toSafeId<"user">(assigneeUserId),
        },
        request,
      ),
    );
  });

const acceptSignal = async (
  {
    signalId,
    suggestionKind,
    dueDate,
    result,
  }: SignalMutationArgs & {
    suggestionKind: SuggestionKind;
    dueDate?: string;
    result?: ClientSignalAcceptanceResult;
  },
  request: IdempotentRequest,
) =>
  Result.tryPromise(async () => {
    const accepted = unwrapApiResponse(
      await signalClient(signalId).acceptances.post(
        {
          suggestionKind,
          ...(dueDate ? { dueDate } : {}),
          ...(result
            ? {
                result: {
                  type: result.type,
                  workspaceId: toSafeId<"workspace">(result.workspaceId),
                },
              }
            : {}),
        },
        request,
      ),
    );
    return accepted;
  });

const stepRequest = (
  request: IdempotentRequest,
  step: "assign" | "accept",
): IdempotentRequest => ({
  headers: {
    "Idempotency-Key": `${request.headers["Idempotency-Key"]}:${step}`,
  },
});

/**
 * Both steps keep their keys until the second is confirmed: an accepted signal
 * takes no new assignment, so a repeated press must repeat the first one.
 */
const assignAndAcceptSignal = async (
  body: Parameters<typeof assignSignal>[0],
  request: IdempotentRequest,
) => {
  const assigned = await assignSignal(body, stepRequest(request, "assign"));
  if (Result.isError(assigned)) {
    return Result.err(assigned.error);
  }
  return await acceptSignal(
    { signalId: body.signalId, suggestionKind: SUGGESTION_KIND.ASSIGN },
    stepRequest(request, "accept"),
  );
};

/** `decisionKey` is the key of the shared flight the decisions run in. */
export const useIdempotentSignalActions = (decisionKey: QueryKey) => {
  const submit = useIdempotentSubmit(decisionKey);
  return {
    reopenSignal: async (body: SignalMutationArgs) =>
      await submit.run({
        operation: `signal-reopen:${body.signalId}`,
        body,
        send: reopenSignal,
      }),
    snoozeSignal: async (body: Parameters<typeof snoozeSignal>[0]) =>
      await submit.run({
        operation: `signal-snooze:${body.signalId}`,
        body,
        send: snoozeSignal,
      }),
    dismissSignal: async (body: Parameters<typeof dismissSignal>[0]) =>
      await submit.run({
        operation: `signal-dismiss:${body.signalId}`,
        body,
        send: dismissSignal,
      }),
    assignAndAcceptSignal: async (body: Parameters<typeof assignSignal>[0]) =>
      await submit.run({
        operation: `signal-assign:${body.signalId}`,
        body,
        send: assignAndAcceptSignal,
      }),
    acceptSignal: async (body: Parameters<typeof acceptSignal>[0]) =>
      await submit.run({
        operation: `signal-accept:${body.signalId}`,
        body,
        send: acceptSignal,
      }),
  };
};

/**
 * Opens an inspector chat with the signal already in the composer. The
 * reader sends it, so the question can be edited before it costs a request.
 */
export const openSignalChat = (signal: InboxSignal, prompt: string): void => {
  const threadId = startChatThread();
  const scope: ChatThreadRef = signal.workspaceId
    ? { scope: "workspace", workspaceId: signal.workspaceId, threadId }
    : { scope: "global", threadId };
  useChatDraftStore
    .getState()
    .fillDraft(getChatThreadKey(scope), createChatComposerDocument(prompt));
  useInspectorTabsStore.getState().openChat({
    id: threadId,
    label: signal.title,
    ...(signal.workspaceId
      ? {
          workspaceId: signal.workspaceId,
          contextMatterIds: [signal.workspaceId],
        }
      : {}),
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
};

export const openSignalEvidence = ({ id, title }: InboxSignal) => {
  useInspectorTabsStore.getState().openView({
    type: INBOX_SIGNAL_VIEW,
    id: inboxSignalTabId(id),
    label: title,
    payload: { signalId: id },
  });
};
