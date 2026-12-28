import { panic } from "better-result";
import { expect, mock, spyOn, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";

import type { SourceReconciliation } from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawReconciliationWalks, caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { recordCompletenessCensus } from "@/api/lib/case-law/completeness-census-writer";
import {
  publicationCoverageLeaves,
  type PublicationCoverageRow,
  publicationMonthKey,
  publicationRange,
} from "@/api/lib/case-law/publication-ranges";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { withRenewingCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { logger } from "@/api/lib/observability/logger";
import { scriptedProxyTransaction } from "@/api/tests/helpers/test-transaction";

import {
  RECONCILIATION_INGEST_BUDGET_MS,
  RECONCILIATION_UNIT_SETTLE_MS,
  runReconciliationWorkUnit,
} from "./reconciliation-engine";
import { createReconciliationTurnHealth } from "./reconciliation-turn";

const SLICE = "2026-01-02";
const ANNUAL_RETRY = { slice: "2018", tip: "2026" } as const;
const ADAPTER_KEY = "engine-fixture";
const MINUTE_MS = 60_000;

/** The one row an insert binds, by column name; a defaulted column is null. */
const insertedRow = (query: string, params: readonly unknown[]) => {
  const match =
    /^insert into "\w+" \((?<columns>[^)]*)\) values \((?<values>[^)]*)\)(?<rest>.)/u.exec(
      query,
    );
  const { columns, values, rest } = match?.groups ?? {};
  if (columns === undefined || values === undefined || rest === ",") {
    return panic(`Expected a one-row insert: ${query}`);
  }
  const bound = values.split(", ");
  return new Map(
    columns.split(", ").map((column, index) => {
      const value = bound[index] ?? "";
      const position = /^\$(\d+)(?:::\w+)*$/u.exec(value)?.at(1);
      if (position === undefined && value !== "default") {
        return panic(`Expected a bound value for ${column}: ${value}`);
      }
      return [
        column.replaceAll('"', ""),
        position === undefined ? null : params.at(Number(position) - 1),
      ];
    }),
  );
};

