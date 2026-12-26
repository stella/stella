import { Result } from "better-result";
import * as v from "valibot";

import type { ChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import {
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_HOLD_REASONS,
  CHAT_QUEUE_SEND_REFUSAL,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
  type ChatSendQueuesInsteadCode,
  type QueuedMessageFilesOnRemove,
} from "@stll/api-contract/chat-queue";
import type { ChatRunPlace } from "@stll/api-contract/chat-run-target";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { mayHaveArrived, requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import type { RequestFailure } from "@/state/chat-commands";
import { queuedChatSend, sayMessage } from "@/state/chat-stream";
import type { SaidMessage } from "@/state/chat-stream";

/**
 * A thread's queue on the server: the messages that wait for the thread to
 * be free, sent one by one by the server, and what holds them. The routes
 * are the web's (`apps/web/src/features/chat/chat-queue.ts`).
 */

const queueItemSchema = v.object({
  id: v.string(),
  revision: v.number(),
  preview: v.string(),
  attachmentCount: v.number(),
  sendMode: v.string(),
  /** Who queued it: in a shared chat, it may be a colleague. */
  senderUserId: v.string(),
  /** Why this message does not go by itself, whatever holds the queue. */
  refusalCode: v.optional(v.nullable(v.string())),
});

const queueSchema = v.object({
  items: v.array(queueItemSchema),
  hold: v.nullable(
    v.object({
      reason: v.picklist(CHAT_QUEUE_HOLD_REASONS),
      queuedMessageId: v.nullable(v.string()),
      refusalCode: v.optional(v.nullable(v.string())),
    }),
  ),
});

export type ChatQueue = v.InferOutput<typeof queueSchema>;
export type ChatQueueItem = ChatQueue["items"][number];

/**
 * What the queue says for a hold. It speaks of the member's computer and of
 * Resume only where one of the expired messages is theirs to send, and of the
 * first message only where the refused one is first; else it says that the
 * queue is paused, and the message concerned is marked.
 */
export const chatQueueHoldNotice = ({
  hold,
  items,
  maySend,
}: {
  readonly hold: NonNullable<ChatQueue["hold"]>;
  readonly items: readonly Pick<ChatQueueItem, "id" | "senderUserId">[];
  /** Whether the member sends what `senderUserId` queued. */
  readonly maySend: (senderUserId: string) => boolean;
}) => {
  if (hold.reason !== CHAT_QUEUE_HOLD_REASON.sendRefused) {
    return `held.${hold.reason}` as const;
  }
  if (hold.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired) {
    return items.some(({ senderUserId }) => maySend(senderUserId))
      ? ("held.computer_away_expired" as const)
      : ("held.member" as const);
  }
  return items.at(0)?.id === hold.queuedMessageId
    ? ("held.send-refused" as const)
    : ("held.member" as const);
};

/**
 * What a queued message says of itself when it does not go in its turn; null
 * for one that waits like any other. One that waited out its time for the
 * computer says so beside messages that still go, whose notice is the
 * queue's; where the queue's notice says it already, or the message is not
 * the member's to send, the mark is short.
 */
export const queuedMessageNotice = ({
  hold,
  item,
  maySend,
}: {
  readonly hold: ChatQueue["hold"];
  readonly item: Pick<ChatQueueItem, "id" | "refusalCode">;
  readonly maySend: boolean;
}): "notSent" | "notSentComputerAway" | null => {
  if (item.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired) {
    return !maySend ||
      hold?.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired
      ? "notSent"
      : "notSentComputerAway";
  }
  return hold?.reason === CHAT_QUEUE_HOLD_REASON.sendRefused &&
    hold.queuedMessageId === item.id
    ? "notSent"
    : null;
};

/** How a message goes when its text is anonymized first (`sendMode`). */
const CHAT_SEND_MODE_ANONYMIZED = "anonymized";

const doneSchema = v.object({});

type QueueRequest = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

const queuePath = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}/queue` as const;

const messagePath = (threadId: string, messageId: string) =>
  `${queuePath(threadId)}/${encodeURIComponent(messageId)}`;

const isQueuesInsteadCode = (code: string): code is ChatSendQueuesInsteadCode =>
  Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE).some((known) => known === code);

/**
 * Whether the server refused a send so that it is queued instead. A send that
 * may have arrived is not: the turn or message it was refused for can be an
 * earlier attempt of its own.
 */
export const queuesInstead = ({
  error,
  undelivered,
}: RequestFailure): boolean =>
  undelivered === "not_sent" &&
  error._tag === "ApiRequestError" &&
  error.code !== undefined &&
  isQueuesInsteadCode(error.code);

/**
 * Read the thread's queue from the server and tell the command ledger which of
 * the member's own messages are already queued there (`senderUserId`), so an
 * earlier unanswered enqueue settles instead of stalling later sends.
 */
export const readChatQueue = async ({
  commands,
  fetch,
  source,
  threadId,
}: QueueRequest & {
  readonly commands: ChatCommandLedger;
}): Promise<Result<ChatQueue, ApiError>> => {
  const queue = await requestApi({
    fetch,
    path: queuePath(threadId),
    schema: queueSchema,
    source,
  });
  if (Result.isOk(queue)) {
    const userId = source.session()?.userId;
    if (userId !== undefined) {
      commands.stored(
        new Set(
          queue.value.items
            .filter((item) => item.senderUserId === userId)
            .map(({ id }) => id),
        ),
      );
    }
  }
  return queue;
};

/** A queued message as the queue lists it, at the revision it holds. */
export type QueuedChatItem = v.InferOutput<typeof queueItemSchema>;

/**
 * Queues a message the member said, under the id of its command: tried again
 * by either way, a message whose queueing may have got through is the same
 * one.
 */
export const queueChatMessage = async ({
  commands,
  fetch,
  newMessageId,
  shownPlace,
  source,
  ...said
}: SaidMessage & {
  readonly commands: ChatCommandLedger;
  readonly fetch: QueueRequest["fetch"];
  /** The message's id, unless this is another try of an earlier one. */
  readonly newMessageId: string;
  /** Where the thread showed that the message goes (`queuedShownPlace`). */
  readonly shownPlace: ChatRunPlace | undefined;
  readonly source: QueueRequest["source"];
}): Promise<Result<QueuedChatItem, RequestFailure>> => {
  const command = await sayMessage(said, { commands, newId: newMessageId });
  if (Result.isError(command)) {
    return Result.err(command.error);
  }
  const { attempted, conclude, id: messageId, unanswered } = command.value;
  attempted();
  const queued = await enqueueChatMessage({
    fetch,
    send: queuedChatSend({ ...said, messageId, shownPlace }),
    source,
    threadId: said.threadId,
  });
  if (Result.isOk(queued)) {
    conclude({ type: "accepted", turnId: null });
    return Result.ok(queued.value);
  }
  const { error } = queued;
  if (!mayHaveArrived(error)) {
    conclude({ type: "refused", receipt: "none" });
  }
  return Result.err({ error, undelivered: unanswered() });
};

/** Queue `send` under its message's own id; a repeat answers the same item. */
const enqueueChatMessage = async ({
  fetch,
  send,
  source,
  threadId,
}: QueueRequest & {
  readonly send: ReturnType<typeof queuedChatSend>;
}): Promise<Result<QueuedChatItem, ApiError>> =>
  (
    await requestApi({
      fetch,
      path: queuePath(threadId),
      body: { send },
      schema: v.object({ item: queueItemSchema }),
      source,
    })
  ).map(({ item }) => item);

const wholeMessageSchema = v.object({
  message: v.object({ parts: v.array(v.unknown()) }),
  revision: v.number(),
});

/** One queued message whole, with the revision read. */
export const readQueuedChatMessage = async ({
  fetch,
  messageId,
  source,
  threadId,
}: QueueRequest & { readonly messageId: string }): Promise<
  Result<v.InferOutput<typeof wholeMessageSchema>, ApiError>
> =>
  await requestApi({
    fetch,
    path: messagePath(threadId, messageId),
    schema: wholeMessageSchema,
    source,
  });

/**
 * Remove a queued message at the revision read (409 once edited since);
 * `files` says whether the files its queueing stored go with it.
 */
export const removeQueuedChatMessage = async ({
  fetch,
  files,
  messageId,
  revision,
  source,
  threadId,
}: QueueRequest & {
  readonly files: QueuedMessageFilesOnRemove;
  readonly messageId: string;
  readonly revision: number;
}): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    fetch,
    method: "DELETE",
    path: `${messagePath(threadId, messageId)}?files=${files}&revision=${String(revision)}`,
    schema: v.object({ message: v.unknown() }),
    source,
  });

/** Move a queued message before `beforeId`, or to the end with `null`. */
export const moveQueuedChatMessage = async ({
  beforeId,
  fetch,
  messageId,
  source,
  threadId,
}: QueueRequest & {
  readonly beforeId: string | null;
  readonly messageId: string;
}): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    fetch,
    path: `${messagePath(threadId, messageId)}/move`,
    body: { beforeId },
    schema: doneSchema,
    source,
  });

/**
 * Send a queued message next, now: a running turn is stopped, a turn that
 * waits on the person is ended, a held queue is released.
 */
export const sendQueuedChatMessageNow = async ({
  fetch,
  messageId,
  source,
  threadId,
}: QueueRequest & { readonly messageId: string }): Promise<
  Result<unknown, ApiError>
> =>
  await requestApi({
    fetch,
    method: "POST",
    path: `${messagePath(threadId, messageId)}/send-now`,
    schema: doneSchema,
    source,
  });

/** Pause (`pause`) or resume (`resume`) the thread's queue. */
export const holdChatQueue = async ({
  fetch,
  hold,
  source,
  threadId,
}: QueueRequest & { readonly hold: "pause" | "resume" }): Promise<
  Result<unknown, ApiError>
> => {
  const request = {
    fetch,
    path: `${queuePath(threadId)}/hold`,
    schema: doneSchema,
    source,
  } as const;
  return hold === "pause"
    ? await requestApi({ ...request, method: "PUT" })
    : await requestApi({ ...request, method: "DELETE" });
};

const textPartSchema = v.object({
  type: v.literal("text"),
  content: v.string(),
});

/**
 * The text of a queued message made only of text, as the composer holds
 * it; `null` for one with any other part (a file, a pasted text), which the
 * phone neither steers nor edits.
 */
export const queuedMessageText = (parts: readonly unknown[]): string | null => {
  const texts: string[] = [];
  for (const part of parts) {
    const parsed = v.safeParse(textPartSchema, part);
    if (!parsed.success) {
      return null;
    }
    texts.push(parsed.output.content);
  }
  const text = texts.join("\n\n").trim();
  return text === "" ? null : text;
};

/**
 * The text a running turn may be handed of a queued message: plain text,
 * not sent anonymized, within what one steer takes; else `null`, and the
 * message is sent next instead.
 */
export const steerableQueuedText = ({
  parts,
  sendMode,
}: {
  readonly parts: readonly unknown[];
  readonly sendMode: string;
}): string | null => {
  const text = queuedMessageText(parts);
  return sendMode === CHAT_SEND_MODE_ANONYMIZED ||
    text === null ||
    text.length > DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH
    ? null
    : text;
};
