import { panic, Result, UnhandledException } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";
import { settledWithin, waitFor } from "@stll/test-kit";

import { createHttpApp } from "@/api/http/app";
import { toResponse } from "@/api/http/respond";
import { mount, routes } from "@/api/http/route";
import type { Middleware, RouteEntry, RouteTable } from "@/api/http/route";
import { status } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import { parseTrustedProxies } from "@/api/lib/client-ip";
import { defineEndpoint } from "@/api/lib/endpoints";
import { httpFailureAnswer } from "@/api/lib/errors/http-failure-answer";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import type {
  RateLimitContext,
  RateLimitContextConfig,
  RateLimitOptions,
} from "@/api/lib/rate-limit/contracts";
import { withDemoActionBudget } from "@/api/lib/rate-limit/demo-action-budget";
import {
  createOtpAccountBudget,
  OTP_ACCOUNT_BUDGET,
} from "@/api/lib/rate-limit/otp-account-budget";
import {
  closeRateLimitContexts,
  InMemoryRateLimitContext,
  isRateLimitMiddleware,
  rateLimit,
  scopedGenerator,
  scopedRateLimitKey,
} from "@/api/lib/rate-limit/rate-limit";
import {
  createRedisRateLimit,
  createRedisRateLimitRequestKey,
  RedisRateLimitContext,
} from "@/api/lib/rate-limit/redis-context";
import { LimiterStoreUnavailableError } from "@/api/lib/rate-limit/store-unavailable";
import { consumeSignupOtpRateLimit } from "@/api/lib/signup-abuse";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestServer } from "@/api/tests/helpers/test-server";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const WINDOW_MS = 1000;

/** A public route answering with `answer()`. */
const answering = (answer: () => unknown) =>
  defineEndpoint.public({ effect: "read" }, () => answer());

const failing = (message: string) =>
  defineEndpoint.public({ effect: "read" }, () => {
    throw new TypeError(message);
  });

const NAMED_BODY = {
  effect: "write",
  body: v.object({ name: v.string() }),
} as const;

/**
 * Serve `table` on a real `Bun.serve` with the limiters as app-wide stages,
 * so they see every request (an unknown path included), inside a boundary
 * that answers whatever the stages and routes throw.
 */
const serveLimited = (
  table: RouteTable,
  limiters: readonly Middleware[],
  boundary: Middleware = errorBoundary,
): TestServer =>
  serveForTest(
    createHttpApp({
      routes: routes(table),
      middleware: [boundary, ...limiters],
    }),
  );

const serveEntries = (entries: readonly RouteEntry[]): TestServer =>
  serveForTest(createHttpApp({ routes: entries, middleware: [errorBoundary] }));

/**
 * An outer boundary that answers every failure with its own sanitized body,
 * at the status the failure calls for: it runs after the limiter has seen
 * the throw, as the production error boundary does.
 */
const sanitizingBoundary: Middleware = async (ctx, inner) => {
  try {
    return await inner();
  } catch (error) {
    return toResponse(
      status(httpFailureAnswer(error).status, { message: "sanitized" }),
      ctx.set,
    );
  }
};

const postJson = (path: string, body: string): Request =>
  new Request(`http://localhost${path}`, {
    body,
    headers: { "content-type": "application/json" },
    method: "POST",
  });

const RATE_LIMIT_OPTIONS = {
  duration: WINDOW_MS,
  generator: () => "shared-client",
  max: 2,
  skip: () => false,
} as const satisfies Omit<RateLimitOptions, "context">;

class TrackingRateLimitContext implements RateLimitContext {
  readonly completedKeys: string[] = [];
  readonly decrementedKeys: string[] = [];
  readonly incrementedKeys: string[] = [];
  killCount = 0;
  private readonly counts = new Map<string, number>();
  private duration = WINDOW_MS;

  complete(key: string): void {
    this.completedKeys.push(key);
  }

  decrement(key: string): void {
    this.decrementedKeys.push(key);
    const count = this.counts.get(key) ?? 0;
    this.counts.set(key, Math.max(0, count - 1));
  }

  increment(key: string, duration = this.duration, requestTime = Date.now()) {
    this.incrementedKeys.push(key);
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return {
      count,
      nextReset: new Date(requestTime + duration),
      start: requestTime,
    };
  }

  init({ duration }: RateLimitContextConfig): void {
    this.duration = duration;
  }

  kill(): void {
    this.killCount += 1;
    this.counts.clear();
  }
}

test("client-bound windows isolate clients and share the daily budget across routes", async () => {
  const context = new TrackingRateLimitContext();
  await using server = serveLimited(
    {
      "/law": { GET: answering(() => "law") },
      "/case": { GET: answering(() => "case") },
    },
    [
      rateLimit({
        context,
        duration: 60_000,
        generator: (request) =>
          `${request.headers.get("x-client") ?? "anonymous"}:${new URL(request.url).pathname}`,
        max: (request) =>
          request.headers.get("x-client") === "small" ? 1 : 120,
        additionalBudgets: (request) => [
          {
            key: `${request.headers.get("x-client") ?? "anonymous"}:daily`,
            duration: 86_400_000,
            max: 2,
          },
        ],
      }),
    ],
  );
  const call = async (client: string, route: string) =>
    await server.fetch(
      new Request(`http://localhost/${route}`, {
        headers: { "x-client": client },
      }),
    );
  expect((await call("small", "law")).status).toBe(200);
  const minuteLimited = await call("small", "law");
  expect(minuteLimited.status).toBe(429);
  expect(minuteLimited.headers.get("Retry-After")).not.toBeNull();
  expect((await call("small", "case")).status).toBe(200);
  expect((await call("large", "law")).status).toBe(200);
  expect((await call("large", "law")).status).toBe(200);
  const dailyLimited = await call("large", "case");
  expect(dailyLimited.status).toBe(429);
  expect(Number(dailyLimited.headers.get("Retry-After"))).toBeGreaterThan(60);
  expect(
    context.incrementedKeys.filter((key) => key === "large:/case"),
  ).toHaveLength(1);
  expect(
    context.incrementedKeys.filter((key) => key === "large:daily"),
  ).toHaveLength(3);
  expect(
    context.incrementedKeys.filter((key) => key === "small:daily"),
  ).toHaveLength(2);
});

test("handler failures refund every window the request consumed", async () => {
  const context = new TrackingRateLimitContext();
  await using server = serveLimited(
    { "/fail": { GET: failing("Synthetic handler failure") } },
    [
      rateLimit({
        context,
        duration: 60_000,
        generator: () => "minute",
        max: 2,
        additionalBudgets: () => [
          { key: "daily", duration: 86_400_000, max: 2 },
        ],
      }),
    ],
  );
  expect((await server.fetch("http://localhost/fail")).status).toBe(500);
  expect(context.decrementedKeys.toSorted()).toEqual(["daily", "minute"]);
});

test("a failing later window refunds the windows already charged", async () => {
  class FailingDailyContext extends TrackingRateLimitContext {
    override increment(
      key: string,
      duration?: number,
      requestTime?: number,
    ): ReturnType<TrackingRateLimitContext["increment"]> {
      if (key === "daily") {
        throw new TypeError("Synthetic counter outage");
      }
      return super.increment(key, duration, requestTime);
    }
  }
  const context = new FailingDailyContext();
  await using server = serveLimited({ "/ok": { GET: answering(() => "ok") } }, [
    rateLimit({
      context,
      duration: 60_000,
      generator: () => "minute",
      max: 2,
      additionalBudgets: () => [{ key: "daily", duration: 86_400_000, max: 2 }],
    }),
  ]);
  expect((await server.fetch("http://localhost/ok")).status).toBe(500);
  expect(context.incrementedKeys).toEqual(["minute"]);
  expect(context.decrementedKeys).toEqual(["minute"]);
});