const leaseFixture = (
  pilot = false,
  startedAt = new Date(`${SLICE}T00:00:00Z`),
  annualRetry?: typeof ANNUAL_RETRY,
) => {
  let nowMs = startedAt.getTime();
  const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
    Temporal.Instant.fromEpochMilliseconds(nowMs),
  );
  const sourceId = createSafeId<"caseLawSource">();
  const state = {
    leaseExpiresAtMs: 0,
    beforeRenewal: async () => await Promise.resolve(),
    beforeRelease: async () => await Promise.resolve(),
    beforeLedgerWrite: async () => await Promise.resolve(),
    beforeItemMark: async () => await Promise.resolve(),
    beforePublicationPlanning: async () => await Promise.resolve(),
    publicationRows: [] as PublicationCoverageRow[],
  };
  let leaseToken: string | undefined;
  let expectedClaimExpiresAtMs: number | undefined;
  type Row = ReturnType<typeof insertedRow>;
  let continuation: Row | undefined;
  const walkRow = (row: Row) =>
    Object.values(getTableColumns(caseLawReconciliationWalks)).map(
      ({ name }) => row.get(name) ?? null,
    );
  /** The item a proven listing owes, due until an attempt parks it. */
  let owedItem: Row | undefined;
  const cachedPages = new Map<string, unknown>();
  const ledgerWrites: string[] = [];
  const censusWrites: string[] = [];
  const withdrawalReads: string[] = [];
  const events: string[] = [];
  const slice = pilot ? publicationMonthKey("2025-12") : SLICE;
  const continuationReply = (
    query: string,
    params: unknown[],
    fence: boolean,
  ) => {
    if (query.startsWith('insert into "system_audit_runs"')) {
      expect(fence).toBe(true);
      // The walk's own writes, and the items a proven listing owes.
      expect([
        "system:case-law-reconciliation-continuation",
        "system:case-law-reconciliation-listing-write",
      ]).toContain(String(params.at(1)));
      return { rows: [] };
    }
    if (query.startsWith("SELECT set_config('transaction_timeout'")) {
      expect(params).toEqual(["60000ms"]);
      return { rows: [] };
    }
    if (query.startsWith('insert into "case_law_reconciliation_walks"')) {
      expect(fence).toBe(true);
      const row = insertedRow(query, params);
      for (const column of ["observed_at", "expires_at"]) {
        row.set(column, new Date(String(row.get(column))));
      }
      continuation = row;
      return { rows: [walkRow(row)] };
    }
    if (query.startsWith('insert into "case_law_reconciliation_walk_pages"')) {
      expect(fence).toBe(true);
      cachedPages.set(
        `${String(params.at(1))}:${String(params.at(2))}`,
        params.at(3),
      );
      return { rows: [] };
    }
    if (
      query.startsWith(
        'select "payload" from "case_law_reconciliation_walk_pages"',
      )
    ) {
      const page = cachedPages.get(
        `${String(params.at(1))}:${String(params.at(2))}`,
      );
      return { rows: page === undefined ? [] : [[page]] };
    }
    if (query.includes('UPDATE "case_law_reconciliation_walks"')) {
      expect(fence).toBe(true);
      return { rows: [{ count: 1 }] };
    }
    if (query.startsWith('delete from "case_law_reconciliation_walks"')) {
      expect(fence).toBe(true);
      const removed = continuation;
      continuation = undefined;
      cachedPages.clear();
      return {
        rows:
          removed === undefined || !query.includes("returning")
            ? []
            : [[sourceId, removed.get("slice"), removed.get("phase")]],
      };
    }
    if (query.includes('from "case_law_reconciliation_walks"')) {
      return {
        rows: continuation === undefined ? [] : [walkRow(continuation)],
      };
    }
    return undefined;
  };
  const itemReply = async (
    query: string,
    params: unknown[],
    fence: boolean,
  ) => {
    if (query.startsWith('insert into "case_law_reconciliation_items"')) {
      expect(fence).toBe(true);
      if (query.includes("do nothing")) {
        owedItem = insertedRow(query, params);
        return { rows: [[owedItem.get("id")]] };
      }
      await state.beforeItemMark();
      owedItem = undefined;
      return { rows: [[sourceId]] };
    }
    if (query.includes("AS missing")) {
      expect(fence).toBe(true);
      return {
        rows: [{ missing: !params.includes(owedItem?.get("identity_key")) }],
      };
    }
    if (
      query.startsWith(
        'select "id", "slice", "identity_key", "payload", "payload_hash", "attempts", "last_error" from "case_law_reconciliation_items"',
      )
    ) {
      const item = owedItem;
      return {
        rows:
          item === undefined
            ? []
            : [
                [
                  "id",
                  "slice",
                  "identity_key",
                  "payload",
                  "payload_hash",
                  "attempts",
                  "last_error",
                ].map((column) => item.get(column) ?? null),
              ],
      };
    }
    return undefined;
  };
  const scopedDb: ScopedDb = async (work) => {
    let fence = false;
    const stagedWrites: string[] = [];
    const stagedCensus: string[] = [];
    const transport = drizzle(async (query, params) => {
      const handled = continuationReply(query, params, fence);
      if (handled !== undefined) {
        return handled;
      }
      if (
        query.includes('from "case_law_reconciliation_items"') &&
        query.includes("jsonb_array_elements_text")
      ) {
        expect(fence).toBe(true);
        withdrawalReads.push(query);
        return { rows: [] };
      }
      // The attempt stamp names the lease token like a release does.
      if (
        query.startsWith('update "case_law_sources"') &&
        query.includes('"reconciliation_attempts" = ')
      ) {
        expect(fence).toBe(true);
        expect(params).toContain(leaseToken);
        return { rows: [] };
      }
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
          expect(expiresAt).toBe(
            expectedClaimExpiresAtMs ?? nowMs + 60 * MINUTE_MS,
          );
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
        const sourceRow = Object.keys(getTableColumns(caseLawSources)).map(
          (key) => {
            switch (key) {
              case "id":
                return sourceId;
              case "ingestionLeaseExpiresAt":
                return new Date(state.leaseExpiresAtMs);
              default:
                return null;
            }
          },
        );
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
      if (query.includes("WITH normalized_census AS MATERIALIZED")) {
        expect(fence).toBe(false);
        events.push("census-identity-read");
        await advance(10);
        return { rows: [] };
      }
      if (query.startsWith('insert into "case_law_completeness_census"')) {
        expect(fence).toBe(true);
        events.push("census-written");
        stagedCensus.push("census");
        return { rows: [] };
      }
      if (query.startsWith('update "case_law_coverage_slices"')) {
        expect(fence).toBe(true);
        expect(params).toContain(sourceId);
        events.push("requests-charged");
        return { rows: [[SLICE]] };
      }
      if (pilot && query.startsWith('update "case_law_reconciliation_items"')) {
        expect(fence).toBe(true);
        return { rows: [] };
      }
      if (
        pilot &&
        query.includes("WITH changed AS") &&
        query.includes('UPDATE "case_law_reconciliation_items"')
      ) {
        expect(fence).toBe(true);
        return { rows: [{ count: 0 }] };
      }
      const itemRows = await itemReply(query, params, fence);
      if (itemRows !== undefined) {
        return itemRows;
      }
      if (
        query.startsWith('insert into "case_law_coverage_slices"') &&
        query.includes("do nothing")
      ) {
        // An unread slice named before its walk: no result of a listing.
        expect(fence).toBe(true);
        expect(params).toContain("listing unfinished");
        return { rows: [] };
      }
      if (query.startsWith('insert into "case_law_coverage_slices"')) {
        expect(fence).toBe(true);
        await state.beforeLedgerWrite();
        stagedWrites.push(
          ...params.filter((param) => typeof param === "string"),
        );
        return { rows: [] };
      }
      if (
        pilot &&
        query.startsWith(
          'select "slice", "reported", "collected", "checked_at"',
        )
      ) {
        await state.beforePublicationPlanning();
        return {
          rows: state.publicationRows.map(
            ({
              slice: key,
              reported,
              collected,
              checkedAt,
              walkError,
              proofObservedAt,
            }) => [
              key,
              reported,
              collected,
              checkedAt,
              walkError ?? null,
              proofObservedAt ?? null,
            ],
          ),
        };
      }
      if (
        pilot &&
        query.startsWith('select "slice", "checked_at", "reported"')
      ) {
        expect(fence).toBe(true);
        return {
          rows: state.publicationRows
            .filter((row) => params.includes(row.slice))
            .map(({ slice: key, checkedAt, reported }) => [
              key,
              checkedAt,
              reported,
            ]),
        };
      }
      if (
        annualRetry !== undefined &&
        query.startsWith(
          'select "slice", "checked_at" from "case_law_coverage_slices"',
        )
      ) {
        return {
          rows: query.includes('"walk_error" is not null')
            ? [[annualRetry.slice, new Date(nowMs - 2 * 24 * 60 * MINUTE_MS)]]
            : [[annualRetry.tip, new Date(nowMs)]],
        };
      }
      expect(query).toStartWith("select ");
      return { rows: [] };
    });
    const result = await work(scriptedProxyTransaction(transport));
    ledgerWrites.push(...stagedWrites);
    censusWrites.push(...stagedCensus);
    return result;
  };

  const timers = new Set<{ at: number; wake: () => void }>();
  const waitForLeaseTimer = async (
    ms: number,
    signal: AbortSignal,
  ): Promise<void> => {
    const tick = Promise.withResolvers<undefined>();
    const timer = {
      at: nowMs + ms,
      wake: () => {
        signal.removeEventListener("abort", timer.wake);
        timers.delete(timer);
        tick.resolve(undefined);
      },
    };
    timers.add(timer);
    signal.addEventListener("abort", timer.wake, { once: true });
    await tick.promise;
  };
  const advance = async (minutes: number) => {
    nowMs += minutes * MINUTE_MS;
    for (const timer of timers) {
      if (nowMs >= timer.at) {
        timer.wake();
      }
    }
    // Flush the mock transport and its promise continuations before the
    // next publisher request. Only the fixture clock advances elapsed time.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  };
  const buildDecision = mock(
    async () => ({ type: "detail-unavailable" }) as const,
  );
  const sliceRetries = new Map<string, number>();
  const run = async (
    listSlicePage: SourceReconciliation["listSlicePage"],
    signal?: AbortSignal,
    waitForTurnTimer?: typeof waitForLeaseTimer,
  ) => {
    expectedClaimExpiresAtMs =
      nowMs + RECONCILIATION_INGEST_BUDGET_MS + RECONCILIATION_UNIT_SETTLE_MS;
    return await runReconciliationWorkUnit({
      publisherGate: getPublisherRequestGate(),
      adapterKey: pilot ? "cz-us" : ADAPTER_KEY,
      sourceId,
      reconciliation: {
        heldRequiresDetail: false,
        revisionOf: (payload) => payload,
        firstSlice: annualRetry?.slice ?? slice,
        sliceOf: () => annualRetry?.tip ?? slice,
        nextSlice: (key) =>
          annualRetry?.slice === key ? annualRetry.tip : null,
        previousSlice: (key) =>
          annualRetry?.tip === key ? annualRetry.slice : null,
        tipWindowDays: 1,
        listSlicePage,
        buildDecision,
      },
      reparseStoredRaw: undefined,
      scopedDb,
      sliceRetries,
      now: () => new Date(nowMs),
      fetchDelayMs: 0,
      sleep: async () => await Promise.resolve(),
      waitForLeaseTimer,
      waitForTurnTimer,
      signal,
    });
  };
  return {
    advance,
    buildDecision,
    clock,
    censusWrites,
    events,
    ledgerWrites,
    run,
    scopedDb,
    sourceId,
    state,
    waitForLeaseTimer,
    withdrawalReads,
  };
};

