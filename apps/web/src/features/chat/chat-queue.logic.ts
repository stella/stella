import { panic } from "better-result";

import { CHAT_SEND_MODE, type ChatSendMode } from "@stll/anonymize-chat";
import { isChatPastedTextPart } from "@stll/api-contract/chat";
import {
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
  type ChatQueueHoldReason,
} from "@stll/api-contract/chat-queue";
import type { ChatLocalRunSteerRefusal } from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  type ChatThreadSendState,
} from "@stll/api-contract/chat-send-intent";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner";
import { userFileIdFromUrl } from "@stll/api-contract/user-file-url";

import type {
  ChatMessageDraftFile,
  ChatMessageDraftHandoff,
} from "@/components/chat-editor-provider";
import { decodeBase64DataUrl } from "@/components/chat/chat-thread-messages.logic";
import type { ChatQueue, ChatQueueItem } from "@/features/chat/chat-queue";
import {
  type ChatSendFailure,
  type ChatSendMessageOptions,
  type ChatUserMessageInput,
  hasChatErrorCode,
} from "@/features/chat/chat-runtime";
import type { TranslationKey } from "@/i18n/types";
import type {
  ChatEditApplyMode,
  DocxEditRepresentation,
} from "@/lib/chat-edit-mode";
import { createUuid } from "@/lib/uuid";

/**
 * The request options a message is queued with: its send mode and DOCX edit
 * preferences as they are now, so toggling a mode between queueing and
 * sending never changes the queued message.
 */
export const snapshotChatRequestOptions = ({
  docxEditRepresentation,
  editApplyMode,
  options,
  sendMode,
}: {
  docxEditRepresentation: DocxEditRepresentation | undefined;
  editApplyMode: ChatEditApplyMode | undefined;
  options: ChatSendMessageOptions | undefined;
  sendMode: ChatSendMode | undefined;
}): ChatSendMessageOptions | undefined => {
  if (sendMode === undefined && editApplyMode === undefined) {
    return options;
  }

  return {
    ...options,
    body: {
      ...(sendMode === undefined ? {} : { sendMode }),
      ...(editApplyMode === undefined ? {} : { editApplyMode }),
      ...(docxEditRepresentation === undefined
        ? {}
        : { docxEditRepresentation }),
      ...options?.body,
    },
  };
};

/** A message's parts as the page would show it once sent. */
export const messagePartsOf = (
  message: ChatUserMessageInput,
): readonly unknown[] =>
  typeof message.content === "string"
    ? [{ type: "text", content: message.content }]
    : message.content;

/**
 * A file part as the composer holds it again: one the server stores by
 * reference, one sent inline (`buildChatRequestMessage`) as the file it was
 * picked as. `null` for any other part.
 */
const draftFileOfPart = (part: unknown): ChatMessageDraftFile | null => {
  if (
    typeof part !== "object" ||
    part === null ||
    !("type" in part) ||
    (part.type !== "image" && part.type !== "document") ||
    !("source" in part) ||
    typeof part.source !== "object" ||
    part.source === null ||
    !("value" in part.source) ||
    typeof part.source.value !== "string"
  ) {
    return null;
  }
  const mimeType =
    "mimeType" in part.source && typeof part.source.mimeType === "string"
      ? part.source.mimeType
      : "application/octet-stream";
  const filename =
    "metadata" in part &&
    typeof part.metadata === "object" &&
    part.metadata !== null &&
    "filename" in part.metadata &&
    typeof part.metadata.filename === "string"
      ? part.metadata.filename
      : undefined;
  const { value } = part.source;
  if (userFileIdFromUrl(value) !== null) {
    return {
      type: "stored_file",
      filename: filename ?? value,
      id: createUuid(),
      mimeType,
      url: value,
    };
  }
  const bytes = decodeBase64DataUrl(value);
  if (bytes.isErr() || filename === undefined) {
    return null;
  }
  return {
    type: "file",
    file: new File([bytes.value], filename, { type: mimeType }),
    filename,
    id: createUuid(),
    mimeType,
  };
};

/**
 * What of a message the composer can hold again: its markup, its pasted
 * texts and its files.
 */
export const composerDraftOfParts = (
  parts: readonly unknown[],
): ChatMessageDraftHandoff => {
  const html: string[] = [];
  const pastedTexts: string[] = [];
  const files: ChatMessageDraftFile[] = [];
  for (const part of parts) {
    const file = draftFileOfPart(part);
    if (file !== null) {
      files.push(file);
    } else if (isChatPastedTextPart(part)) {
      pastedTexts.push(part.content);
    } else if (
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      part.type === "text" &&
      "content" in part &&
      typeof part.content === "string"
    ) {
      html.push(part.content);
    }
  }
  return { files, html: html.join(""), pastedTexts };
};

/**
 * The composer's HTML of a message of `parts` that is text alone, sent raw;
 * `null` for any other message, which only goes as a message of its own.
 */