class FakeRedisClient {
  private readonly state: FakeRedisState;

  constructor(state: FakeRedisState) {
    this.state = state;
  }

  async send(command: string, args: string[]): Promise<unknown> {
    if (command === "HDEL") {
      const current = this.state.entries.get(requiredArg(args, 0));
      return current?.attempts.delete(
        requiredArg(args, 1).slice("attempt:".length),
      )
        ? 1
        : 0;
    }
    if (command === "DEL") {
      return this.state.entries.delete(requiredArg(args, 0)) ? 1 : 0;
    }
    if (command !== "EVAL") {
      throw new TypeError(`Unexpected Redis command: ${command}`);
    }

    const script = requiredArg(args, 0);
    const key = requiredArg(args, 2);
    if (script.includes('redis.call("HSET"')) {
      return this.increment(
        key,
        Number(requiredArg(args, 3)),
        requiredArg(args, 4),
        script.includes('if ARGV[2] ~= "" then'),
      );
    }
    if (script.includes('redis.call("HDEL"')) {
      return this.decrement(key, requiredArg(args, 3));
    }
    throw new TypeError("Unexpected Redis script");
  }

  private increment(
    key: string,
    durationMs: number,
    attemptId: string,
    conditionalMarker: boolean,
  ): [number, number] {
    const current = this.state.entries.get(key);
    if (current === undefined || current.expiresAt <= this.state.now) {
      this.state.entries.set(key, {
        attempts: new Set(
          conditionalMarker && attemptId === "" ? [] : [attemptId],
        ),
        count: 1,
        expiresAt: this.state.now + durationMs,
      });
      return [1, durationMs];
    }
    current.count += 1;
    if (!conditionalMarker || attemptId !== "") {
      current.attempts.add(attemptId);
    }
    return [current.count, current.expiresAt - this.state.now];
  }

  private decrement(key: string, attemptId: string): number {
    const current = this.state.entries.get(key);
    if (
      current === undefined ||
      current.count <= 0 ||
      !current.attempts.has(attemptId)
    ) {
      return current?.count ?? 0;
    }
    current.attempts.delete(attemptId);
    current.count -= 1;
    return current.count;
  }
}

test.each([429, 503] as const)(
  "HTTP budget rejection reports its actual %i status without the counter key",
  async (refusalStatus) => {
    const context = new TrackingRateLimitContext();
    const logs = installRecordingLogger();
    const metrics: string[] = [];
    setMetricLineSinkForTesting((line) => {
      metrics.push(line);
    });
    const server = serveLimited(
      { "/limited": { POST: answering(() => "served") } },
      [
        rateLimit({
          context,
          refusalStatus,
          duration: WINDOW_MS,
          max: 1,
          generator: () => "private-caller-credential",
          budget: () => ({ name: "mcp.transport.bearer", keyKind: "bearer" }),
        }),
      ],
    );
    try {
      expect(
        (await server.fetch("http://localhost/limited", { method: "POST" }))
          .status,
      ).toBe(200);
      expect(metrics).toHaveLength(0);
      expect(
        (await server.fetch("http://localhost/limited", { method: "POST" }))
          .status,
      ).toBe(refusalStatus);
      const rejections = logs.records.filter(
        ({ message }) => message === "rate_limit.rejected",
      );
      expect(rejections).toHaveLength(1);
      expect(rejections.at(0)?.attributes).toEqual({
        budget: "mcp.transport.bearer",
        "budget.keyKind": "bearer",
        "budget.windowMs": WINDOW_MS,
        "http.status_code": refusalStatus,
      });
      // A 503 refusal sheds load: it is observed from its cause as a
      // transient capacity failure; a 429 is the caller's and observes none.
      expect(metrics.map((line): unknown => JSON.parse(line))).toEqual([
        expect.objectContaining({
          budgetName: "mcp.transport.bearer",
          RateLimitRejected: 1,
        }),
        ...(refusalStatus === 503
          ? [
              expect.objectContaining({
                sink: "api.capacity_refused",
                reason: "work_capacity_unavailable",
              }),
            ]
          : []),
      ]);
      expect(JSON.stringify(rejections)).not.toContain(
        "private-caller-credential",
      );
    } finally {
      await server.stop();
      logs.restore();
      resetMetricLineSinkForTesting();
      context.kill();
    }
  },
);

