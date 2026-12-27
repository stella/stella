import { Result } from "better-result";
import type { AppStateStatus } from "react-native";

import { backoffDelay } from "@stll/concurrency/backoff-delay";

import type { Fetch } from "@/connection/http";
import { isAborted } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import type { ApiError } from "@/state/api-request";
import { joinChatTurn, probeChatTurn } from "@/state/chat-stream";
import type { ChatEvent, StreamFetch } from "@/state/chat-stream";

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

export const reconnectDelay = (failures: number) =>
  backoffDelay(Math.max(0, failures - 1), {
    baseMs: RECONNECT_BASE_MS,
    maxMs: RECONNECT_MAX_MS,
  });

/** A refusal another read with the same credentials would only repeat. */
export const refusesForGood = (error: ApiError): boolean =>
  error._tag === "ApiRequestError" &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

type ResumeOptions = {
  fetch: Fetch;
  streamingFetch: StreamFetch;
  source: AccessTokenSource;
  threadId: string;
  matterId: string | undefined;
  turnId: string;
  lastEventId: string | undefined;
  onEvent: (event: ChatEvent) => void;
  /** No stream of the turn is open: before the first join, and after each
   *  stream that broke. */
  onUnheard: () => void;
  active: () => boolean;
  streaming: () => boolean;
};

const schedule = (run: () => void, delay: number) => {
  const timer = setTimeout(run, delay);
  return () => {
    clearTimeout(timer);
  };
};

/**
 * One reader per accepted turn. A foreground or network signal can shorten
 * the current wait, but cannot start a second probe or replay a command.
 */
export const createTurnRecovery = (signal: AbortSignal, later = schedule) => {
  let wake: ((reason: "active" | "foreground" | "online") => void) | undefined;
  let backgrounded = false;

  const wait = async (delay?: number) => {
    if (isAborted(signal)) {
      return;
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        cancel?.();
        signal.removeEventListener("abort", finish);
        wake = undefined;
        resolve();
      };
      const cancel = delay === undefined ? undefined : later(finish, delay);
      wake = (reason) => {
        // An alert or Control Center briefly makes iOS inactive. Only a
        // reader parked for activation should skip its wait in that case.
        if (delay === undefined || reason !== "active") {
          finish();
        }
      };
      signal.addEventListener("abort", finish, { once: true });
    });
  };

  const resume = async ({
    fetch,
    streamingFetch,
    lastEventId,
    onEvent,
    onUnheard,
    active,
    streaming,
    ...turn
  }: ResumeOptions): Promise<Result<void, ApiError>> => {
    let cursor = lastEventId;
    let failures = 0;
    while (!isAborted(signal)) {
      onUnheard();
      if (!active()) {
        await wait();
        continue;
      }
      const probe = await probeChatTurn({ ...turn, fetch });
      if (isAborted(signal)) {
        break;
      }
      if (probe.isErr()) {
        if (
          probe.error._tag === "SignedOutError" ||
          refusesForGood(probe.error)
        ) {
          return Result.err(probe.error);
        }
        failures += 1;
        await wait(reconnectDelay(failures));
        continue;
      }
      switch (probe.value) {
        case "transcript":
          return Result.ok(undefined);
        case "preparing":
          await wait(RECONNECT_BASE_MS);
          continue;
        case "running": {
          if (!active()) {
            continue;
          }
          const read = await joinChatTurn({
            ...turn,
            fetch: streamingFetch,
            lastEventId: cursor,
            onEvent,
            signal,
          });
          if (isAborted(signal) || !streaming()) {
            return Result.ok(undefined);
          }
          if (
            read.isErr() &&
            (read.error.error._tag === "SignedOutError" ||
              refusesForGood(read.error.error))
          ) {
            return Result.err(read.error.error);
          }
          const next = read.isOk()
            ? read.value.lastEventId
            : read.error.lastEventId;
          // Even a clean EOF can be a proxy closing an empty response.
          if (next === (cursor ?? "-1")) {
            failures += 1;
            await wait(reconnectDelay(failures));
          } else {
            cursor = next;
            failures = 0;
          }
          continue;
        }
      }
    }
    return Result.ok(undefined);
  };

  return {
    resume,
    appStateChanged: (state: AppStateStatus) => {
      if (state === "background") {
        backgrounded = true;
      } else if (state === "active") {
        wake?.(backgrounded ? "foreground" : "active");
        backgrounded = false;
      }
    },
    online: () => {
      wake?.("online");
    },
  };
};
