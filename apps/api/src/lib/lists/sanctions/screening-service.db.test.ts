import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { EventEmitter } from "node:events";
import { MessageChannel, Worker } from "node:worker_threads";

import {
  buildScreeningIndex,
  DEFAULT_CUTOFF,
  SANCTIONS_SOURCES,
  screen,
} from "@stll/sanctions";
import type {
  SanctionsEntry,
  SanctionsSource,
  ScreeningIndex,
} from "@stll/sanctions";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  sanctionsEditionEntries,
  sanctionsEditions,
  sanctionsEntryPayloads,
  sanctionsSources,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { readSanctionsFreshness } from "@/api/lib/lists/sanctions/freshness";
import {
  createSanctionsIndexCache,
  SANCTIONS_INDEX_FAILURE_MEMO_MS,
} from "@/api/lib/lists/sanctions/screening-index";
import type {
  SanctionsActiveEdition,
  SanctionsIndexCache,
} from "@/api/lib/lists/sanctions/screening-index";
import {
  SANCTIONS_MATCH_LIMIT,
  screenSanctionsSubject,
} from "@/api/lib/lists/sanctions/screening-service";
import type { SanctionsListOutcome } from "@/api/lib/lists/sanctions/screening-service";
import {
  SANCTIONS_SOURCE_CONFIG,
  sanctionsSourceIds,
} from "@/api/lib/lists/sanctions/source-config";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import {
  activeSanctionsIndexProps,
  settleSanctionsIndexBuilds,
} from "@/api/tests/helpers/sanctions-index-builds";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  createSanctionsMatcherPool,
  SANCTIONS_MATCHER_CONFIG,
  SANCTIONS_MATCHER_REPLY_GRACE_MS,
} from "./matcher-pool";
import type { MatcherWorkOutcome } from "./matcher-pool";
import type { SanctionsMatcherSession } from "./matcher-pool-core";
import type {
  SanctionsMatcherMessage,
  SanctionsMatcherReply,
} from "./matcher-protocol";
import {
  createPublicSanctionsScreening,
  SANCTIONS_POST_STARTUP_WARM_RETRY_MS,
  SANCTIONS_WARM_READ_STALL_MS,
  SANCTIONS_WARM_RETRY_MS,
  SANCTIONS_WARM_STALL_MS,
} from "./public-screening";
import type {
  reportSanctionsScreeningFailure,
  SanctionsMatcherFailureCause,
} from "./screening-failure";
import { loadEditionEntries } from "./screening-index";
import { createMatcherTestClock } from "./test-fixtures/matcher-test-clock";

const DB_TEST_TIMEOUT_MS = 120_000;
const HOUR_MS = 60 * 60 * 1000;
const VERIFIED_AT = new Date("2026-09-20T08:00:00Z");
const FRESH_NOW = new Date(VERIFIED_AT.getTime() + HOUR_MS);
// Past the 48-hour limit most lists carry, within the 14 days of the Czech one.
const STALE_NOW = new Date(VERIFIED_AT.getTime() + 72 * HOUR_MS);
const TRUNCATED_ENTRIES = SANCTIONS_MATCH_LIMIT + 5;
/** The fields these tests read from an emitted metric line. */
type MetricLine = {
  SanctionsScreeningListCompletion?: unknown;
  source?: unknown;
  outcome?: unknown;
};

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let requestDb: ScopedDb;
const editionIds = new Map<SanctionsSource, string>();

const entry = (
  source: SanctionsSource,
  sourceId: string,
  overrides: Partial<SanctionsEntry>,
): SanctionsEntry => ({
  source,
  issuer: SANCTIONS_SOURCES[source].issuer,
  sourceId,
  referenceNumber: null,
  entityType: "person",
  names: [{ name: `Unrelated Listed ${sourceId}`, quality: "strong" }],
  birthDates: [],
  nationalities: [],
  identifiers: [],
  addresses: [],
  programme: null,
  legalBasis: null,
  listedOn: null,
  sourceUrl: `https://lists.example/${source}/${sourceId}`,
  ...overrides,
});

const entriesFor = (source: SanctionsSource): SanctionsEntry[] => {
  const base = [entry(source, "1", {})];
  if (source === "eu") {
    return [
      ...base,
      entry(source, "2", {
        names: [{ name: "Ivan Petrovich Sidorov", quality: "strong" }],
        birthDates: [
          { precision: "day", year: 1960, month: 5, day: 12, circa: false },
        ],
        nationalities: [{ code: "RU", name: "Russia" }],
      }),
    ];
  }
  if (source === "un") {
    return [
      ...base,
      ...Array.from({ length: TRUNCATED_ENTRIES }, (_, index) =>
        entry(source, `acme-${String(index).padStart(2, "0")}`, {
          entityType: "organisation",
          names: [{ name: "Acme Trading Company", quality: "strong" }],
        }),
      ),
    ];
  }
  return base;
};

const seedSource = async (source: SanctionsSource) => {
  const entries = entriesFor(source);
  const editionId = Bun.randomUUIDv7();
  await db.insert(sanctionsSources).values({
    id: source,
    issuer: SANCTIONS_SOURCE_CONFIG[source].issuer,
    markerUrl: SANCTIONS_SOURCE_CONFIG[source].markerUrl,
  });
  await db.insert(sanctionsEditions).values({
    id: toSafeId<"sanctionsEdition">(editionId),
    sourceId: source,
    markerKey: hashSha256Hex(`${source}:marker`),
    publishedAt: "2026-09-19",
    fileId: null,
    contentHash: hashSha256Hex(`${source}:content`),
    entryCount: entries.length,
    state: "ready",
    activatedAt: VERIFIED_AT,
  });
  const payloads = entries.map((item) => ({
    contentHash: hashSha256Hex(JSON.stringify(item)),
    payload: item,
  }));
  await db.insert(sanctionsEntryPayloads).values(payloads);
  await db.insert(sanctionsEditionEntries).values(
    entries.map((item, index) => ({
      editionId: toSafeId<"sanctionsEdition">(editionId),
      sourceEntryId: item.sourceId,
      contentHash: payloads[index]?.contentHash ?? "",
    })),
  );
  await db
    .update(sanctionsSources)
    .set({
      activeEditionId: toSafeId<"sanctionsEdition">(editionId),
      lastCheckedAt: VERIFIED_AT,
      lastSuccessfulVerifiedAt: VERIFIED_AT,
    })
    .where(eq(sanctionsSources.id, source));
  editionIds.set(source, editionId);
};

const HELD_AT = new Date(VERIFIED_AT.getTime() + HOUR_MS / 2);

/** A second edition of a list, fetched and held for review beside the active one. */
const seedHeldEdition = async (
  source: SanctionsSource,
): Promise<SanctionsActiveEdition> => {
  const entries = entriesFor(source);
  const id = toSafeId<"sanctionsEdition">(Bun.randomUUIDv7());
  await db.insert(sanctionsEditions).values({
    id,
    sourceId: source,
    markerKey: hashSha256Hex(`${source}:held-marker`),
    publishedAt: "2026-09-20",
    fileId: null,
    contentHash: hashSha256Hex(`${source}:held-content`),
    entryCount: entries.length,
    state: "staging",
  });
  await db.insert(sanctionsEditionEntries).values(
    entries.map((item) => ({
      editionId: id,
      sourceEntryId: item.sourceId,
      contentHash: hashSha256Hex(JSON.stringify(item)),
    })),
  );
  await db
    .update(sanctionsSources)
    .set({
      heldEditionId: id,
      heldGuardCode: "contracted",
      heldAt: HELD_AT,
      heldPreviousCount: entries.length,
      heldNextCount: entries.length,
    })
    .where(eq(sanctionsSources.id, source));
  return {
    id,
    publishedAt: "2026-09-20",
    fileId: null,
    entryCount: entries.length,
  };
};

