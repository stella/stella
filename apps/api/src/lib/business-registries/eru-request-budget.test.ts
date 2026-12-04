import { expect, test } from "bun:test";

import {
  createLocalEruRequestBudget,
  ERU_MAX_QUEUE_WAIT_MS,
  ERU_MAX_REQUESTS_PER_DAY,
  ERU_REQUEST_SPACING_MS,
  reserveEruRequest,
} from "./eru-request-budget";

const rateLimited = {
  status: "error",
  error: { status: 429, code: "rate_limited", retryable: true },
} as const;
const unavailable = {
  status: "error",
  error: {
    status: 503,
    code: "upstream_unavailable",
    retryable: true,
    retryAfterMs: expect.any(Number),
  },
} as const;

test("claims a shared deployment slot before the request", async () => {
  const calls: string[][] = [];
  const waits: number[] = [];
  const connect = async () => ({
    send: async (command: string, args: string[]) => {
      calls.push([command, ...args.slice(1, -1)]);
      return [1, 0];
    },
  });
  expect(
    await reserveEruRequest({
      local: false,
      connect,
      wait: async (ms) => {
        waits.push(ms);
      },
    }),
  ).toMatchObject({ status: "ok" });
  expect(calls).toEqual([
    [
      "EVAL",
      "1",
      "api-ratelimit:{eru-lookup}:requests",
      String(ERU_MAX_REQUESTS_PER_DAY),
      "86400000",
      String(ERU_REQUEST_SPACING_MS),
      String(ERU_MAX_QUEUE_WAIT_MS),
    ],
  ]);
  expect(waits).toEqual([]);
});

test("two concurrent calls take consecutive slots, one spacing apart", async () => {
  const waits: number[] = [];
  const options = {
    local: true,
    testEnvironment: false,
    now: () => 10_000,
    wait: async (ms: number) => {
      waits.push(ms);
    },
    reserveLocal: createLocalEruRequestBudget(),
  };
  const [first, second] = await Promise.all([
    reserveEruRequest(options),
    reserveEruRequest(options),
  ]);
  expect(first).toMatchObject({ status: "ok" });
  expect(second).toMatchObject({ status: "ok" });
  expect(waits).toEqual([ERU_REQUEST_SPACING_MS]);
});

test("the shared store's slot wait is served before the request", async () => {
  const waits: number[] = [];
  expect(
    await reserveEruRequest({
      local: false,
      connect: async () => ({ send: async () => [1, 750] }),
      wait: async (ms) => {
        waits.push(ms);
      },
    }),
  ).toMatchObject({ status: "ok" });
  expect(waits).toEqual([750]);
});

test("a queue longer than the wait bound is refused with its retry time", async () => {
  const options = {
    local: true,
    testEnvironment: false,
    now: () => 0,
    wait: async () => undefined,
    reserveLocal: createLocalEruRequestBudget(),
  };
  const queued = ERU_MAX_QUEUE_WAIT_MS / ERU_REQUEST_SPACING_MS + 1;
  for (let slot = 0; slot < queued; slot += 1) {
    expect(await reserveEruRequest(options)).toMatchObject({ status: "ok" });
  }
  expect(await reserveEruRequest(options)).toMatchObject({
    ...rateLimited,
    error: { ...rateLimited.error, retryAfterMs: ERU_REQUEST_SPACING_MS },
  });
});

test("the daily allowance runs out and refuses until its oldest request ages out", async () => {
  let now = 0;
  const reserveLocal = createLocalEruRequestBudget();
  for (let request = 0; request < ERU_MAX_REQUESTS_PER_DAY; request += 1) {
    expect(reserveLocal(now)).toEqual({ status: "granted", waitMs: 0 });
    now += ERU_REQUEST_SPACING_MS;
  }
  const options = {
    local: true,
    testEnvironment: false,
    now: () => now,
    wait: async () => undefined,
    reserveLocal,
  };
  expect(await reserveEruRequest(options)).toMatchObject({
    ...rateLimited,
    error: {
      ...rateLimited.error,
      retryAfterMs:
        86_400_000 - ERU_MAX_REQUESTS_PER_DAY * ERU_REQUEST_SPACING_MS,
    },
  });
  now = 86_400_001;
  expect(await reserveEruRequest(options)).toMatchObject({ status: "ok" });
});

test("a store that cannot answer refuses the request", async () => {
  const fail = async () => {
    throw new Error("unavailable");
  };
  const connections = [
    fail,
    async () => ({ send: fail }),
    ...[0, null, "1", [1], [1, -5], [1, 1.5], [7, 0]].map(
      (reply) => async () => ({ send: async () => reply }),
    ),
  ];
  const answers = await Promise.all(
    connections.map(
      async (connect) => await reserveEruRequest({ local: false, connect }),
    ),
  );
  for (const answer of answers) {
    expect(answer).toMatchObject(unavailable);
  }
});
