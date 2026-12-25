import { panic, Result } from "better-result";

import {
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";

import { ApiRequestError } from "./api-request";
import type { RequestFailure } from "./chat-commands";

/** Where a thread's next message runs, as the server's read of it says. */
export type ReadChatPlace = {
  readonly type: "read";
  readonly runTarget: ChatRunTarget;
  /** Whether the thread stores that, or the server would start it there. */
  readonly source: ChatRunTargetSource;
};

/**
 * The same for a thread this phone just named, which opens before the server
 * said where it starts: `null` when that could not be read.
 */
export type ChatPlace =
  | ReadChatPlace
  | { readonly type: "reading"; readonly start: Promise<ReadChatPlace | null> };

/** How long a first message waits for that read. */
const START_WAIT_MS = 5000;

const waited = async (ms: number): Promise<null> =>
  await new Promise((resolve) => {
    setTimeout(() => {
      resolve(null);
    }, ms);
  });

/**
 * The target a message names: the place shown above the box, while the thread
 * stores none, so it runs where the thread said it would; undefined for a
 * thread that has its own. A start not read in time is a failure: the message
 * is not sent, as the member was not shown where it would go.
 */
export const messageTarget = async (
  place: ChatPlace,
  wait: (ms: number) => Promise<null> = waited,
): Promise<Result<ChatRunTarget | undefined, RequestFailure>> => {
  switch (place.type) {
    case "read":
      return Result.ok(
        place.source === CHAT_RUN_TARGET_SOURCE.chat
          ? undefined
          : place.runTarget,
      );
    case "reading": {
      const start = await Promise.race([place.start, wait(START_WAIT_MS)]);
      return start === null
        ? Result.err({
            error: new ApiRequestError({
              message: "Where the chat starts was not read",
            }),
            undelivered: "not_sent",
          })
        : await messageTarget(start, wait);
    }
    default:
      place satisfies never;
      return panic("Unknown place of a chat");
  }
};