describe("RedisRateLimitContext", () => {
  test("keeps one refund identity per request while sharing the counter key", async () => {
    const { context, generator } = createRedisRateLimit({
      failurePolicy: "fail_open_local",
      scope: "api",
    });
    const firstRequest = new Request("http://localhost/one");
    const secondRequest = new Request("http://localhost/two");

    const firstKey = await generator(firstRequest, null);
    const repeatedKey = await generator(firstRequest, null);
    const secondKey = await generator(secondRequest, null);

    expect(firstKey).toBe(repeatedKey);
    expect(secondKey).not.toBe(firstKey);
    expect(firstKey.startsWith("api")).toBe(true);
    expect(secondKey.startsWith("api")).toBe(true);
    await context.kill();
  });

  test("shares counters, window expiry, and refunds across replicas", async () => {
    const redisState = createFakeRedisState();
    const first = createContext(redisState);
    const second = createContext(redisState);
    const firstTranslateRequest = requestKey("translate:client");

    expect(
      (await first.increment(firstTranslateRequest, WINDOW_MS, 1000)).count,
    ).toBe(1);
    expect(
      (await second.increment(requestKey("translate:client"), WINDOW_MS, 1000))
        .count,
    ).toBe(2);
    expect(
      (await second.increment("upload:client", WINDOW_MS, 1000)).count,
    ).toBe(1);
    expect(
      (await first.increment("upload:client", WINDOW_MS, 1000)).count,
    ).toBe(2);
    await second.reset("upload:client");
    expect(
      (await first.increment("upload:client", WINDOW_MS, 1000)).count,
    ).toBe(1);

    await first.decrement(firstTranslateRequest);
    expect(
      (await second.increment(requestKey("translate:client"), WINDOW_MS, 1000))
        .count,
    ).toBe(2);

    redisState.now = 2001;
    expect(
      (await first.increment(requestKey("translate:client"), WINDOW_MS, 2001))
        .count,
    ).toBe(1);

    first.kill();
    second.kill();
  });

  test("direct signup counters never allocate refund markers", async () => {
    const state = createFakeRedisState();
    const context = createContext(state);
    try {
      for (const kind of ["email", "ip"] as const) {
        for (let count = 1; count <= 40; count += 1) {
          const result = await consumeSignupOtpRateLimit({
            context,
            identity: kind === "email" ? "fixture@example.test" : "192.0.2.1",
            kind,
          });
          expect(result.count).toBe(count);
        }
      }
      expect(
        [...state.entries.values()].map(({ attempts }) => attempts.size),
      ).toEqual([0, 0]);
      expect([...state.entries.values()].map(({ count }) => count)).toEqual([
        40, 40,
      ]);
    } finally {
      context.kill();
    }
  });

  test("direct OTP completions and refusals retain counts without refund markers", async () => {
    const state = createFakeRedisState();
    const context = createContext(state);
    const budget = createOtpAccountBudget(context, undefined);
    try {
      for (let attempt = 0; attempt < OTP_ACCOUNT_BUDGET.max; attempt += 1) {
        const reservation = await budget.reserve("fixture@example.test");
        expect(Result.isOk(reservation)).toBe(true);
        await budget.complete(reservation.unwrap(), false);
      }
      expect(Result.isError(await budget.reserve("fixture@example.test"))).toBe(
        true,
      );
      // One counter per window: the hourly and the daily budget.
      expect(
        [...state.entries.values()].map(({ attempts }) => attempts.size),
      ).toEqual([0, 0]);
      expect([...state.entries.values()].map(({ count }) => count)).toEqual([
        OTP_ACCOUNT_BUDGET.max + 1,
        OTP_ACCOUNT_BUDGET.max + 1,
      ]);
      const successful = await budget.reserve("success@example.test");
      await budget.complete(successful.unwrap(), true);
      expect(
        [...state.entries.values()].map(({ attempts }) => attempts.size),
      ).toEqual([0, 0, 0, 0]);
      expect([...state.entries.values()].map(({ count }) => count)).toEqual([
        OTP_ACCOUNT_BUDGET.max + 1,
        OTP_ACCOUNT_BUDGET.max + 1,
        0,
        0,
      ]);
    } finally {
      context.kill();
    }
  });

  test("direct demo actions settle their successful daily attempts", async () => {
    const state = createFakeRedisState();
    const context = createContext(state);
    const userId = toSafeId<"user">("synthetic-user");
    try {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const result = await withDemoActionBudget({
          organizationId: toSafeId<"organization">("synthetic-organization"),
          userId,
          scope: "independent",
          budget: {
            counter: () => context,
            now: () => state.now,
            resolveDemoUserId: async () => userId,
          },
          run: async (markStarted) => {
            markStarted();
            return Result.ok("complete");
          },
        });
        expect(Result.isOk(result)).toBe(true);
      }
      expect([...state.entries.values()].at(0)?.attempts.size).toBe(0);
      expect([...state.entries.values()].at(0)?.count).toBe(40);
    } finally {
      context.kill();
    }
  });

  test("completed long-window requests retain quota counts without refund markers", async () => {
    const state = createFakeRedisState();
    const context = createContext(state);
    const completed: string[] = [];
    const complete = context.complete.bind(context);
    context.complete = async (key) => {
      await complete(key);
      completed.push(key);
    };
    await using server = serveLimited(
      { "/resolve": { GET: answering(() => "resolved") } },
      [
        rateLimit({
          context,
          duration: 60_000,
          max: 120,
          generator: () => requestKey("minute"),
          additionalBudgets: () => [
            { key: requestKey("daily"), duration: 86_400_000, max: 1 },
          ],
        }),
      ],
    );
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await server.fetch("http://localhost/resolve");
      expect(response.status).toBe(attempt === 0 ? 200 : 429);
    }
    // Charges settle before the answer leaves the limiter.
    expect(completed).toHaveLength(80);
    expect(
      [...state.entries.values()].map(({ attempts }) => attempts.size),
    ).toEqual([0, 0]);
    expect([...state.entries.values()].map(({ count }) => count)).toEqual([
      40, 40,
    ]);
    const next = requestKey("daily");
    expect((await context.increment(next, 86_400_000)).count).toBe(41);
    await context.decrement(next);
    expect([...state.entries.values()].at(1)?.count).toBe(40);
    context.kill();
  });

  test("completing one request preserves an in-flight request's refund", async () => {
    const state = createFakeRedisState();
    const context = createContext(state);
    const completed = requestKey("daily");
    const pending = requestKey("daily");
    await context.increment(completed, 86_400_000);
    await context.increment(pending, 86_400_000);
    await context.complete(completed);
    expect([...state.entries.values()].at(0)?.attempts.size).toBe(1);
    expect([...state.entries.values()].at(0)?.count).toBe(2);
    await context.decrement(pending);
    expect([...state.entries.values()].at(0)?.count).toBe(1);
    expect([...state.entries.values()].at(0)?.attempts.size).toBe(0);
    await context.decrement(completed);
    expect([...state.entries.values()].at(0)?.count).toBe(1);
    context.kill();
  });

  test("falls back locally on malformed Redis replies", async () => {
    const operations: string[] = [];
    const context = new RedisRateLimitContext({
      createRedis: () => ({
        send: async () => ["malformed"],
      }),
      failurePolicy: "fail_open_local",
      onRedisError: (_error, operation) => {
        operations.push(operation);
      },
    });
    context.init(RATE_LIMIT_OPTIONS);

    expect((await context.increment("api:client", WINDOW_MS, 1000)).count).toBe(
      1,
    );
    expect((await context.increment("api:client", WINDOW_MS, 1000)).count).toBe(
      2,
    );
    expect(operations).toEqual(["increment", "increment"]);
    context.kill();
  });

  test("the process makes and connects the client once, before any command", async () => {
    let clientCreations = 0;
    let connectCalls = 0;
    const context = new RedisRateLimitContext({
      createRedis: () => {
        clientCreations += 1;
        return {
          connect: async () => {
            connectCalls += 1;
          },
          send: async () => [1, WINDOW_MS],
        };
      },
      failurePolicy: "fail_open_local",
    });
    expect(clientCreations).toBe(0);
    expect(context.storeStatus()).toBe("absent");

    context.init(RATE_LIMIT_OPTIONS);
    context.connect();
    context.connect();
    await waitFor(
      () => (context.storeStatus() === "ready" ? true : undefined),
      { description: "the startup connect completes" },
    );
    expect(clientCreations).toBe(1);
    expect(connectCalls).toBe(1);
    expect((await context.increment("api:client", WINDOW_MS, 1000)).count).toBe(
      1,
    );
    expect((await context.increment("api:client", WINDOW_MS, 1000)).count).toBe(
      1,
    );
    expect(clientCreations).toBe(1);
    expect(connectCalls).toBe(1);
    context.kill();
  });

  for (const failurePolicy of ["fail_open_local", "fail_closed"] as const) {
    test(`a command during a pending connect answers at once with ${failurePolicy}`, async () => {
      const connect = Promise.withResolvers<undefined>();
      let sendCalls = 0;
      const context = new RedisRateLimitContext({
        createRedis: () => ({
          connect: async () => {
            await connect.promise;
          },
          send: async () => {
            sendCalls += 1;
            return [7, WINDOW_MS];
          },
        }),
        failurePolicy,
        onRedisError: () => undefined,
      });
      context.init(RATE_LIMIT_OPTIONS);

      // A first use connects too, but never waits for it.
      const increment = context.increment("api:client", WINDOW_MS, 1000);
      if (failurePolicy === "fail_open_local") {
        expect((await increment).count).toBe(1);
      } else {
        expect(await rejectionOf(increment)).toBeInstanceOf(
          LimiterStoreUnavailableError,
        );
      }
      expect(context.storeStatus()).toBe("connecting");
      expect(sendCalls).toBe(0);

      connect.resolve(undefined);
      await waitFor(
        () => (context.storeStatus() === "ready" ? true : undefined),
        { description: "the process finishes its connect" },
      );
      expect(
        (await context.increment("api:client", WINDOW_MS, 1000)).count,
      ).toBe(7);
      expect(sendCalls).toBe(1);
      context.kill();
    });
  }

  for (const failurePolicy of ["fail_open_local", "fail_closed"] as const) {
    test(`a command on a dropped connection answers at once with ${failurePolicy} while the process reconnects`, async () => {
      let connected = false;
      let connectCalls = 0;
      let sendCalls = 0;
      const context = new RedisRateLimitContext({
        createRedis: () => ({
          get connected() {
            return connected;
          },
          connect: async () => {
            connectCalls += 1;
            if (connectCalls === 1) {
              connected = true;
              return;
            }
            // The reconnect stays pending for the whole test.
            await new Promise<never>(() => {});
          },
          send: async () => {
            sendCalls += 1;
            return [7, WINDOW_MS];
          },
        }),
        failurePolicy,
        onRedisError: () => undefined,
        // No timer fires: a command that waited on the reconnect or on a
        // command timeout would never answer.
        scheduleTimeout: () => () => undefined,
      });
      context.init(RATE_LIMIT_OPTIONS);
      context.connect();
      await waitFor(
        () => (context.storeStatus() === "ready" ? true : undefined),
        { description: "the startup connect completes" },
      );

      connected = false;
      for (const expectedCount of [1, 2]) {
        const increment = settledWithin(
          Result.tryPromise({
            try: async () =>
              await context.increment("api:client", WINDOW_MS, 1000),
            catch: (error: unknown) => error,
          }),
          {
            description: "a command on a dropped connection",
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          },
        );
        const answered = await increment;
        if (failurePolicy === "fail_open_local") {
          expect(answered.isOk() && answered.value.count).toBe(expectedCount);
        } else {
          expect(answered.isErr() && answered.error).toBeInstanceOf(
            LimiterStoreUnavailableError,
          );
        }
      }
      expect(sendCalls).toBe(0);
      // One reconnect, the process's, for both commands.
      expect(connectCalls).toBe(2);
      expect(context.storeStatus()).toBe("connecting");
      context.kill();
    });
  }

  for (const failurePolicy of ["fail_open_local", "fail_closed"] as const) {
    test(`applies ${failurePolicy} when the first connection times out`, async () => {
      const operations: string[] = [];
      let clientCreations = 0;
      let sendCalls = 0;
      const context = new RedisRateLimitContext({
        createRedis: () => {
          clientCreations += 1;
          return {
            connect: async () =>
              await new Promise<void>(() => {
                // Intentionally left pending.
              }),
            send: async () => {
              sendCalls += 1;
              throw new TypeError("Redis is not connected");
            },
          };
        },
        failurePolicy,
        onRedisError: (_error, operation) => {
          operations.push(operation);
        },
        scheduleTimeout: (callback) => {
          queueMicrotask(callback);
          return () => undefined;
        },
      });
      context.init(RATE_LIMIT_OPTIONS);
      context.connect();
      await waitFor(
        () => (context.storeStatus() === "failed" ? true : undefined),
        { description: "the startup connect times out" },
      );
      expect(operations).toEqual(["connect"]);

      for (const expectedCount of [1, 2]) {
        const increment = context.increment("api:client", WINDOW_MS, 1000);
        if (failurePolicy === "fail_open_local") {
          expect((await increment).count).toBe(expectedCount);
        } else {
          expect(await rejectionOf(increment)).toBeInstanceOf(
            LimiterStoreUnavailableError,
          );
        }
      }
      expect(clientCreations).toBe(1);
      expect(sendCalls).toBe(2);
      expect(operations).toEqual(
        failurePolicy === "fail_open_local"
          ? ["connect", "increment", "increment"]
          : ["connect"],
      );

      context.kill();
    });
  }

  test("reuses a client after its first connection fails", async () => {
    const operations: string[] = [];
    let clientCreations = 0;
    let connected = false;
    let sendCalls = 0;
    let timeoutCalls = 0;
    const context = new RedisRateLimitContext({
      createRedis: () => {
        clientCreations += 1;
        return {
          connect: async () => {
            throw new TypeError("connect ECONNREFUSED");
          },
          send: async () => {
            sendCalls += 1;
            if (!connected) {
              throw new TypeError("Redis is not connected");
            }
            return [7, WINDOW_MS];
          },
        };
      },
      failurePolicy: "fail_open_local",
      onRedisError: (_error, operation) => {
        operations.push(operation);
      },
      scheduleTimeout: () => {
        timeoutCalls += 1;
        return () => undefined;
      },
    });
    context.init(RATE_LIMIT_OPTIONS);
    context.connect();
    await waitFor(
      () => (context.storeStatus() === "failed" ? true : undefined),
      { description: "the startup connect fails" },
    );
    expect(timeoutCalls).toBe(1);
    expect(operations).toEqual(["connect"]);

    expect((await context.increment("api:client", WINDOW_MS, 1000)).count).toBe(
      1,
    );
    expect(clientCreations).toBe(1);
    expect(sendCalls).toBe(1);
    expect(timeoutCalls).toBe(2);
    expect(operations).toEqual(["connect", "increment"]);

    connected = true;
    expect((await context.increment("api:client", WINDOW_MS, 1000)).count).toBe(
      7,
    );
    expect(clientCreations).toBe(1);
    expect(sendCalls).toBe(2);
    context.kill();
  });

  test("bounds a stalled command, cancels its timer, and retires only after the stall window", async () => {
    let clientClosed = false;
    let lateMutationApplied = false;
    let settleCommand: (() => void) | undefined;
    const timers: {
      callback: () => void;
      cancelled: boolean;
      delayMs: number;
    }[] = [];
    const context = new RedisRateLimitContext({
      commandTimeoutMs: 500,
      createRedis: () => ({
        close: () => {
          clientClosed = true;
        },
        send: async () =>
          await new Promise<[number, number]>((resolve) => {
            settleCommand = () => {
              if (!clientClosed) {
                lateMutationApplied = true;
              }
              resolve([1, WINDOW_MS]);
            };
          }),
      }),
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      retireStalledAfterMs: 2000,
      scheduleTimeout: (callback, delayMs) => {
        const entry = { callback, cancelled: false, delayMs };
        timers.push(entry);
        if (delayMs === 500) {
          queueMicrotask(callback);
        }
        return () => {
          entry.cancelled = true;
        };
      },
    });
    context.init(RATE_LIMIT_OPTIONS);

    const counter = await context.increment("api:client", WINDOW_MS, 1000);

    expect(counter.count).toBe(1);
    expect(timers).toHaveLength(2);
    expect(timers.at(0)?.cancelled).toBe(true);
    expect(timers.at(1)?.delayMs).toBe(2000);
    expect(clientClosed).toBe(false);

    timers.at(1)?.callback();
    expect(clientClosed).toBe(true);
    settleCommand?.();
    await Promise.resolve();
    expect(lateMutationApplied).toBe(false);
    context.kill();
  });

  test("keeps the shared socket usable when a healthy concurrent command replies after a timeout", async () => {
    let clientCreations = 0;
    let closeCalls = 0;
    let sendCalls = 0;
    const timers: {
      callback: () => void;
      cancelled: boolean;
      delayMs: number;
    }[] = [];
    const healthyReply = Promise.withResolvers<[number, number]>();
    const context = new RedisRateLimitContext({
      commandTimeoutMs: 500,
      createRedis: () => {
        clientCreations += 1;
        return {
          close: () => {
            closeCalls += 1;
          },
          send: async () => {
            sendCalls += 1;
            if (sendCalls === 1) {
              return await new Promise<[number, number]>(() => {
                // Intentionally left pending.
              });
            }
            if (sendCalls === 2) {
              return await healthyReply.promise;
            }
            return [9, WINDOW_MS];
          },
        };
      },
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      retireStalledAfterMs: 2000,
      scheduleTimeout: (callback, delayMs) => {
        const entry = { callback, cancelled: false, delayMs };
        timers.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });
    context.init(RATE_LIMIT_OPTIONS);

    const stalled = context.increment("api:stalled", WINDOW_MS, 1000);
    const healthy = context.increment("api:healthy", WINDOW_MS, 1000);

    // Fire only the first command's 500ms timeout.
    timers.at(0)?.callback();
    expect((await stalled).count).toBe(1);
    expect(closeCalls).toBe(0);
    const retirementTimer = timers.find((timer) => timer.delayMs === 2000);
    expect(retirementTimer).toBeDefined();
    expect(retirementTimer?.cancelled).toBe(false);

    // The concurrent healthy command answers on the same socket, cancelling retirement.
    healthyReply.resolve([7, WINDOW_MS]);
    expect((await healthy).count).toBe(7);
    expect(retirementTimer?.cancelled).toBe(true);

    // Even if a stale retirement callback fired anyway, the socket stays open.
    retirementTimer?.callback();
    expect(closeCalls).toBe(0);
    expect(clientCreations).toBe(1);
    expect((await context.increment("api:after", WINDOW_MS, 1000)).count).toBe(
      9,
    );
    expect(clientCreations).toBe(1);
    context.kill();
  });

  test("retires a genuinely wedged socket once across concurrent timeouts and ignores late timers", async () => {
    const closeCounts: number[] = [];
    const timers: {
      callback: () => void;
      cancelled: boolean;
      delayMs: number;
    }[] = [];
    const context = new RedisRateLimitContext({
      commandTimeoutMs: 500,
      createRedis: () => {
        const generation = closeCounts.length;
        closeCounts.push(0);
        return {
          close: () => {
            closeCounts[generation] = (closeCounts[generation] ?? 0) + 1;
          },
          send: async () => {
            if (generation === 0) {
              return await new Promise<[number, number]>(() => {
                // First socket is genuinely wedged.
              });
            }
            return [7, WINDOW_MS];
          },
        };
      },
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      retireStalledAfterMs: 2000,
      scheduleTimeout: (callback, delayMs) => {
        const entry = { callback, cancelled: false, delayMs };
        timers.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });
    context.init(RATE_LIMIT_OPTIONS);

    const first = context.increment("api:burst-1", WINDOW_MS, 1000);
    const second = context.increment("api:burst-2", WINDOW_MS, 1000);
    const third = context.increment("api:burst-3", WINDOW_MS, 1000);

    // All three commands time out in one burst.
    for (const timer of timers.filter((entry) => entry.delayMs === 500)) {
      timer.callback();
    }
    await Promise.all([first, second, third]);

    const retirementTimers = timers.filter((entry) => entry.delayMs === 2000);
    expect(retirementTimers).toHaveLength(1);
    expect(closeCounts).toEqual([0]);

    // The stall window elapses with no replies: client 0 is closed once.
    const retirementTimer = retirementTimers.at(0);
    retirementTimer?.callback();
    expect(closeCounts).toEqual([1]);

    // A replacement client is created on the next command and answers.
    expect(
      (await context.increment("api:recovered", WINDOW_MS, 1000)).count,
    ).toBe(7);
    expect(closeCounts).toEqual([1, 0]);

    // A duplicate/late retirement callback from generation 0 never double-closes
    // client 0 or touches the replacement client 1.
    retirementTimer?.callback();
    expect(closeCounts).toEqual([1, 0]);
    context.kill();
  });

  test.each([true, false] as const)(
    "keeps a terminally closed client unavailable during replaceClosedAfterMs when connected is %s",
    async (reportedConnected) => {
      let clientCreations = 0;
      let connectCalls = 0;
      let sendCalls = 0;
      let triggerClose: (() => void) | undefined;
      const reportedErrors: unknown[] = [];
      const context = new RedisRateLimitContext({
        createRedis: () => {
          clientCreations += 1;
          return {
            connect: async () => {
              connectCalls += 1;
            },
            connected: reportedConnected,
            onClose: (handler) => {
              triggerClose = handler;
            },
            send: async () => {
              sendCalls += 1;
              return [7, WINDOW_MS];
            },
          };
        },
        failurePolicy: "fail_open_local",
        onRedisError: (error) => {
          reportedErrors.push(error);
        },
        replaceClosedAfterMs: 60_000,
      });
      context.init(RATE_LIMIT_OPTIONS);
      context.connect();
      await waitFor(
        () => (context.storeStatus() === "ready" ? true : undefined),
        { description: "initial client connects" },
      );

      triggerClose?.();
      expect(context.storeStatus()).toBe("closed");

      expect(
        (await context.increment("api:closed", WINDOW_MS, 1000)).count,
      ).toBe(1);
      expect(
        (await context.increment("api:closed", WINDOW_MS, 1000)).count,
      ).toBe(2);
      expect(clientCreations).toBe(1);
      expect(connectCalls).toBe(1);
      expect(sendCalls).toBe(0);
      expect(reportedErrors.map(errorTag)).toEqual([
        "RateLimitStoreConnectingError",
        "RateLimitStoreConnectingError",
      ]);
      context.kill();
    },
  );

  test("replaces a terminally closed client after a nonzero replaceClosedAfterMs delay", async () => {
    let clientCreations = 0;
    let triggerClose: (() => void) | undefined;
    const context = new RedisRateLimitContext({
      createRedis: () => {
        const generation = clientCreations;
        clientCreations += 1;
        return {
          connect: async () => undefined,
          ...(generation === 0 ? { connected: true } : {}),
          onClose: (handler) => {
            if (generation === 0) {
              triggerClose = handler;
            }
          },
          send: async () => [7, WINDOW_MS],
        };
      },
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      replaceClosedAfterMs: 25,
    });
    context.init(RATE_LIMIT_OPTIONS);
    context.connect();
    await waitFor(
      () => (context.storeStatus() === "ready" ? true : undefined),
      { description: "initial client connects" },
    );

    triggerClose?.();
    expect(context.storeStatus()).toBe("closed");
    expect((await context.increment("api:closed", WINDOW_MS, 1000)).count).toBe(
      1,
    );
    expect(clientCreations).toBe(1);

    await waitFor(
      () => {
        context.connect();
        return context.storeStatus() === "ready" ? true : undefined;
      },
      { description: "replacement client connects after replaceClosedAfterMs" },
    );
    expect(clientCreations).toBe(2);
    expect(
      (await context.increment("api:recovered", WINDOW_MS, 1000)).count,
    ).toBe(7);
    context.kill();
  });

  test("preserves RateLimitStoreConnectingError and TimeoutError in complete, decrement, and reset", async () => {
    // 1. Connecting / unavailable error preservation
    const connectingErrors: { error: unknown; operation: string }[] = [];
    const redisState = createFakeRedisState();
    const fakeClient = new FakeRedisClient(redisState);
    let triggerClose: (() => void) | undefined;
    const connectingContext = new RedisRateLimitContext({
      createRedis: () => ({
        connect: async () => undefined,
        onClose: (handler) => {
          triggerClose = handler;
        },
        send: async (command, args) => await fakeClient.send(command, args),
      }),
      failurePolicy: "fail_open_local",
      onRedisError: (error, operation) => {
        connectingErrors.push({ error, operation });
      },
      replaceClosedAfterMs: 60_000,
    });
    connectingContext.init(RATE_LIMIT_OPTIONS);
    connectingContext.connect();
    await waitFor(
      () => (connectingContext.storeStatus() === "ready" ? true : undefined),
      { description: "client ready before closing" },
    );

    const completeKey = requestKey("api:connecting-complete");
    const decrementKey = requestKey("api:connecting-decrement");
    await connectingContext.increment(completeKey, WINDOW_MS, 1000);
    await connectingContext.increment(decrementKey, WINDOW_MS, 1000);

    triggerClose?.();
    await connectingContext.complete(completeKey);
    await connectingContext.decrement(decrementKey);
    await connectingContext.reset("api:connecting-reset");

    expect(connectingErrors.map((entry) => entry.operation)).toEqual([
      "complete",
      "decrement",
      "reset",
    ]);
    for (const entry of connectingErrors) {
      expect(entry.error).not.toBeInstanceOf(UnhandledException);
      expect(errorTag(entry.error)).toBe("RateLimitStoreConnectingError");
    }
    connectingContext.kill();

    // 2. TimeoutError preservation
    const timeoutErrors: { error: unknown; operation: string }[] = [];
    let stallCommands = false;
    const timeoutContext = new RedisRateLimitContext({
      commandTimeoutMs: 500,
      createRedis: () => ({
        send: async (command, args) => {
          if (stallCommands) {
            return await new Promise<unknown>(() => {
              // Intentionally left pending.
            });
          }
          return await fakeClient.send(command, args);
        },
      }),
      failurePolicy: "fail_open_local",
      onRedisError: (error, operation) => {
        timeoutErrors.push({ error, operation });
      },
      retireStalledAfterMs: 60_000,
      scheduleTimeout: (callback, delayMs) => {
        if (delayMs === 500) {
          queueMicrotask(callback);
        }
        return () => undefined;
      },
    });
    timeoutContext.init(RATE_LIMIT_OPTIONS);

    const timeoutCompleteKey = requestKey("api:timeout-complete");
    const timeoutDecrementKey = requestKey("api:timeout-decrement");
    await timeoutContext.increment(timeoutCompleteKey, WINDOW_MS, 1000);
    await timeoutContext.increment(timeoutDecrementKey, WINDOW_MS, 1000);

    stallCommands = true;
    await timeoutContext.complete(timeoutCompleteKey);
    await timeoutContext.decrement(timeoutDecrementKey);
    await timeoutContext.reset("api:timeout-reset");

    expect(timeoutErrors.map((entry) => entry.operation)).toEqual([
      "complete",
      "decrement",
      "reset",
    ]);
    for (const entry of timeoutErrors) {
      expect(entry.error).not.toBeInstanceOf(UnhandledException);
      expect(TimeoutError.is(entry.error)).toBe(true);
    }
    timeoutContext.kill();
  });

  test("refunds an increment that reached Redis after the client already timed out", async () => {
    const redisState = createFakeRedisState();
    const fakeClient = new FakeRedisClient(redisState);
    let releaseLateReply: (() => void) | undefined;
    let delayNextIncrement = true;
    const context = new RedisRateLimitContext({
      createRedis: () => ({
        send: async (command, args) => {
          // Apply against shared state synchronously -- mirroring Redis
          // executing the EVAL -- but withhold the reply until the test
          // releases it, simulating a reply that arrives after the client
          // gave up waiting.
          const applyResultPromise = fakeClient.send(command, args);
          const script = requiredArg(args, 0);
          if (
            command === "EVAL" &&
            script.includes('redis.call("HSET"') &&
            delayNextIncrement
          ) {
            delayNextIncrement = false;
            return await new Promise<unknown>((resolve, reject) => {
              releaseLateReply = () => {
                applyResultPromise.then(resolve).catch(reject);
              };
            });
          }
          return await applyResultPromise;
        },
      }),
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      scheduleTimeout: (callback) => {
        queueMicrotask(callback);
        return () => undefined;
      },
    });
    context.init(RATE_LIMIT_OPTIONS);

    const key = requestKey("api:client");
    const counter = await context.increment(key, WINDOW_MS, 1000);
    // The client-side timeout fires first, so the caller only sees the
    // local fallback counter -- but Redis already applied the increment.
    expect(counter.count).toBe(1);

    await context.decrement(key);
    releaseLateReply?.();
    await Promise.resolve();

    // A separate, healthy context proves the earlier increment was
    // refunded in Redis rather than left as a permanent over-count: a
    // fresh request against the same counter starts back at 1, not 2.
    const healthyContext = createContext(redisState);
    expect(
      (
        await healthyContext.increment(
          requestKey("api:client"),
          WINDOW_MS,
          1000,
        )
      ).count,
    ).toBe(1);
    healthyContext.kill();
    context.kill();
  });

  test("does not refund an increment that never reached Redis", async () => {
    const redisState = createFakeRedisState();
    const fakeClient = new FakeRedisClient(redisState);
    const context = new RedisRateLimitContext({
      createRedis: () => ({
        send: async (command, args) => {
          const script = requiredArg(args, 0);
          if (command === "EVAL" && script.includes('redis.call("HSET"')) {
            // Never resolves: this increment genuinely never reached Redis.
            return await new Promise<unknown>(() => {
              // Intentionally left pending.
            });
          }
          return await fakeClient.send(command, args);
        },
      }),
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      scheduleTimeout: (callback) => {
        queueMicrotask(callback);
        return () => undefined;
      },
    });
    context.init(RATE_LIMIT_OPTIONS);

    const key = requestKey("api:client");
    const counter = await context.increment(key, WINDOW_MS, 1000);
    expect(counter.count).toBe(1);

    await context.decrement(key);

    const healthyContext = createContext(redisState);
    expect(
      (
        await healthyContext.increment(
          requestKey("api:client"),
          WINDOW_MS,
          1000,
        )
      ).count,
    ).toBe(1);
    healthyContext.kill();
    context.kill();
  });

  test("suppresses fallback refunds without affecting healthy keys", async () => {
    const decrementedKeys: string[] = [];
    let failNextIncrement = true;
    const context = new RedisRateLimitContext({
      createRedis: () => ({
        send: async (_command, args) => {
          const script = requiredArg(args, 0);
          if (script.includes('redis.call("HSET"')) {
            if (failNextIncrement) {
              failNextIncrement = false;
              throw new TypeError("Redis unavailable");
            }
            return [1, WINDOW_MS];
          }
          if (script.includes('redis.call("HDEL"')) {
            decrementedKeys.push(requiredArg(args, 2));
            return 0;
          }
          throw new TypeError("Unexpected Redis script");
        },
      }),
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
    });
    context.init(RATE_LIMIT_OPTIONS);

    const failedRequest = requestKey("api:failed");
    const healthyRequest = requestKey("api:healthy");
    expect((await context.increment(failedRequest)).count).toBe(1);
    await context.decrement(failedRequest);
    expect((await context.increment(healthyRequest)).count).toBe(1);
    await context.decrement(healthyRequest);

    expect(decrementedKeys).toEqual(["api-ratelimit:{api:healthy}"]);
    context.kill();
  });

  test("does not refund a newer Redis window", async () => {
    const redisState = createFakeRedisState();
    const context = createContext(redisState);
    const expiredRequest = requestKey("api:client");

    expect(
      (await context.increment(expiredRequest, WINDOW_MS, 1000)).count,
    ).toBe(1);
    redisState.now = 2001;
    expect(
      (await context.increment(requestKey("api:client"), WINDOW_MS, 2001))
        .count,
    ).toBe(1);

    await context.decrement(expiredRequest);

    expect(
      (await context.increment(requestKey("api:client"), WINDOW_MS, 2001))
        .count,
    ).toBe(2);
    context.kill();
  });

  test("reports an unavailable store without inventing an exhausted window", async () => {
    const context = new RedisRateLimitContext({
      createRedis: () => ({
        send: async () => {
          throw new TypeError("Redis unavailable");
        },
      }),
      failurePolicy: "fail_closed",
      onRedisError: () => undefined,
    });
    context.init(RATE_LIMIT_OPTIONS);

    expect(
      await rejectionOf(context.increment("translate:client", WINDOW_MS, 1000)),
    ).toBeInstanceOf(LimiterStoreUnavailableError);
    context.kill();
  });

  test("returns a combined 429 and exact retry headers across app instances", async () => {
    const redisState = createFakeRedisState();
    const firstContext = createContext(redisState);
    const secondContext = createContext(redisState);
    await using firstServer = serveRateLimited(firstContext);
    await using secondServer = serveRateLimited(secondContext);

    const first = await firstServer.fetch("http://localhost/");
    const second = await secondServer.fetch("http://localhost/");
    const limited = await firstServer.fetch("http://localhost/");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("RateLimit-Limit")).toBe("2");
    expect(limited.headers.get("RateLimit-Remaining")).toBe("0");
    expect(limited.headers.get("RateLimit-Reset")).toBe("1");
    expect(limited.headers.get("Retry-After")).toBe("1");
    expect(await limited.text()).toBe("rate-limit reached");
    firstContext.kill();
    secondContext.kill();
  });

  test("refunds only requests that reached a failing handler", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      {
        "/fails": { GET: failing("handler failed") },
        "/passes": { GET: answering(() => "ok") },
      },
      [trackingRateLimit({ context, max: 1 })],
    );

    const failed = await server.fetch("http://localhost/fails");
    const passed = await server.fetch("http://localhost/passes");
    const limited = await server.fetch("http://localhost/passes");

    expect(failed.status).toBe(500);
    expect(passed.status).toBe(200);
    expect(limited.status).toBe(429);
    expect(context.decrementedKeys).toEqual(["shared-client"]);
  });

  test("counts handlers that return a failed status", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      {
        "/fails": { GET: answering(() => status(400, { message: "failed" })) },
        "/passes": { GET: answering(() => "ok") },
      },
      [trackingRateLimit({ context, max: 1 })],
    );

    const failed = await server.fetch("http://localhost/fails");
    const limited = await server.fetch("http://localhost/passes");

    expect(failed.status).toBe(400);
    expect(limited.status).toBe(429);
    expect(context.decrementedKeys).toEqual([]);
  });

  test("refunds thrown failures that an outer boundary answers", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      {
        "/fails": { GET: failing("handler failed") },
        "/passes": { GET: answering(() => "ok") },
      },
      [trackingRateLimit({ context, max: 1 })],
      sanitizingBoundary,
    );

    const failed = await server.fetch("http://localhost/fails");
    const passed = await server.fetch("http://localhost/passes");
    const limited = await server.fetch("http://localhost/passes");

    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ message: "sanitized" });
    expect(passed.status).toBe(200);
    expect(limited.status).toBe(429);
    expect(context.decrementedKeys).toEqual(["shared-client"]);
  });

  test("skipped failing requests cannot refund another request", async () => {
    const context = new TrackingRateLimitContext();
    const skippedEntries: (string | undefined)[] = [];
    await using server = serveLimited(
      {
        "/skipped": { GET: failing("skipped handler failed") },
        "/limited": { GET: answering(() => "ok") },
      },
      [
        trackingRateLimit({
          context,
          max: 1,
          skip: (request, entry) => {
            const skipped = new URL(request.url).pathname === "/skipped";
            if (skipped) {
              skippedEntries.push(entry?.path);
            }
            return skipped;
          },
        }),
      ],
    );

    const skipped = await server.fetch("http://localhost/skipped");
    const passed = await server.fetch("http://localhost/limited");
    const limited = await server.fetch("http://localhost/limited");

    expect(skipped.status).toBe(500);
    expect(passed.status).toBe(200);
    expect(limited.status).toBe(429);
    // The skip decision sees the route the request matched.
    expect(skippedEntries).toEqual(["/skipped"]);
    expect(context.incrementedKeys).toEqual(["shared-client", "shared-client"]);
    expect(context.decrementedKeys).toEqual([]);
  });

  test("counts malformed and request-validation failures", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      { "/": { POST: defineEndpoint.public(NAMED_BODY, () => "ok") } },
      [trackingRateLimit({ context, max: 2 })],
    );

    const malformed = await server.fetch(postJson("/", "{"));
    const invalid = await server.fetch(
      postJson("/", JSON.stringify({ name: 42 })),
    );
    const limited = await server.fetch(
      postJson("/", JSON.stringify({ name: "Stella" })),
    );

    expect(malformed.status).toBe(400);
    expect(invalid.status).toBe(422);
    expect(limited.status).toBe(429);
    expect(context.incrementedKeys).toEqual([
      "shared-client",
      "shared-client",
      "shared-client",
    ]);
    expect(context.decrementedKeys).toEqual([]);
  });

  test("accounts for early failures that an outer boundary answers", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      { "/known": { POST: defineEndpoint.public(NAMED_BODY, () => "ok") } },
      [trackingRateLimit({ context, max: 3 })],
      sanitizingBoundary,
    );

    const malformed = await server.fetch(postJson("/known", "{"));
    const invalid = await server.fetch(
      postJson("/known", JSON.stringify({ name: 42 })),
    );
    const missing = await server.fetch("http://localhost/missing", {
      method: "POST",
    });
    const limited = await server.fetch(
      postJson("/known", JSON.stringify({ name: "Stella" })),
    );

    expect(malformed.status).toBe(400);
    expect(invalid.status).toBe(422);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ message: "sanitized" });
    expect(limited.status).toBe(429);
    expect(context.incrementedKeys).toEqual([
      "shared-client",
      "shared-client",
      "shared-client",
      "shared-client",
    ]);
    expect(context.decrementedKeys).toEqual([]);
  });

  test("returns the rate-limit body when an early failure exceeds the quota", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      { "/known": { POST: defineEndpoint.public(NAMED_BODY, () => "ok") } },
      [trackingRateLimit({ context, max: 1 })],
      sanitizingBoundary,
    );

    const first = await server.fetch(postJson("/known", "{"));
    const limited = await server.fetch(postJson("/known", "{"));

    expect(first.status).toBe(400);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("RateLimit-Limit")).toBe("1");
    expect(limited.headers.get("RateLimit-Remaining")).toBe("0");
    expect(limited.headers.get("Retry-After")).toBe("1");
    expect(await limited.text()).toBe("rate-limit reached");
  });

  test("counts unknown routes when the limiter runs for every request", async () => {
    const context = new TrackingRateLimitContext();
    await using server = serveLimited(
      { "/known": { GET: answering(() => "ok") } },
      [trackingRateLimit({ context, max: 1 })],
    );

    const missing = await server.fetch("http://localhost/missing");
    const limited = await server.fetch("http://localhost/known");

    expect(missing.status).toBe(404);
    expect(limited.status).toBe(429);
    expect(context.incrementedKeys).toEqual(["shared-client", "shared-client"]);
  });

  test("keeps equal-limit route groups on independent limiters", async () => {
    const firstContext = new TrackingRateLimitContext();
    const secondContext = new TrackingRateLimitContext();
    await using server = serveEntries([
      ...mount([routes({ "/": { GET: answering(() => "first") } })], {
        prefix: "/first",
        middleware: [trackingRateLimit({ context: firstContext, max: 1 })],
      }),
      ...mount([routes({ "/": { GET: answering(() => "second") } })], {
        prefix: "/second",
        middleware: [trackingRateLimit({ context: secondContext, max: 1 })],
      }),
    ]);

    const first = await server.fetch("http://localhost/first/");
    const second = await server.fetch("http://localhost/second/");

    expect(first.status).toBe(200);
    expect(await first.text()).toBe("first");
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("second");
    expect(firstContext.incrementedKeys).toEqual(["shared-client"]);
    expect(secondContext.incrementedKeys).toEqual(["shared-client"]);
  });
});

