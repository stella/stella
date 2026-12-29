import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { StoredSession } from "@/connection/session";

import type { Timer } from "./timers";
import {
  discardTimer,
  keyboardTimerFailure,
  listTimers,
  matterTimerAction,
  quickTimer,
  saveTimer,
} from "./timers";

const SESSION: StoredSession = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const TIMER: Timer = {
  id: "timer-1",
  matterId: null,
  description: "Call with the client",
  state: "running",
  accumulatedSeconds: 90,
  lastResumedAt: "2026-10-28T10:00:00.000Z",
};

/** A server that records each request's method, path and body, and answers `{}`. */
const recordingServer = () => {
  const requests: string[] = [];
  const fetch: Fetch = async (input, init) => {
    const path = input.replace(SESSION.serverUrl, "");
    const body = typeof init?.body === "string" ? ` ${init.body}` : "";
    requests.push(`${init?.method ?? "GET"} ${path}${body}`);
    return Response.json({});
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
  return { fetch, requests, source };
};

describe("the keyboard's quick timer", () => {
  const timerId = "d19702f2-4ce0-4b9e-b9f3-56fce96371db";
  test("one authorized POST carries the exact action and acknowledges the same timer", async () => {
    for (const [action, change] of [
      [{ action: "quick" }, { id: timerId, state: "running", action: "start" }],
      [
        { action: "quickPause", timerId },
        { id: timerId, state: "paused", action: "pause" },
      ],
      [
        { action: "quickResume", timerId },
        { id: timerId, state: "running", action: "resume" },
      ],
    ] as const) {
      const seen: unknown[] = [];
      const result = await quickTimer({
        action,
        source: recordingServer().source,
        fetch: async (url, init) => {
          seen.push([
            url,
            init?.method,
            new Headers(init?.headers).get("Authorization"),
            init?.body,
          ]);
          return Response.json(change);
        },
      });
      expect(seen).toEqual([
        [
          `${SESSION.serverUrl}/v1/time-timers/quick`,
          "POST",
          "Bearer access-0",
          JSON.stringify(action),
        ],
      ]);
      expect(result.isOk() && result.value).toEqual(change);
    }
  });

  test("a mismatched success cannot drive the next play or pause", async () => {
    for (const reply of [
      { id: timerId, state: "running", action: "pause" },
      { id: timerId, state: "running", action: "resume" },
      {
        id: "c044133c-c07f-40f3-940e-190752eb4bd2",
        state: "paused",
        action: "pause",
      },
      { id: "", state: "paused", action: "pause" },
    ]) {
      const result = await quickTimer({
        action: { action: "quickPause", timerId },
        source: recordingServer().source,
        fetch: async () => Response.json(reply),
      });
      expect(result.isErr() && keyboardTimerFailure(result.error)).toBe(
        "timerUnknown",
      );
    }
  });

  test("ambiguous, denied and uncertain actions do not issue a second write", async () => {
    for (const [status, notice] of [
      [409, "timerChoose"],
      [403, "timerDenied"],
      [408, "timerUnknown"],
      [500, "timerUnknown"],
      [400, "timerFailed"],
    ] as const) {
      let writes = 0;
      const result = await quickTimer({
        action: { action: "quick" },
        source: recordingServer().source,
        fetch: async () => {
          writes++;
          return Response.json({}, { status });
        },
      });
      expect(result.isErr() && keyboardTimerFailure(result.error)).toBe(notice);
      expect(writes).toBe(1);
    }
  });
});

describe("finishing a timer", () => {
  test("a timer without a matter saves as internal work, dated in the person's zone", async () => {
    const { fetch, requests, source } = recordingServer();
    await saveTimer({ fetch, source, timeZone: "Europe/Prague", timer: TIMER });
    expect(requests).toEqual([
      'POST /v1/time-timers/timer-1/confirm {"timezoneId":"Europe/Prague","activityGroup":"internal"}',
    ]);
  });

  test("a timer on a matter saves as the matter's work", async () => {
    const { fetch, requests, source } = recordingServer();
    await saveTimer({
      fetch,
      source,
      timeZone: "Europe/Prague",
      timer: { ...TIMER, matterId: "matter-1" },
    });
    expect(requests).toEqual([
      'POST /v1/time-timers/timer-1/confirm {"timezoneId":"Europe/Prague"}',
    ]);
  });

  test("discarding deletes the timer", async () => {
    const { fetch, requests, source } = recordingServer();
    await discardTimer({ fetch, source, timer: TIMER });
    expect(requests).toEqual(["DELETE /v1/time-timers/timer-1"]);
  });

  test("a refusal keeps the server's explanation", async () => {
    const fetch: Fetch = async () =>
      Response.json(
        {
          code: "bad_request",
          message: "Billable time entries need an effective rate",
          hint: "Set a rate for the matter.",
        },
        { status: 400 },
      );
    const saved = await saveTimer({
      fetch,
      source: recordingServer().source,
      timeZone: "Europe/Prague",
      timer: TIMER,
    });
    expect(
      saved.isErr() && saved.error._tag === "ApiRequestError"
        ? saved.error.detail
        : undefined,
    ).toBe(
      "Billable time entries need an effective rate Set a rate for the matter.",
    );
  });
});

describe("a matter's timer action", () => {
  const timers = fc.array(
    fc.record({
      id: fc.uuid(),
      matterId: fc.constantFrom(null, "matter-1", "matter-2"),
      state: fc.constantFrom("running" as const, "paused" as const),
    }),
    { maxLength: 6 },
  );

  test("pauses the matter's running timer, else resumes its paused one, else starts", async () => {
    await assertProperty(
      "pauses the matter's running timer, else resumes its paused one, else starts",
      fc.property(timers, (drawn) => {
        const all = drawn.map((timer): Timer => ({ ...TIMER, ...timer }));
        const own = all.filter((timer) => timer.matterId === "matter-1");
        const action = matterTimerAction(all, "matter-1");
        switch (action.type) {
          case "pause":
            expect(own).toContain(action.timer);
            expect(action.timer.state).toBe("running");
            return;
          case "resume":
            expect(own).toContain(action.timer);
            expect(own.every((timer) => timer.state === "paused")).toBe(true);
            return;
          case "start":
            expect(own).toEqual([]);
        }
      }),
    );
  });

  test("leaves another matter's running timer alone", () => {
    expect(
      matterTimerAction([{ ...TIMER, matterId: "matter-2" }], "matter-1"),
    ).toEqual({ type: "start" });
  });
});

test("every page of timers is read, so a running one is found on any", async () => {
  const { source } = recordingServer();
  const asked: string[] = [];
  const fetch: Fetch = async (input) => {
    const { searchParams } = new URL(input);
    const cursor = searchParams.get("cursor");
    asked.push(cursor ?? "first");
    return Response.json(
      cursor === null
        ? { items: [{ ...TIMER, id: "a", state: "paused" }], nextCursor: "p&2" }
        : { items: [{ ...TIMER, id: "b" }], nextCursor: null },
    );
  };
  const timers = (await listTimers({ fetch, source })).unwrap();
  expect(asked).toEqual(["first", "p&2"]);
  expect(timers.map(({ id, state }) => [id, state])).toEqual([
    ["a", "paused"],
    ["b", "running"],
  ]);
});