const rawTextOfParts = ({
  parts,
  sendMode,
}: {
  parts: readonly unknown[];
  sendMode: ChatSendMode | undefined;
}): string | null => {
  if (
    sendMode === CHAT_SEND_MODE.anonymized ||
    parts.length === 0 ||
    !parts.every(isTextPart)
  ) {
    return null;
  }
  const draft = composerDraftOfParts(parts);
  const text = draft.html.trim();
  return draft.pastedTexts.length === 0 && text !== "" ? text : null;
};

/**
 * The text a running turn can be handed for a message of `parts`: raw text (a
 * turn on the computer is never anonymized) no longer than the steer takes.
 * The API reads it as it reads a sent message before the turn is handed it.
 */
const steerableTextOfParts = (
  message: Parameters<typeof rawTextOfParts>[0],
): string | null => {
  const text = rawTextOfParts(message);
  return text !== null && text.length <= DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH
    ? text
    : null;
};

const isTextPart = (part: unknown): boolean =>
  typeof part === "object" &&
  part !== null &&
  "type" in part &&
  (part.type === "text" || isChatPastedTextPart(part));

/** `rawTextOfParts` of a message the member sends now, however long: what
 *  takes it says whether it is too long. */
export const rawMessageText = (
  message: ChatUserMessageInput,
  options: ChatSendMessageOptions | undefined,
): string | null =>
  rawTextOfParts({
    parts: messagePartsOf(message),
    sendMode: options?.body?.sendMode,
  });

/** `steerableTextOfParts` of a message the member sends now. */
export const steerableMessageText = (
  message: ChatUserMessageInput,
  options: ChatSendMessageOptions | undefined,
): string | null =>
  steerableTextOfParts({
    parts: messagePartsOf(message),
    sendMode: options?.body?.sendMode,
  });

/**
 * What Send now hands a running turn of a queued message read whole: its
 * text, steered at the revision read. Send now was decided on the queue's
 * read of the message (`queuedSendNow`); a read of another revision is a
 * message changed since (on another device, say switched to anonymized), so
 * `null` sends it next instead, and so does a message read whole that is not
 * `steerableTextOfParts`.
 */
export const queuedSteerOf = ({
  item,
  read,
}: {
  item: Pick<ChatQueueItem, "revision" | "sendMode">;
  read: { message: { parts: readonly unknown[] }; revision: number };
}): { revision: number; text: string } | null => {
  if (read.revision !== item.revision) {
    return null;
  }
  const text = steerableTextOfParts({
    parts: read.message.parts,
    sendMode: item.sendMode,
  });
  return text === null ? null : { revision: read.revision, text };
};

/**
 * Why a steer left the message queued: what the turn or the API said
 * (`ChatLocalRunSteerRefusal`), or `message_not_plain` for a message with
 * files or one sent anonymized, which only goes as a message of its own.
 */
export type ChatSteerRefusal = ChatLocalRunSteerRefusal | "message_not_plain";

/** What the member is told about a steer that left the message queued. */
export const CHAT_STEER_REFUSAL_MESSAGES = {
  turn_not_running: "chat.steerRefused.turnNotRunning",
  no_run: "chat.steerRefused.noRun",
  harness_cannot_steer: "chat.steerRefused.cannotSteer",
  run_full: "chat.steerRefused.runFull",
  queued_message_changed: "chat.steerRefused.queuedMessageChanged",
  not_taken: "chat.steerRefused.notTaken",
  message_not_plain: "chat.steerRefused.notPlain",
} as const satisfies Record<ChatSteerRefusal, TranslationKey>;

/** What the queue line says while something holds the queue. */
export const CHAT_QUEUE_HOLD_NOTICE_KEYS = {
  "turn-failed": "chat.queue.heldTurnFailed",
  "turn-interrupted": "chat.queue.heldTurnInterrupted",
  member: "chat.queue.heldByMember",
  "send-refused": "chat.queue.heldSendRefused",
  "usage-limit": "chat.queue.heldUsageLimit",
  "computer-away": "chat.queue.heldComputerAway",
} as const satisfies Record<ChatQueueHoldReason, TranslationKey>;

/**
 * What the queue banner says for a hold. It speaks of the member's computer
 * and of Resume only where one of the expired messages is theirs to send, and
 * of the first message only where the refused one is first; else it says that
 * the queue is paused, and the message concerned is marked.
 */
export const chatQueueHoldNoticeKey = ({
  hold,
  items,
  maySend,
}: {
  hold: NonNullable<ChatQueue["hold"]>;
  items: readonly Pick<ChatQueueItem, "id" | "senderUserId">[];
  /** Whether the member sends what `senderUserId` queued. */
  maySend: (senderUserId: string) => boolean;
}): TranslationKey => {
  if (hold.reason !== CHAT_QUEUE_HOLD_REASON.sendRefused) {
    return CHAT_QUEUE_HOLD_NOTICE_KEYS[hold.reason];
  }
  if (hold.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired) {
    return items.some(({ senderUserId }) => maySend(senderUserId))
      ? "chat.queue.heldComputerAwayExpired"
      : CHAT_QUEUE_HOLD_NOTICE_KEYS.member;
  }
  return items.at(0)?.id === hold.queuedMessageId
    ? CHAT_QUEUE_HOLD_NOTICE_KEYS["send-refused"]
    : CHAT_QUEUE_HOLD_NOTICE_KEYS.member;
};