test.each([
  "stand-in",
  "partial",
  "failed",
  "cannot-fit",
  "verified-empty",
] as const)("owner withdrawals require identity proof (%s)", async (kind) => {
  const fixture = leaseFixture(true);
  try {
    const run = fixture.run(async () => {
      if (kind === "failed") {
        throw new AdapterFetchError({
          message: "Owner listing unavailable",
          adapterKey: "cz-us",
          cursor: "0000pub:2025-12",
        });
      }
      if (kind === "cannot-fit") {
        return { items: [], totalPages: 80, publisherCount: 4000 };
      }
      if (kind === "stand-in") {
        return { items: [], totalPages: 0 };
      }
      return {
        items: [],
        totalPages: 1,
        publisherCount: kind === "partial" ? 1 : 0,
      };
    });
    if (kind === "failed") {
      expect(await rejectionOf(run)).toBeInstanceOf(AdapterFetchError);
    } else {
      await run;
    }
    expect(fixture.withdrawalReads).toHaveLength(
      kind === "verified-empty" ? 1 : 0,
    );
  } finally {
    fixture.clock.mockRestore();
  }
});

test("the listing watchdog cancels an unbounded annual retry and logs its source", async () => {
  const fixture = leaseFixture(false, undefined, ANNUAL_RETRY);
  const info = spyOn(logger, "info");
  const warn = spyOn(logger, "warn");
  const entered = Promise.withResolvers<undefined>();
  const page = Promise.withResolvers<{ items: []; totalPages: 1 }>();
  const release = Promise.withResolvers<undefined>();
  fixture.state.beforeRelease = async () => await release.promise;
  const listSlicePage = mock(async ({ slice }: { slice: string }) => {
    expect(slice).toBe(ANNUAL_RETRY.slice);
    entered.resolve(undefined);
    return await page.promise;
  });
  try {
    const turn = fixture.run(
      listSlicePage,
      undefined,
      fixture.waitForLeaseTimer,
    );
    await entered.promise;
    await fixture.advance(1);
    await fixture.advance(6);
    expect(info.mock.calls.map(([event]) => event)).not.toContain(
      "case_law.reconciliation.turn_finished",
    );
    await fixture.advance(1);
    expect(await turn).toMatchObject({
      type: "aborted",
      cause: {
        type: "phase-wedge",
        phase: "listing",
        slice: ANNUAL_RETRY.slice,
      },
    });
    expect(warn).toHaveBeenCalledWith(
      "case_law.reconciliation.turn_wedged",
      expect.objectContaining({ adapterKey: ADAPTER_KEY, phase: "listing" }),
    );
    const source = expect.objectContaining({ adapterKey: ADAPTER_KEY });
    expect(info).toHaveBeenCalledWith(
      "case_law.reconciliation.turn_started",
      source,
    );
    expect(info).toHaveBeenCalledWith(
      "case_law.reconciliation.turn_progress",
      source,
    );
    expect(info).toHaveBeenCalledWith(
      "case_law.reconciliation.turn_finished",
      expect.objectContaining({
        adapterKey: ADAPTER_KEY,
        outcome: "aborted",
        pages: 0,
        walkReason: "retry",
        stopKind: "phase-wedge",
        durationMs: 8 * MINUTE_MS,
      }),
    );
    const peer = leaseFixture();
    try {
      expect(
        await peer.run(async () => ({ items: [], totalPages: 1 })),
      ).toMatchObject({ type: "worked" });
    } finally {
      peer.clock.mockRestore();
    }
    page.resolve({ items: [], totalPages: 1 });
    release.resolve(undefined);
    await fixture.advance(0);
    expect(listSlicePage).toHaveBeenCalledTimes(1);
    expect(fixture.ledgerWrites).toEqual([]);
    expect(fixture.events).toContain("released");
  } finally {
    info.mockRestore();
    warn.mockRestore();
    fixture.clock.mockRestore();
  }
});

