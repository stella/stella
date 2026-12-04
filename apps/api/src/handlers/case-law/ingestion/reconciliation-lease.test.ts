import { expect, mock, spyOn, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";

import type { SourceReconciliation } from "@stll/case-law-ingestion-core/ingestion-types";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { runReconciliationWorkUnit } from "./reconciliation-engine";

const SLICE = "2026-01-02";
const ADAPTER_KEY = "engine-fixture";
const MINUTE_MS = 60_000;

const leaseFixture = () => {
  let nowMs = Date.parse(`${SLICE}T00:00:00Z`);
  const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
    Temporal.Instant.fromEpochMilliseconds(nowMs),
  );
  const sourceId = createSafeId<"caseLawSource">();
  const sourceRow = Object.keys(getTableColumns(caseLawSources)).map((key) =>
    key === "id" ? sourceId : null,
  );
  const state = {
    leaseExpiresAtMs: 0,
    beforeRenewal: async () => await Promise.resolve(),
    beforeRelease: async () => await Promise.resolve(),
    beforeLedgerWrite: async () => await Promise.resolve(),
  };
  let leaseToken: string | undefined;
  const ledgerWrites: string[] = [];
  const events: string[] = [];
  const scopedDb: ScopedDb = async (work) => {
    let fence = false;
    const stagedWrites: string[] = [];
    const transport = drizzle(async (query, params) => {
      if (query.startsWith('update "case_law_sources"')) {
        const expiryParam = /"ingestion_lease_expires_at" = \$(\d+)/u
          .exec(query)
          ?.at(1);
        const expiresAt = Date.parse(
          String(params.at(Number(expiryParam) - 1)),
        );
        if (query.includes('"ingestion_lease_expires_at" > now()')) {
          events.push("renewal-started");
          await state.beforeRenewal();
          const renewed =
            leaseToken !== undefined &&
            params.includes(leaseToken) &&
            nowMs < state.leaseExpiresAtMs;
          if (renewed) {
            state.leaseExpiresAtMs = expiresAt;
          }
          events.push("renewal-finished");
          return { rows: renewed ? [[sourceId]] : [] };
        }
        if (query.includes("returning")) {
          expect(query).toContain('"ingestion_lease_token" is null');
          expect(query).toContain('"ingestion_lease_expires_at" <= now()');
          if (leaseToken !== undefined && nowMs < state.leaseExpiresAtMs) {
            return { rows: [] };
          }
          const tokenParam = /"ingestion_lease_token" = \$(\d+)/u
            .exec(query)
            ?.at(1);
          leaseToken = String(params.at(Number(tokenParam) - 1));
          state.leaseExpiresAtMs = expiresAt;
          expect(expiresAt).toBe(nowMs + 60 * MINUTE_MS);
          return { rows: [[sourceId]] };
        }
        if (leaseToken !== undefined && params.includes(leaseToken)) {
          await state.beforeRelease();
          leaseToken = undefined;
          events.push("released");
        }
        return { rows: [] };
      }
      if (
        query.startsWith('select "id", "adapter_key",') &&
        query.includes('from "case_law_sources"')
      ) {
        return { rows: [sourceRow] };
      }
      if (
        query.startsWith('select "id" from "case_law_sources"') &&
        query.includes("for update")
      ) {
        fence =
          leaseToken !== undefined &&
          params.includes(leaseToken) &&
          nowMs < state.leaseExpiresAtMs;
        return { rows: fence ? [[sourceId]] : [] };
      }
      if (query.startsWith('insert into "case_law_coverage_slices"')) {
        expect(fence).toBe(true);
        await state.beforeLedgerWrite();
        stagedWrites.push(
          ...params.filter((param) => typeof param === "string"),
        );
        return { rows: [] };
      }
      expect(query).toStartWith("select ");
      return { rows: [] };
    });
    const result = await work(asTestRaw<Transaction>(transport));
    ledgerWrites.push(...stagedWrites);
    return result;
  };

  let heartbeat: { at: number; wake: () => void } | undefined;
  const waitForLeaseRenewal = (
    ms: number,
    signal: AbortSignal,
  ): Promise<void> => {
    const tick = Promise.withResolvers<undefined>();
    const wake = () => {
      signal.removeEventListener("abort", wake);
      heartbeat = undefined;
      tick.resolve(undefined);
    };
    heartbeat = { at: nowMs + ms, wake };
    signal.addEventListener("abort", wake, { once: true });
    return tick.promise;
  };
  const advance = async (minutes: number) => {
    nowMs += minutes * MINUTE_MS;
    if (heartbeat !== undefined && nowMs >= heartbeat.at) {
      heartbeat.wake();
      // Flush the mock transport and its promise continuations before the
      // next publisher request. Only the fixture clock advances elapsed time.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
  };
  const buildDecision = mock(
    async () => ({ type: "detail-unavailable" }) as const,
  );
  const run = async (
    listSlicePage: SourceReconciliation["listSlicePage"],
    signal?: AbortSignal,
  ) =>
    await runReconciliationWorkUnit({
      adapterKey: ADAPTER_KEY,
      sourceId,
      reconciliation: {
        revisionOf: (payload) => payload,
        firstSlice: SLICE,
        sliceOf: () => SLICE,
        nextSlice: () => null,
        previousSlice: () => null,
        tipWindowDays: 1,
        listSlicePage,
        buildDecision,
      },
      reparseStoredRaw: undefined,
      scopedDb,
      sliceRetries: new Map(),
      now: () => new Date(nowMs),
      fetchDelayMs: 0,
      sleep: async () => await Promise.resolve(),
      waitForLeaseRenewal,
      signal,
    });
  const contender = async () =>
    await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId });
  return {
    advance,
    buildDecision,
    clock,
    contender,
    events,
    ledgerWrites,
    run,
    sourceId,
    state,
  };
};

