import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as v from "valibot";

import { publicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DAY_IN_MS } from "@stll/time";

import { COVERAGE_CURRENT_WITHIN_MS } from "@/api/handlers/case-law/decisions/coverage-health";
import {
  caseLawCorpusStatusAt,
  loadCaseLawCorpusSnapshot,
  readCaseLawCorpusStatusQuerySchema,
} from "@/api/handlers/case-law/decisions/status";
import type { SourceFailureRuns } from "@/api/handlers/case-law/ingestion/adapter-park";
import { decodeRouteInput } from "@/api/http/route-input";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { BoundedReadResult } from "@/api/lib/db/read-bounded";
import { tPublicLawCountry } from "@/api/lib/legal-search/public-law-country";
import type { LegalBrowseFacets } from "@/api/lib/legal-search/types";

/**
 * The number beside the search box is the corpus index's own count for the
 * scoped jurisdiction, so it says what a search can find and agrees with the
 * facets the same page renders. Nothing here counts rows.
 */

const COUNTRY =
  publicCaseLawCountry("CZE") ?? panic("CZE is a public case-law country");
const UPDATED_AT = "2026-09-11T08:00:00+00:00";
const NOW = new Date("2026-09-12T08:00:00Z");

const facetsOf = (
  country: LegalBrowseFacets["country"],
): LegalBrowseFacets => ({ country, court: [], year: [] });

type SourceRow = {
  id: SafeId<"caseLawSource">;
  adapterKey: string;
  enabled: boolean;
  lastSyncAt: Date | null;
  importSnapshotDate: string | null;
  publishedDecisions: number;
  failureRun: SourceFailureRuns | null;
  lastAttemptAt: Date | null;
};

const sourceOf = (
  adapterKey: string,
  syncedDaysAgo: number,
  {
    decisions = 100,
    enabled = true,
    failureRun = null,
  }: {
    decisions?: number;
    enabled?: boolean;
    failureRun?: SourceRow["failureRun"];
  } = {},
): SourceRow => ({
  id: createSafeId<"caseLawSource">(),
  adapterKey,
  enabled,
  lastSyncAt: new Date(NOW.getTime() - syncedDaysAgo * DAY_IN_MS),
  importSnapshotDate: null,
  publishedDecisions: decisions,
  failureRun,
  // Asked today, so its sync age alone decides its state.
  lastAttemptAt: NOW,
});

const CURRENT_CZ_SOURCE = sourceOf(ADAPTER_KEYS.CZ_NS, 0);

const complete = (rows: SourceRow[]): BoundedReadResult<SourceRow> => ({
  type: "complete",
  rows,
});

const loadWith = async ({
  excludedSourceIds = [],
  readFacets = async () => Result.ok(facetsOf([{ value: "CZE", count: 12 }])),
  readSources = async () => complete([CURRENT_CZ_SOURCE]),
}: {
  excludedSourceIds?: SourceRow["id"][];
  readFacets?: (
    country: string,
  ) => Promise<Result<LegalBrowseFacets, { message: string }>>;
  readSources?: () => Promise<BoundedReadResult<SourceRow>>;
}) => {
  const scopes: string[] = [];
  const snapshot = await loadCaseLawCorpusSnapshot({
    country: COUNTRY,
    excludedSourceIds,
    readFacets: async ({ country }) => {
      scopes.push(country);
      return await readFacets(country);
    },
    readUpdatedAt: async () => UPDATED_AT,
    readSources,
  });
  const result = snapshot.map((value) =>
    caseLawCorpusStatusAt(value, NOW, { sourceHealth: "schedule" }),
  );
  return { result, scopes, snapshot };
};

