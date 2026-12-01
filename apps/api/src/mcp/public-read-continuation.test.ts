import { Result } from "better-result";
import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { waitFor } from "@stll/test-kit";

import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { createCorpusSearchAdmission } from "@/api/lib/legal-search/corpus-index-admission";
import type { PublicReadContinuationLimits } from "@/api/lib/legal-search/public-read-continuation";
import {
  flushFailureObservations,
  resetFailureObservationsForTesting,
} from "@/api/lib/observability/failure-shadow";
import type { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { isRecord } from "@/api/lib/type-guards";
import {
  createToolContinuation,
  runContinuablePublicRead,
  waitForPublicRead,
} from "@/api/mcp/public-read-continuation";
import { MCP_INTERNAL_TOOL_FAILURE } from "@/api/mcp/tool-call-outcome";
import type { InternalToolResult } from "@/api/mcp/tool-types";
import { structuredErrorResult, toolDataResult } from "@/api/mcp/tool-utils";
import { createFakeContinuationStore } from "@/api/tests/helpers/fake-continuation-store";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const limits: PublicReadContinuationLimits = {
  leaseMs: 5000,
  runBudgetMs: 5000,
  retentionMs: 60_000,
  incompleteRetentionMs: 5000,
  maxResultBytes: 1024 * 1024,
  maxAttempts: 5,
  perCallerConcurrency: 4,
  perCallerQueue: 8,
  processConcurrency: 8,
  processQueue: 16,
  followPollMs: 5,
  minRetryAfterMs: 50,
  maxRetryAfterMs: 1000,
};

type Data = Record<string, unknown>;
type AdmitPublicRead = typeof withMcpPublicReadAdmission;

const argsSchema = v.object({ query: v.string() });

const organizationId = toSafeId<"organization">("org_1");
const userId = toSafeId<"user">("user_1");

const admitAlways: AdmitPublicRead = async ({ run }) =>
  await Result.tryPromise({
    try: async () => ({
      status: "leased" as const,
      value: await run(new AbortController().signal),
    }),
    catch: (error: unknown) => error,
  });

const harness = (
  answer: () => InternalToolResult<Data> | Promise<InternalToolResult<Data>>,
  admitPublicRead: AdmitPublicRead = admitAlways,
  runClock?: () => number,
) => {
  const fake = createFakeContinuationStore();
  const { store } = fake;
  const continuation = createToolContinuation<typeof argsSchema, Data, null>(
    argsSchema,
    {
      store,
      ownerId: "a",
      limits,
      progress: () => null,
    },
  );
  let runs = 0;
  const gate = Promise.withResolvers<undefined>();
  const call = async (deadlineMs: number, continuationToken?: string) =>
    await runContinuablePublicRead({
      toolName: "search_case_law",
      continuation,
      args: { query: "smlouva" },
      continuationToken,
      context: {
        organizationId,
        userId,
        clientId: null,
        testDependencies: {
          publicReadResponseDeadlineMs: deadlineMs,
          admitPublicRead,
          ...(runClock === undefined ? {} : { publicReadRunClock: runClock }),
        },
      },
      execute: async () => {
        runs += 1;
        await gate.promise;
        return await answer();
      },
      finish: async (response) => await Promise.resolve(response),
    });
  return {
    store,
    setStoreAvailable: fake.setAvailable,
    call,
    runs: () => runs,
    release: () => {
      gate.resolve(undefined);
    },
  };
};

const fieldOf = (value: unknown, field: string): unknown =>
  isRecord(value) ? value[field] : null;

const tokenOf = (response: unknown): string => {
  const token = fieldOf(fieldOf(response, "data"), "continuationToken");
  if (typeof token !== "string") {
    throw new TypeError("expected a running answer");
  }
  return token;
};

/** One slow run whose token is issued, then collected once it has ended. */
const collected = async ({ call, release }: ReturnType<typeof harness>) => {
  const token = tokenOf(await call(0));
  const joined = call(2000);
  release();
  await joined;
  return { token, collected: await call(2000, token) };
};

describe("public read continuation over MCP", () => {
  test.each([
    {
      name: "a page whose partial-match top-up was skipped",
      answer: () =>
        toolDataResult<Data, Data>({
          paginationOutcome: {
            type: "truncated",
            reason: "partial_matches_budget",
          },
        }),
    },
    {
      name: "an internal failure",
      answer: () =>
        structuredErrorResult({
          code: "internal_error",
          message: "Tool execution failed",
        }),
    },
    {
      name: "an engine that refused the read (429, 5xx), which narrowing cannot help",
      answer: () =>
        structuredErrorResult({
          code: "upstream_unavailable",
          message: "Case-law search is temporarily unavailable",
          retryable: true,
        }),
    },
  ])(
    "$name serves its token, and a new call asks again",
    async ({ answer }) => {
      const run = harness(answer);
      await collected(run);
      expect(run.runs()).toBe(1);
      await run.call(2000);
      expect(run.runs()).toBe(2);
    },
  );

  test("a stored internal failure still reads as one when collected", async () => {
    const { collected: response } = await collected(
      harness(() =>
        structuredErrorResult({
          code: "internal_error",
          message: "Tool execution failed",
        }),
      ),
    );
    const error = fieldOf(response, "error");
    expect(isRecord(error) && MCP_INTERNAL_TOOL_FAILURE in error).toBe(true);
  });

  test("a token matching its own arguments still collects an answer kept for tokens", async () => {
    const run = harness(() =>
      toolDataResult<Data, Data>({
        paginationOutcome: { reason: "time_budget" },
      }),
    );
    const { token } = await collected(run);
    expect(run.runs()).toBe(1);
    await run.call(2000, token);
    expect(run.runs()).toBe(1);
  });

  test("a stored success that is not an object is not served", async () => {
    const run = harness(() => toolDataResult<Data, Data>({ fresh: true }));
    const { token } = await collected(run);
    expect(run.runs()).toBe(1);
    Result.unwrap(
      await run.store.writeFinished(
        token,
        JSON.stringify({
          type: "answer",
          complete: true,
          result: { status: "success", data: null },
        }),
        60_000,
      ),
    );
    await run.call(2000, token);
    expect(run.runs()).toBe(2);
  });

  test("a wait the attach already spent ends without another round", async () => {
    let attaches = 0;
    let clock = 0;
    const waited = await waitForPublicRead({
      toolName: "search",
      continuation: {
        attach: async () => {
          attaches += 1;
          clock += 6;
          return await Promise.resolve({
            status: "running" as const,
            token: "work",
            retryAfterMs: 60_000,
            phase: "running" as const,
            progress: null,
          });
        },
        resolveToken: async () =>
          await Promise.resolve({ status: "unknown" as const }),
      },
      args: { query: "smlouva" },
      context: {
        organizationId,
        userId,
        clientId: null,
        testDependencies: { publicReadResponseDeadlineMs: 5 },
      },
      waitMs: 5,
      execute: async () =>
        await Promise.resolve(toolDataResult<Data, Data>({ ok: true })),
      now: () => clock,
    });
    expect(waited).toEqual({ type: "still_running" });
    expect(attaches).toBe(1);
  });

  test("a full fleet-wide caller pool is waited out, not refused", async () => {
    let refusals = 1;
    const run = harness(
      () => toolDataResult<Data, Data>({ ok: true }),
      async ({ run: admitted }) => {
        if (refusals > 0) {
          refusals -= 1;
          return Result.err(
            new ActionAdmissionError({
              message: "Concurrent action limit reached",
              reason: "busy",
            }),
          );
        }
        return Result.ok({
          status: "leased" as const,
          value: await admitted(new AbortController().signal),
        });
      },
    );
    run.release();
    const response = await run.call(3000);
    expect(response).toMatchObject({ status: "success", data: { ok: true } });
    expect(run.runs()).toBe(1);
  });

  describe("a read that runs out of time", () => {
    const errorOf = (response: unknown) => fieldOf(response, "error");

    const SHAPES = [
      {
        shape: "an answered timeout",
        answer: () =>
          structuredErrorResult({
            code: "public_read_timeout",
            message: "Case-law search exceeded its time budget.",
            retryable: true,
          }),
      },
      {
        shape: "a cancelled statement the read threw",
        answer: (): InternalToolResult<Data> => {
          throw new SQL.PostgresError("private SQL diagnostics", {
            code: "ERR_POSTGRES_SERVER_ERROR",
            errno: "57014",
            detail: "",
            hint: "",
            severity: "ERROR",
          });
        },
      },
    ] as const;

    const CASES = SHAPES.flatMap((shape) =>
      (["with its token", "as a fresh call"] as const).map((repeat) => ({
        ...shape,
        repeat,
      })),
    );

    test.each(CASES)(
      "$shape: told once, repeated once $repeat, then closed to every call",
      async ({ answer, repeat }) => {
        const run = harness(answer);
        const token = tokenOf(await run.call(0));
        run.release();
        // Polling hears the timeout and never reruns it.
        const told = await run.call(2000, token);
        expect(errorOf(told)).toMatchObject({
          code: "public_read_timeout",
          retryable: true,
        });
        const hint = fieldOf(errorOf(told), "hint");
        expect(hint).toContain("once more");
        expect(hint).toContain("without continuation_token");
        expect(JSON.stringify(told)).not.toContain("capacity");
        expect(JSON.stringify(told)).not.toContain("SQL diagnostics");
        expect(run.runs()).toBe(1);
        // The documented repeat runs, whichever way it arrives.
        const repeated =
          repeat === "with its token"
            ? await run.call(2000, token)
            : await run.call(2000);
        expect(run.runs()).toBe(2);
        for (const response of [
          repeated,
          await run.call(2000, token),
          await run.call(2000),
        ]) {
          expect(errorOf(response)).toMatchObject({
            code: "public_read_timeout",
            retryable: false,
            retryAfterMs: limits.retentionMs,
          });
          expect(fieldOf(errorOf(response), "hint")).toContain(
            "Do not repeat it unchanged",
          );
        }
        expect(run.runs()).toBe(2);
      },
    );

    /**
     * An engine with its one slot taken, and one clock for the run and the
     * queue that only the run's own steps move.
     */
    const fullEngine = async () => {
      const clock = { ms: 0 };
      const engine = createCorpusSearchAdmission({
        slots: 1,
        now: () => clock.ms,
      });
      const held = await engine.acquire({
        waitLimit: new AbortController().signal,
      });
      /** One engine read that waits `ms` for a slot and leaves unadmitted. */
      const starve = async (ms: number) => {
        const limit = new AbortController();
        const queued = engine.acquire({ waitLimit: limit.signal });
        clock.ms += ms;
        limit.abort();
        expect(await queued).toMatchObject({ type: "refused" });
      };
      return {
        clock,
        starve,
        release: () => {
          if (held.type === "admitted") {
            held.release();
          }
        },
      };
    };

    const timedOutAnswer = () =>
      structuredErrorResult({
        code: "public_read_timeout",
        message: "Case-law search exceeded its time budget.",
        retryable: true,
      });

    test.each([
      { shape: "one read that waited out the run", waits: [58_000] },
      {
        shape: "reads that waited one after another, none for most of it",
        waits: [15_000, 15_000, 15_000, 13_000],
      },
    ])(
      "a run whose engine reads never got a slot is capacity, not a timeout: $shape",
      async ({ waits }) => {
        const engine = await fullEngine();
        let starved = true;
        const run = harness(
          async () => {
            if (!starved) {
              return toolDataResult<Data, Data>({ ok: true });
            }
            for (const ms of waits) {
              // db-await-in-loop: the reads come one after another.
              await engine.starve(ms);
            }
            engine.clock.ms += 2000;
            return timedOutAnswer();
          },
          admitAlways,
          () => engine.clock.ms,
        );
        const token = tokenOf(await run.call(0));
        run.release();
        expect(fieldOf(await run.call(2000, token), "data")).toMatchObject({
          status: "running",
          phase: "not_started",
        });
        starved = false;
        expect(await run.call(2000, token)).toMatchObject({
          status: "success",
          data: { ok: true },
        });
        expect(run.runs()).toBe(2);
        engine.release();
      },
    );

    test("a run that spent its time in its own reads before a short engine wait is a timeout", async () => {
      const engine = await fullEngine();
      const run = harness(
        async () => {
          // Database work of its own, then one engine read that gives up.
          engine.clock.ms += 50_000;
          await engine.starve(10_000);
          return timedOutAnswer();
        },
        admitAlways,
        () => engine.clock.ms,
      );
      const token = tokenOf(await run.call(0));
      run.release();
      expect(errorOf(await run.call(2000, token))).toMatchObject({
        code: "public_read_timeout",
        retryable: true,
      });
      expect(run.runs()).toBe(1);
      engine.release();
    });

    test("a wait that outlasts its first answer ends with the timeout of the run it waited on", async () => {
      const fake = createFakeContinuationStore();
      // Each "running" answer writes its work's spec.
      let runningAnswers = 0;
      const store = {
        ...fake.store,
        writeSpec: async (id: string, spec: string, ttlMs: number) => {
          runningAnswers += 1;
          return await fake.store.writeSpec(id, spec, ttlMs);
        },
      };
      const continuation = createToolContinuation<
        typeof argsSchema,
        Data,
        null
      >(argsSchema, {
        store,
        ownerId: "a",
        // One slot per caller, and a first answer that says "queued".
        limits: { ...limits, perCallerConcurrency: 1, minRetryAfterMs: 200 },
        progress: () => null,
      });
      const context = {
        organizationId,
        userId,
        clientId: null,
        testDependencies: { admitPublicRead: admitAlways },
      };
      // Another search by the same caller holds its only slot for a moment.
      const blocker = Promise.withResolvers<undefined>();
      await runContinuablePublicRead({
        toolName: "search",
        continuation,
        args: { query: "other" },
        continuationToken: undefined,
        context: {
          ...context,
          testDependencies: {
            ...context.testDependencies,
            publicReadResponseDeadlineMs: 0,
          },
        },
        execute: async () => {
          await blocker.promise;
          return toolDataResult<Data, Data>({ ok: true });
        },
        finish: async (response) => await Promise.resolve(response),
      });
      let runs = 0;
      const waiting = waitForPublicRead({
        toolName: "search",
        continuation,
        args: { query: "smlouva" },
        context,
        waitMs: 2000,
        execute: async () => {
          runs += 1;
          return await Promise.resolve(
            structuredErrorResult({
              code: "public_read_timeout",
              message: "Search exceeded its time budget.",
              retryable: true,
            }),
          );
        },
      });
      // Once the wait has been told "queued" and sleeps, the slot frees.
      await waitFor(() => (runningAnswers >= 2 ? true : undefined), {
        description: "the wait was answered queued",
      });
      blocker.resolve(undefined);
      const waited = await waiting;
      expect(waited).toMatchObject({
        type: "finished",
        result: {
          status: "error",
          error: { code: "public_read_timeout", retryable: true },
        },
      });
      if (waited.type === "finished" && waited.result.status === "error") {
        // The search tool takes no token, so its hint names none.
        expect(JSON.stringify(waited.result.error)).not.toContain(
          "continuation_token",
        );
      }
      // It settled while the wait slept: read as this wait's answer.
      expect(runs).toBe(1);
    });
  });

  test("a store failure reaches the shared failure owner", async () => {
    const logs = installRecordingLogger();
    resetFailureObservationsForTesting();
    try {
      const run = harness(() => toolDataResult<Data, Data>({ ok: true }));
      run.setStoreAvailable(false);
      run.release();
      expect(await run.call(2000)).toMatchObject({
        status: "success",
        data: { ok: true },
      });
      flushFailureObservations();
      expect(
        logs.records.some(
          ({ attributes }) =>
            attributes?.["failure.sink"] ===
            "public_read.continuation_store_failed",
        ),
      ).toBe(true);
    } finally {
      resetFailureObservationsForTesting();
      logs.restore();
    }
  });
});