/**
 * What a queued message says of itself when it does not go in its turn; null
 * for one that waits like any other. One that waited out its time for the
 * computer says so beside messages that still go, whose notice is the
 * queue's; where the queue's notice says it already, or the message is not
 * the member's to send, the mark is short.
 */
export const queuedMessageNoticeKey = ({
  hold,
  item,
  maySend,
}: {
  hold: ChatQueue["hold"];
  item: Pick<ChatQueueItem, "id" | "refusalCode">;
  maySend: boolean;
}): TranslationKey | null => {
  const isShort =
    !maySend ||
    hold?.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired;
  if (item.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired) {
    return isShort ? "chat.queue.notSent" : "chat.queue.notSentComputerAway";
  }
  return hold?.reason === CHAT_QUEUE_HOLD_REASON.sendRefused &&
    hold.queuedMessageId === item.id
    ? "chat.queue.notSent"
    : null;
};

/**
 * Whether the server refused a sent message so that it is queued instead: a
 * turn runs, a turn waits on the member, or messages wait ahead of it. One
 * that may have arrived is not: what is ahead of it can be an earlier attempt
 * of its own.
 */
export const isQueueInsteadRefusal = ({
  error,
  undelivered,
}: ChatSendFailure): boolean =>
  undelivered === "not_sent" &&
  Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE).some((code) =>
    hasChatErrorCode(error, code),
  );

/**
 * Whether a running turn may be handed a queued message in its place, as far
 * as the queue's read tells: text alone, queued to be sent raw. Its text is
 * read whole before the turn is handed it (`queuedSteerOf`).
 */
const mayHandQueuedToTurn = (item: ChatQueueItem): boolean =>
  item.attachmentCount === 0 &&
  item.preview.trim() !== "" &&
  item.sendMode === CHAT_SEND_MODE.rawOverride;

/**
 * What Send now does with a queued message, by what the thread does:
 * - `steer`: a turn on the member's computer that takes a message mid-turn
 *   runs; it is handed the message's text, read whole, and goes on with it.
 * - `replace`: a turn waits on the member; Send now ends what it waits on,
 *   which the member confirms first.
 * - `send`: the server sends it next, now, stopping a turn that runs.
 */
export type QueuedSendNow =
  { type: "steer" } | { type: "replace" } | { type: "send" };

export const queuedSendNow = (
  state: ChatThreadSendState,
  item: ChatQueueItem,
): QueuedSendNow => {
  switch (state.type) {
    case "idle":
      return { type: "send" };
    case "waiting_on_member":
      return { type: "replace" };
    case "working":
      return state.steering === CHAT_TURN_STEERING.steerable &&
        mayHandQueuedToTurn(item)
        ? { type: "steer" }
        : { type: "send" };
    default:
      state satisfies never;
      return panic("Unhandled thread send state");
  }
};

/**
 * Where moving the message `id` one place up or down puts it: before the
 * message `beforeId`, or at the end with `null`. `undefined` when it cannot
 * move that way.
 */
export const queueMoveTarget = ({
  direction,
  id,
  items,
}: {
  direction: "down" | "up";
  id: string;
  items: readonly Pick<ChatQueueItem, "id">[];
}): { beforeId: string | null } | undefined => {
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) {
    return undefined;
  }
  if (direction === "up") {
    const previous = items.at(index - 1);
    return index === 0 || previous === undefined
      ? undefined
      : { beforeId: previous.id };
  }
  if (index === items.length - 1) {
    return undefined;
  }
  return { beforeId: items.at(index + 2)?.id ?? null };
};

/** The queue with the message `id` moved before `beforeId` (or last). */
export const withQueuedMessageMoved = ({
  beforeId,
  id,
  queue,
}: {
  beforeId: string | null;
  id: string;
  queue: ChatQueue;
}): ChatQueue => {
  const moved = queue.items.find((item) => item.id === id);
  if (moved === undefined) {
    return queue;
  }
  const rest = queue.items.filter((item) => item.id !== id);
  const at =
    beforeId === null
      ? rest.length
      : rest.findIndex((item) => item.id === beforeId);
  const items = [
    ...rest.slice(0, at === -1 ? rest.length : at),
    moved,
    ...rest.slice(at === -1 ? rest.length : at),
  ].map((item, index) => ({ ...item, position: index + 1 }));
  return { hold: queue.hold, items };
};

/** The queue without the message `id`; the hold goes with the last one. */
export const withQueuedMessageRemoved = ({
  id,
  queue,
}: {
  id: string;
  queue: ChatQueue;
}): ChatQueue => {
  const items = queue.items
    .filter((item) => item.id !== id)
    .map((item, index) => ({ ...item, position: index + 1 }));
  return { hold: items.length === 0 ? null : queue.hold, items };
};
