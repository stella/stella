import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import type { ChatDraftAttachment } from "@/components/chat-editor-provider";
import type { ChatThreadOptionsContext } from "@/features/chat/chat-query-contract";
import { findChatRequestError } from "@/features/chat/chat-request-error";
import type { ChatMessageStartError } from "@/features/chat/chat-runtime";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { buildChatRequestMessage } from "@/features/chat/lib/build-chat-request-message";
import type { ChatAttachmentReadError } from "@/features/chat/lib/chat-attachment-read-error";
import type { EmptyChatMessageError } from "@/features/chat/lib/chat-message-model-content";
import { newChatRunTarget } from "@/features/chat/new-chat-target.logic";
import { chatThreadOptions } from "@/features/chat/queries";
import { setThreadActiveSkill } from "@/features/chat/thread-active-skill-store";
import { getTranslator } from "@/i18n/translator";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

type NewThreadHandoffError =
  ChatAttachmentReadError | ChatMessageStartError | EmptyChatMessageError;

/** Says why a `/new` message stayed in its composer. A chat still busy with
 *  an earlier send is no failure to report. */
export const notifyNewThreadHandoffError = (
  error: NewThreadHandoffError,
): void => {
  const t = getTranslator();
  if (findChatRequestError(error)?.kind === "not_started") {
    notifyUserProblem("expected", t("chat.sendErrorNotStarted"));
    return;
  }
  notifyUserError(error, t("chat.sendErrorMessageEmpty"));
};

/**
 * What a hand-off sends its message with. Where the turn runs is a value the
 * send already waited for (`runTarget`), never a getter: the page may show
 * another chat by the time one would be read.
 */
type HandoffContext = ChatThreadOptionsContext & { getRunTarget?: undefined };

type StartNewThreadCommandHandoffArgs = {
  activeOrganizationId: string;
  context: HandoffContext;
  files: ChatDraftAttachment[];
  html: string;
  queryClient: QueryClient;
  /**
   * Where the composer's gate said the message runs, so the new thread starts
   * there; a surface without a composer states `undefined`, and the thread
   * starts where the server starts a new chat.
   */
  runTarget: ChatRunTarget | undefined;
  threadRef: ChatThreadRef;
};

/**
 * The new thread's data a hand-off starts its runtime on, carrying where the
 * first send runs. Until the server's read of the thread reflects that turn,
 * the destination page reads this entry, so it shows the target the turn
 * runs on rather than the one the read gave the draft. The place is kept with
 * the chat's draft as well: a refused message leaves the server without it.
 */
export const readHandoffThread = async ({
  activeOrganizationId,
  context,
  queryClient,
  runTarget: sentTo,
  threadRef,
}: Pick<
  StartNewThreadCommandHandoffArgs,
  "activeOrganizationId" | "context" | "queryClient" | "runTarget" | "threadRef"
>) => {
  const options = chatThreadOptions({
    activeOrganizationId,
    context,
    key: threadRef,
  });
  const data = await queryClient.query({ ...options, staleTime: "static" });
  // A thread its read places nowhere runs on stella, as its page shows it.
  const runTarget =
    sentTo ??
    newChatRunTarget({
      ...data,
      anonymized: context.getSendMode?.() === CHAT_SEND_MODE.anonymized,
    }) ??
    data.runTarget ??
    CHAT_CLOUD_RUN_TARGET;
  const seeded = {
    ...data,
    runTarget,
    // Explains a start on stella; the member's own pick needs no reason.
    lastRunOn:
      runTarget.kind === data.runTarget?.kind ? (data.lastRunOn ?? null) : null,
  };
  queryClient.setQueryData(options.queryKey, seeded);
  if (data.runTargetSource !== CHAT_RUN_TARGET_SOURCE.chat) {
    useChatDraftStore.getState().holdDraftPlace(getChatThreadKey(threadRef), {
      runTarget,
      runTargetSource: data.runTargetSource ?? CHAT_RUN_TARGET_SOURCE.available,
      lastRunOn: seeded.lastRunOn,
    });
  }
  return seeded;
};

/**
 * Starts `/new <message>` on a fresh thread before its destination mounts.
 *
 * The caller changes surface only after this returns, so a setup failure
 * bubbles to the editor and restores the original text and attachments.
 *
 * A skill in `context` is stored for the new thread first: until the
 * server has saved the thread, the destination page has no other record
 * of it.
 */
export const startNewThreadCommandHandoff = async ({
  activeOrganizationId,
  context,
  files,
  html,
  queryClient,
  runTarget,
  threadRef,
}: StartNewThreadCommandHandoffArgs): Promise<
  Result<void, NewThreadHandoffError>
> => {
  const message = await buildChatRequestMessage({ files, html });
  if (message.isErr()) {
    return Result.err(message.error);
  }
  const activeSkill = context.getActiveSkill?.();
  if (activeSkill !== undefined) {
    setThreadActiveSkill(threadRef, activeSkill);
  }
  const [data, { acquireChatRuntime }] = await Promise.all([
    readHandoffThread({
      activeOrganizationId,
      context,
      queryClient,
      runTarget,
      threadRef,
    }),
    import("@/features/chat/chat-runtime-registry"),
  ]);
  const chat = acquireChatRuntime({
    activeOrganizationId,
    // The turn carries the place the thread's entry shows.
    context: {
      ...context,
      getRunTarget: () => data.runTarget,
    },
    data,
    key: threadRef,
    queryClient,
  });

  const started = await chat.startRouteHandoffMessage(message.value, {
    body: { runTarget: data.runTarget },
    timingSurface: "chat-thread",
  });
  return started.map(() => undefined);
};
