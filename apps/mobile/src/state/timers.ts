import { panic, Result } from "better-result";
import * as v from "valibot";

import type { keyboardTimerActionSchemaFor } from "@stll/api-contract/timer-activity";
import { pushEach } from "@stll/collections";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/** The person's own timers in the active organization. */
const TIMERS_PATH = "/v1/time-timers";

export type KeyboardTimerAction = v.InferOutput<
  ReturnType<typeof keyboardTimerActionSchemaFor>
>;

const quickChange = v.variant("action", [
  v.object({
    id: v.pipe(v.string(), v.uuid()),
    action: v.picklist(["start", "resume"]),
    state: v.literal("running"),
  }),
  v.object({
    id: v.pipe(v.string(), v.uuid()),
    action: v.literal("pause"),
    state: v.literal("paused"),
  }),
]);

export type KeyboardTimerResult =
  v.InferOutput<typeof quickChange> | ReturnType<typeof keyboardTimerFailure>;

/** Only the server can atomically pick a timer and change it. */
export const quickTimer = async ({
  action,
  fetch,
  source,
}: {
  action: KeyboardTimerAction;
  fetch: Fetch;
  source: AccessTokenSource;
}) =>
  requestApi({
    body: action,
    fetch,
    path: `${TIMERS_PATH}/quick`,
    schema: v.pipe(
      quickChange,
      v.check(
        (change) =>
          action.action === "quick" ||
          (change.id === action.timerId &&
            change.action ===
              (action.action === "quickPause" ? "pause" : "resume")),
      ),
    ),
    source,
  });

export const keyboardTimerFailure = (error: ApiError) => {
  switch (error._tag) {
    case "SignedOutError":
      return "timerSetup";
    case "TokenError":
      return error.status === undefined ? "timerOffline" : "timerSetup";
    case "ApiRequestError":
      switch (error.status) {
        case 401:
          return "timerSetup";
        case 403:
          return "timerDenied";
        case 409:
          return "timerChoose";
        case 408:
        case undefined:
          return "timerUnknown";
        default:
          return error.status >= 400 && error.status < 500
            ? "timerFailed"
            : "timerUnknown";
      }
    default:
      error satisfies never;
      return panic("Unknown keyboard timer failure");
  }
};

const TIMERS_PAGE_SIZE = 50;

const timerSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  matterId: v.nullish(v.string()),
  description: v.nullish(v.string()),
  state: v.picklist(["running", "paused"]),
  /** Seconds counted before the timer last resumed. */
  accumulatedSeconds: v.number(),
  /** When a running timer last started counting; null while paused. */
  lastResumedAt: v.nullish(v.string()),
});

const timersPageSchema = v.object({
  items: v.array(timerSchema),
  nextCursor: v.nullish(v.string()),
});

export type Timer = v.InferOutput<typeof timerSchema>;

const timerPath = (timerId: string, action?: string) =>
  `${TIMERS_PATH}/${encodeURIComponent(timerId)}${action === undefined ? "" : `/${action}`}`;

/**
 * The person's running and paused timers, every page of them: they come in no
 * order of use, so the running one can stand on any.
 */
export const listTimers = async ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<Timer[], ApiError>> =>
  await Result.gen(async function* () {
    const timers: Timer[] = [];
    let cursor: string | null | undefined;
    do {
      const query = new URLSearchParams({ limit: String(TIMERS_PAGE_SIZE) });
      if (cursor) {
        query.set("cursor", cursor);
      }
      const page = yield* Result.await(
        requestApi({
          fetch,
          path: `${TIMERS_PATH}?${query.toString()}`,
          schema: timersPageSchema,
          source,
        }),
      );
      pushEach(timers, page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return Result.ok(timers);
  });

/**
 * What a matter's own timer action does: pause the timer counting on it,
 * else resume one paused on it, else start one.
 */
export type MatterTimerAction =
  | { readonly type: "start" }
  | { readonly type: "pause"; readonly timer: Timer }
  | { readonly type: "resume"; readonly timer: Timer };

export const matterTimerAction = (
  timers: readonly Timer[],
  matterId: string,
): MatterTimerAction => {
  const own = timers.filter((timer) => timer.matterId === matterId);
  const running = own.find((timer) => timer.state === "running");
  if (running !== undefined) {
    return { type: "pause", timer: running };
  }
  const paused = own.at(0);
  return paused === undefined
    ? { type: "start" }
    : { type: "resume", timer: paused };
};

/**
 * Starts a timer, on a matter or none, with what is being worked on. The
 * server pauses whichever timer was running, so only one ever counts.
 */
export const startTimer = async ({
  description,
  fetch,
  matterId,
  source,
}: {
  readonly description: string | null;
  readonly fetch: Fetch;
  readonly matterId: string | null;
  readonly source: AccessTokenSource;
}): Promise<Result<Timer, ApiError>> =>
  await requestApi({
    body: { description, matterId },
    fetch,
    path: `${TIMERS_PATH}/start`,
    schema: timerSchema,
    source,
  });

/** Pauses a running timer or resumes a paused one. */
export const toggleTimer = async ({
  fetch,
  source,
  timer,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly timer: Timer;
}): Promise<Result<Timer, ApiError>> =>
  await requestApi({
    fetch,
    method: "POST",
    path: timerPath(timer.id, timer.state === "running" ? "pause" : "resume"),
    schema: timerSchema,
    source,
  });

/**
 * Turns a timer into a draft time entry, dated in `timeZone`, and removes
 * it. A timer without a matter is internal work, which bills nothing.
 */
export const saveTimer = async ({
  fetch,
  source,
  timeZone,
  timer,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly timeZone: string;
  readonly timer: Timer;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        body: {
          timezoneId: timeZone,
          ...(timer.matterId === null || timer.matterId === undefined
            ? { activityGroup: "internal" }
            : {}),
        },
        fetch,
        path: timerPath(timer.id, "confirm"),
        // Only whether it saved matters; the entry is edited on the web.
        schema: v.unknown(),
        source,
      }),
    );
    return Result.ok(undefined);
  });

/** Throws a timer away without recording its time. */
export const discardTimer = async ({
  fetch,
  source,
  timer,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly timer: Timer;
}): Promise<Result<void, ApiError>> =>
  await Result.gen(async function* () {
    yield* Result.await(
      requestApi({
        fetch,
        method: "DELETE",
        path: timerPath(timer.id),
        schema: v.unknown(),
        source,
      }),
    );
    return Result.ok(undefined);
  });