const trackingRateLimit = ({
  context,
  max,
  skip,
}: {
  context: TrackingRateLimitContext;
  max: number;
  skip?: RateLimitOptions["skip"];
}): Middleware =>
  rateLimit({
    context,
    duration: WINDOW_MS,
    generator: () => "shared-client",
    max,
    ...(skip === undefined ? {} : { skip }),
  });

type FakeRedisEntry = {
  attempts: Set<string>;
  count: number;
  expiresAt: number;
};

type FakeRedisState = {
  entries: Map<string, FakeRedisEntry>;
  now: number;
};

const createFakeRedisState = (): FakeRedisState => ({
  entries: new Map(),
  now: 1000,
});

const requiredArg = (args: string[], index: number): string => {
  const value = args.at(index);
  if (value === undefined) {
    throw new TypeError(`Missing Redis argument at index ${index}`);
  }
  return value;
};

let requestSequence = 0;
const requestKey = (counterKey: string): string => {
  requestSequence += 1;
  return createRedisRateLimitRequestKey({
    counterKey,
    requestId: `request-${requestSequence}`,
  });
};

const createContext = (redisState: FakeRedisState): RedisRateLimitContext => {
  const context = new RedisRateLimitContext({
    createRedis: () => new FakeRedisClient(redisState),
    failurePolicy: "fail_open_local",
    onRedisError: () => undefined,
  });
  context.init(RATE_LIMIT_OPTIONS);
  return context;
};