test("the worker is unhealthy when more than one abandoned turn still has work", async () => {
  const health = createReconciliationTurnHealth();
  const finished = Promise.withResolvers<undefined>();
  const first = Promise.withResolvers<undefined>();
  const second = Promise.withResolvers<undefined>();
  try {
    health.record(finished.promise);
    finished.resolve(undefined);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    health.record(first.promise);
    expect(health.healthy()).toBe(true);
    health.record(second.promise);
    expect(health.healthy()).toBe(false);
  } finally {
    finished.resolve(undefined);
    first.resolve(undefined);
    second.resolve(undefined);
  }
});

test("completed pages keep a slow listing within its progress window", async () => {
  const fixture = leaseFixture();
  const listSlicePage = mock(async () => {
    await fixture.advance(4);
    return { items: [], totalPages: 2, publisherCount: 0 };
  });
  try {
    expect(
      await fixture.run(listSlicePage, undefined, fixture.waitForLeaseTimer),
    ).toMatchObject({ type: "worked", summary: { slice: SLICE } });
    expect(listSlicePage).toHaveBeenCalledTimes(4);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a slow build and a held schema lane keep their separate work budgets", async () => {
  const fixture = leaseFixture();
  const warn = spyOn(logger, "warn");
  try {
    fixture.buildDecision.mockImplementation(async () => {
      await fixture.advance(4.75);
      fixture.state.beforeRenewal = async () => await fixture.advance(0.75);
      fixture.state.beforeItemMark = async () => await fixture.advance(0.75);
      return { type: "detail-unavailable" } as const;
    });
    const run = async () =>
      await fixture.run(
        async () => ({
          totalPages: 1,
          publisherCount: 1,
          items: [
            {
              identity: { type: "document", sourceDocumentId: "annual-record" },
              payload: { document: "annual-record" },
            },
          ],
        }),
        undefined,
        fixture.waitForLeaseTimer,
      );
    // The walk owes the item; the next turn builds it.
    expect(await run()).toMatchObject({
      type: "worked",
      summary: { slice: SLICE, scheduled: 1 },
    });
    expect(fixture.buildDecision).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", parked: 1 },
    });
    expect(fixture.buildDecision).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(([event]) => event)).not.toContain(
      "case_law.reconciliation.turn_wedged",
    );
  } finally {
    warn.mockRestore();
    fixture.clock.mockRestore();
  }
});