const healthOf = async (sources: SourceRow[]) => {
  const { result } = await loadWith({
    readSources: async () => complete(sources),
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value.health;
};

test("counts the bucket of the jurisdiction it was scoped to", async () => {
  const { result, scopes } = await loadWith({
    readFacets: async () =>
      Result.ok(
        facetsOf([
          { value: "SVK", count: 7 },
          { value: "CZE", count: 1_034_211 },
        ]),
      ),
  });

  expect(scopes).toEqual(["CZE"]);
  if (Result.isError(result)) {
    throw result.error;
  }
  // Buckets are count-ordered, so the jurisdiction's own bucket is wherever
  // its size puts it: reading the first one would report another country's.
  expect(result.value).toEqual({
    sourceHealth: "schedule",
    decisions: 1_034_211,
    updatedAt: UPDATED_AT,
    health: "current",
    latestSourceSyncAt: NOW.toISOString(),
    sourcesBehind: 0,
    ingestionRun: { state: "running" },
    sources: [
      {
        adapterKey: ADAPTER_KEYS.CZ_NS,
        name: "Nejvyšší soud",
        publicHomeUrl: expect.any(String),
        health: { state: "current", lastSyncAt: NOW.toISOString() },
        lastSyncAt: NOW.toISOString(),
      },
    ],
  });
});

test("reports nothing for a jurisdiction the corpus has no bucket for", async () => {
  const { result } = await loadWith({
    readFacets: async () => Result.ok(facetsOf([])),
  });

  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.decisions).toBe(0);
});

test("a failed facets read fails the status instead of reporting zero", async () => {
  const { result } = await loadWith({
    readFacets: async () => Result.err(new Error("corpus index unreachable")),
  });

  // Zero decisions is a fact about the corpus; the caller degrades to an
  // unknown status and logs, which it can only do if the failure reaches it.
  if (!Result.isError(result)) {
    throw new TypeError("expected the facets failure to reach the caller");
  }
  expect(result.error.message).toBe("corpus index unreachable");
});

test("a facets read that rejects fails the status as a value", async () => {
  // The load sits behind a cache that keeps whatever promise it is handed;
  // a rejection would be replayed to every caller for the whole window.
  const { result } = await loadWith({
    readFacets: async () => {
      throw new TypeError("provider crashed");
    },
  });

  if (!Result.isError(result)) {
    throw new TypeError("expected the rejection to become an error value");
  }
  expect(result.error.message).toBe("provider crashed");
});

test("a failed source read fails the status instead of claiming a source never ran", async () => {
  const { result } = await loadWith({
    readSources: async () => {
      throw new TypeError("reader pool exhausted");
    },
  });

  if (!Result.isError(result)) {
    throw new TypeError("expected the source failure to reach the caller");
  }
  expect(result.error.message).toBe("reader pool exhausted");
});

test("a source registry past the read bound fails the status instead of judging part of it", async () => {
  const { result } = await loadWith({
    readSources: async () => ({ type: "overflow", cap: 1 }),
  });

  // The rows left out could hold the one stalled court.
  if (!Result.isError(result)) {
    throw new TypeError("expected the overflow to reach the caller");
  }
  expect(result.error.message).toContain("read bound of 1 rows");
});

test("the country reads as the sources holding most of its decisions", async () => {
  expect(
    await healthOf([
      CURRENT_CZ_SOURCE,
      sourceOf(ADAPTER_KEYS.CZ_REGIONAL, 9, { decisions: 1000 }),
    ]),
  ).toBe("stalled");
  expect(
    await healthOf([
      CURRENT_CZ_SOURCE,
      sourceOf(ADAPTER_KEYS.CZ_REGIONAL, 3, { decisions: 1000 }),
    ]),
  ).toBe("delayed");
  // The collection keeps its own date without adding to the country tally.
  const { result } = await loadWith({
    readSources: async () =>
      complete([
        sourceOf(ADAPTER_KEYS.CZ_NS, 4, { decisions: 164_000 }),
        sourceOf(ADAPTER_KEYS.CZ_NS_SBIRKA, 10, { decisions: 4000 }),
      ]),
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.health).toBe("delayed");
  expect(result.value.latestSourceSyncAt).toBe(
    new Date(NOW.getTime() - 4 * DAY_IN_MS).toISOString(),
  );
  expect(result.value.sourcesBehind).toBe(1);
  expect(
    result.value.sources.map(({ adapterKey, health }) => [
      adapterKey,
      health.state,
    ]),
  ).toEqual([
    [ADAPTER_KEYS.CZ_NS, "delayed"],
    [ADAPTER_KEYS.CZ_NS_SBIRKA, "on-request"],
  ]);
});

test("pre-schedule route validators accept the schedule query", async () => {
  // df78ebd6967: coverage declared no query slot and ignored the raw
  // query. Status used v.object, which strips extra keys on decoding.
  const route = "/case/coverage";
  const request = {
    route,
    readBody: async () => undefined,
    ctx: {
      request: new Request(
        "https://example.test/case/coverage?sourceHealth=schedule",
      ),
      route,
      routeEntry: undefined,
      path: route,
      server: null,
      params: {},
      query: { sourceHealth: "schedule" },
      set: { headers: {} },
    },
  };
  const coverage = await decodeRouteInput(
    { effect: "unverified" },
    request,
    undefined,
  );
  expect(coverage.query).toEqual({ sourceHealth: "schedule" });
  const status = await decodeRouteInput(
    { effect: "unverified", query: v.object({ country: tPublicLawCountry }) },
    {
      ...request,
      ctx: { ...request.ctx, query: { ...request.ctx.query, country: "CZE" } },
    },
    undefined,
  );
  expect(status.query).toEqual({ country: "CZE" });
});

test("status exposes manual rows only to schedule readers without changing the headline", async () => {
  const { snapshot } = await loadWith({
    readSources: async () =>
      complete([CURRENT_CZ_SOURCE, sourceOf(ADAPTER_KEYS.CZ_NS_SBIRKA, 12)]),
  });
  if (Result.isError(snapshot)) {
    throw snapshot.error;
  }
  for (const query of [
    { country: "CZE" },
    { country: "CZE", sourceHealth: "schedule" as const },
  ]) {
    const parsed = v.parse(readCaseLawCorpusStatusQuerySchema, query);
    const status = caseLawCorpusStatusAt(snapshot.value, NOW, parsed);
    expect(status.sourceHealth).toBe(query.sourceHealth);
    expect(status).toMatchObject({ health: "current", sourcesBehind: 0 });
    expect(status.sources.map(({ health }) => health.state)).toEqual(
      query.sourceHealth ? ["current", "on-request"] : ["current"],
    );
  }
});

test("manual events today do not change quiet standing sources across countries", async () => {
  const standing = { ...sourceOf(ADAPTER_KEYS.CZ_NS, 5), lastAttemptAt: null };
  const read = async (rows: SourceRow[]) => {
    const { result } = await loadWith({
      readSources: async () => complete(rows),
    });
    if (Result.isError(result)) {
      throw result.error;
    }
    const { ingestionRun, health, sources } = result.value;
    return { ingestionRun, health, standing: sources.at(0)?.health };
  };
  const quiet = await read([standing]);
  expect(quiet.standing?.state).toBe("delayed");
  for (const key of [
    ADAPTER_KEYS.CZ_NS_SBIRKA,
    ADAPTER_KEYS.IT_CONSTITUTIONAL,
  ]) {
    expect(await read([standing, sourceOf(key, 0)])).toEqual(quiet);
  }
});

test("judges the country only by its own sources", async () => {
  // A stalled Slovak feed says nothing about the Czech corpus.
  expect(
    await healthOf([CURRENT_CZ_SOURCE, sourceOf(ADAPTER_KEYS.SK_COURTS, 30)]),
  ).toBe("current");
  // A switched-off source is a decision, not a fault, and is not judged.
  expect(
    await healthOf([
      CURRENT_CZ_SOURCE,
      sourceOf(ADAPTER_KEYS.CZ_REGIONAL, 30, { enabled: false }),
    ]),
  ).toBe("current");
  expect(await healthOf([sourceOf(ADAPTER_KEYS.SK_COURTS, 0)])).toBe("unknown");
});

test("a withheld source does not count towards the health", async () => {
  const withheld = sourceOf(ADAPTER_KEYS.CZ_REGIONAL, 30);
  const { result } = await loadWith({
    excludedSourceIds: [withheld.id],
    readSources: async () => complete([CURRENT_CZ_SOURCE, withheld]),
  });

  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.health).toBe("current");
});

test("a cached snapshot is judged at the instant it is served", async () => {
  // Synced a minute inside the current window when the snapshot was read.
  const { snapshot } = await loadWith({
    readSources: async () =>
      complete([
        {
          ...CURRENT_CZ_SOURCE,
          lastSyncAt: new Date(
            NOW.getTime() - COVERAGE_CURRENT_WITHIN_MS + 60_000,
          ),
        },
      ]),
  });
  if (Result.isError(snapshot)) {
    throw snapshot.error;
  }

  // The coverage page measures from its own request; a snapshot served two
  // minutes later must not keep the verdict its window has since passed.
  expect(caseLawCorpusStatusAt(snapshot.value, NOW, {}).health).toBe("current");
  expect(
    caseLawCorpusStatusAt(snapshot.value, new Date(NOW.getTime() + 120_000), {})
      .health,
  ).toBe("delayed");
});

test("a source whose latest cycles fail is failing on the badge, never current", async () => {
  const run = {
    failedCycles: 3,
    failingSinceMs: NOW.getTime() - 3 * 60 * 60 * 1000,
    lastAtMs: NOW.getTime() - 60 * 60 * 1000,
    park: null,
  } satisfies SourceFailureRuns;
  const { result } = await loadWith({
    readSources: async () =>
      complete([sourceOf(ADAPTER_KEYS.CZ_NS, 0, { failureRun: run })]),
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.sources[0]?.health).toEqual({
    state: "failing",
    since: new Date(run.failingSinceMs).toISOString(),
    failedAttempts: 3,
    lastSyncAt: NOW.toISOString(),
  });
  expect(result.value.health).toBe("delayed");
});

test("ingestion that recorded nothing for days says it is not running", async () => {
  const lastAttemptAt = new Date(NOW.getTime() - 5 * DAY_IN_MS);
  const withheld = sourceOf(ADAPTER_KEYS.CZ_REGIONAL, 0);
  const { result } = await loadWith({
    excludedSourceIds: [withheld.id],
    readSources: async () =>
      complete([
        { ...sourceOf(ADAPTER_KEYS.CZ_NS, 5), lastAttemptAt },
        withheld,
      ]),
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.ingestionRun).toEqual({
    state: "not-running",
    lastEventAt: lastAttemptAt.toISOString(),
  });
});
