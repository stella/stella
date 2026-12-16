import { Result } from "better-result";
import { SQL } from "bun";
import { describe, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import {
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
} from "@stll/api-contract/search";

import { toSafeId } from "@/api/lib/branded-types";
import { createCorpusSearchAdmission } from "@/api/lib/legal-search/corpus-index-admission";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  readCorpusIndexSearchPage,
  SCORED_SCAN_TRANSPORT,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import type { PublicReadContinuationLimits } from "@/api/lib/legal-search/public-read-continuation";
import { LIMITS } from "@/api/lib/limits";
import {
  flushFailureObservations,
  resetFailureObservationsForTesting,
} from "@/api/lib/observability/failure-shadow";
import { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { isRecord } from "@/api/lib/type-guards";
import {
  createToolContinuation,
  PUBLIC_READ_RESPONSE_DEADLINE_MS,
  runContinuablePublicRead,
} from "@/api/mcp/public-read-continuation";
import { MCP_INTERNAL_TOOL_FAILURE } from "@/api/mcp/tool-call-outcome";
import type { InternalToolResult } from "@/api/mcp/tool-types";
import { structuredErrorResult, toolDataResult } from "@/api/mcp/tool-utils";
import { testAppliedProjectionsFor } from "@/api/tests/helpers/corpus-projection-revisions";
import { createFakeContinuationStore } from "@/api/tests/helpers/fake-continuation-store";
import {
  createFakePublicReadSlots,
  createManualTiming,
} from "@/api/tests/helpers/fake-public-read-slots";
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
    ...[
      SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
      SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
      SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
      SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
    ].map((paginationOutcome) => ({
      name: `a page that stopped on ${paginationOutcome.reason}`,
      answer: () => toolDataResult<Data, Data>({ paginationOutcome }),
    })),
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

  test("a scan that spent its budget is kept: asking again stops in the same place", async () => {
    const run = harness(() =>
      toolDataResult<Data, Data>({
        paginationOutcome: { type: "truncated", reason: "scan_budget" },
      }),
    );
    await collected(run);
    await run.call(2000);
    expect(run.runs()).toBe(1);
  });

  test("a search whose windows hold nothing to show answers its call with a cursor, not as running", async () => {
    const rounds = LIMITS.corpusIndexSearchMaxRounds;
    const client = getCorpusIndexClient("q09");
    const scan = spyOn(client, "scoredSearch").mockImplementation(
      async ({ from, size }) =>
        await Promise.resolve(
          Result.ok({
            numHits: LIMITS.corpusIndexSearchScanLimit,
            hits: Array.from({ length: size }, (_, index) => ({
              fields: { document_id: `refused-${String(from + index)}` },
              score: 1,
            })),
          }),
        ),
    );
    // Every scan round takes a second of the clock: one window leaves less of
    // the call's six seconds than another one and the answer need.
    const clock = spyOn(performance, "now").mockImplementation(
      () => 10_000 + scan.mock.calls.length * 1000,
    );
    try {
      const run = harness(async () => {
        const page = await readCorpusIndexSearchPage({
          scanTransport: SCORED_SCAN_TRANSPORT,
          observer: "unobserved",
          cluster: "q09",
          indexId: "legislation_v2_cze",
          query: "text:smlouva",
          limit: 10,
          order: RELEVANCE_ORDER,
          parsedCursor: null,
          snippetFields: [],
          projectionRevisionField: "projection_revision",
          hitSplitFields: null,
          extractId: (hit) =>
            typeof hit["document_id"] === "string" ? hit["document_id"] : null,
          extractSnippet: () => null,
          unseenScoreUpperBound: (score) => score,
          // Every candidate is refused, as by a filter only Postgres checks.
          rankCandidates: async (probes, { selectAppliedCandidates }) => {
            selectAppliedCandidates(testAppliedProjectionsFor(probes));
            return await Promise.resolve({
              context: null,
              groups: [],
              revisionById: new Map(),
              ranked: [],
            });
          },
        });
        return toolDataResult<Data, Data>({
          paginationOutcome: page.paginationOutcome,
          windowStart: page.nextCursor?.windowStart,
        });
      });
      run.release();
      const response = await run.call(PUBLIC_READ_RESPONSE_DEADLINE_MS);
      const data = fieldOf(response, "data");
      expect(fieldOf(data, "status")).toBeUndefined();
      expect(fieldOf(data, "paginationOutcome")).toEqual(
        SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
      );
      expect(fieldOf(data, "windowStart")).toBe(
        rounds * LIMITS.corpusIndexSearchCandidateLimit,
      );
      expect(scan).toHaveBeenCalledTimes(rounds);
    } finally {
      clock.mockRestore();
      scan.mockRestore();
    }
  });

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

  test("a full fleet-wide caller pool is waited out, not refused", async () => {
    const clock = createManualTiming();
    const slots = createFakePublicReadSlots(clock.timing.now);
    const admission = { limit: 1, timing: clock.timing, redis: slots.redis };
    const finish = Promise.withResolvers<undefined>();
    const holder = withMcpPublicReadAdmission({
      caller: { organizationId, userId, clientId: null },
      ...admission,
      run: async () => {
        await finish.promise;
      },
    });
    const run = harness(
      () => toolDataResult<Data, Data>({ ok: true }),
      async (options) =>
        await withMcpPublicReadAdmission({ ...options, ...admission }),
    );
    run.release();
    const response = run.call(3000);
    // Longer than a request-held read waits for a slot.
    await clock.advance(10_000);
    expect(slots.waiting()).toBe(1);
    expect(run.runs()).toBe(0);
    finish.resolve(undefined);
    await clock.advance(125);
    expect(await response).toMatchObject({
      status: "success",
      data: { ok: true },
    });
    expect(run.runs()).toBe(1);
    await holder;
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