test("a listing keeps its source lease through both passes", async () => {
  const fixture = leaseFixture();
  const pages: number[] = [];
  const secondListing = mock(async () => ({ items: [], totalPages: 1 }));
  try {
    const outcome = await fixture.run(async ({ page }) => {
      pages.push(page);
      await fixture.advance(4);
      if (pages.length === 6) {
        expect(await fixture.run(secondListing)).toEqual({ type: "leased" });
        expect(secondListing).not.toHaveBeenCalled();
      }
      return { items: [], totalPages: 3 };
    });
    expect(outcome).toMatchObject({
      type: "worked",
      summary: { slice: SLICE },
    });
    expect(pages).toEqual([0, 1, 2, 0, 1, 2]);
    expect(fixture.ledgerWrites).toContain(SLICE);
    expect(await fixture.run(secondListing)).toMatchObject({ type: "worked" });
    expect(secondListing).toHaveBeenCalledTimes(1);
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

test("losing the lease between census and coverage commits neither and the slice retries", async () => {
  const fixture = leaseFixture(true, new Date("2026-01-02T00:00:00Z"));
  const askedSlices: string[] = [];
  const list = mock<SourceReconciliation["listSlicePage"]>(
    async ({ slice }) => {
      askedSlices.push(slice);
      return {
        items: [],
        publisherCount: 0,
        totalPages: 1,
      };
    },
  );
  try {
    fixture.state.beforeLedgerWrite = async () => {
      expect(fixture.events).toContain("census-written");
      fixture.state.beforeRenewal = async () => {
        fixture.state.leaseExpiresAtMs = 0;
      };
      await fixture.advance(11);
    };
    expect(await fixture.run(list)).toMatchObject({
      type: "aborted",
      cause: { type: "lease-lost", reason: "rejected" },
    });
    expect(fixture.censusWrites).toEqual([]);
    expect(fixture.ledgerWrites).toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
    fixture.state.beforeLedgerWrite = async () => await Promise.resolve();
    fixture.state.beforeRenewal = async () => await Promise.resolve();
    // Let the process-local lease-loss hold expire without crossing a month boundary.
    await fixture.advance(60);
    expect(await fixture.run(list)).toMatchObject({ type: "worked" });
    expect(list).toHaveBeenCalledTimes(2);
    expect(fixture.censusWrites).toEqual(["census"]);
    const closedMonth = publicationMonthKey("2025-12");
    expect(askedSlices).toEqual([closedMonth, closedMonth]);
    expect(fixture.ledgerWrites).toContain(closedMonth);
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

test("the worker boundary reports an owned listing failure to the loop", async () => {
  const fixture = leaseFixture();
  const failure = new AdapterFetchError({
    message: "Listing unavailable",
    adapterKey: ADAPTER_KEY,
    cursor: SLICE,
  });
  try {
    expect(
      await rejectionOf(
        fixture.run(async () => {
          throw failure;
        }),
      ),
    ).toBe(failure);
    expect(fixture.ledgerWrites).toContain(
      "AdapterFetchError: Listing unavailable",
    );
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a changing publisher count fails the listing and releases the source", async () => {
  const fixture = leaseFixture();
  let publisherCount = 0;
  try {
    const error = await rejectionOf(
      fixture.run(async () => ({
        items: [
          {
            identity: { type: "document", sourceDocumentId: "entry" },
            payload: null,
          },
        ],
        publisherCount: ++publisherCount,
        totalPages: 1,
      })),
    );
    expect(AdapterFetchError.is(error)).toBe(true);
    expect(publisherCount).toBe(2);
    expect(fixture.events.at(-1)).toBe("released");
    expect(fixture.buildDecision).not.toHaveBeenCalled();
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a publisher count above capacity splits the range and releases", async () => {
  const fixture = leaseFixture(true);
  const pages: number[] = [];
  const slice = publicationMonthKey("2025-12");
  try {
    const result = await fixture.run(async ({ page }) => {
      pages.push(page);
      return { items: [], publisherCount: 533, totalPages: 7 };
    });
    expect(result).toEqual({
      type: "aborted",
      cause: {
        type: "cannot-fit",
        adapterKey: "cz-us",
        slice,
        split: true,
      },
    });
    expect(pages).toEqual([0]);
    expect(fixture.ledgerWrites).toContain(`${slice}:split`);
    expect(fixture.ledgerWrites).not.toContain(slice);
    expect(fixture.events.at(-1)).toBe("released");
    fixture.state.publicationRows = [
      {
        slice: `${slice}:split`,
        reported: null,
        collected: null,
        checkedAt: new Date(`${SLICE}T00:00:00Z`),
      },
    ];
    const resumed = await fixture.run(async () => ({
      items: [],
      totalPages: 0,
    }));
    expect(resumed).toMatchObject({
      type: "worked",
      summary: { slice: `${slice}-last` },
    });
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a timed-out publication month stays whole and retries", async () => {
  const fixture = leaseFixture(true);
  const slice = publicationMonthKey("2025-12");
  try {
    const error = await rejectionOf(
      fixture.run(async () => {
        await fixture.advance(15);
        return { items: [], publisherCount: 0, totalPages: 0 };
      }),
    );
    expect(AdapterFetchError.is(error)).toBe(true);
    expect(fixture.ledgerWrites).toContain(slice);
    expect(fixture.ledgerWrites).not.toContain(`${slice}:split`);
    expect(fixture.events.at(-1)).toBe("released");
    fixture.state.publicationRows = [
      {
        slice,
        reported: null,
        collected: null,
        checkedAt: new Date(`${SLICE}T00:15:00Z`),
        walkError: "listing timeout",
      },
    ];
    await fixture.advance(25 * 60);
    const retried = await fixture.run(async () => ({
      items: [],
      totalPages: 0,
    }));
    expect(retried).toMatchObject({ type: "worked", summary: { slice } });
  } finally {
    fixture.clock.mockRestore();
  }
});

test("the next eligible wide listing replaces the proof marker after two timeouts", async () => {
  const fixture = leaseFixture(true);
  const slice = publicationMonthKey("2025-12");
  const priorFailure = new Date("2026-01-01T00:15:00Z");
  const marker = {
    slice: `${slice}:recheck`,
    reported: 1,
    collected: 1,
    checkedAt: priorFailure,
    proofObservedAt: priorFailure,
  };
  try {
    fixture.state.publicationRows = [
      {
        ...marker,
        slice,
        reported: null,
        collected: null,
        walkError: "timeout",
      },
      marker,
    ];
    await fixture.advance(25 * 60);
    const result = await fixture.run(async () => {
      await fixture.advance(15);
      return { items: [], publisherCount: 400, totalPages: 5 };
    });
    expect(result).toMatchObject({
      type: "aborted",
      cause: { type: "needs-wider-budget", slice },
    });
    expect(fixture.ledgerWrites).toContain(`${slice}:recheck`);
    expect(fixture.ledgerWrites).not.toContain(`${slice}:split`);
    const failedAt = new Date(Temporal.Now.instant().epochMilliseconds);
    const paused = {
      ...marker,
      reported: 2,
      collected: 2,
      proofObservedAt: failedAt,
    };
    const other = publicationMonthKey("2025-11");
    fixture.state.publicationRows = [
      {
        ...paused,
        slice,
        reported: null,
        collected: null,
        walkError: "needs-wider-budget",
      },
      paused,
      {
        ...paused,
        slice: `${other}:recheck`,
        proofObservedAt: new Date(failedAt.getTime() + 1),
      },
    ];
    await fixture.advance(61);
    const proofAt = new Date(Temporal.Now.instant().epochMilliseconds);
    const next = await fixture.run(async (options) => {
      expect(options.slice).toBe(slice);
      await fixture.advance(16);
      return { items: [], totalPages: 0 };
    });
    expect(next).toMatchObject({ type: "worked", summary: { slice } });
    expect(fixture.ledgerWrites).toContain(proofAt.toISOString());
    const proved = { slice, reported: 0, collected: 0, checkedAt: proofAt };
    expect(
      publicationCoverageLeaves(
        [slice],
        new Map([
          [slice, proved],
          [paused.slice, paused],
        ]),
      ),
    ).toEqual([
      expect.objectContaining({
        row: expect.objectContaining(proved),
        recheck: undefined,
        needsWiderBudget: false,
      }),
    ]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a failed wide listing keeps the range out of the ordinary arms", async () => {
  const fixture = leaseFixture(true);
  const slice = publicationMonthKey("2025-12");
  const checkedAt = new Date("2026-01-01T00:15:00Z");
  const marker = {
    slice: `${slice}:recheck`,
    reported: 2,
    collected: 2,
    checkedAt,
    proofObservedAt: checkedAt,
  };
  const row = { ...marker, slice, reported: null, collected: null };
  try {
    fixture.state.publicationRows = [
      { ...row, walkError: "needs-wider-budget" },
      marker,
    ];
    expect(
      await fixture.run(async (options) => {
        expect(options.slice).toBe(slice);
        throw new AdapterFetchError({
          message: "listing unavailable",
          adapterKey: ADAPTER_KEY,
          cursor: slice,
        });
      }),
    ).toMatchObject({
      type: "aborted",
      cause: { type: "wide-listing-failed", slice },
    });
    expect(fixture.ledgerWrites).toContain("wide-listing-failed");
    expect(fixture.ledgerWrites).toContain(marker.slice);
    expect(fixture.ledgerWrites).not.toContain(`${slice}:split`);

    const failedAt = new Date(Temporal.Now.instant().epochMilliseconds);
    fixture.state.publicationRows = [
      { ...row, walkError: "wide-listing-failed" },
      { ...marker, proofObservedAt: failedAt },
    ];
    await fixture.advance(61);
    expect(
      await fixture.run(async (options) => {
        expect(options.slice).not.toBe(slice);
        return { items: [], totalPages: 0 };
      }),
    ).toMatchObject({ type: "worked" });
  } finally {
    fixture.clock.mockRestore();
  }
});

test("the publication tip precedes a wide retry and the historical sweep", async () => {
  const fixture = leaseFixture(true);
  const tip = publicationMonthKey("2025-12");
  const paused = publicationMonthKey("2025-11");
  const checkedAt = new Date(`${SLICE}T00:00:00Z`);
  const list = mock(async () => ({ items: [], totalPages: 0 }));
  try {
    fixture.state.publicationRows = [
      {
        slice: paused,
        reported: null,
        collected: null,
        checkedAt,
        walkError: "needs-wider-budget",
      },
      {
        slice: `${paused}:recheck`,
        reported: 2,
        collected: 2,
        checkedAt,
        proofObservedAt: checkedAt,
      },
    ];
    expect(await fixture.run(list)).toMatchObject({
      type: "worked",
      summary: { slice: tip, reason: "tip" },
    });
    expect(list).toHaveBeenCalledTimes(1);
    fixture.state.publicationRows.push({
      slice: tip,
      reported: 0,
      collected: 0,
      checkedAt,
    });
    expect(await fixture.run(list)).toMatchObject({
      type: "worked",
      summary: { slice: paused, reason: "retry" },
    });
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("an oversized publication day gets a bounded full proof turn", async () => {
  const fixture = leaseFixture(true);
  const month = publicationMonthKey("2025-12");
  const day = `${month}-31`;
  const pages: number[] = [];
  const row = (slice: string, count: number | null) => ({
    slice,
    reported: count,
    collected: count,
    checkedAt: new Date(`${SLICE}T00:00:00Z`),
  });
  try {
    fixture.state.publicationRows = [
      row(`${month}:split`, null),
      row(`${month}-last:split`, null),
      row(`${month}-first`, 0),
      row(`${day}:cannot-fit`, null),
      ...publicationRange(`${month}-last`)
        .children.filter((slice) => slice !== day)
        .map((slice) => row(slice, 0)),
    ];
    const result = await fixture.run(async ({ slice, page }) => {
      expect(slice).toBe(day);
      pages.push(page);
      return { items: [], publisherCount: 533, totalPages: 7 };
    });
    expect(result).toMatchObject({ type: "worked", summary: { slice: day } });
    expect(pages).toEqual([0, 1, 2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 5, 6]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a publication turn with no listing time left asks the publisher nothing", async () => {
  const fixture = leaseFixture(true);
  const list = mock(async () => ({ items: [], totalPages: 0 }));
  try {
    fixture.state.beforePublicationPlanning = async () =>
      await fixture.advance(15);
    expect(await fixture.run(list)).toMatchObject({
      type: "aborted",
      cause: { type: "cannot-fit", split: false },
    });
    expect(list).not.toHaveBeenCalled();
    expect(fixture.ledgerWrites).toEqual([]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a publication month ingests an older decision published on its last day", async () => {
  const fixture = leaseFixture(true);
  const cases = [
    { id: "late", decidedOn: "2020-06-22", publishedOn: "2025-12-31" },
    { id: "outside", decidedOn: "2025-12-01", publishedOn: "2026-01-01" },
  ];
  try {
    const run = async () =>
      await fixture.run(async ({ slice }) => {
        const { from, to } = publicationRange(slice);
        const items = cases
          .filter(({ publishedOn }) => publishedOn >= from && publishedOn <= to)
          .map((payload) => ({
            identity: {
              type: "document" as const,
              sourceDocumentId: payload.id,
            },
            payload,
          }));
        return { items, publisherCount: items.length, totalPages: 1 };
      });
    expect(await run()).toMatchObject({
      type: "worked",
      summary: { listed: 1, scheduled: 1 },
    });
    // The walk owes the decision; the next turn builds it.
    expect(await run()).toMatchObject({
      type: "worked",
      summary: { unit: "parked-retries", parked: 1 },
    });
    expect(fixture.buildDecision).toHaveBeenCalledTimes(1);
    expect(fixture.buildDecision).toHaveBeenCalledWith(
      cases[0],
      expect.any(AbortSignal),
    );
  } finally {
    fixture.clock.mockRestore();
  }
});

test("caller cancellation stays aborted when a pending renewal times out", async () => {
  const fixture = leaseFixture();
  const stop = new AbortController();
  const finishRenewal = Promise.withResolvers<undefined>();
  const cancelled = Promise.withResolvers<undefined>();
  try {
    fixture.state.beforeRenewal = async () => await finishRenewal.promise;
    const run = fixture.run(async () => {
      await fixture.advance(10);
      stop.abort();
      cancelled.resolve(undefined);
      return { items: [], totalPages: 2 };
    }, stop.signal);
    await cancelled.promise;
    await fixture.advance(1);
    expect(await run).toEqual({ type: "aborted" });
    expect(fixture.ledgerWrites).toEqual([]);
    expect(fixture.events).toEqual(["renewal-started", "released"]);
  } finally {
    finishRenewal.resolve(undefined);
    fixture.clock.mockRestore();
  }
});

test("release waits for the in-flight renewal when a turn is cancelled", async () => {
  const fixture = leaseFixture();
  const stop = new AbortController();
  const finishRenewal = Promise.withResolvers<undefined>();
  const pageFinished = Promise.withResolvers<undefined>();
  try {
    fixture.state.beforeRenewal = async () => await finishRenewal.promise;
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

test.each([
  { startedAt: 10, allowance: 1 },
  { startedAt: 20, allowance: 1 },
])(
  "an unsettled renewal at $startedAt minutes stops before the next listing page",
  async ({ startedAt, allowance }) => {
    const fixture = leaseFixture();
    const pageFinished = Promise.withResolvers<undefined>();
    const renewal = Promise.withResolvers<undefined>();
    const pages: number[] = [];
    try {
      fixture.state.beforeRenewal = async () => await renewal.promise;
      const turn = fixture.run(async ({ page }) => {
        pages.push(page);
        await fixture.advance(startedAt);
        pageFinished.resolve(undefined);
        return { items: [], totalPages: 2 };
      });
      await pageFinished.promise;
      await fixture.advance(allowance);
      expect(await turn).toMatchObject({
        type: "aborted",
        cause: { type: "lease-lost", reason: "unconfirmed" },
      });
      expect(pages).toEqual([0]);
      expect(fixture.ledgerWrites).toEqual([]);
      expect(fixture.events).toEqual(["renewal-started", "released"]);
    } finally {
      renewal.resolve(undefined);
      fixture.clock.mockRestore();
    }
  },
);

test("an in-flight listing receives the lease-loss cancellation", async () => {
  const fixture = leaseFixture();
  const request = Promise.withResolvers<AbortSignal>();
  let requests = 0;
  try {
    fixture.state.beforeRenewal = async () => {
      fixture.state.leaseExpiresAtMs = 0;
    };
    const turn = fixture.run(async ({ signal }) => {
      requests += 1;
      if (signal === undefined) {
        throw new AdapterFetchError({
          message: "Listing signal missing",
          adapterKey: ADAPTER_KEY,
          cursor: SLICE,
        });
      }
      const aborted = Promise.withResolvers<undefined>();
      signal.addEventListener("abort", () => aborted.resolve(undefined), {
        once: true,
      });
      request.resolve(signal);
      await aborted.promise;
      signal.throwIfAborted();
      return { items: [], totalPages: 2 };
    });
    const signal = await request.promise;
    expect(signal.aborted).toBe(false);
    await fixture.advance(10);
    expect(await turn).toMatchObject({
      type: "aborted",
      cause: { reason: "rejected" },
    });
    expect(signal.aborted).toBe(true);
    expect(requests).toBe(1);
    expect(fixture.ledgerWrites).toEqual([]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a slice waits before each retry after losing ownership", async () => {
  const fixture = leaseFixture();
  const list = mock(async () => {
    await fixture.advance(10);
    return { items: [], totalPages: 1 };
  });
  try {
    fixture.state.beforeRenewal = async () => {
      fixture.state.leaseExpiresAtMs = 0;
    };
    expect(await fixture.run(list)).toMatchObject({
      type: "aborted",
      cause: { type: "lease-lost" },
    });
    expect(await fixture.run(list)).toEqual({ type: "idle" });
    expect(list).toHaveBeenCalledTimes(1);
    await fixture.advance(60);
    expect(await fixture.run(list)).toMatchObject({
      type: "aborted",
      cause: { type: "lease-lost" },
    });
    expect(await fixture.run(list)).toEqual({ type: "idle" });
    expect(list).toHaveBeenCalledTimes(2);
    expect(fixture.ledgerWrites).toEqual([]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("the completeness census lets the heartbeat renew during identity reads", async () => {
  const fixture = leaseFixture();
  try {
    const outcome = await withRenewingCaseLawSourceIngestionLease(
      {
        scopedDb: fixture.scopedDb,
        sourceId: fixture.sourceId,
        waitForTimer: fixture.waitForLeaseTimer,
        signal: undefined,
      },
      async ({ lease }) => {
        await recordCompletenessCensus(
          fixture.scopedDb,
          {
            sourceId: fixture.sourceId,
            leaseToken: lease.leaseToken,
            adapterKey: "cz-us",
            slice: SLICE,
            scope: { first: SLICE, last: SLICE, expectedSlices: 1 },
            identities: [{ type: "document", sourceDocumentId: "entry" }],
            publisherCount: 1,
            observedAt: new Date(`${SLICE}T00:00:00Z`),
          },
          lease.fencedDb,
        );
      },
    );
    expect(outcome).toEqual({ type: "finished", value: undefined });
    expect(fixture.events).toEqual([
      "census-identity-read",
      "renewal-started",
      "renewal-finished",
      "census-written",
      "released",
    ]);
  } finally {
    fixture.clock.mockRestore();
  }
});

test("a renewal settling during cleanup preserves completed work", async () => {
  const fixture = leaseFixture();
  const renewal = Promise.withResolvers<undefined>();
  const workFinished = Promise.withResolvers<undefined>();
  try {
    fixture.state.beforeRenewal = async () => await renewal.promise;
    const turn = withRenewingCaseLawSourceIngestionLease(
      {
        scopedDb: fixture.scopedDb,
        sourceId: fixture.sourceId,
        waitForTimer: fixture.waitForLeaseTimer,
        signal: undefined,
      },
      async () => {
        await fixture.advance(10);
        workFinished.resolve(undefined);
        return "applied";
      },
    );
    await workFinished.promise;
    await fixture.advance(0);
    expect(fixture.events).toEqual(["renewal-started"]);
    fixture.state.leaseExpiresAtMs = 0;
    renewal.resolve(undefined);
    expect(await turn).toEqual({ type: "finished", value: "applied" });
    expect(fixture.events).toEqual([
      "renewal-started",
      "renewal-finished",
      "released",
    ]);
  } finally {
    renewal.resolve(undefined);
    fixture.clock.mockRestore();
  }
});

test.each(["held", "expired"])(
  "after cancellation a fenced write is refused even when the %s lease still has a token",
  async (ownership) => {
    const fixture = leaseFixture();
    const stop = new AbortController();
    const write = mock(async () => "written");
    try {
      const outcome = await withRenewingCaseLawSourceIngestionLease(
        {
          scopedDb: fixture.scopedDb,
          sourceId: fixture.sourceId,
          waitForTimer: fixture.waitForLeaseTimer,
          signal: stop.signal,
        },
        async ({ lease }) => {
          stop.abort();
          if (ownership === "expired") {
            fixture.state.leaseExpiresAtMs = 0;
          }
          expect(await rejectionOf(lease.fencedDb(write))).toMatchObject({
            name: "AbortError",
          });
        },
      );
      expect(outcome).toEqual({ type: "finished", value: undefined });
      expect(write).not.toHaveBeenCalled();
      expect(fixture.events).toEqual(["released"]);
    } finally {
      fixture.clock.mockRestore();
    }
  },
);