const serveRateLimited = (context: RedisRateLimitContext): TestServer =>
  serveLimited({ "/": { GET: answering(() => "ok") } }, [
    rateLimit({
      ...RATE_LIMIT_OPTIONS,
      context,
    }),
  ]);
describe("client address counters", () => {
  const clientAddressOptions = {
    trusted: parseTrustedProxies("10.0.0.0/8"),
    edgeHeader: null,
  };
  const request = (address: string) =>
    new Request("https://example.test/", {
      headers: { "x-forwarded-for": address },
    });

  test("keeps the direct peer counter when forwarded values change", () => {
    const server = { requestIP: () => ({ address: "192.0.2.10" }) };
    const context = new InMemoryRateLimitContext();
    context.init(RATE_LIMIT_OPTIONS);
    try {
      for (const [index, address] of [
        "198.51.100.1",
        "198.51.100.2",
        "198.51.100.3",
      ].entries()) {
        const key = scopedRateLimitKey({
          scope: "api",
          request: request(address),
          server,
          clientAddressOptions,
        });
        expect(key).toBe("api:192.0.2.10");
        const counter = context.increment(key, WINDOW_MS, 1000);
        expect(counter.count).toBe(index + 1);
        expect(counter.count <= RATE_LIMIT_OPTIONS.max).toBe(index < 2);
      }
    } finally {
      context.kill();
    }
  });

  test("keeps clients on one configured peer in separate counters", () => {
    const server = { requestIP: () => ({ address: "10.1.2.3" }) };
    const context = new InMemoryRateLimitContext();
    context.init(RATE_LIMIT_OPTIONS);
    const key = (address: string) =>
      scopedRateLimitKey({
        scope: "api",
        request: request(address),
        server,
        clientAddressOptions,
      });
    try {
      const first = key("198.51.100.1");
      const second = key("198.51.100.2");
      expect(first).toBe("api:198.51.100.1");
      expect(second).toBe("api:198.51.100.2");
      for (let count = 1; count <= 3; count += 1) {
        expect(context.increment(first, WINDOW_MS, 1000).count).toBe(count);
      }
      expect(
        context.increment(first, WINDOW_MS, 1000).count <=
          RATE_LIMIT_OPTIONS.max,
      ).toBe(false);
      expect(
        context.increment(second, WINDOW_MS, 1000).count <=
          RATE_LIMIT_OPTIONS.max,
      ).toBe(true);
    } finally {
      context.kill();
    }
  });

  test("shares one canonical IPv6 /64 counter while separating adjacent networks", () => {
    const server = { requestIP: () => ({ address: "10.1.2.3" }) };
    const context = new InMemoryRateLimitContext();
    context.init(RATE_LIMIT_OPTIONS);
    const key = (address: string) =>
      scopedRateLimitKey({
        scope: "api",
        request: request(address),
        server,
        clientAddressOptions,
      });
    try {
      const identities = [
        "2001:db8:abcd:1234::1",
        "2001:0DB8:ABCD:1234:0000:0000:0000:0001",
        "2001:db8:abcd:1234:ffff:ffff:ffff:ffff",
      ];
      for (const [index, address] of identities.entries()) {
        expect(key(address)).toBe("api:2001:db8:abcd:1234::");
        expect(context.increment(key(address), WINDOW_MS, 1000).count).toBe(
          index + 1,
        );
      }
      expect(
        context.increment(key("2001:db8:abcd:1235::1"), WINDOW_MS, 1000).count,
      ).toBe(1);
    } finally {
      context.kill();
    }
  });

  test("keeps scope-only keys without a runtime address", () => {
    const synthetic = request("198.51.100.1");
    expect(
      scopedRateLimitKey({
        scope: "api",
        request: synthetic,
        server: null,
        clientAddressOptions,
      }),
    ).toBe("api");
    expect(scopedGenerator("api")(synthetic, null)).toBe("api");
    expect(
      scopedRateLimitKey({
        scope: "api",
        request: synthetic,
        server: { requestIP: () => null },
        clientAddressOptions,
      }),
    ).toBe("api");
  });
});

