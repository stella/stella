import { panic } from "better-result";
import { expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";

import {
  createLocalEruRequestBudget,
  ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY,
  ERU_MAX_QUEUE_WAIT_MS,
  ERU_MAX_REQUESTS_PER_DAY,
  ERU_RESERVATION_REPLY_MAX_MS,
  ERU_SLOT_SPACING_MS,
  reserveEruRequest,
} from "./eru-request-budget";

const organizationId = toSafeId<"organization">("org_1");
const otherOrganizationId = toSafeId<"organization">("org_2");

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
      // The member is a fresh id per request; everything else is fixed.
      calls.push([command, ...args.slice(1, 8), ...args.slice(9)]);
      return [1, 0];
    },
  });
  expect(
    await reserveEruRequest({
      organizationId,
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
      "2",
      "api-ratelimit:{eru-lookup}:requests",
      "api-ratelimit:{eru-lookup}:requests:org_1",
      String(ERU_MAX_REQUESTS_PER_DAY),
      "86400000",
      String(ERU_SLOT_SPACING_MS),
      String(ERU_MAX_QUEUE_WAIT_MS),
      String(ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY),
    ],
  ]);
  expect(waits).toEqual([]);
});

test("two concurrent calls take consecutive slots, one spacing apart", async () => {
  const waits: number[] = [];
  const options = {
    organizationId,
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
  expect(waits).toEqual([ERU_SLOT_SPACING_MS]);
});

test("the shared store's slot wait is served before the request", async () => {
  const waits: number[] = [];
  expect(
    await reserveEruRequest({
      organizationId,
      local: false,
      connect: async () => ({ send: async () => [1, 750] }),
      wait: async (ms) => {
        waits.push(ms);
      },
    }),
  ).toMatchObject({ status: "ok" });
  expect(waits).toEqual([750]);
});

test("a reservation reply slower than its bound is refused, so no request leaves late", async () => {
  const clock = [0, ERU_RESERVATION_REPLY_MAX_MS + 1];
  const waits: number[] = [];
  expect(
    await reserveEruRequest({
      organizationId,
      local: false,
      connect: async () => ({ send: async () => [1, 0] }),
      now: () => clock.shift() ?? panic("Expected two clock reads"),
      wait: async (ms) => {
        waits.push(ms);
      },
    }),
  ).toMatchObject(unavailable);
  expect(waits).toEqual([]);
});

test("a queue longer than the wait bound is refused with its retry time", async () => {
  const options = {
    organizationId,
    local: true,
    testEnvironment: false,
    now: () => 0,
    wait: async () => undefined,
    reserveLocal: createLocalEruRequestBudget(),
  };
  const queued = ERU_MAX_QUEUE_WAIT_MS / ERU_SLOT_SPACING_MS + 1;
  for (let slot = 0; slot < queued; slot += 1) {
    expect(await reserveEruRequest(options)).toMatchObject({ status: "ok" });
  }
  expect(await reserveEruRequest(options)).toMatchObject({
    ...rateLimited,
    error: { ...rateLimited.error, retryAfterMs: ERU_SLOT_SPACING_MS },
  });
});

test("the daily allowance runs out and refuses until its oldest request ages out", async () => {
  let now = 0;
  const reserveLocal = createLocalEruRequestBudget();
  const shares =
    ERU_MAX_REQUESTS_PER_DAY / ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY;
  for (let request = 0; request < ERU_MAX_REQUESTS_PER_DAY; request += 1) {
    expect(
      reserveLocal(now, toSafeId<"organization">(`org_${request % shares}`)),
    ).toEqual({ status: "granted", waitMs: 0 });
    now += ERU_SLOT_SPACING_MS;
  }
  // An organization with its share untouched still finds the day spent.
  const options = {
    organizationId: toSafeId<"organization">("org_fresh"),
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
      message:
        "The energy licence register's daily request allowance is spent.",
      retryAfterMs: 86_400_000 - ERU_MAX_REQUESTS_PER_DAY * ERU_SLOT_SPACING_MS,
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
      async (connect) =>
        await reserveEruRequest({ organizationId, local: false, connect }),
    ),
  );
  for (const answer of answers) {
    expect(answer).toMatchObject(unavailable);
  }
});

test("one organization's daily share runs out without spending the others'", async () => {
  let now = 0;
  const reserveLocal = createLocalEruRequestBudget();
  const options = (organization: typeof organizationId) => ({
    organizationId: organization,
    local: true,
    testEnvironment: false,
    now: () => now,
    wait: async () => undefined,
    reserveLocal,
  });
  for (
    let request = 0;
    request < ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY;
    request += 1
  ) {
    expect(await reserveEruRequest(options(organizationId))).toMatchObject({
      status: "ok",
    });
    now += ERU_SLOT_SPACING_MS;
  }
  const refused = await reserveEruRequest(options(organizationId));
  expect(refused).toMatchObject({
    ...rateLimited,
    error: {
      ...rateLimited.error,
      message:
        "This organization's daily share of energy licence register requests is spent.",
      retryAfterMs:
        86_400_000 -
        ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY * ERU_SLOT_SPACING_MS,
    },
  });
  // The refused request took no slot: another organization goes at once.
  expect(await reserveEruRequest(options(otherOrganizationId))).toMatchObject({
    status: "ok",
  });
  now = 86_400_001;
  expect(await reserveEruRequest(options(organizationId))).toMatchObject({
    status: "ok",
  });
});

test("the shared store's spent share refuses with its retry time", async () => {
  expect(
    await reserveEruRequest({
      organizationId,
      local: false,
      connect: async () => ({ send: async () => [3, 60_000] }),
    }),
  ).toMatchObject({
    ...rateLimited,
    error: {
      ...rateLimited.error,
      message:
        "This organization's daily share of energy licence register requests is spent.",
      retryAfterMs: 60_000,
    },
  });
});