const clearHeldEdition = async (source: SanctionsSource) => {
  const [row] = await db
    .select({ heldEditionId: sanctionsSources.heldEditionId })
    .from(sanctionsSources)
    .where(eq(sanctionsSources.id, source));
  await db
    .update(sanctionsSources)
    .set({
      heldEditionId: null,
      heldGuardCode: null,
      heldAt: null,
      heldPreviousCount: null,
      heldNextCount: null,
    })
    .where(eq(sanctionsSources.id, source));
  const heldEditionId = row?.heldEditionId ?? null;
  if (heldEditionId !== null) {
    await db
      .delete(sanctionsEditionEntries)
      .where(eq(sanctionsEditionEntries.editionId, heldEditionId));
    await db
      .delete(sanctionsEditions)
      .where(eq(sanctionsEditions.id, heldEditionId));
  }
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  // The API request role: it reads the global lists and writes nothing.
  requestDb = async (fn) =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella`);
      return await fn(testTransaction(tx));
    });
  for (const source of sanctionsSourceIds()) {
    await seedSource(source);
  }
}, DB_TEST_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

const listOf = (
  lists: readonly SanctionsListOutcome[],
  source: SanctionsSource,
): SanctionsListOutcome => {
  const found = lists.find((list) => list.source === source);
  if (found === undefined) {
    throw new Error(`No outcome for ${source}`);
  }
  return found;
};

type IndexCacheOptions = Parameters<typeof createSanctionsIndexCache>[0];

const settleIndexBuilds = async (indexCache: SanctionsIndexCache) =>
  await settleSanctionsIndexBuilds(indexCache, {
    db: requestDb,
    now: FRESH_NOW,
  });

/** A cache that has built every list's active edition, as a warm replica has. */
const warmedIndexCache = async (options?: IndexCacheOptions) => {
  const indexCache = createSanctionsIndexCache(options);
  await settleIndexBuilds(indexCache);
  return indexCache;
};

describe("sanctions screening service", () => {
  test(
    "answers clear only when every list answered, each naming its edition",
    async () => {
      const result = await screenSanctionsSubject({
        db: requestDb,
        subject: {
          type: "organization",
          name: "Blue Meadow Bakery",
          identifiers: [],
        },
        practiceJurisdictions: [],
        now: FRESH_NOW,
        indexCache: await warmedIndexCache(),
      });
      const screening = result.unwrap();
      expect(screening.status).toBe("clear");
      expect(screening.lists.map((list) => list.source).toSorted()).toEqual(
        sanctionsSourceIds().toSorted(),
      );
      for (const list of screening.lists) {
        expect(list).toMatchObject({
          status: "clear",
          editionId: editionIds.get(list.source),
          publishedAt: "2026-09-19",
          verifiedAt: VERIFIED_AT.toISOString(),
          classification: "informational",
          issuer: SANCTIONS_SOURCES[list.source].issuer,
        });
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "returns control to the event loop between warm list screenings",
    async () => {
      let turns = 0;
      const observedTurns: number[] = [];
      const get: SanctionsIndexCache["get"] = ({
        source,
        edition,
        verifiedAt,
      }) => {
        observedTurns.push(turns);
        setImmediate(() => {
          turns += 1;
        });
        return Result.ok({
          index: buildScreeningIndex([
            {
              entries: entriesFor(source),
              version: {
                source,
                publishedAt: edition.publishedAt,
                fileId: edition.fileId,
              },
            },
          ]),
          edition: {
            editionId: edition.id,
            publishedAt: edition.publishedAt,
            verifiedAt,
          },
        });
      };
      const indexCache = {
        get,
        getEdition: async (props) => get(props),
        refresh: async () => {},
      } satisfies SanctionsIndexCache;
      const result = await screenSanctionsSubject({
        db: requestDb,
        subject: {
          type: "organization",
          name: "Blue Meadow Bakery",
          identifiers: [],
        },
        practiceJurisdictions: [],
        now: FRESH_NOW,
        indexCache,
      });
      expect(result.unwrap().status).toBe("clear");
      expect(observedTurns).toHaveLength(sanctionsSourceIds().length);
      expect(observedTurns).toEqual(observedTurns.map((_, index) => index));
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "reports a strong name with a conflicting birth date as a possible match",
    async () => {
      const result = await screenSanctionsSubject({
        db: requestDb,
        subject: {
          type: "person",
          name: "Ivan Petrovich Sidorov",
          birthDate: { year: 1971 },
          nationalityCodes: ["RU"],
        },
        practiceJurisdictions: ["CZ"],
        now: FRESH_NOW,
        indexCache: await warmedIndexCache(),
      });
      const screening = result.unwrap();
      expect(screening.status).toBe("possible-match");
      const eu = listOf(screening.lists, "eu");
      expect(eu.status).toBe("possible-match");
      expect(eu.classification).toBe("binding");
      expect(eu.totalMatches).toBe(1);
      expect(eu.possibleMatches).toEqual([
        expect.objectContaining({
          sourceEntryId: "2",
          editionId: editionIds.get("eu"),
          sourceUrl: "https://lists.example/eu/2",
          name: "Ivan Petrovich Sidorov",
          evidence: expect.objectContaining({
            birthDate: "mismatch",
            nationality: "match",
            conflicts: ["birth-date"],
          }),
        }),
      ]);
      expect(eu.possibleMatches.at(0)?.score).toBeGreaterThanOrEqual(
        screening.cutoff,
      );
      expect(listOf(screening.lists, "uk")).toMatchObject({
        status: "clear",
        classification: "informational",
      });
      expect(listOf(screening.lists, "cz").classification).toBe("binding");
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "bounds the returned matches and says how many there were",
    async () => {
      const metricLines: string[] = [];
      setMetricLineSinkForTesting((line) => {
        metricLines.push(line);
      });
      try {
        const result = await screenSanctionsSubject({
          db: requestDb,
          subject: {
            type: "organization",
            name: "Acme Trading Company",
            identifiers: [],
          },
          practiceJurisdictions: [],
          now: FRESH_NOW,
          indexCache: await warmedIndexCache(),
        });
        const un = listOf(result.unwrap().lists, "un");
        expect(un).toMatchObject({
          status: "possible-match",
          totalMatches: TRUNCATED_ENTRIES,
          truncated: true,
        });
        expect(un.possibleMatches).toHaveLength(SANCTIONS_MATCH_LIMIT);
        // A capped scan that found matches stays a possible match.
        expect(result.unwrap().status).toBe("possible-match");
        const metrics = metricLines
          .map((line) => {
            const metric: MetricLine = JSON.parse(line);
            return metric;
          })
          .filter(({ SanctionsScreeningListCompletion }) =>
            Number.isInteger(SanctionsScreeningListCompletion),
          );
        expect(metrics).toHaveLength(sanctionsSourceIds().length);
        expect(metrics.find(({ source }) => source === "un")?.outcome).toBe(
          "complete",
        );
        expect(JSON.stringify(metrics)).not.toContain("Acme Trading Company");
      } finally {
        resetMetricLineSinkForTesting();
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "makes a stale list unavailable, hides its matches and never aggregates to clear",
    async () => {
      const result = await screenSanctionsSubject({
        db: requestDb,
        subject: {
          type: "person",
          name: "Ivan Petrovich Sidorov",
          birthDate: null,
          nationalityCodes: [],
        },
        practiceJurisdictions: [],
        now: STALE_NOW,
        indexCache: await warmedIndexCache(),
      });
      const screening = result.unwrap();
      expect(screening.status).toBe("unavailable");
      expect(listOf(screening.lists, "eu")).toMatchObject({
        status: "unavailable",
        reason: "stale",
        editionId: editionIds.get("eu"),
        verifiedAt: VERIFIED_AT.toISOString(),
        totalMatches: 0,
        possibleMatches: [],
      });
      // The Czech list is verified within its own 14-day limit.
      expect(listOf(screening.lists, "cz")).toMatchObject({
        status: "clear",
        editionId: editionIds.get("cz"),
      });
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "makes a list whose edition cannot be read unavailable, and the rest still answer",
    async () => {
      const healthy = await warmedIndexCache();
      const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] =
        [];
      const result = await screenSanctionsSubject({
        db: requestDb,
        reportFailure: (report) => {
          reports.push(report);
        },
        subject: {
          type: "organization",
          name: "Blue Meadow Bakery",
          identifiers: [],
        },
        practiceJurisdictions: [],
        now: FRESH_NOW,
        indexCache: {
          ...healthy,
          get: (props) =>
            props.source === "uk"
              ? Result.err({ code: "load-failed" })
              : healthy.get(props),
        },
      });
      const screening = result.unwrap();
      expect(screening.status).toBe("unavailable");
      expect(listOf(screening.lists, "uk")).toMatchObject({
        status: "unavailable",
        reason: "load-failed",
      });
      expect(listOf(screening.lists, "eu").status).toBe("clear");
      // The index cache owns and reports a failed load; the screening that
      // meets it adds no report of its own.
      expect(reports).toEqual([]);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "builds each edition's index once and reuses it",
    async () => {
      let reads = 0;
      const countingDb: ScopedDb = async (fn) => {
        reads += 1;
        return await requestDb(fn);
      };
      const indexCache = createSanctionsIndexCache();
      const run = async () =>
        (
          await screenSanctionsSubject({
            db: countingDb,
            subject: {
              type: "organization",
              name: "Blue Meadow Bakery",
              identifiers: [],
            },
            practiceJurisdictions: [],
            now: FRESH_NOW,
            indexCache,
          })
        ).unwrap();
      // A cold process answers at once and builds every list meanwhile.
      const cold = await run();
      for (const list of cold.lists) {
        expect(list).toMatchObject({
          status: "unavailable",
          reason: "warming",
        });
      }
      await settleIndexBuilds(indexCache);
      const builtReads = reads;
      expect(builtReads).toBeGreaterThan(sanctionsSourceIds().length);
      const warm = await run();
      expect(warm.status).toBe("clear");
      // A warm screening reads freshness only.
      expect(reads - builtReads).toBe(1);
    },
    DB_TEST_TIMEOUT_MS,
  );

  // timeout: a cold process builds every list's index against PGlite.
  test(
    "concurrent screenings on a cold process start one build per list and none waits on it",
    async () => {
      const chBuildHeld = Promise.withResolvers<undefined>();
      const chBuildReached = Promise.withResolvers<undefined>();
      const builds = new Map<SanctionsSource, number>();
      const indexCache = createSanctionsIndexCache({
        build: async (lists) => {
          const source = lists.at(0)?.version.source;
          if (source !== undefined) {
            builds.set(source, (builds.get(source) ?? 0) + 1);
          }
          if (source === "ch") {
            chBuildReached.resolve(undefined);
            await chBuildHeld.promise;
          }
          return buildScreeningIndex(lists);
        },
      });
      const run = async () =>
        (
          await screenSanctionsSubject({
            db: requestDb,
            subject: {
              type: "organization",
              name: "Blue Meadow Bakery",
              identifiers: [],
            },
            practiceJurisdictions: ["CH"],
            now: FRESH_NOW,
            indexCache,
          })
        ).unwrap();

      // Every screening answers while the ch build is held.
      const answered = await Promise.all(Array.from({ length: 10 }, run));
      for (const screening of answered) {
        expect(listOf(screening.lists, "ch")).toMatchObject({
          status: "unavailable",
          reason: "warming",
          editionId: editionIds.get("ch"),
        });
      }
      await chBuildReached.promise;
      expect(builds.get("ch")).toBe(1);

      chBuildHeld.resolve(undefined);
      await settleIndexBuilds(indexCache);
      expect(listOf((await run()).lists, "ch").status).toBe("clear");
      // One build per list, however many screenings met it cold.
      expect([...builds.values()]).toEqual(sanctionsSourceIds().map(() => 1));
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "keeps the other lists answering when one list's index cannot be built, and retries it after a pause",
    async () => {
      let clock = FRESH_NOW.getTime();
      let failing = true;
      const builds = new Map<SanctionsSource, number>();
      const reported: { source: SanctionsSource; editionId: string }[] = [];
      const screeningReports: Parameters<
        typeof reportSanctionsScreeningFailure
      >[0][] = [];
      const indexCache = createSanctionsIndexCache({
        nowMs: () => clock,
        build: (lists) => {
          const source = lists.at(0)?.version.source;
          if (source !== undefined) {
            builds.set(source, (builds.get(source) ?? 0) + 1);
          }
          if (failing && source === "ch") {
            throw new Error("index build failed");
          }
          return buildScreeningIndex(lists);
        },
        reportFailure: (failure, ids) => {
          expect(failure.stage).toBe("build-failed");
          reported.push(ids);
        },
      });
      const run = async () =>
        (
          await screenSanctionsSubject({
            db: requestDb,
            subject: {
              type: "organization",
              name: "Blue Meadow Bakery",
              identifiers: [],
            },
            practiceJurisdictions: ["CH"],
            now: FRESH_NOW,
            indexCache,
            reportFailure: (report) => {
              screeningReports.push(report);
            },
          })
        ).unwrap();

      // The first screening starts every build and answers at once.
      expect(listOf((await run()).lists, "ch").reason).toBe("warming");
      await settleIndexBuilds(indexCache);

      const first = await run();
      expect(first.status).toBe("unavailable");
      expect(listOf(first.lists, "ch")).toMatchObject({
        status: "unavailable",
        reason: "load-failed",
        classification: "binding",
        editionId: editionIds.get("ch"),
      });
      for (const list of first.lists.filter(({ source }) => source !== "ch")) {
        expect(list.status).toBe("clear");
      }
      // Telemetry names the list and edition, nothing about the subject.
      expect(reported).toEqual([
        { source: "ch", editionId: editionIds.get("ch") ?? "" },
      ]);

      // Inside the pause the failed edition is not read or built again.
      const second = await run();
      expect(listOf(second.lists, "ch").reason).toBe("load-failed");
      expect(builds.get("ch")).toBe(1);
      expect(reported).toHaveLength(1);
      // One failed load is one report, the cache's: a screening inside the
      // pause does not report it again.
      expect(screeningReports).toEqual([]);

      // After it, the next screening starts the build again.
      failing = false;
      clock += SANCTIONS_INDEX_FAILURE_MEMO_MS;
      expect(listOf((await run()).lists, "ch").reason).toBe("warming");
      await settleIndexBuilds(indexCache);
      const third = await run();
      expect(third.status).toBe("clear");
      expect(listOf(third.lists, "ch").status).toBe("clear");
      expect(builds.get("ch")).toBe(2);
      // The lists that built the first time were never built again.
      expect(builds.get("eu")).toBe(1);
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "makes a list unavailable when its index lookup throws outright, and the rest still answer",
    async () => {
      const healthy = await warmedIndexCache();
      const result = await screenSanctionsSubject({
        db: requestDb,
        subject: {
          type: "organization",
          name: "Blue Meadow Bakery",
          identifiers: [],
        },
        practiceJurisdictions: [],
        now: FRESH_NOW,
        indexCache: {
          ...healthy,
          get: (props) =>
            props.source === "eu"
              ? panic("The index cache failed")
              : healthy.get(props),
        },
      });
      const screening = result.unwrap();
      expect(listOf(screening.lists, "eu")).toMatchObject({
        status: "unavailable",
        reason: "load-failed",
      });
      expect(listOf(screening.lists, "un").status).toBe("clear");
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "reports an update held for review on its list, which still screens the edition it had",
    async () => {
      const held = await seedHeldEdition("ch");
      try {
        const result = await screenSanctionsSubject({
          db: requestDb,
          subject: {
            type: "organization",
            name: "Blue Meadow Bakery",
            identifiers: [],
          },
          practiceJurisdictions: [],
          now: FRESH_NOW,
          indexCache: await warmedIndexCache(),
        });
        const screening = result.unwrap();
        expect(listOf(screening.lists, "ch")).toMatchObject({
          status: "clear",
          editionId: editionIds.get("ch"),
          pendingUpdate: {
            code: "contracted",
            heldAt: HELD_AT.toISOString(),
            previousCount: entriesFor("ch").length,
            nextCount: held.entryCount,
          },
        });
        expect(listOf(screening.lists, "eu").pendingUpdate).toBeNull();
      } finally {
        await clearHeldEdition("ch");
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test(
    "builds a newly activated edition ahead of the next check only for a list already in use",
    async () => {
      const held = await seedHeldEdition("uk");
      try {
        let builds = 0;
        const heldBuild = Promise.withResolvers<undefined>();
        const indexCache = createSanctionsIndexCache({
          build: async (lists) => {
            builds += 1;
            if (lists.at(0)?.version.publishedAt === held.publishedAt) {
              await heldBuild.promise;
            }
            return buildScreeningIndex(lists);
          },
        });
        const ukProps =
          (
            await activeSanctionsIndexProps({ db: requestDb, now: FRESH_NOW })
          ).find(({ source }) => source === "uk") ??
          panic("No active uk edition");
        const heldProps = { ...ukProps, edition: held };

        // A list this process never screened stays cold.
        await indexCache.refresh(heldProps);
        expect(builds).toBe(0);

        await indexCache.getEdition(ukProps);
        expect(builds).toBe(1);

        // A screening that meets the new edition starts its build and
        // answers at once from the index it has, naming that edition.
        const during = indexCache.get(heldProps);
        expect(during.isOk() && during.value.edition.editionId).toBe(
          ukProps.edition.id,
        );
        // The refresh waits for that build rather than start another.
        const refreshed = indexCache.refresh(heldProps);
        heldBuild.resolve(undefined);
        await refreshed;
        expect(builds).toBe(2);

        // The next check of the new edition answers from the prepared index.
        let reads = 0;
        const next = indexCache.get({
          ...heldProps,
          db: async (fn) => {
            reads += 1;
            return await requestDb(fn);
          },
        });
        expect(next.isOk() && next.value.edition.editionId).toBe(held.id);
        expect(reads).toBe(0);
        expect(builds).toBe(2);
      } finally {
        await clearHeldEdition("uk");
      }
    },
    DB_TEST_TIMEOUT_MS,
  );

  test("rejects a subject with no name letters before reading any list", async () => {
    let reads = 0;
    const result = await screenSanctionsSubject({
      db: async (fn) => {
        reads += 1;
        return await requestDb(fn);
      },
      subject: { type: "organization", name: "--- !!!", identifiers: [] },
      practiceJurisdictions: [],
      now: FRESH_NOW,
      indexCache: await warmedIndexCache(),
    });
    expect(result.isErr() && result.error.code).toBe("empty-query");
    expect(reads).toBe(0);
  });
});

test(
  "complete monitoring results include every hit beyond the interactive cap",
  async () => {
    const screened = await screenSanctionsSubject({
      db: requestDb,
      subject: {
        type: "organization",
        name: "Acme Trading Company",
        identifiers: [],
      },
      practiceJurisdictions: [],
      now: FRESH_NOW,
      resultMode: "complete",
      indexCache: createSanctionsIndexCache(),
      indexEdition: "active",
    });
    expect(screened.isOk()).toBe(true);
    if (screened.isErr()) {
      return;
    }
    const list = screened.value.lists.find(({ source }) => source === "un");
    expect(list?.status).toBe("possible-match");
    expect(list?.truncated).toBe(false);
    expect(list?.possibleMatches).toHaveLength(TRUNCATED_ENTRIES);
  },
  DB_TEST_TIMEOUT_MS,
);

const publicProps = (name: string) =>
  ({
    db: requestDb,
    subject: { type: "organization", name, identifiers: [] },
    practiceJurisdictions: [],
    now: FRESH_NOW,
  }) as const;

const reasonsBySource = (lists: readonly SanctionsListOutcome[]) =>
  Object.fromEntries(lists.map(({ source, reason }) => [source, reason]));

test("a cold start converges when editions load for longer than any request deadline", async () => {
  const logs = installRecordingLogger();
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const loadMs = 4000;
  // Reads start inside the first request's lease; they run slow only once it answered.
  const coldAnswered = Promise.withResolvers<undefined>();
  const publicScreen = createPublicSanctionsScreening({
    pool,
    clock,
    loadEntries: async (options) => {
      // Seven editions at four seconds each: far past the request deadline and
      // any total a single bounded warmup could take. No pending timer may fire.
      await coldAnswered.promise;
      clock.advance(loadMs);
      return await loadEditionEntries(options);
    },
  });
  const person = {
    ...publicProps("Ivan Petrovich Sidorov"),
    subject: {
      type: "person",
      name: "Ivan Petrovich Sidorov",
      birthDate: null,
      nationalityCodes: [],
    },
  } as const;
  try {
    const cold = (await publicScreen(person)).unwrap();
    coldAnswered.resolve(undefined);
    expect(cold.status).toBe("unavailable");
    expect(cold.lists.every(({ reason }) => reason === "warming")).toBe(true);
    await publicScreen.warmupSettled();
    expect(clock.now()).toBe(loadMs * sanctionsSourceIds().length);
    const warmed = logs.records.filter(
      ({ message }) => message === "sanctions.edition_warmed",
    );
    expect(warmed.map(({ attributes }) => attributes?.["durationMs"])).toEqual(
      sanctionsSourceIds().map(() => loadMs),
    );
    const warm = (await publicScreen(person)).unwrap();
    expect(warm.status).toBe("possible-match");
    expect(listOf(warm.lists, "eu").status).toBe("possible-match");
    expect(warm.lists.every(({ status }) => status !== "unavailable")).toBe(
      true,
    );
    expect(logs.at("ERROR")).toEqual([]);
  } finally {
    logs.restore();
    await pool.close();
  }
});

test("an edition re-warms after the worker holding its index is retired", async () => {
  const workers: Worker[] = [];
  const loads = new Map<SanctionsSource, number>();
  const pool = createSanctionsMatcherPool({
    createWorker: () => {
      const worker = new Worker(
        new URL("sanctions-matcher-worker.ts", import.meta.url),
      );
      workers.push(worker);
      return worker;
    },
  });
  const publicScreen = createPublicSanctionsScreening({
    pool,
    loadEntries: async (options) => {
      const entries = await loadEditionEntries(options);
      const source = entries.at(0)?.source ?? panic("Missing fixture entry");
      loads.set(source, (loads.get(source) ?? 0) + 1);
      return entries;
    },
  });
  try {
    await publicScreen(publicProps("A Completely Distant Name"));
    await publicScreen.warmupSettled();
    expect(
      (await publicScreen(publicProps("A Completely Distant Name"))).unwrap()
        .status,
    ).toBe("clear");

    const first = workers.at(0) ?? panic("Missing matcher worker");
    await first.terminate();
    const recovering = (
      await publicScreen(publicProps("A Completely Distant Name"))
    ).unwrap();
    expect(recovering.lists.every(({ reason }) => reason === "warming")).toBe(
      true,
    );
    await publicScreen.warmupSettled();

    expect(
      (await publicScreen(publicProps("A Completely Distant Name"))).unwrap()
        .status,
    ).toBe("clear");
    expect(workers).toHaveLength(2);
    expect([...loads.values()].every((count) => count === 2)).toBe(true);
  } finally {
    await pool.close();
  }
});

test("a startup failure remains tied to its edition while a replacement warms", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const original =
    (await readSanctionsFreshness({ db: requestDb, now: FRESH_NOW })).find(
      ({ source }) => source === "eu",
    )?.edition ?? panic("Missing EU fixture edition");
  const replacement = { ...original, id: createSafeId<"sanctionsEdition">() };
  const reading = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const loaded: string[] = [];
  const publicScreen = createPublicSanctionsScreening({
    pool,
    clock,
    loadEntries: async (options) => {
      loaded.push(options.edition.id);
      if (options.edition.id === original.id) {
        reading.resolve(undefined);
        await release.promise;
      }
      // The freshness seam changes identity; both use the actual stored fixture bytes.
      return await loadEditionEntries({ ...options, edition: original });
    },
  });
  try {
    expect(publicScreen.warmupWant(requestDb, "eu", original)).toBe("warming");
    await reading.promise;
    publicScreen.warmupTerminalize();
    expect(publicScreen.warmupStartupState("eu")).toBe("terminal");
    expect(publicScreen.warmupWant(requestDb, "eu", original)).toBe(
      "load-failed",
    );
    expect(publicScreen.warmupWant(requestDb, "eu", replacement)).toBe(
      "warming",
    );
    expect(publicScreen.warmupStartupState("eu")).toBe("warming");
    release.resolve(undefined);
    await publicScreen.warmupSettled();
    expect(loaded).toEqual([original.id, replacement.id]);
    expect(
      await pool.run(
        async (session) =>
          await Promise.resolve(session.hasEdition("eu", replacement.id)),
      ),
    ).toMatchObject({ status: "completed", value: true });
  } finally {
    release.resolve(undefined);
    await publicScreen.warmupSettled();
    await pool.close();
  }
});

test.each([1, 6])(
  "an unchanged terminal edition recovers on retry %i with capped slow backoff",
  async (retryCount) => {
    const clock = createMatcherTestClock();
    const pool = createSanctionsMatcherPool({ clock });
    const reads: number[] = [];
    const publicScreen = createPublicSanctionsScreening({
      pool,
      clock,
      reportFailure: () => undefined,
      loadEntries: async (options) => {
        const entries = await loadEditionEntries(options);
        if (entries.at(0)?.source === "eu") {
          reads.push(clock.now());
          if (reads.length <= retryCount) {
            throw new TypeError("Transient edition read failure");
          }
        }
        return entries;
      },
    });
    const ask = async () =>
      (await publicScreen(publicProps("A Completely Distant Name"))).unwrap();
    try {
      await ask();
      await publicScreen.warmupSettled();
      publicScreen.warmupTerminalize();
      expect(publicScreen.warmupStartupState("eu")).toBe("terminal");
      expect(SANCTIONS_POST_STARTUP_WARM_RETRY_MS.initial).toBeGreaterThan(
        SANCTIONS_WARM_RETRY_MS.initial,
      );
      for (let retry = 0; retry < retryCount; retry += 1) {
        const delay = Math.min(
          SANCTIONS_POST_STARTUP_WARM_RETRY_MS.initial * 2 ** retry,
          SANCTIONS_POST_STARTUP_WARM_RETRY_MS.max,
        );
        clock.advance(delay - 1);
        expect(reasonsBySource((await ask()).lists)["eu"]).toBe("load-failed");
        expect(reads).toHaveLength(retry + 1);
        clock.advance(1);
        expect(reasonsBySource((await ask()).lists)["eu"]).toBe("load-failed");
        await publicScreen.warmupSettled();
        expect(reads).toHaveLength(retry + 2);
        expect(
          (reads.at(-1) ?? panic("Missing retry")) -
            (reads.at(-2) ?? panic("Missing previous attempt")),
        ).toBe(delay);
        if (retry + 1 < retryCount) {
          expect(publicScreen.warmupStartupState("eu")).toBe("terminal");
        }
      }
      expect((await ask()).status).toBe("clear");
    } finally {
      await pool.close();
    }
  },
);

test("an edition that finishes loading after startup gave up clears its failure", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const edition =
    (await readSanctionsFreshness({ db: requestDb, now: FRESH_NOW })).find(
      ({ source }) => source === "eu",
    )?.edition ?? panic("Missing EU fixture edition");
  const reading = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const publicScreen = createPublicSanctionsScreening({
    pool,
    clock,
    loadEntries: async (options) => {
      reading.resolve(undefined);
      await release.promise;
      return await loadEditionEntries(options);
    },
  });
  try {
    expect(publicScreen.warmupWant(requestDb, "eu", edition)).toBe("warming");
    await reading.promise;
    publicScreen.warmupTerminalize();
    expect(publicScreen.warmupStartupState("eu")).toBe("terminal");
    release.resolve(undefined);
    await publicScreen.warmupSettled();
    // No failure remains for the edition the worker now holds.
    expect(publicScreen.warmupStartupState("eu")).toBe("warming");
    expect(
      await pool.run(
        async (session) =>
          await Promise.resolve(session.hasEdition("eu", edition.id)),
      ),
    ).toMatchObject({ status: "completed", value: true });
  } finally {
    release.resolve(undefined);
    await publicScreen.warmupSettled();
    await pool.close();
  }
});

test("public screening refuses a pool whose workers could hold different indexes", async () => {
  const pool = createSanctionsMatcherPool({ size: 2 });
  try {
    expect(() => createPublicSanctionsScreening({ pool })).toThrow(
      "Public sanctions screening warms a single matcher worker",
    );
  } finally {
    await pool.close();
  }
});

test("concurrent cold requests share one warmup and its read never holds the matcher", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const gate = Promise.withResolvers<undefined>();
  const firstRead = Promise.withResolvers<undefined>();
  const leases = { requests: 0, warmups: 0 };
  let reads = 0;
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async (work, options) => {
        if (options?.deadlineMs === SANCTIONS_WARM_STALL_MS) {
          leases.warmups += 1;
        } else {
          leases.requests += 1;
        }
        return await pool.run(work, options);
      },
    },
    clock,
    loadEntries: async (options) => {
      reads += 1;
      firstRead.resolve(undefined);
      await gate.promise;
      return await loadEditionEntries(options);
    },
  });
  try {
    // The first request meets a cold matcher and starts the only warmup.
    const opening = [await publicScreen(publicProps("First Distant Name"))];
    await firstRead.promise;
    // Public admission lets two requests in at once; three such rounds.
    const during: Awaited<ReturnType<typeof publicScreen>>[] = [];
    for (const round of [0, 1, 2]) {
      during.push(
        ...(await Promise.all(
          [0, 1].map(
            async (index) =>
              await publicScreen(publicProps(`Distant Name ${round}${index}`)),
          ),
        )),
      );
    }
    for (const answer of [...opening, ...during]) {
      expect(
        answer.unwrap().lists.every(({ reason }) => reason === "warming"),
      ).toBe(true);
    }
    expect(reads).toBe(1);
    // Requests kept the matcher while the read ran; none started a warmup.
    expect(leases).toEqual({ requests: 7, warmups: 0 });
    gate.resolve(undefined);
    await publicScreen.warmupSettled();
    expect(reads).toBe(sanctionsSourceIds().length);
    expect(leases.warmups).toBe(sanctionsSourceIds().length);
    const warm = (
      await publicScreen(publicProps("Third Distant Name"))
    ).unwrap();
    expect(warm.status).toBe("clear");
    expect(reads).toBe(sanctionsSourceIds().length);
  } finally {
    gate.resolve(undefined);
    await pool.close();
  }
});

test("screening deadlines between edition leases do not discard warmed indexes", async () => {
  const clock = createMatcherTestClock();
  const workers: Worker[] = [];
  const pool = createSanctionsMatcherPool({
    clock,
    createWorker: () => {
      const worker = new Worker(
        new URL("sanctions-matcher-worker.ts", import.meta.url),
      );
      workers.push(worker);
      return worker;
    },
  });
  const editions = new Map(
    (await readSanctionsFreshness({ db: requestDb, now: FRESH_NOW })).flatMap(
      ({ source, edition }) => (edition === null ? [] : [[source, edition]]),
    ),
  );
  const firstSource: SanctionsSource = "eu";
  const secondSource: SanctionsSource = "uk";
  const firstEdition =
    editions.get(firstSource) ?? panic("Missing first fixture edition");
  const secondEdition =
    editions.get(secondSource) ?? panic("Missing second fixture edition");
  const secondRead = Promise.withResolvers<undefined>();
  const releaseSecondRead = Promise.withResolvers<undefined>();
  const indexed = new Map<SanctionsSource, number>();
  const reloading = new Set<SanctionsSource>();
  let trackReloads = false;
  let stalledReads = 0;
  const releaseStalledReads = Promise.withResolvers<undefined>();
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async (work, options) =>
        await pool.run(
          async (session) =>
            await work({
              ...session,
              hasEdition: (source, editionId) =>
                !reloading.has(source) && session.hasEdition(source, editionId),
              load: async (request) => {
                if (trackReloads) {
                  indexed.set(
                    request.source,
                    (indexed.get(request.source) ?? 0) + 1,
                  );
                }
                const reply = await session.load(request);
                if (reply === "indexed") {
                  reloading.delete(request.source);
                }
                return reply;
              },
            }),
          options,
        ),
    },
    clock,
    loadEntries: async (options) => {
      if (trackReloads && options.edition.id === secondEdition.id) {
        secondRead.resolve(undefined);
        await releaseSecondRead.promise;
      }
      return await loadEditionEntries(options);
    },
  });
  try {
    await publicScreen(publicProps("A Completely Distant Name"));
    await publicScreen.warmupSettled();
    expect(workers).toHaveLength(1);

    trackReloads = true;
    reloading.add(firstSource);
    reloading.add(secondSource);
    publicScreen.warmupWant(requestDb, firstSource, firstEdition);
    publicScreen.warmupWant(requestDb, secondSource, secondEdition);
    await secondRead.promise;
    expect(indexed.get(firstSource)).toBe(1);

    const stalledDb: ScopedDb = async (operation) => {
      stalledReads += 1;
      await releaseStalledReads.promise;
      return await requestDb(operation);
    };
    const requests = Array.from(
      { length: 4 },
      async (_, index) =>
        await publicScreen({
          ...publicProps(`Gap Request ${index}`),
          db: stalledDb,
        }),
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    clock.advance(SANCTIONS_MATCHER_CONFIG.deadlineMs);
    releaseStalledReads.resolve(undefined);
    for (const request of requests) {
      const answer = (await request).unwrap();
      expect(["clear", "unavailable"]).toContain(answer.status);
      expect(answer.lists).toHaveLength(sanctionsSourceIds().length);
    }
    expect(stalledReads).toBeGreaterThan(0);
    expect(stalledReads).toBeLessThanOrEqual(
      SANCTIONS_MATCHER_CONFIG.poolSizeMax,
    );

    releaseSecondRead.resolve(undefined);
    await publicScreen.warmupSettled();
    expect(indexed).toEqual(
      new Map([
        [firstSource, 1],
        [secondSource, 1],
      ]),
    );
    expect(workers).toHaveLength(1);
  } finally {
    releaseStalledReads.resolve(undefined);
    releaseSecondRead.resolve(undefined);
    await publicScreen.warmupSettled();
    await pool.close();
  }
});

test("loaded lists keep screening while another edition reloads behind a held read", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const reloading: SanctionsSource = "uk";
  const gate = Promise.withResolvers<undefined>();
  const held = Promise.withResolvers<undefined>();
  const evicted = { current: false };
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async (work, options) =>
        await pool.run(
          async (session) =>
            await work({
              ...session,
              // As if a newer edition replaced the loaded one.
              hasEdition: (source, editionId) =>
                !(evicted.current && source === reloading) &&
                session.hasEdition(source, editionId),
            }),
          options,
        ),
    },
    clock,
    loadEntries: async (options) => {
      const entries = await loadEditionEntries(options);
      if (evicted.current && entries.at(0)?.source === reloading) {
        held.resolve(undefined);
        await gate.promise;
      }
      return entries;
    },
  });
  const person = {
    ...publicProps("Ivan Petrovich Sidorov"),
    subject: {
      type: "person",
      name: "Ivan Petrovich Sidorov",
      birthDate: null,
      nationalityCodes: [],
    },
  } as const;
  try {
    await publicScreen(person);
    await publicScreen.warmupSettled();
    evicted.current = true;
    expect(
      reasonsBySource((await publicScreen(person)).unwrap().lists)[reloading],
    ).toBe("warming");
    await held.promise;
    for (const _attempt of Array.from({ length: 3 })) {
      const during = (await publicScreen(person)).unwrap();
      expect(listOf(during.lists, "eu").status).toBe("possible-match");
      expect(reasonsBySource(during.lists)).toEqual({
        ...Object.fromEntries(
          sanctionsSourceIds().map((source) => [source, null]),
        ),
        [reloading]: "warming",
      });
    }
    evicted.current = false;
    gate.resolve(undefined);
    await publicScreen.warmupSettled();
    const after = (await publicScreen(person)).unwrap();
    expect(after.lists.every(({ status }) => status !== "unavailable")).toBe(
      true,
    );
  } finally {
    gate.resolve(undefined);
    await pool.close();
  }
});

test("a stalled read that ignores cancellation is never repeated and the editions behind it still load", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
  const stalling: SanctionsSource = "us-sdn";
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const landed = Promise.withResolvers<undefined>();
  const signals: AbortSignal[] = [];
  const reads = { started: 0, outstanding: 0, peak: 0 };
  const publicScreen = createPublicSanctionsScreening({
    pool,
    clock,
    reportFailure: (report) => {
      reports.push(report);
    },
    loadEntries: async (options) => {
      if (options.edition.id !== editionIds.get(stalling)) {
        return await loadEditionEntries(options);
      }
      reads.started += 1;
      reads.outstanding += 1;
      reads.peak = Math.max(reads.peak, reads.outstanding);
      signals.push(options.signal ?? panic("A warmup read needs a signal"));
      started.resolve(undefined);
      // Ignores its abort signal, like a driver call already on the wire.
      await release.promise;
      const entries = await loadEditionEntries({
        db: options.db,
        edition: options.edition,
      });
      reads.outstanding -= 1;
      landed.resolve(undefined);
      return entries;
    },
  });
  const ask = async () =>
    (await publicScreen(publicProps("A Completely Distant Name"))).unwrap();
  try {
    await ask();
    await started.promise;
    const behind = sanctionsSourceIds().slice(
      sanctionsSourceIds().indexOf(stalling) + 1,
    );
    expect(behind.length).toBeGreaterThan(0);
    const waiting = reasonsBySource((await ask()).lists);
    for (const source of [stalling, ...behind]) {
      expect(waiting[source]).toBe("warming");
    }
    expect(clock.pending()).toEqual([SANCTIONS_WARM_READ_STALL_MS]);
    clock.advance(SANCTIONS_WARM_READ_STALL_MS);
    await publicScreen.warmupSettled();
    expect(signals.at(0)?.aborted).toBe(true);
    expect(reasonsBySource((await ask()).lists)).toEqual({
      ...Object.fromEntries(
        sanctionsSourceIds().map((source) => [source, null]),
      ),
      [stalling]: "load-failed",
    });
    // Retries wait on the same unfinished read instead of starting another.
    for (const wait of [
      SANCTIONS_WARM_RETRY_MS.initial,
      SANCTIONS_WARM_RETRY_MS.initial * 2,
    ]) {
      clock.advance(wait);
      expect(reasonsBySource((await ask()).lists)[stalling]).toBe("warming");
      clock.advance(SANCTIONS_WARM_READ_STALL_MS);
      await publicScreen.warmupSettled();
    }
    expect(reads).toEqual({ started: 1, outstanding: 1, peak: 1 });
    expect(
      reports.map(({ stage, reason, source }) => ({ stage, reason, source })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        stage: "public-warmup",
        reason: "read-stalled",
        source: stalling,
      })),
    );
    // The read lands during the backoff; the next attempt takes its entries.
    release.resolve(undefined);
    await landed.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    clock.advance(SANCTIONS_WARM_RETRY_MS.initial * 4);
    await ask();
    await publicScreen.warmupSettled();
    expect((await ask()).status).toBe("clear");
    expect(reads).toEqual({ started: 1, outstanding: 0, peak: 1 });
  } finally {
    release.resolve(undefined);
    await pool.close();
  }
});

test("a request while the warmup indexes still answers within the request deadline", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const indexing = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async (work, options) => {
        if (options?.deadlineMs === SANCTIONS_WARM_STALL_MS) {
          // Hold the warmup inside its indexing step.
          indexing.resolve(undefined);
          await release.promise;
        }
        return await pool.run(work, options);
      },
    },
    clock,
  });
  try {
    await publicScreen(publicProps("A Completely Distant Name"));
    await indexing.promise;
    // Each request's own freshness read never answers.
    let stalledReads = 0;
    const stalledDb = async () => {
      stalledReads += 1;
      return await new Promise<never>(() => {});
    };
    for (const _attempt of Array.from({ length: 4 })) {
      const pending = publicScreen({
        ...publicProps("A Completely Distant Name"),
        db: stalledDb,
      });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      clock.advance(SANCTIONS_MATCHER_CONFIG.deadlineMs);
      const answer = (await pending).unwrap();
      expect(answer.status).toBe("unavailable");
      expect(answer.lists.every(({ reason }) => reason === "warming")).toBe(
        true,
      );
    }
    // Reads the deadline gave up on stay bounded while the build runs.
    expect(stalledReads).toBe(SANCTIONS_MATCHER_CONFIG.poolSizeMax);
  } finally {
    release.resolve(undefined);
    await pool.close();
  }
});

test("editions asked for while a pass loads, and after it ends, reload end to end", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const evicted = new Set<SanctionsSource>();
  const reads = new Map<SanctionsSource, number>();
  const held = { source: null as SanctionsSource | null };
  const reading = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async (work, options) =>
        await pool.run(
          async (session) =>
            await work({
              ...session,
              // As if a newer edition replaced the loaded one.
              hasEdition: (source, editionId) =>
                !evicted.has(source) && session.hasEdition(source, editionId),
            }),
          options,
        ),
    },
    clock,
    loadEntries: async (options) => {
      const entries = await loadEditionEntries(options);
      const source = entries.at(0)?.source ?? panic("Missing fixture entry");
      reads.set(source, (reads.get(source) ?? 0) + 1);
      if (source === held.source) {
        reading.resolve(undefined);
        await release.promise;
      }
      // Loaded again: the matcher holds it once more.
      evicted.delete(source);
      return entries;
    },
  });
  const ask = async () =>
    await publicScreen(publicProps("A Completely Distant Name"));
  try {
    await ask();
    await publicScreen.warmupSettled();
    // During: the pass is on its only edition when a second one is asked for.
    held.source = "uk";
    evicted.add("uk");
    await ask();
    await reading.promise;
    evicted.add("ch");
    await ask();
    release.resolve(undefined);
    await publicScreen.warmupSettled();
    expect(reads.get("uk")).toBe(2);
    expect(reads.get("ch")).toBe(2);
    // After: the pass has ended; the next ask starts a new one by itself.
    evicted.add("eu");
    await ask();
    await publicScreen.warmupSettled();
    expect(reads.get("eu")).toBe(2);
    expect((await ask()).unwrap().status).toBe("clear");
    expect(
      sanctionsSourceIds()
        .filter((source) => !["uk", "ch", "eu"].includes(source))
        .map((source) => reads.get(source)),
    ).toEqual(
      sanctionsSourceIds()
        .filter((source) => !["uk", "ch", "eu"].includes(source))
        .map(() => 1),
    );
  } finally {
    release.resolve(undefined);
    await pool.close();
  }
});

test("an edition asked for in the instant a pass ends still loads without another request", async () => {
  const base = createMatcherTestClock();
  // Fires once, from inside the pass's last look: its microtask runs after
  // the pass returns and before the pass's own settlement callbacks.
  const trap = { looks: 0, action: null as (() => void) | null };
  const clock = {
    ...base,
    now: () => {
      if (trap.action !== null) {
        trap.looks += 1;
        // The 1st call after the read is the load timing; the 2nd is the look.
        if (trap.looks === 2) {
          const action = trap.action;
          trap.action = null;
          queueMicrotask(action);
        }
      }
      return base.now();
    },
  };
  const pool = createSanctionsMatcherPool({ clock: base });
  const evicted = new Set<SanctionsSource>();
  const reads = new Map<SanctionsSource, number>();
  const editions = new Map(
    (await readSanctionsFreshness({ db: requestDb, now: FRESH_NOW })).flatMap(
      ({ source, edition }) => (edition === null ? [] : [[source, edition]]),
    ),
  );
  let armed = false;
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async (work, options) =>
        await pool.run(
          async (session) =>
            await work({
              ...session,
              hasEdition: (source, editionId) =>
                !evicted.has(source) && session.hasEdition(source, editionId),
            }),
          options,
        ),
    },
    clock,
    loadEntries: async (options) => {
      const entries = await loadEditionEntries(options);
      const source = entries.at(0)?.source ?? panic("Missing fixture entry");
      reads.set(source, (reads.get(source) ?? 0) + 1);
      // Evicted lists stay evicted, so each read is followed by a real index.
      if (armed && source === "uk") {
        armed = false;
        trap.action = () => {
          evicted.add("ch");
          publicScreen.warmupWant(
            requestDb,
            "ch",
            editions.get("ch") ?? panic("Missing ch edition"),
          );
        };
      }
      return entries;
    },
  });
  try {
    await publicScreen(publicProps("A Completely Distant Name"));
    await publicScreen.warmupSettled();
    armed = true;
    evicted.add("uk");
    await publicScreen(publicProps("A Completely Distant Name"));
    await publicScreen.warmupSettled();
    expect(trap.action).toBeNull();
    expect(reads.get("uk")).toBe(2);
    // Before the fix, this pass had ended without loading ch.
    expect(reads.get("ch")).toBe(2);
  } finally {
    await pool.close();
  }
});

test("a request that times out queued behind an index build answers warming without a failure report", async () => {
  const clock = createMatcherTestClock();
  const pool = createSanctionsMatcherPool({ clock });
  const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
  const evicted = new Set<SanctionsSource>();
  const readGate = Promise.withResolvers<undefined>();
  const indexing = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const state = { gateReads: false, queueNext: false };
  const publicScreen = createPublicSanctionsScreening({
    pool: {
      ...pool,
      run: async <T>(
        work: (session: SanctionsMatcherSession) => Promise<T>,
        options?: { deadlineMs?: number; onSettled?: () => void },
      ): Promise<MatcherWorkOutcome<T>> => {
        if (
          options?.deadlineMs === SANCTIONS_WARM_STALL_MS &&
          state.gateReads
        ) {
          indexing.resolve(undefined);
          await release.promise;
        } else if (state.queueNext) {
          // This request looked before the build began, then waited behind it.
          state.queueNext = false;
          readGate.resolve(undefined);
          await indexing.promise;
          return { status: "unavailable", cause: "deadline" };
        }
        return await pool.run(
          async (session) =>
            await work({
              ...session,
              hasEdition: (source, editionId) =>
                !evicted.has(source) && session.hasEdition(source, editionId),
            }),
          options,
        );
      },
    },
    clock,
    reportFailure: (report) => {
      reports.push(report);
    },
    loadEntries: async (options) => {
      const entries = await loadEditionEntries(options);
      if (state.gateReads && entries.at(0)?.source === "uk") {
        await readGate.promise;
      }
      return entries;
    },
  });
  try {
    await publicScreen(publicProps("A Completely Distant Name"));
    await publicScreen.warmupSettled();
    state.gateReads = true;
    evicted.add("uk");
    await publicScreen(publicProps("A Completely Distant Name"));
    state.queueNext = true;
    const answer = (
      await publicScreen(publicProps("A Completely Distant Name"))
    ).unwrap();
    expect(answer.lists.every(({ reason }) => reason === "warming")).toBe(true);
    expect(reports.filter(({ stage }) => stage === "whole-screening")).toEqual(
      [],
    );
  } finally {
    readGate.resolve(undefined);
    release.resolve(undefined);
    await pool.close();
  }
});

test.each(["entries-read", "short-read"] as const)(
  "one list failing on %s does not block the other six and retries with backoff",
  async (fault) => {
    const clock = createMatcherTestClock();
    const pool = createSanctionsMatcherPool({ clock });
    const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
    const reads = new Map<SanctionsSource, number>();
    const failing: SanctionsSource = "uk";
    const publicScreen = createPublicSanctionsScreening({
      pool,
      clock,
      reportFailure: (report) => {
        reports.push(report);
      },
      loadEntries: async (options) => {
        const entries = await loadEditionEntries(options);
        const source = entries.at(0)?.source ?? panic("Missing fixture entry");
        const attempt = (reads.get(source) ?? 0) + 1;
        reads.set(source, attempt);
        if (source === failing && attempt <= 2) {
          if (fault === "entries-read") {
            throw new TypeError("Private Test Identity");
          }
          return entries.slice(1);
        }
        return entries;
      },
    });
    const ask = async () =>
      (await publicScreen(publicProps("A Completely Distant Name"))).unwrap();
    const failures = () =>
      reports.map(({ stage, reason, source }) => ({ stage, reason, source }));
    const others = Object.fromEntries(
      sanctionsSourceIds()
        .filter((source) => source !== failing)
        .map((source) => [source, null]),
    );
    try {
      await ask();
      await publicScreen.warmupSettled();
      expect(reasonsBySource((await ask()).lists)).toEqual({
        ...others,
        [failing]: "load-failed",
      });
      // Waiting out the backoff answers from the other lists without new reports.
      expect(reasonsBySource((await ask()).lists)).toEqual({
        ...others,
        [failing]: "load-failed",
      });
      expect(failures()).toEqual([
        { stage: "public-warmup", reason: fault, source: failing },
      ]);
      clock.advance(SANCTIONS_WARM_RETRY_MS.initial - 1);
      expect(reasonsBySource((await ask()).lists)[failing]).toBe("load-failed");
      clock.advance(1);
      expect(reasonsBySource((await ask()).lists)[failing]).toBe("warming");
      await publicScreen.warmupSettled();
      expect(failures()).toHaveLength(2);
      // The second failure doubles the wait.
      clock.advance(SANCTIONS_WARM_RETRY_MS.initial);
      expect(reasonsBySource((await ask()).lists)[failing]).toBe("load-failed");
      clock.advance(SANCTIONS_WARM_RETRY_MS.initial);
      expect(reasonsBySource((await ask()).lists)[failing]).toBe("warming");
      await publicScreen.warmupSettled();
      const recovered = await ask();
      expect(recovered.status).toBe("clear");
      expect(failures()).toHaveLength(2);
      expect(Object.fromEntries(reads)).toEqual({
        ...Object.fromEntries(Object.keys(others).map((source) => [source, 1])),
        [failing]: 3,
      });
      expect(JSON.stringify(reports)).not.toContain(
        "A Completely Distant Name",
      );
    } finally {
      await pool.close();
    }
  },
);

test.each(["hang", "crash"] as const)(
  "a worker %s while loading fails only its edition and never answers clear",
  async (fault) => {
    const entered = Promise.withResolvers<undefined>();
    const crashed = Promise.withResolvers<undefined>();
    const { port1, port2 } = new MessageChannel();
    port1.once("message", () => {
      entered.resolve(undefined);
    });
    const clock = createMatcherTestClock();
    const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
    let spawned = 0;
    const pool = createSanctionsMatcherPool({
      clock,
      createWorker: () => {
        spawned += 1;
        if (spawned > 1) {
          return new Worker(
            new URL("sanctions-matcher-worker.ts", import.meta.url),
          );
        }
        const worker = new Worker(
          new URL("test-fixtures/matcher-fault-worker.ts", import.meta.url),
          {
            workerData: { fault, acknowledgement: port2 },
            transferList: [port2],
          },
        );
        worker.once("exit", () => {
          crashed.resolve(undefined);
        });
        return worker;
      },
    });
    const publicScreen = createPublicSanctionsScreening({
      pool,
      clock,
      reportFailure: (report) => {
        reports.push(report);
      },
    });
    const ask = async () =>
      (await publicScreen(publicProps("A Completely Distant Name"))).unwrap();
    try {
      expect((await ask()).status).toBe("unavailable");
      await entered.promise;
      if (fault === "hang") {
        // The stall limit fails the warm lease, then the bounded reply grace
        // retires the worker that never answered.
        expect(clock.pending()).toEqual([SANCTIONS_WARM_STALL_MS]);
        clock.advance(SANCTIONS_WARM_STALL_MS);
        expect(clock.pending()).toEqual([SANCTIONS_MATCHER_REPLY_GRACE_MS]);
        clock.advance(SANCTIONS_MATCHER_REPLY_GRACE_MS);
      } else {
        await crashed.promise;
      }
      await publicScreen.warmupSettled();
      const partial = await ask();
      const failed = partial.lists.filter(
        ({ status }) => status === "unavailable",
      );
      expect(failed.map(({ reason }) => reason)).toEqual(["load-failed"]);
      expect(
        partial.lists.filter(({ status }) => status === "clear"),
      ).toHaveLength(sanctionsSourceIds().length - 1);
      expect(reports).toMatchObject([
        {
          stage: "public-warmup",
          reason: fault === "hang" ? "deadline" : "worker-exit",
          source: failed.at(0)?.source,
        },
      ]);
      clock.advance(SANCTIONS_WARM_RETRY_MS.initial);
      expect((await ask()).status).toBe("unavailable");
      await publicScreen.warmupSettled();
      expect((await ask()).status).toBe("clear");
      expect(spawned).toBe(2);
    } finally {
      await pool.close();
      port1.close();
      port2.close();
    }
  },
);

test.each(["matcher-unavailable", "operation"] as const)(
  "list fallback reports %s and never reports a clear result",
  async (reason) => {
    const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
    const result = await screenSanctionsSubject({
      db: requestDb,
      subject: {
        type: "organization",
        name: "Private Test Identity",
        identifiers: [],
      },
      practiceJurisdictions: [],
      now: FRESH_NOW,
      reportFailure: (report) => {
        reports.push(report);
      },
      matcher: async () => {
        if (reason === "matcher-unavailable") {
          return Result.err({
            code: "load-failed",
            stage: "list-screening",
            reason,
          } as const);
        }
        throw new TypeError("Synthetic Company");
      },
    });
    expect(
      result
        .unwrap()
        .lists.every(
          (list) =>
            list.status === "unavailable" && list.reason === "load-failed",
        ),
    ).toBe(true);
    expect(
      reports.map(({ stage, reason: cause, source }) => ({
        stage,
        reason: cause,
        source,
      })),
    ).toEqual(
      result.unwrap().lists.map(({ source }) => ({
        stage: "list-screening",
        reason,
        source,
      })),
    );
  },
);

test("a bounded scan with no matches is incomplete and keeps its screened edition", async () => {
  const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
  const metricLines: string[] = [];
  setMetricLineSinkForTesting((line) => {
    metricLines.push(line);
  });
  try {
    const result = await screenSanctionsSubject({
      db: requestDb,
      subject: {
        type: "organization",
        name: "Synthetic Company",
        identifiers: [],
      },
      practiceJurisdictions: [],
      now: FRESH_NOW,
      reportFailure: (report) => {
        reports.push(report);
      },
      matcher: async ({ query }) =>
        Result.ok({
          ...screen(buildScreeningIndex([]), query, {
            cutoff: DEFAULT_CUTOFF,
          }).unwrap(),
          truncated: true,
        }),
    });
    expect(result.unwrap().status).toBe("incomplete");
    for (const list of result.unwrap().lists) {
      expect(list).toMatchObject({
        status: "incomplete",
        reason: null,
        truncated: true,
        totalMatches: 0,
        possibleMatches: [],
      });
      expect(list.editionId).not.toBeNull();
      expect(list.verifiedAt).not.toBeNull();
    }
    const metrics = metricLines.map((line) => {
      const metric: MetricLine = JSON.parse(line);
      return metric;
    });
    expect(metrics).toHaveLength(sanctionsSourceIds().length);
    expect(metrics.map(({ source, outcome }) => [source, outcome])).toEqual(
      sanctionsSourceIds().map((source) => [source, "incomplete"]),
    );
    expect(JSON.stringify(metrics)).not.toContain("Synthetic Company");
    expect(reports).toEqual([]);
  } finally {
    resetMetricLineSinkForTesting();
  }
});

test("freshness read fallback observes its cause before answering all lists unavailable", async () => {
  const fault = Object.assign(new TypeError("Private Test Identity"), {
    code: "42501",
  });
  const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
  const result = await screenSanctionsSubject({
    db: async () => {
      throw fault;
    },
    subject: {
      type: "organization",
      name: "Private Test Identity",
      identifiers: [],
    },
    practiceJurisdictions: [],
    reportFailure: (report) => {
      reports.push(report);
    },
  });
  expect(
    result
      .unwrap()
      .lists.every(
        (list) =>
          list.status === "unavailable" && list.reason === "load-failed",
      ),
  ).toBe(true);
  expect(reports).toHaveLength(1);
  expect(reports.at(0)).toMatchObject({
    stage: "whole-screening",
    reason: "freshness-read",
  });
  expect(
    readEvidence(reports.at(0)?.error).nodes.some(
      ({ code }) => code === "42501",
    ),
  ).toBe(true);
});

test("work exhaustion reports its list and returns an incomplete screened result", async () => {
  const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
  const healthy = await warmedIndexCache();
  const result = await screenSanctionsSubject({
    db: requestDb,
    subject: {
      type: "organization",
      name: "Blue Meadow Bakery",
      identifiers: ["12345"],
    },
    practiceJurisdictions: [],
    now: FRESH_NOW,
    reportFailure: (report) => {
      reports.push(report);
    },
    indexCache: {
      ...healthy,
      get: (props) => {
        const loaded = healthy.get(props);
        if (loaded.isErr() || props.source !== "eu") {
          return loaded;
        }
        const built = loaded.value.index;
        const index = {
          ...built,
          names: {
            ...built.names,
            entities: {
              nativeBytes: built.names.entities.nativeBytes,
              postingCount: built.names.entities.postingCount,
              toBytes: () => built.names.entities.toBytes(),
              search: (query, params) => {
                const exhausted = built.names.entities.search(query, {
                  ...params,
                  maxCost: 0,
                });
                expect(exhausted.exhausted).toBe(true);
                return exhausted;
              },
            },
          },
        } satisfies ScreeningIndex;
        const reached = screen(
          index,
          {
            name: "Blue Meadow Bakery",
            entityType: "organisation",
            identifiers: ["12345"],
          },
          { cutoff: DEFAULT_CUTOFF },
        );
        expect(reached.isErr() && reached.error.code).toBe("work-limit");
        return Result.ok({ index, edition: loaded.value.edition });
      },
    },
  });
  const eu = listOf(result.unwrap().lists, "eu");
  expect(eu).toMatchObject({
    status: "incomplete",
    reason: null,
    truncated: true,
    totalMatches: 0,
    possibleMatches: [],
  });
  expect(eu.editionId).not.toBeNull();
  expect(eu.publishedAt).not.toBeNull();
  expect(eu.verifiedAt).not.toBeNull();
  expect(result.unwrap().status).toBe("incomplete");
  expect(reports).toEqual([
    { stage: "list-screening", reason: "work-limit", source: "eu" },
  ]);
});

test("public matcher work exhaustion returns incomplete without pool failure or warmup", async () => {
  const poolReports: Parameters<typeof reportSanctionsScreeningFailure>[0][] =
    [];
  const reports: Parameters<typeof reportSanctionsScreeningFailure>[0][] = [];
  const pool = createSanctionsMatcherPool({
    clock: createMatcherTestClock(),
    reportFailure: (report) => {
      poolReports.push(report);
    },
  });
  let leases = 0;
  const publicScreen = createPublicSanctionsScreening({
    reportFailure: (report) => {
      reports.push(report);
    },
    pool: {
      ...pool,
      run: async (work, options) => {
        leases += 1;
        return await pool.run(
          async (session) =>
            await work({
              ...session,
              hasEdition: () => true,
              match: async () => ({ status: "work-limit" }),
            }),
          options,
        );
      },
    },
    loadEntries: async () => {
      throw new TypeError("A cached edition must not reload");
    },
  });
  try {
    const result = await publicScreen({
      db: requestDb,
      subject: {
        type: "organization",
        name: "Synthetic Company",
        identifiers: [],
      },
      practiceJurisdictions: [],
      now: FRESH_NOW,
    });
    for (const list of result.unwrap().lists) {
      expect(list).toMatchObject({
        status: "incomplete",
        reason: null,
        truncated: true,
      });
    }
    expect(reports).toEqual(
      sanctionsSourceIds().map((source) => ({
        stage: "list-screening",
        reason: "work-limit",
        source,
      })),
    );
    expect(poolReports).toEqual([]);
    expect(leases).toBe(1);
  } finally {
    await pool.close();
  }
});

const boundaryFaults = {
  "worker-create": "worker-create",
  "worker-error": "worker-error",
  "worker-exit": "worker-exit",
  "worker-send": "worker-send",
  "worker-reply": "worker-reply",
  operation: "operation",
  "worker-retire": "worker-retire",
  deadline: "deadline",
  closed: "closed",
  admission: "admission",
  "work-limit": "work-limit",
} as const satisfies {
  [Cause in SanctionsMatcherFailureCause | "work-limit"]: Cause;
};

test.each(Object.values(boundaryFaults))(
  "public boundary owns capture for %s and canceled work emits no later reports",
  async (fault) => {
    const logs = installRecordingLogger();
    const analytics = installRecordingAnalytics();
    const clock = createMatcherTestClock();
    const held = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const settled = Promise.withResolvers<undefined>();
    const cause = new TypeError("Boundary fault sentinel");
    const workers: EventEmitter[] = [];
    let creations = 0;
    const pool = createSanctionsMatcherPool({
      size: 1,
      clock,
      createWorker: () => {
        creations += 1;
        if (fault === "worker-create" && creations === 1) {
          throw cause;
        }
        // oxlint-disable-next-line unicorn/prefer-event-target -- Implements node Worker on/once/off for deterministic fault delivery.
        const worker = new EventEmitter();
        workers.push(worker);
        return asTestRaw<Worker>(
          Object.assign(worker, {
            unref: () => {},
            terminate: async () => {
              if (fault === "worker-retire") {
                throw cause;
              }
              return 0;
            },
            postMessage: (message: SanctionsMatcherMessage) => {
              if (fault === "deadline" || fault === "closed") {
                // Owe the reply: the lease ends by its deadline or by closing.
                started.resolve(undefined);
                return;
              }
              if (fault === "worker-send") {
                throw cause;
              }
              if (fault === "worker-error") {
                worker.emit("error", cause);
                return;
              }
              if (fault === "worker-exit") {
                worker.emit("exit", 1);
                return;
              }
              if (fault === "worker-reply") {
                worker.emit("message", {
                  status: "unavailable",
                } satisfies SanctionsMatcherReply);
                return;
              }
              const response =
                message.type === "entries"
                  ? ({ status: "entries-loaded" } as const)
                  : ({ status: "work-limit" } as const);
              worker.emit("message", response satisfies SanctionsMatcherReply);
            },
          }),
        );
      },
    });
    const blockers: Promise<unknown>[] = [];
    if (fault === "admission") {
      for (const _slot of Array.from({ length: 3 })) {
        blockers.push(
          pool.run(async () => {
            await held.promise;
            return null;
          }),
        );
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    }
    const publicScreen = createPublicSanctionsScreening({
      pool: {
        ...pool,
        run: async <T>(
          work: (session: SanctionsMatcherSession) => Promise<T>,
          options?: { deadlineMs?: number; onSettled?: () => void },
        ): Promise<MatcherWorkOutcome<T>> => {
          // Isolate foreground reporting from the separately tested warmup:
          // its lease settles as loaded, which is the value its caller
          // expects but cannot be typed against `T` here.
          if (options?.deadlineMs === SANCTIONS_WARM_STALL_MS) {
            return asTestRaw<MatcherWorkOutcome<T>>({
              status: "completed",
              value: Result.ok(undefined),
            });
          }
          return await pool.run(
            async (session) => {
              if (fault === "operation" || fault === "worker-retire") {
                throw cause;
              }
              // Warm editions: the request itself reaches the worker.
              return await work({ ...session, hasEdition: () => true });
            },
            {
              onSettled: () => {
                settled.resolve(undefined);
              },
            },
          );
        },
      },
    });
    try {
      const pending = publicScreen({
        db: requestDb,
        subject: {
          type: "organization",
          name: "Synthetic Company",
          identifiers: [],
        },
        practiceJurisdictions: [],
        now: FRESH_NOW,
      });
      if (fault === "deadline" || fault === "closed") {
        await started.promise;
        if (fault === "deadline") {
          clock.advance(SANCTIONS_MATCHER_CONFIG.deadlineMs);
        } else {
          await pool.close();
        }
      }
      const result = (await pending).unwrap();
      expect(result.status).toBe(
        fault === "work-limit" ? "incomplete" : "unavailable",
      );
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const anticipated = [
        "deadline",
        "closed",
        "admission",
        "work-limit",
      ].some((failureCause) => failureCause === fault);
      const expectedCaptures = anticipated ? 0 : 1;
      expect(analytics.exceptions()).toHaveLength(expectedCaptures);
      expect(logs.at("ERROR")).toHaveLength(expectedCaptures);
      const boundary = logs.records.filter(
        ({ message }) => message === "sanctions.screening_failed",
      );
      if (fault === "work-limit") {
        expect(boundary).toHaveLength(sanctionsSourceIds().length);
        expect(
          boundary.map(({ attributes }) => [
            attributes?.["stage"],
            attributes?.["phase"],
            attributes?.["source"],
          ]),
        ).toEqual(
          sanctionsSourceIds().map((source) => [
            "list-screening",
            "work-limit",
            source,
          ]),
        );
        expect(
          result.lists.every(({ status }) => status === "incomplete"),
        ).toBe(true);
      } else {
        expect(boundary.length).toBeGreaterThan(0);
      }
      if (
        [
          "worker-create",
          "worker-error",
          "worker-send",
          "operation",
          "worker-retire",
        ].some((withCause) => withCause === fault)
      ) {
        expect(
          boundary.some(({ attributes }) =>
            Object.values(attributes ?? {}).includes("TypeError"),
          ),
        ).toBe(true);
      }
      expect(
        boundary.every(
          ({ attributes }) =>
            attributes?.["failure.grade"] ===
            (expectedCaptures === 0 ? "anticipated" : "defect"),
        ),
      ).toBe(true);
      const count = logs.records.length;
      held.resolve(undefined);
      await settled.promise;
      await Promise.all(blockers);
      if (fault !== "worker-create") {
        workers.at(0)?.emit("error", cause);
        workers.at(0)?.emit("exit", 1);
      }
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (fault !== "work-limit" && fault !== "admission") {
        expect(logs.records).toHaveLength(count);
      }
      expect(
        JSON.stringify({ logs: logs.records, analytics: analytics.events }),
      ).not.toContain(cause.message);
    } finally {
      held.resolve(undefined);
      await pool.close();
      logs.restore();
      analytics.restore();
    }
  },
);
