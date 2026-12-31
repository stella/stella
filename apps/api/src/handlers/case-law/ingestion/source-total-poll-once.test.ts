import { panic, Result } from "better-result";
/**
 * The operator's poll reads a probe by the same rule as the standing sweep:
 * a failed or thrown probe is recorded as unreadable, a count on a basis the
 * adapter does not declare is refused, and only a declared count is written.
 */
import { describe, expect, test } from "bun:test";

import { UNDECLARED_TOTAL_BASIS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  type SourceAdapter,
  sourceTotalListed,
  sourceTotalProbeFailed,
  sourceTotalRead,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";

import { SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import {
  POLL_OUTCOME,
  pollSourceTotalOnce,
} from "@/api/handlers/case-law/ingestion/source-total-poll-once";
import { StandalonePublisherProbeDeferred } from "@/api/handlers/case-law/ingestion/standalone-publisher-probe";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const AS_OF = new Date("2026-08-11T12:00:00.000Z");

/** CZ_US declares a count its publisher states, in stored rows. */
const adapter = (
  getTotalCount: SourceAdapter["getTotalCount"],
  publisherRefusalHoldMs?: number,
) =>
  defineSourceAdapter({
    key: ADAPTER_KEYS.CZ_US,
    documentStage: "inline",
    sourceFields: {
      status: "declared",
      fields: {},
      listSourceFields: () => [],
    },
    sourceSurfaces: { surfaces: {} },
    language: "cs",
    minRequestIntervalMs: 1000,
    fetchPage: () => {
      throw new Error("fetchPage is not exercised by the poll");
    },
    getTotalCount,
    reconciliation: {
      ...(publisherRefusalHoldMs === undefined
        ? {}
        : { publisherRefusalHoldMs }),
      revisionOf: (payload) => payload,
      firstSlice: "1970-01-01",
      sliceOf: () => "1970-01-01",
      nextSlice: () => null,
      previousSlice: () => null,
      tipWindowDays: 1,
      heldRequiresDetail: true,
      listSlicePage: async () => {
        throw new Error("the totals poll must never list a source");
      },
      buildDecision: async () => {
        throw new Error("the totals poll must never build a decision");
      },
    },
  });

const pollWith = async (getTotalCount: SourceAdapter["getTotalCount"]) => {
  const totals: unknown[] = [];
  const unreadable: unknown[] = [];
  const reported: string[] = [];
  const result = await pollSourceTotalOnce({
    adapter: adapter(getTotalCount),
    now: () => AS_OF,
    timeoutMs: HAPPY_PATH_TIMEOUT_MS,
    probeHeldTotal: async () => panic("Unexpected held probe"),
    recordTotal: async (options) => {
      totals.push(options);
      return true;
    },
    recordUnreadable: async (options) => {
      unreadable.push(options);
    },
    reportError: (message) => {
      reported.push(message);
    },
  });
  return { result, totals, unreadable, reported };
};

describe("operator total poll", () => {
  test("a failed probe is recorded as unreadable and writes no total", async () => {
    const { result, totals, unreadable } = await pollWith(async () =>
      sourceTotalProbeFailed("http-status", null),
    );
    expect(result.outcome).toBe(POLL_OUTCOME.FAILED);
    expect(totals).toEqual([]);
    expect(unreadable).toEqual([
      { adapterKey: ADAPTER_KEYS.CZ_US, at: AS_OF, errorTag: "http-status" },
    ]);
  });

  test("a thrown probe is reported and recorded as unreadable", async () => {
    const { result, totals, unreadable, reported } = await pollWith(
      async () => {
        throw new TypeError("connection reset");
      },
    );
    expect(result.outcome).toBe(POLL_OUTCOME.FAILED);
    expect(totals).toEqual([]);
    expect(unreadable).toHaveLength(1);
    expect(reported).toEqual([`${ADAPTER_KEYS.CZ_US}: poll failed`]);
  });

  test("a count on a basis the adapter does not declare is refused", async () => {
    const { result, totals, unreadable } = await pollWith(async () =>
      sourceTotalListed(500),
    );
    expect(result.outcome).toBe(POLL_OUTCOME.FAILED);
    expect(totals).toEqual([]);
    expect(unreadable).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_US,
        at: AS_OF,
        errorTag: UNDECLARED_TOTAL_BASIS,
      },
    ]);
  });

  test("the figure is dated when the publisher answered", async () => {
    const answeredAt = new Date(AS_OF.getTime() + 60_000);
    let answered = false;
    const totals: unknown[] = [];
    await pollSourceTotalOnce({
      adapter: adapter(async () => {
        answered = true;
        return sourceTotalRead(1234);
      }),
      now: () => (answered ? answeredAt : AS_OF),
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      probeHeldTotal: async () => panic("Unexpected held probe"),
      recordTotal: async (options) => {
        totals.push(options);
        return true;
      },
      recordUnreadable: async () => undefined,
      reportError: () => undefined,
    });
    expect(totals).toEqual([
      expect.objectContaining({ asOf: answeredAt, readAt: answeredAt }),
    ]);
  });

  test("a declared count is written with its origin", async () => {
    const { result, totals, unreadable } = await pollWith(async () =>
      sourceTotalRead(1234),
    );
    expect(result.outcome).toBe(POLL_OUTCOME.RECORDED);
    expect(unreadable).toEqual([]);
    expect(totals).toEqual([
      {
        adapterKey: ADAPTER_KEYS.CZ_US,
        total: 1234,
        asOf: AS_OF,
        origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
        readAt: AS_OF,
      },
    ]);
  });

  test("an active publisher hold defers without asking or recording a read", async () => {
    const minimumHoldMs = 60_000;
    const message = "Publisher hold is active";
    const result = await pollSourceTotalOnce({
      adapter: adapter(
        async () => panic("Deferred poll must not ask"),
        minimumHoldMs,
      ),
      now: () => panic("Deferred poll has no answer timestamp"),
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      probeHeldTotal: async (holdMs) => {
        expect(holdMs).toBe(minimumHoldMs);
        return Result.err(new StandalonePublisherProbeDeferred({ message }));
      },
      recordTotal: async () => panic("Deferred poll must not record a count"),
      recordUnreadable: async () =>
        panic("Deferred poll must not record a failure"),
      reportError: () => panic("Deferred poll must not report a failure"),
    });
    expect(result).toEqual({
      adapterKey: ADAPTER_KEYS.CZ_US,
      outcome: POLL_OUTCOME.DEFERRED,
      line: message,
    });
  });

  test("a publisher with no count records nothing", async () => {
    const { result, totals, unreadable } = await pollWith(async () => ({
      type: "no-count-endpoint",
    }));
    expect(result.outcome).toBe(POLL_OUTCOME.NO_COUNT);
    expect(totals).toEqual([]);
    expect(unreadable).toEqual([]);
  });
});