test("a listing keeps its source lease through both passes", async () => {
  const fixture = leaseFixture();
  const pages: number[] = [];
  try {
    const outcome = await fixture.run(async ({ page }) => {
      pages.push(page);
      await fixture.advance(4);
      if (pages.length === 16) {
        expect(await fixture.contender()).toBeNull();
      }
      return { items: [], totalPages: 8 };
    });
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { slice: SLICE },
    });
    expect(pages).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7]);
    expect(fixture.ledgerWrites).toContain(SLICE);
    const next = await fixture.contender();
    expect(next).not.toBeNull();
    await next?.release();
  } finally {
    fixture.clock.mockRestore();
  }
});

test.each(["rejected", "uncertain", "uncertain with cleanup failure"])(
  "a %s renewal stops a listing before another request",
  async (kind) => {
    const fixture = leaseFixture();
    const pages: number[] = [];
    try {
      fixture.state.beforeRenewal = async () => {
        if (kind !== "rejected") {
          throw new AdapterFetchError({
            message: "Renewal unavailable",
            adapterKey: ADAPTER_KEY,
            cursor: SLICE,
          });
        }
        fixture.state.leaseExpiresAtMs = 0;
      };
      if (kind === "uncertain with cleanup failure") {
        fixture.state.beforeRelease = fixture.state.beforeRenewal;
      }
      const outcome = await fixture.run(async ({ page, signal }) => {
        pages.push(page);
        await fixture.advance(11);
        signal?.throwIfAborted();
        return { items: [], totalPages: 2 };
      });
      expect(outcome).toEqual({
        type: "aborted",
        cause: {
          type: "lease-lost",
          reason: kind === "rejected" ? "rejected" : "unconfirmed",
          adapterKey: ADAPTER_KEY,
          sourceId: fixture.sourceId,
          slice: SLICE,
          message:
            kind === "rejected"
              ? "Case-law source ingestion lease was lost"
              : "Case-law source ingestion lease renewal could not be confirmed",
        },
      });
      expect(pages).toEqual([0]);
      expect(fixture.buildDecision).not.toHaveBeenCalled();
      expect(fixture.ledgerWrites).toEqual([]);
    } finally {
      fixture.clock.mockRestore();
    }
  },
);

test("a coverage transaction rolls back when renewal becomes uncertain", async () => {
  const fixture = leaseFixture();
  try {
    fixture.state.beforeRenewal = async () => {
      throw new AdapterFetchError({
        message: "Renewal unavailable",
        adapterKey: ADAPTER_KEY,
        cursor: SLICE,
      });
    };
    // The injected error applies only to the heartbeat during the write.
    const failRenewal = fixture.state.beforeRenewal;
    fixture.state.beforeRenewal = async () => await Promise.resolve();
    fixture.state.beforeLedgerWrite = async () => {
      fixture.state.beforeRenewal = failRenewal;
      await fixture.advance(11);
    };
    const outcome = await fixture.run(async () => ({
      items: [],
      totalPages: 1,
    }));
    expect(outcome).toMatchObject({
      type: "aborted",
      cause: { type: "lease-lost", slice: SLICE },
    });
    expect(fixture.ledgerWrites).toEqual([]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a listing failure cannot write a ledger row after its lease expires", async () => {
  const fixture = leaseFixture();
  try {
    const outcome = await fixture.run(async () => {
      fixture.state.leaseExpiresAtMs = 0;
      throw new AdapterFetchError({
        message: "Listing unavailable",
        adapterKey: ADAPTER_KEY,
        cursor: SLICE,
      });
    });
    expect(outcome).toMatchObject({
      type: "aborted",
      cause: { type: "lease-lost", slice: SLICE },
    });
    expect(fixture.ledgerWrites).toEqual([]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("release waits for the in-flight renewal when a turn is cancelled", async () => {
  const fixture = leaseFixture();
  const stop = new AbortController();
  const finishRenewal = Promise.withResolvers<undefined>();
  const pageFinished = Promise.withResolvers<undefined>();
  try {
    fixture.state.beforeRenewal = () => finishRenewal.promise;
    const run = fixture.run(async () => {
      await fixture.advance(11);
      stop.abort();
      pageFinished.resolve(undefined);
      return { items: [], totalPages: 1 };
    }, stop.signal);
    const state = await Promise.race([
      pageFinished.promise.then(() => "page-finished"),
      run.then(() => "released"),
    ]);
    expect(state).toBe("page-finished");
    expect(fixture.events).toEqual(["renewal-started"]);
    finishRenewal.resolve(undefined);
    expect(await run).toEqual({ type: "aborted" });
    expect(fixture.events).toEqual([
      "renewal-started",
      "renewal-finished",
      "released",
    ]);
    await fixture.advance(60);
    expect(fixture.events).toEqual([
      "renewal-started",
      "renewal-finished",
      "released",
    ]);
  } finally {
    finishRenewal.resolve(undefined);
    fixture.clock.mockRestore();
  }
});