describe("composed rate-limit response policies", () => {
  test("remaining budget and reset ties choose one complete policy regardless of registration order", async () => {
    for (const policies of [
      [
        { max: 30, count: 1, reset: 60 },
        { max: 480, count: 1, reset: 60 },
      ],
      [
        { max: 30, count: 1, reset: 60 },
        { max: 480, count: 470, reset: 60 },
      ],
      [
        { max: 30, count: 20, reset: 60 },
        { max: 480, count: 470, reset: 30 },
      ],
    ]) {
      const expected = policies
        .toSorted(
          (left, right) =>
            left.max - left.count - (right.max - right.count) ||
            left.reset - right.reset,
        )
        .at(0);
      if (expected === undefined) {
        panic("Missing test policy");
      }
      for (const ordered of [policies, policies.toReversed()]) {
        const limiters = ordered.map((policy) =>
          rateLimit({
            max: policy.max,
            duration: 60_000,
            generator: () => "fixture",
            context: {
              complete: () => undefined,
              init: () => undefined,
              decrement: () => undefined,
              kill: () => undefined,
              increment: (_key, _duration, requestTime = 0) => ({
                count: policy.count,
                start: requestTime,
                nextReset: new Date(requestTime + policy.reset * 1000),
              }),
            },
          }),
        );
        await using server = serveLimited(
          { "/policies": { GET: answering(() => "ok") } },
          limiters,
        );
        const response = await server.fetch("http://localhost/policies");
        expect(response.status).toBe(200);
        expect(response.headers.get("RateLimit-Limit")).toBe(
          String(expected.max),
        );
        expect(response.headers.get("RateLimit-Remaining")).toBe(
          String(expected.max - expected.count),
        );
        expect(response.headers.get("RateLimit-Reset")).toBe(
          String(expected.reset),
        );
      }
    }
  });
});

describe("limiter lifecycle", () => {
  test("only middleware rateLimit built is recognised as a limiter", () => {
    const limiter = trackingRateLimit({
      context: new TrackingRateLimitContext(),
      max: 1,
    });
    const passThrough: Middleware = async (_ctx, inner) => await inner();
    expect(isRateLimitMiddleware(limiter)).toBe(true);
    expect(isRateLimitMiddleware(passThrough)).toBe(false);
  });

  // Last in the file: closing releases every limiter's store, as the server
  // does once on shutdown.
  test("closes each limiter's counter store once when the server shuts down", async () => {
    const context = new TrackingRateLimitContext();
    trackingRateLimit({ context, max: 1 });

    await closeRateLimitContexts();
    await closeRateLimitContexts();

    expect(context.killCount).toBe(1);
  });
});
