import { panic, Result } from "better-result";

import type { ChatCloudStart } from "@stll/api-contract/chat-local-run-state";
import {
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunPlace,
  chatRunPlaceOf,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";

import { ApiRequestError } from "./api-request";
import type { RequestFailure } from "./chat-commands";

/** Where a thread's next message runs, as the server's read of it says. */
export type ReadChatPlace = {
  readonly type: "read";
  readonly runTarget: ChatRunTarget;
  /** Whether the thread stores that, or the server would start it there. */
  readonly source: ChatRunTargetSource;
  /**
   * Why a new chat starts in the cloud although the member last chose their
   * computer; null when the computer reports nothing amiss.
   */
  readonly passedOver?: Promise<ChatCloudStart | null>;
};

/** The server named a place this build does not know, or none. */
export type UnreadChatPlace = { readonly type: "unread" };

/**
 * The same for a thread this phone just named, which opens before the server
 * said where it starts: `null` when that could not be read.
 */
export type ChatPlace =
  | ReadChatPlace
  | UnreadChatPlace
  | { readonly type: "reading"; readonly start: Promise<ReadChatPlace | null> };

/** How long a message waits for that read. */
const START_WAIT_MS = 5000;

const waited = async (ms: number): Promise<null> =>
  await new Promise((resolve) => {
    setTimeout(() => {
      resolve(null);
    }, ms);
  });

const aborted = async (signal: AbortSignal): Promise<null> =>
  await new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        resolve(null);
      },
      { once: true },
    );
  });

/** What a message says of the place shown above the box. */
export type MessagePlace = {
  /** Undefined for a thread that has a place of its own. */
  readonly runTarget: ChatRunTarget | undefined;
  /** The server refuses the message when the thread runs elsewhere by now. */
  readonly shownPlace: ChatRunPlace;
};

const messagePlace = ({ runTarget, source }: ReadChatPlace): MessagePlace => ({
  runTarget: source === CHAT_RUN_TARGET_SOURCE.chat ? undefined : runTarget,
  shownPlace: chatRunPlaceOf(runTarget),
});

type SendToPlaceOptions = {
  readonly place: ChatPlace;
  /** Aborted once the member leaves the thread. */
  readonly signal: AbortSignal;
  /** They left before the place was known: nothing is sent. */
  readonly onLeft: () => void;
  /** The place was not read, in time or at all: nothing is sent. */
  readonly onUnread: () => void;
  readonly wait?: (ms: number) => Promise<null>;
};

/**
 * Sends to the place the thread shows, which the message names. A place not
 * read in time is a failure: the member was not shown where the message would
 * go.
 */
export const sendToPlace = async <TSent, TFailure extends RequestFailure>(
  { onLeft, onUnread, place, signal, wait = waited }: SendToPlaceOptions,
  send: (named: MessagePlace) => Promise<Result<TSent, TFailure>>,
): Promise<Result<TSent, RequestFailure | TFailure>> => {
  const read = await readPlace(
    place,
    async (start) =>
      await Promise.race([start, wait(START_WAIT_MS), aborted(signal)]),
  );
  if (read !== null && !signal.aborted) {
    return await send(messagePlace(read));
  }
  if (signal.aborted) {
    onLeft();
  } else {
    onUnread();
  }
  return Result.err({
    error: new ApiRequestError({
      message: "Where the chat runs was not read",
    }),
    undelivered: "not_sent",
  });
};

const readPlace = async (
  place: ChatPlace,
  inTime: (
    start: Promise<ReadChatPlace | null>,
  ) => Promise<ReadChatPlace | null>,
): Promise<ReadChatPlace | null> => {
  switch (place.type) {
    case "read":
      return place;
    case "unread":
      return null;
    case "reading":
      return await inTime(place.start);
    default:
      place satisfies never;
      return panic("Unknown place of a chat");
  }
};

/** Whether a message was refused because its chat is not as it was shown. */
export const isShownStale = ({ error }: RequestFailure): boolean =>
  error._tag === "ApiRequestError" &&
  error.code === CHAT_HISTORY_CHANGED_ERROR_CODE;
