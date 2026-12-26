import { useState } from "react";

import { Result } from "better-result";
import * as v from "valibot";

import type {
  ChatLocalRunDocument,
  ChatLocalRunDocumentCallAnswerRequest,
  ChatLocalRunDocumentCallClaimOutcome,
  ChatLocalRunDocumentCallClaimRequest,
} from "@stll/api-contract/chat-local-run-document-call";
import { sleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";
import {
  useExternalSyncEffect,
  useIsMounted,
  useLatestCallback,
} from "@stll/ui/effects";

import {
  createRunDocumentCalls,
  type RunDocumentCallRef,
  type ShownRunDocument,
  type SuggestChangesInput,
  type SuggestChangesRun,
} from "@/components/ai-suggestions/run-document-calls";
import { SUGGEST_CHANGES_TOOL_NAME } from "@/components/chat/chat-ui-tools";
import { listenToRunDocumentCalls } from "@/features/chat/local-run-document-calls";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import type { ActiveDocxEditModeState } from "@/lib/chat-edit-mode";
import type { ChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { type APIError, toAPIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

type UseRunDocumentCallsOptions = {
  /** The saved file open beside the chat, if any. */
  activeFile:
    { entityId: string; fileFieldId?: string | undefined } | undefined;
  chatThreadId: ChatThreadId;
  /** `checking`: whether the document can be edited safely is not known yet. */
  editState: ActiveDocxEditModeState["type"] | "checking";
  editorReady: boolean;
  hasEditor: () => boolean;
  runSuggestChanges: (
    input: SuggestChangesInput,
    threadId: ChatThreadId,
  ) => SuggestChangesRun;
  workspaceId: string | undefined;
};

/** What the page needs of a call; the editor's own parser reads the rest. */
const suggestChangesInputSchema = v.looseObject({
  operations: v.array(v.unknown()),
});

/** A page older than the server that asks it, during a deploy. */
const UNKNOWN_CHANGE =
  "This page cannot make this change. Ask the user to reload stella.";

const captureCallError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "useRunDocumentCalls:request",
    scope: { type: "handler", handlerId: "useRunDocumentCalls:request" },
  });
};

const callPath = ({ callId, threadId }: RunDocumentCallRef) => {
  const thread = api.chat.threads({
    threadId: toSafeId<"chatThread">(threadId),
  });
  return thread["document-calls"]({ callId });
};

/** The server understood and said no: asking again changes nothing. */
const isFinalRefusal = ({ status }: APIError): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

/** Makes the changes a run on the member's computer asks for in this page. */
export const useRunDocumentCalls = ({
  activeFile,
  chatThreadId,
  editState,
  editorReady,
  hasEditor,
  runSuggestChanges,
  workspaceId,
}: UseRunDocumentCallsOptions) => {
  const isMounted = useIsMounted();
  const shown = useLatestCallback(
    (
      document: ChatLocalRunDocument,
      threadId: ChatThreadId,
    ): ShownRunDocument => {
      // A page that closed shows nothing, whatever it showed last.
      if (
        !isMounted() ||
        activeFile === undefined ||
        threadId !== chatThreadId
      ) {
        return { type: "none" };
      }
      if (
        activeFile.entityId !== document.entityId ||
        workspaceId !== document.workspaceId
      ) {
        return { type: "refused", reason: "other_document" };
      }
      if (activeFile.fileFieldId !== document.fileFieldId) {
        return { type: "refused", reason: "other_version" };
      }
      if (!editorReady || !hasEditor() || editState === "checking") {
        return { type: "opening" };
      }
      return editState === "unavailable"
        ? { type: "refused", reason: "view_only" }
        : { type: "editable" };
    },
  );
  const claim = useLatestCallback(
    async (
      call: RunDocumentCallRef,
      request: ChatLocalRunDocumentCallClaimRequest,
    ): Promise<ChatLocalRunDocumentCallClaimOutcome | null> => {
      const sent = await Result.tryPromise(
        async () =>
          await invokeAppOnlyWrite(
            "chat.document-calls.claim",
            async () => await callPath(call).claim.post(request),
          ),
      );
      if (Result.isError(sent)) {
        captureCallError(sent.error.cause);
        return null;
      }
      if (sent.value.error) {
        const error = toAPIError(sent.value.error);
        captureCallError(error);
        return isFinalRefusal(error) ? { type: "not_claimed" } : null;
      }
      return sent.value.data.outcome;
    },
  );
  const answer = useLatestCallback(
    async (
      call: RunDocumentCallRef,
      request: ChatLocalRunDocumentCallAnswerRequest,
    ) => {
      const sent = await Result.tryPromise(
        async () =>
          await invokeAppOnlyWrite(
            "chat.document-calls.answer",
            async () => await callPath(call).answer.post(request),
          ),
      );
      if (Result.isError(sent)) {
        captureCallError(sent.error.cause);
        return false;
      }
      if (sent.value.error) {
        const error = toAPIError(sent.value.error);
        captureCallError(error);
        return isFinalRefusal(error);
      }
      return true;
    },
  );
  const run = useLatestCallback(
    (
      toolName: string,
      input: Record<string, unknown>,
      threadId: ChatThreadId,
    ): SuggestChangesRun => {
      const change = v.safeParse(suggestChangesInputSchema, input);
      return toolName === SUGGEST_CHANGES_TOOL_NAME && change.success
        ? runSuggestChanges(change.output, threadId)
        : {
            output: { ok: false, error: UNKNOWN_CHANGE },
            stored: Promise.resolve([]),
          };
    },
  );
  const [calls] = useState(() =>
    createRunDocumentCalls({
      answer,
      claim,
      createId: createUuid,
      // The wall clock, which goes on while the computer sleeps.
      nowMs: () => Temporal.Now.instant().epochMilliseconds,
      run,
      shown,
      wait: sleep,
    }),
  );
  const entityId = activeFile?.entityId;
  const fileFieldId = activeFile?.fileFieldId;
  useExternalSyncEffect(() => {
    detached(calls.onShownChange(), "run-document-calls.shown-change");
  }, [calls, chatThreadId, editorReady, editState, entityId, fileFieldId]);
  useExternalSyncEffect(
    () =>
      listenToRunDocumentCalls(chatThreadId, (value) => {
        detached(
          calls.onEvent(chatThreadId, value),
          "run-document-calls.event",
        );
      }),
    [calls, chatThreadId],
  );
};
