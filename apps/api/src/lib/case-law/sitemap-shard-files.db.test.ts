import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";

import { compareCodeUnit } from "@stll/collation";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  BackfillLockWaitError,
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import { CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL } from "@/api/db/corpus-schema-lane";
import {
  caseLawDecisions,
  caseLawSitemapChanges,
  caseLawSitemapShardFiles,
  caseLawSitemapShards,
  caseLawSources,
  databaseBackfillStates,
  publishedCaseLawDecisions,
  schedulerJobs,
  systemAuditRuns,
} from "@/api/db/schema";
import {
  listedShardFileQuery,
  listSitemapShardDecisionsHandler,
} from "@/api/handlers/case-law/decisions/sitemap";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import * as sitemapShardFile from "@/api/lib/case-law/sitemap-shard-file";
import {
  decodeSitemapShardBody,
  encodeSitemapShardBody,
  SITEMAP_SHARD_BUILDS,
  SITEMAP_SHARD_FILE_FORMAT,
  sitemapShardFileFormat,
} from "@/api/lib/case-law/sitemap-shard-file";
import type {
  SitemapShardBody,
  SitemapShardBuilds,
  SitemapShardEvidence,
} from "@/api/lib/case-law/sitemap-shard-file";
import {
  planCaseLawSitemapShardFileRenders,
  readSitemapShardFileBody,
  renderCaseLawSitemapShardFile,
  SITEMAP_SHARD_FILE_MAX_AGE_MS,
  SITEMAP_SHARD_FILE_PLAN_LIMIT,
  sitemapShardFileCandidatesSql,
  writeSitemapShardFile,
} from "@/api/lib/case-law/sitemap-shard-files";
import * as sitemapShardFiles from "@/api/lib/case-law/sitemap-shard-files";
import type { SitemapShardFileCandidate } from "@/api/lib/case-law/sitemap-shard-files";
import {
  invalidateCaseLawSitemapShardsTx,
  refreshCaseLawSitemapShards,
} from "@/api/lib/case-law/sitemap-shard-refresh";
import {
  SITEMAP_ALL_BUCKET,
  SITEMAP_WHOLE_COUNTRY,
} from "@/api/lib/case-law/sitemap-shard-sql";
import {
  foldCaseLawSitemapTouches,
  SITEMAP_TOUCH_FOLD_BATCH_LIMIT,
} from "@/api/lib/case-law/sitemap-touch-fold";
import { encodeCompactGzipJson } from "@/api/lib/gzip-json";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createCaseLawSitemapShardFilesTask,
  RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK,
} from "@/api/lib/scheduler/tasks/case-law-sitemap-shard-files";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { admitEveryLiveRead } from "@/api/tests/helpers/admit-live-read";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  indexedAccessPaths,
} from "@/api/tests/query-plans/plan-walker";

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 120_000;
const JOB_ID = SCHEDULER_BACKFILL_IDS.sitemapFiles;
const RENDERED_AT = new Date("2026-12-01T00:00:00.000Z");
/** A month no generated shard lists: where an alternate version lives. */
const ELSEWHERE_DATE = "1899-01-01";

let client: PGlite;
let db: ReturnType<typeof drizzle>;
let schedulerDb: SchedulerDb;
const sourceId = createSafeId<"caseLawSource">();

type RenderTransaction = Parameters<typeof renderCaseLawSitemapShardFile>[0];
type RefreshDb = Parameters<typeof refreshCaseLawSitemapShards>[0];

/**
 * The public reader, recording per transaction the lane tries it sends and
 * the relations its selects read from, so a test can tell a stored file
 * served in one read from a shard whose decisions were read.
 */
const recordingReader = () => {
  const transactions: string[][] = [];
  const relationName = (source: unknown): string => {
    if (source === caseLawSitemapShards) {
      return "shards";
    }
    if (source === publishedCaseLawDecisions) {
      return "decisions";
    }
    return "other";
  };
  const reader = async <T>(
    read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) =>
    await withPublicLawReaderRole(db, async (roleTx) => {
      // SAFETY: the role transaction supplies the select surface the reads use.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
      const tx = roleTx as unknown as CaseLawPublicReadTransaction;
      const sent: string[] = [];
      transactions.push(sent);
      return await read(
        new Proxy(tx, {
          get: (target, property, receiver) => {
            if (property === "execute") {
              return async (query: Parameters<typeof target.execute>[0]) => {
                if (query === CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL) {
                  sent.push("lane");
                }
                return await target.execute(query);
              };
            }
            if (property === "select") {
              return (...args: Parameters<typeof target.select>) => {
                const builder = target.select(...args);
                return new Proxy(builder, {
                  get: (selected, method, selectedReceiver) => {
                    if (method === "from") {
                      return (source: Parameters<typeof selected.from>[0]) => {
                        sent.push(relationName(source));
                        return selected.from(source);
                      };
                    }
                    const value: unknown = Reflect.get(
                      selected,
                      method,
                      selectedReceiver,
                    );
                    return value;
                  },
                });
              };
            }
            const value: unknown = Reflect.get(target, property, receiver);
            return value;
          },
        }),
      );
    });
  // SAFETY: brand-only wrapper around the recording read transaction.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test database carries the production read boundary
  return { db: reader as unknown as CaseLawPublicReadDb, transactions };
};

type ShardPath = {
  year: string;
  month: string;
  bucket: string;
  country?: string;
};

/** Serve one shard as the route does, and how it was read. */
const serve = async ({ year, month, bucket, country = "cze" }: ShardPath) => {
  const reader = recordingReader();
  const response = await listSitemapShardDecisionsHandler(
    { country, year, month, bucket },
    reader.db,
    { admitLiveRead: admitEveryLiveRead },
  );
  const transactions = reader.transactions;
  const stored =
    transactions.length === 1 && transactions[0]?.join(",") === "shards";
  const live =
    transactions.length === 2 &&
    transactions[1]?.at(0) === "lane" &&
    transactions[1].includes("decisions");
  if (stored) {
    return { response, how: "stored" };
  }
  return { response, how: live ? "live" : "other" };
};

const noRenders = () => ({
  rendered: { missing: 0, stale: 0, outdated: 0, aged: 0 },
  superseded: 0,
  deleted: 0,
  refused: new Array<string>(),
});

/** Name the next shards to render, in their own transaction. */
const plan = async ({
  now = RENDERED_AT,
  limit = SITEMAP_SHARD_FILE_PLAN_LIMIT,
  skipped = [],
  deferred = [],
  builds = SITEMAP_SHARD_BUILDS,
}: {
  builds?: SitemapShardBuilds;
  now?: Date;
  limit?: number;
  skipped?: readonly string[];
  deferred?: readonly string[];
} = {}) =>
  await db.transaction(
    async (tx) =>
      await planCaseLawSitemapShardFileRenders(
        asTestRaw<RenderTransaction>(tx),
        { builds, deferred, limit, now, skipped },
      ),
  );

/**
 * Plan and render until a plan leaves nothing behind, each shard in its own
 * transaction, as consecutive runs would.
 */
/** A run's remaining time no render here comes near. */
const UNSPENT_RUN_MS = 60_000;

const renderAll = async ({
  now = RENDERED_AT,
  limit = SITEMAP_SHARD_FILE_PLAN_LIMIT,
  builds = SITEMAP_SHARD_BUILDS,
}: { builds?: SitemapShardBuilds; now?: Date; limit?: number } = {}) => {
  const totals = noRenders();
  for (let round = 0; round < 1000; round += 1) {
    // db-await-in-loop: consecutive plans, each its own transaction
    const planned = await plan({
      builds,
      now,
      limit,
      skipped: totals.refused,
    });
    totals.deleted += planned.deleted;
    for (const candidate of planned.candidates) {
      // db-await-in-loop: one transaction per shard, as the scheduled run renders them
      const rendered = await db.transaction(
        async (tx) =>
          await renderCaseLawSitemapShardFile(
            asTestRaw<RenderTransaction>(tx),
            { candidate, now, remainingMs: () => UNSPENT_RUN_MS },
          ),
      );
      if (rendered.outcome === "written") {
        totals.rendered[candidate.reason] += 1;
      } else if (rendered.outcome === "superseded") {
        totals.superseded += 1;
      } else if (rendered.outcome === "refused") {
        totals.refused.push(candidate.key);
      } else {
        panic(`Shard ${candidate.key} timed out on an embedded Postgres`);
      }
    }
    if (!planned.full) {
      return totals;
    }
  }
  return panic("The renderer never drained");
};

/**
 * Retire every logged change, as a refresh that recounted those months would:
 * for shards a test lists itself.
 */
const drainChangeLog = async () => {
  await db.delete(caseLawSitemapChanges).where(sql`true`);
};

const refreshUntilDone = async () => {
  // SAFETY: the refresh reads and writes through the root handle's
  // transaction surface, which the PGlite handle provides.
  const refreshDb = asTestRaw<RefreshDb>(db);
  for (let run = 0; run < 1000; run += 1) {
    // db-await-in-loop: consecutive scheduler runs, each continuing from the rows still logged
    const outcome = await refreshCaseLawSitemapShards(refreshDb);
    const [left] = await db
      .select({ rows: sql<number>`count(*)::int` })
      .from(caseLawSitemapChanges);
    if (outcome.type === "refreshed" && (left?.rows ?? 0) === 0) {
      return;
    }
  }
  panic("The refresh never finished");
};

const foldAllTouches = async () => {
  for (let batch = 0; batch < 1000; batch += 1) {
    // db-await-in-loop: consecutive governed batches, each its own transaction
    const folded = await db.transaction(
      async (tx) =>
        await foldCaseLawSitemapTouches(
          asTestRaw<Parameters<typeof foldCaseLawSitemapTouches>[0]>(tx),
          SITEMAP_TOUCH_FOLD_BATCH_LIMIT,
        ),
    );
    if (folded.status === "empty") {
      return;
    }
  }
  panic("The touch queue never drained");
};

const files = async (year: string, month: string) =>
  await db
    .select({
      bucket: caseLawSitemapShardFiles.bucket,
      total: caseLawSitemapShardFiles.total,
      renderedAt: caseLawSitemapShardFiles.renderedAt,
    })
    .from(caseLawSitemapShardFiles)
    .where(
      and(
        eq(caseLawSitemapShardFiles.year, year),
        eq(caseLawSitemapShardFiles.month, month),
      ),
    )
    .orderBy(caseLawSitemapShardFiles.bucket);

const itemsOf = (response: Awaited<ReturnType<typeof serve>>["response"]) =>
  "items" in response ? response.items : panic("Expected a served shard");

// timeout: build the complete migration schema in embedded PostgreSQL once.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  schedulerDb = asTestRaw<SchedulerDb>(db);
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "sitemap-files" }));
  await db.insert(schedulerJobs).values({
    id: JOB_ID,
    description: "Sitemap file fixture",
    nextRunAt: new Date("2026-12-01T00:00:00Z"),
    schedule: { type: "interval", everyMs: 60_000 },
    task: RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK,
  });
}, DB_TEST_TIMEOUT_MS);
afterAll(async () => await client.close());

/** One generated document: its language versions, day and placement. */
const documentArbitrary = fc.record({
  languages: fc.subarray(["cs", "en", "de"], { minLength: 1 }),
  day: fc.integer({ min: 1, max: 28 }),
  // Its second version dated in another month, as an alternate the shard
  // lists without listing the version itself.
  alternateElsewhere: fc.boolean(),
  slug: fc.boolean(),
  grouped: fc.boolean(),
});
const monthArbitrary = fc.record({
  undated: fc.boolean(),
  documents: fc.array(documentArbitrary, { minLength: 1, maxLength: 10 }),
  // Where the month is cut, as positions on its sorted decision keys.
  cuts: fc.uniqueArray(fc.integer({ min: 1, max: 20 }), { maxLength: 3 }),
});

// timeout: each generated month is seeded, read live, rendered and read again on an embedded Postgres.
test(
  "a stored file answers exactly as the live read of the same shard state",
  async () => {
    const reached = { split: 0, undated: 0, alternates: 0, stored: 0 };
    let run = 0;
    await assertProperty(
      "a stored file answers exactly as the live read of the same shard state",
      fc.asyncProperty(monthArbitrary, async ({ undated, documents, cuts }) => {
        run += 1;
        const year = undated ? "undated" : String(1900 + run);
        const month = undated ? "00" : "05";
        const date = (day: number) =>
          undated ? null : `${year}-05-${String(day).padStart(2, "0")}`;
        let stamp = 0;
        const rows = documents.flatMap((document, index) =>
          document.languages.map((language, version) => {
            stamp += 1;
            return {
              id: createSafeId<"caseLawDecision">(),
              sourceId,
              caseNumber: `${String(index + 1)} Cdo ${String(run)}/2020`,
              slug: document.slug
                ? `cdo-${String(run)}-${String(index)}-${language}`
                : null,
              court: "Nejvyšší soud",
              country: "CZE",
              language,
              languageGroupKey:
                document.grouped || document.languages.length > 1
                  ? `group-${String(run)}-${String(index)}`
                  : null,
              decisionDate:
                version === 1 && document.alternateElsewhere
                  ? ELSEWHERE_DATE
                  : date(document.day),
              updatedAt: new Date(
                Date.UTC(2026, 0, 1) + stamp * 1000 + (stamp % 1000),
              ),
            };
          }),
        );
        await db.insert(caseLawDecisions).values(rows);
        // The month's keys in the date index's order: date, then id.
        const keys = rows
          .filter((row) => row.decisionDate !== ELSEWHERE_DATE)
          .map((row) => ({ date: row.decisionDate ?? "-infinity", id: row.id }))
          .toSorted(
            (a, b) =>
              compareCodeUnit(a.date, b.date) || compareCodeUnit(a.id, b.id),
          );
        const bounds = [
          ...new Set(cuts.filter((cut) => cut < keys.length)),
        ].toSorted((a, b) => a - b);
        const ranges =
          bounds.length === 0
            ? [{ bucket: SITEMAP_ALL_BUCKET, from: 0, to: keys.length }]
            : [0, ...bounds].map((from, position) => ({
                bucket: String(position).padStart(4, "0"),
                from,
                to: bounds[position] ?? keys.length,
              }));
        const bound = (position: number) => keys.at(position) ?? null;
        await db.insert(caseLawSitemapShards).values(
          ranges.map(({ bucket, from, to }) => ({
            country: "CZE",
            year,
            month,
            bucket,
            total: to - from,
            lastModifiedAt: RENDERED_AT,
            rangeStartDate: from === 0 ? null : (bound(from)?.date ?? null),
            rangeStartId: from === 0 ? null : (bound(from)?.id ?? null),
            rangeEndDate: to === keys.length ? null : (bound(to)?.date ?? null),
            rangeEndId: to === keys.length ? null : (bound(to)?.id ?? null),
          })),
        );
        // Listed by hand as a recount would list them, with its changes drained.
        await drainChangeLog();
        const live: Awaited<ReturnType<typeof serve>>["response"][] = [];
        for (const { bucket } of ranges) {
          // db-await-in-loop: one read per file, as a crawler fetches each
          const served = await serve({ year, month, bucket });
          expect(served.how).toBe("live");
          live.push(served.response);
        }
        const rendered = await renderAll();
        expect(rendered.rendered.missing).toBe(ranges.length);
        for (const [position, { bucket }] of ranges.entries()) {
          // db-await-in-loop: one read per file, as a crawler fetches each
          const served = await serve({ year, month, bucket });
          expect(served.how).toBe("stored");
          expect(served.response).toEqual(
            live[position] ?? panic("Each range was read live first"),
          );
          reached.stored += 1;
        }
        reached.split += ranges.length > 1 ? 1 : 0;
        reached.undated += undated ? 1 : 0;
        reached.alternates += live
          .flatMap((response) => itemsOf(response))
          .some((item) => item.languageAlternates.length > 0)
          ? 1
          : 0;
        await db
          .delete(caseLawSitemapShardFiles)
          .where(eq(caseLawSitemapShardFiles.country, "CZE"));
        await db
          .delete(caseLawSitemapShards)
          .where(eq(caseLawSitemapShards.country, "CZE"));
        await db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
      }),
      { numRuns: 12 },
    );
    // The generated months reached every class the property is about.
    expect(reached.split).toBeGreaterThan(0);
    expect(reached.undated).toBeGreaterThan(0);
    expect(reached.alternates).toBeGreaterThan(0);
    expect(reached.stored).toBeGreaterThan(12);
  },
  propertyTestTimeout(DB_TEST_TIMEOUT_MS * 3),
);

test("a stored body decodes to the value it was encoded from, and nothing else", () => {
  const decision = {
    id: createSafeId<"caseLawDecision">(),
    caseNumber: "1 Cdo 1/2020",
    slug: null,
    country: "CZE",
    court: "Nejvyšší soud",
    language: "cs",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const body = {
    items: [
      {
        ...decision,
        languageAlternates: [
          decision,
          {
            ...decision,
            id: createSafeId<"caseLawDecision">(),
            language: "en",
          },
        ],
      },
    ],
    limit: LIMITS.caseLawSitemapShardUrlLimit,
    nextCursor: null,
  } satisfies SitemapShardBody;
  expect(decodeSitemapShardBody(encodeSitemapShardBody(body))).toEqual(body);
  // Bytes of another shape, or no body at all, are not served.
  expect(
    decodeSitemapShardBody(
      encodeCompactGzipJson({
        ...body,
        items: body.items.map((item) => ({ ...item, extra: true })),
      }),
    ),
  ).toBeNull();
  expect(decodeSitemapShardBody(new TextEncoder().encode("{}"))).toBeNull();
});

const MONTH = { year: "2025", month: "05" } as const;
const ALL = { ...MONTH, bucket: SITEMAP_ALL_BUCKET } as const;

const decisionIn = (day: number, updatedAt: Date) => ({
  id: createSafeId<"caseLawDecision">(),
  sourceId,
  caseNumber: `${String(day)} Cdo 2025`,
  court: "Nejvyšší soud",
  country: "CZE",
  language: "cs",
  decisionDate: `2025-05-${String(day).padStart(2, "0")}`,
  updatedAt,
});

const shardOf = async (bucket: string) =>
  (
    await db
      .select()
      .from(caseLawSitemapShards)
      .where(
        and(
          eq(caseLawSitemapShards.year, MONTH.year),
          eq(caseLawSitemapShards.month, MONTH.month),
          eq(caseLawSitemapShards.bucket, bucket),
        ),
      )
  ).at(0) ?? panic(`Shard ${bucket} is not listed`);

// timeout: the refresh, the fold and the renderer each run several times on an embedded Postgres.
test(
  "a file is rendered again once a recount, a fold, a cut or a removal moves its shard",
  async () => {
    const first = decisionIn(3, new Date("2026-06-01T00:00:00.000Z"));
    const second = decisionIn(9, new Date("2026-06-02T00:00:00.000Z"));
    await db.insert(caseLawDecisions).values([first, second]);
    await refreshUntilDone();

    // Listed with no file: read live, then rendered and served stored.
    expect((await serve(ALL)).how).toBe("live");
    expect((await renderAll()).rendered).toEqual({
      missing: 1,
      stale: 0,
      outdated: 0,
      aged: 0,
    });
    const served = await serve(ALL);
    expect(served.how).toBe("stored");
    expect(itemsOf(served.response).map(({ id }) => id)).toEqual([
      first.id,
      second.id,
    ]);
    // A file rendered for the shard as it is now is not rendered again.
    expect(await renderAll()).toEqual(noRenders());

    // A recount discards its month's files with the rows. The new decision is
    // older than the month's newest, so only the count moves; the month is
    // read live until rendered again. Before the recount runs, the logged
    // change alone keeps the file from being served, and from being rendered.
    const before = await shardOf(SITEMAP_ALL_BUCKET);
    const third = decisionIn(20, new Date("2026-05-15T00:00:00.000Z"));
    await db.insert(caseLawDecisions).values(third);
    expect(await files(MONTH.year, MONTH.month)).toHaveLength(1);
    const pending = await serve(ALL);
    expect(pending.how).toBe("live");
    expect(itemsOf(pending.response)).toHaveLength(3);
    expect(await renderAll()).toEqual(noRenders());
    await refreshUntilDone();
    expect((await shardOf(SITEMAP_ALL_BUCKET)).lastModifiedAt).toEqual(
      before.lastModifiedAt,
    );
    expect((await shardOf(SITEMAP_ALL_BUCKET)).total).toBe(3);
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);
    const recounted = await serve(ALL);
    expect(recounted.how).toBe("live");
    expect(itemsOf(recounted.response)).toHaveLength(3);
    expect((await renderAll()).rendered).toEqual({
      missing: 1,
      stale: 0,
      outdated: 0,
      aged: 0,
    });
    const rerendered = await serve(ALL);
    expect(rerendered.how).toBe("stored");
    expect(rerendered.response).toEqual(recounted.response);

    // A file is served only for its row's count: a row whose count differs
    // from the file's is read live.
    const setTotal = async (total: number) =>
      await db
        .update(caseLawSitemapShards)
        .set({ total })
        .where(eq(caseLawSitemapShards.year, MONTH.year));
    await setTotal(4);
    expect((await serve(ALL)).how).toBe("live");
    await setTotal(3);
    expect((await serve(ALL)).how).toBe("stored");

    // A touch the fold raises the shard's last modification with, in place:
    // the fold deletes the file, and it is rendered again.
    const touchedAt = new Date("2026-07-01T00:00:00.000Z");
    await db
      .update(caseLawDecisions)
      .set({ updatedAt: touchedAt })
      .where(eq(caseLawDecisions.id, first.id));
    await foldAllTouches();
    expect((await shardOf(SITEMAP_ALL_BUCKET)).lastModifiedAt).toEqual(
      touchedAt,
    );
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);
    expect((await serve(ALL)).how).toBe("live");
    expect((await renderAll()).rendered.missing).toBe(1);
    expect((await serve(ALL)).how).toBe("stored");
    expect(
      itemsOf((await serve(ALL)).response).find(({ id }) => id === first.id)
        ?.updatedAt,
    ).toBe(touchedAt.toISOString());

    // Nothing in the row moved, but the file has aged past its maximum age.
    const [rendered] = await files(MONTH.year, MONTH.month);
    const renderedAt = rendered?.renderedAt ?? panic("Missing file");
    expect(
      await renderAll({
        now: new Date(renderedAt.getTime() + SITEMAP_SHARD_FILE_MAX_AGE_MS),
      }),
    ).toEqual(noRenders());
    const aged = new Date(
      renderedAt.getTime() + SITEMAP_SHARD_FILE_MAX_AGE_MS + 1,
    );
    expect((await renderAll({ now: aged })).rendered).toEqual({
      missing: 0,
      stale: 0,
      outdated: 0,
      aged: 1,
    });

    // A file in another build's format is not served, and is rendered again.
    await db
      .update(caseLawSitemapShardFiles)
      .set({ bodyFormat: "gzip-json-previous" })
      .where(eq(caseLawSitemapShardFiles.year, MONTH.year));
    expect((await serve(ALL)).how).toBe("live");
    expect((await renderAll({ now: aged })).rendered.stale).toBe(1);
    expect((await serve(ALL)).how).toBe("stored");
    expect(
      (await db.select().from(caseLawSitemapShardFiles)).map(
        ({ bodyFormat }) => bodyFormat,
      ),
    ).toEqual([SITEMAP_SHARD_FILE_FORMAT]);

    // Bytes that do not decode to a body are not served: the shard is read
    // live, and the file is rendered again once it ages.
    await db
      .update(caseLawSitemapShardFiles)
      .set({ body: Buffer.from("not a body") })
      .where(eq(caseLawSitemapShardFiles.year, MONTH.year));
    const unreadable = await serve(ALL);
    expect(unreadable.how).toBe("live");
    expect(itemsOf(unreadable.response)).toHaveLength(3);
    const later = new Date(aged.getTime() + SITEMAP_SHARD_FILE_MAX_AGE_MS + 1);
    expect((await renderAll({ now: later })).rendered.aged).toBe(1);
    expect((await serve(ALL)).how).toBe("stored");

    // A cut replaces the whole month by its ranges, as a recount does: the
    // whole month's file names no listed shard and goes, and each range is
    // read live until its own file is rendered.
    const all = await shardOf(SITEMAP_ALL_BUCKET);
    await db
      .delete(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.year, MONTH.year));
    await db.insert(caseLawSitemapShards).values([
      {
        ...all,
        bucket: "0000",
        total: 1,
        rangeEndDate: second.decisionDate,
        rangeEndId: second.id,
      },
      {
        ...all,
        bucket: "0001",
        total: 2,
        rangeStartDate: second.decisionDate,
        rangeStartId: second.id,
      },
    ]);
    expect((await serve(ALL)).response).toMatchObject({ code: 404 });
    expect((await serve({ ...MONTH, bucket: "0000" })).how).toBe("live");
    const recut = await renderAll({ now: aged });
    expect(recut.deleted).toBe(1);
    expect(recut.rendered.missing).toBe(2);
    expect(
      itemsOf((await serve({ ...MONTH, bucket: "0001" })).response).map(
        ({ id }) => id,
      ),
    ).toEqual([second.id, third.id]);

    // A recut that moves a boundary: the file no longer answers for the
    // range its shard names, so the shard is read live until rendered again.
    await db
      .update(caseLawSitemapShards)
      .set({ rangeStartDate: third.decisionDate, rangeStartId: third.id })
      .where(eq(caseLawSitemapShards.bucket, "0001"));
    const moved = await serve({ ...MONTH, bucket: "0001" });
    expect(moved.how).toBe("live");
    expect(itemsOf(moved.response).map(({ id }) => id)).toEqual([third.id]);
    expect((await renderAll({ now: aged })).rendered.stale).toBe(1);
    const renderedMoved = await serve({ ...MONTH, bucket: "0001" });
    expect(renderedMoved.how).toBe("stored");
    expect(renderedMoved.response).toEqual(moved.response);

    // A shard row a recount dropped takes its file with it.
    await db
      .delete(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.bucket, "0000"));
    expect((await renderAll({ now: aged })).deleted).toBe(1);
    expect(
      (await files(MONTH.year, MONTH.month)).map(({ bucket }) => bucket),
    ).toEqual(["0001"]);

    // A removal discards the country's files with its shards, so a later
    // recount listing the same range cannot serve a removed decision.
    await db.transaction(async (tx) => {
      await invalidateCaseLawSitemapShardsTx(testTransaction(tx), "CZE");
    });
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);
    await db
      .delete(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
  },
  DB_TEST_TIMEOUT_MS,
);

/** A decision of `year`-`month` in the fixture source, written at `updatedAt`. */
const decisionOn = ({
  year,
  month,
  day,
  updatedAt,
  language = "cs",
  languageGroupKey = null,
}: {
  year: string;
  month: string;
  day: number;
  updatedAt: Date;
  language?: string;
  languageGroupKey?: string | null;
}) => ({
  id: createSafeId<"caseLawDecision">(),
  sourceId,
  caseNumber: `${String(day)} Cdo ${year}`,
  court: "Nejvyšší soud",
  country: "CZE",
  language,
  languageGroupKey,
  decisionDate: `${year}-${month}-${String(day).padStart(2, "0")}`,
  updatedAt,
});

/** The listed shards' last modifications in `year`, by month. */
const lastModifiedIn = async (year: string) =>
  (
    await db
      .select({ lastModifiedAt: caseLawSitemapShards.lastModifiedAt })
      .from(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.year, year))
      .orderBy(caseLawSitemapShards.month)
  ).map(({ lastModifiedAt }) => lastModifiedAt.toISOString());

// timeout: the refresh, the fold and the renderer each run several times on an embedded Postgres.
test(
  "a fold deletes the file listing a touched decision, raised or not, an alternate in another month included",
  async () => {
    const MARCH = { year: "2024", month: "03", bucket: SITEMAP_ALL_BUCKET };
    const MAY = { year: "2024", month: "05", bucket: SITEMAP_ALL_BUCKET };
    const group = "sitemap-fold-drop-group";
    const listed = decisionOn({
      year: "2024",
      month: "03",
      day: 3,
      updatedAt: new Date("2026-06-01T00:00:00.000Z"),
      languageGroupKey: group,
    });
    // The month's newest decision, so a touch of `listed` raises nothing.
    const newest = decisionOn({
      year: "2024",
      month: "03",
      day: 9,
      updatedAt: new Date("2026-06-10T00:00:00.000Z"),
    });
    // The group's other version, in another month: listed under `listed`,
    // whose id is lower, as its language alternate.
    let alternateId = createSafeId<"caseLawDecision">();
    while (alternateId <= listed.id) {
      alternateId = createSafeId<"caseLawDecision">();
    }
    const alternate = {
      ...decisionOn({
        year: "2024",
        month: "04",
        day: 4,
        updatedAt: new Date("2026-06-01T00:00:00.000Z"),
        language: "en",
        languageGroupKey: group,
      }),
      id: alternateId,
    };
    const unrelated = decisionOn({
      year: "2024",
      month: "05",
      day: 1,
      updatedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const ids = [listed.id, newest.id, alternate.id, unrelated.id];
    await db
      .insert(caseLawDecisions)
      .values([listed, newest, alternate, unrelated]);
    try {
      await refreshUntilDone();
      await renderAll();
      expect(await files("2024", "03")).toHaveLength(1);
      expect(await files("2024", "04")).toEqual([]);
      expect(await files("2024", "05")).toHaveLength(1);
      expect((await serve(MARCH)).how).toBe("stored");
      const listedItem = async () =>
        itemsOf((await serve(MARCH)).response).find(
          ({ id }) => id === listed.id,
        ) ?? panic("The listed version is not served");

      // The listed version, touched below the month's newest: the shard's
      // last modification stays, and its file goes.
      const below = new Date("2026-06-05T00:00:00.000Z");
      await db
        .update(caseLawDecisions)
        .set({ updatedAt: below })
        .where(eq(caseLawDecisions.id, listed.id));
      const lastModifiedBefore = await lastModifiedIn("2024");
      await foldAllTouches();
      expect(await lastModifiedIn("2024")).toEqual(lastModifiedBefore);
      expect(await files("2024", "03")).toEqual([]);
      expect(await files("2024", "05")).toHaveLength(1);
      const touchedLive = await serve(MARCH);
      expect(touchedLive.how).toBe("live");
      expect((await listedItem()).updatedAt).toBe(below.toISOString());
      expect((await renderAll()).rendered.missing).toBe(1);
      const touchedStored = await serve(MARCH);
      expect(touchedStored.how).toBe("stored");
      expect(touchedStored.response).toEqual(touchedLive.response);

      // The alternate, in April, touched: the March file listing it goes.
      const alternateAt = new Date("2026-06-07T00:00:00.000Z");
      await db
        .update(caseLawDecisions)
        .set({ updatedAt: alternateAt })
        .where(eq(caseLawDecisions.id, alternate.id));
      await foldAllTouches();
      expect(await lastModifiedIn("2024")).toEqual(lastModifiedBefore);
      expect(await files("2024", "03")).toEqual([]);
      expect(await files("2024", "05")).toHaveLength(1);
      const alternateLive = await serve(MARCH);
      expect(alternateLive.how).toBe("live");
      expect(
        (await listedItem()).languageAlternates.find(
          ({ id }) => id === alternate.id,
        )?.updatedAt,
      ).toBe(alternateAt.toISOString());
      expect((await renderAll()).rendered.missing).toBe(1);
      const alternateStored = await serve(MARCH);
      expect(alternateStored.how).toBe("stored");
      expect(alternateStored.response).toEqual(alternateLive.response);
      expect((await serve(MAY)).how).toBe("stored");
    } finally {
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, ids));
      await refreshUntilDone();
      await renderAll();
    }
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the refresh and the renderer each run on an embedded Postgres.
test(
  "a render stops between its statements once the run's time is spent, and stores nothing",
  async () => {
    const MARCH = { year: "2023", month: "03" };
    const group = "sitemap-render-stop-group";
    const listed = decisionOn({
      ...MARCH,
      day: 3,
      updatedAt: new Date("2026-06-01T00:00:00.000Z"),
      languageGroupKey: group,
    });
    const alternate = decisionOn({
      ...MARCH,
      day: 4,
      updatedAt: new Date("2026-06-01T00:00:00.000Z"),
      language: "en",
      languageGroupKey: group,
    });
    const ids = [listed.id, alternate.id];
    await db.insert(caseLawDecisions).values([listed, alternate]);
    try {
      await refreshUntilDone();
      const candidate =
        (await plan()).candidates.find(
          ({ state }) =>
            state.year === MARCH.year && state.month === MARCH.month,
        ) ?? panic("The month is planned");
      // The render reads the month's decisions, then each batch of their
      // language groups, every statement only while the run has time left:
      // here the time ends after the decisions are read.
      let asked = 0;
      const stopped = await db.transaction(
        async (tx) =>
          await renderCaseLawSitemapShardFile(
            asTestRaw<RenderTransaction>(tx),
            {
              candidate,
              now: RENDERED_AT,
              remainingMs: () => {
                asked += 1;
                return asked === 1 ? UNSPENT_RUN_MS : 0;
              },
            },
          ),
      );
      expect(stopped).toEqual({ outcome: "stopped" });
      expect(asked).toBe(2);
      expect(await files(MARCH.year, MARCH.month)).toEqual([]);

      // The write is one of the statements: time that ends after the reads
      // stops the render before it, and nothing is stored.
      let checked = 0;
      const unwritten = await db.transaction(
        async (tx) =>
          await renderCaseLawSitemapShardFile(
            asTestRaw<RenderTransaction>(tx),
            {
              candidate,
              now: RENDERED_AT,
              remainingMs: () => {
                checked += 1;
                return checked <= 2 ? UNSPENT_RUN_MS : 0;
              },
            },
          ),
      );
      expect(unwritten).toEqual({ outcome: "stopped" });
      expect(checked).toBe(3);
      expect(await files(MARCH.year, MARCH.month)).toEqual([]);

      // With time left, every statement runs: the decisions, one batch and
      // the write.
      let ran = 0;
      const written = await db.transaction(
        async (tx) =>
          await renderCaseLawSitemapShardFile(
            asTestRaw<RenderTransaction>(tx),
            {
              candidate,
              now: RENDERED_AT,
              remainingMs: () => {
                ran += 1;
                return UNSPENT_RUN_MS;
              },
            },
          ),
      );
      expect(written).toEqual({ outcome: "written" });
      expect(ran).toBe(3);
      expect(await files(MARCH.year, MARCH.month)).toHaveLength(1);
    } finally {
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, ids));
      await refreshUntilDone();
      await renderAll();
    }
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the renderer reads its candidates once on an embedded Postgres.
test(
  "a shard listed past what one file may serve gets no file, as the route refuses it",
  async () => {
    await db
      .delete(caseLawSitemapShardFiles)
      .where(eq(caseLawSitemapShardFiles.country, "CZE"));
    await db
      .delete(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.country, "CZE"));
    await drainChangeLog();
    await db.insert(caseLawSitemapShards).values([
      {
        country: "CZE",
        ...ALL,
        total: 1,
        lastModifiedAt: RENDERED_AT,
      },
      {
        country: "CZE",
        year: "2031",
        month: "01",
        bucket: SITEMAP_ALL_BUCKET,
        total: LIMITS.caseLawSitemapShardUrlLimit + 1,
        lastModifiedAt: RENDERED_AT,
      },
    ]);
    const rendered = await renderAll();
    expect(rendered.rendered.missing).toBe(1);
    expect(rendered.refused).toEqual([]);
    expect(await files("2031", "01")).toEqual([]);
  },
  DB_TEST_TIMEOUT_MS,
);

type TaskRuntimeOptions = Parameters<typeof createScriptBackfillRuntime>[0];

/**
 * The transaction, with its first savepoint failing as a statement timeout
 * fails a statement inside it: the database raises `query_canceled` there.
 */
type SchedulerSavepoint = Parameters<
  Parameters<SchedulerDb["transaction"]>[0]
>[0];

const cancellingFirstSavepoint = <Tx extends object>(tx: Tx): Tx => {
  let cancelled = false;
  return new Proxy(tx, {
    get: (target, property, receiver) => {
      const value: unknown = Reflect.get(target, property, receiver);
      if (property !== "transaction" || typeof value !== "function") {
        return value;
      }
      return async (run: (savepoint: SchedulerSavepoint) => Promise<unknown>) =>
        // SAFETY: the transaction method of a drizzle transaction handle.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- proxied driver method
        await (value as SchedulerDb["transaction"]).call(
          target,
          async (savepoint) => {
            if (!cancelled) {
              cancelled = true;
              await savepoint.execute(sql`DO $$ BEGIN
                RAISE EXCEPTION 'canceling statement due to statement timeout'
                  USING ERRCODE = 'query_canceled';
              END $$`);
            }
            return await run(savepoint);
          },
        );
    },
  });
};

/** Run the scheduled task once against the fixture, and how it stopped. */
const runTask = async ({
  readVerdict = async () => ({ kind: "normal", signals: [] }),
  laneRefused = false,
  batchMs = 0,
  stepFailure = () => undefined,
  cancelSavepointInStep,
  auditWriteFails = false,
  budgetEndsAfterStep,
  builds = SITEMAP_SHARD_BUILDS,
}: {
  builds?: SitemapShardBuilds;
  readVerdict?: TaskRuntimeOptions["readVerdict"];
  laneRefused?: boolean;
  batchMs?: number;
  /** What the runtime's `step`-th call (from 1) throws instead of running, if anything. */
  stepFailure?: (step: number) => Error | undefined;
  /**
   * The runtime's step (from 1) whose first savepoint is cancelled as a
   * statement timeout cancels it; embedded PostgreSQL enforces no timeout.
   */
  cancelSavepointInStep?: number;
  /** The run's system audit row fails to insert, as with the database gone. */
  auditWriteFails?: boolean;
  /** The runtime's step (from 1) after which the run's time budget ends. */
  budgetEndsAfterStep?: number;
} = {}) => {
  const job =
    (await db.select().from(schedulerJobs)).find(({ id }) => id === JOB_ID) ??
    panic("Sitemap file scheduler fixture is missing");
  let elapsed = 0;
  let laneTries = 0;
  // A schema upgrade holding the lane: every try is refused.
  const refusingDb = new Proxy(schedulerDb, {
    get: (target, property, receiver) => {
      if (property !== "transaction") {
        const value: unknown = Reflect.get(target, property, receiver);
        return value;
      }
      return async (work: (tx: unknown) => Promise<unknown>) =>
        await target.transaction(
          async (tx) =>
            await work(
              new Proxy(tx, {
                get: (inner, key, innerReceiver) => {
                  if (key !== "execute") {
                    const value: unknown = Reflect.get(
                      inner,
                      key,
                      innerReceiver,
                    );
                    return value;
                  }
                  return async (query: Parameters<typeof inner.execute>[0]) => {
                    if (query === CORPUS_SCHEMA_LANE_TRY_SHARED_XACT_SQL) {
                      laneTries += 1;
                      return [{ granted: false }];
                    }
                    return await inner.execute(query);
                  };
                },
              }),
            ),
        );
    },
  });
  // Every write but the run's audit row reaches the database.
  const auditFailingDb = new Proxy(schedulerDb, {
    get: (target, property, receiver) => {
      const value: unknown = Reflect.get(target, property, receiver);
      if (property !== "insert") {
        return value;
      }
      return (table: Parameters<SchedulerDb["insert"]>[0]) => {
        if (table === systemAuditRuns) {
          throw new Error("The audit store is unavailable");
        }
        return target.insert(table);
      };
    },
  });
  const info = spyOn(logger, "info");
  const error = spyOn(logger, "error");
  let steps = 0;
  const budget = new AbortController();
  try {
    const task = createCaseLawSitemapShardFilesTask({
      builds,
      clock: () => elapsed,
      laneSleep: async () => {},
      runBudgetSignal: () => budget.signal,
      createRuntime: (options) => {
        const runtime = createScriptBackfillRuntime({
          // Embedded PostgreSQL owns one session, so the slot always grants;
          // the shared slot itself is covered by `heavy-work-slot.test.ts`.
          ...onSuppliedSlot(options, {
            tryAcquire: async () => true,
            release: () => {},
          }),
          readVerdict,
        });
        return {
          ...runtime,
          step: async (work) => {
            steps += 1;
            const failure = stepFailure(steps);
            if (failure !== undefined) {
              throw failure;
            }
            const step = steps;
            const result = await runtime.step(
              async (batch) =>
                await work(
                  step === cancelSavepointInStep
                    ? { ...batch, tx: cancellingFirstSavepoint(batch.tx) }
                    : batch,
                ),
            );
            elapsed += batchMs;
            if (step === budgetEndsAfterStep) {
              budget.abort(
                new DOMException("The run's budget ended", "TimeoutError"),
              );
            }
            return result;
          },
        };
      },
    });
    let taskDb = schedulerDb;
    if (laneRefused) {
      taskDb = refusingDb;
    } else if (auditWriteFails) {
      taskDb = auditFailingDb;
    }
    const outcome = await task({
      db: taskDb,
      job,
      dueAt: DueSlot.of(job),
      payload: null,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => panic("The renderer never continues"),
      signal: new AbortController().signal,
      logger,
    });
    const logged = info.mock.calls.find(
      ([event]) => event === "scheduler.case_law_sitemap_files_rendered",
    );
    const failures = error.mock.calls
      .filter(
        ([event]) => event === "scheduler.case_law_sitemap_file_render_failed",
      )
      .map(([, fields]) => fields);
    return { outcome, logged: logged?.[1], laneTries, failures };
  } finally {
    info.mockRestore();
    error.mockRestore();
  }
};

const SHARDS_NEEDING_FILES = 5;

const listShardsWithoutFiles = async () => {
  await db
    .delete(caseLawSitemapShardFiles)
    .where(eq(caseLawSitemapShardFiles.country, "CZE"));
  await db
    .delete(caseLawSitemapShards)
    .where(eq(caseLawSitemapShards.country, "CZE"));
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, JOB_ID));
  await drainChangeLog();
  await db.insert(caseLawSitemapShards).values(
    Array.from({ length: SHARDS_NEEDING_FILES }, (_, index) => ({
      country: "CZE",
      year: "2025",
      month: String(index + 1).padStart(2, "0"),
      bucket: SITEMAP_ALL_BUCKET,
      total: 1,
      lastModifiedAt: RENDERED_AT,
    })),
  );
};

const fileCount = async () =>
  (await db.select().from(caseLawSitemapShardFiles)).length;

/** The cursor the renderer's checkpoint hands its next run. */
const deferredCursor = async () =>
  (
    await db
      .select({ cursor: databaseBackfillStates.cursor })
      .from(databaseBackfillStates)
      .where(eq(databaseBackfillStates.name, JOB_ID))
  ).at(0)?.cursor;

// timeout: the scheduled run paces governed batches against embedded PostgreSQL.
test(
  "a run renders what its time budget allows and the next run continues",
  async () => {
    await listShardsWithoutFiles();
    // A plan and a render that take most of the run's budget: the run stops
    // after the first shard.
    const budgeted = await runTask({ batchMs: 20_000 });
    expect(budgeted.outcome?.isOk()).toBe(true);
    expect(budgeted.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "budget",
      "caseLawSitemap.filePlans": 1,
      "caseLawSitemap.filesMissing": 1,
    });
    expect(await fileCount()).toBe(1);

    const drained = await runTask();
    expect(drained.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "drained",
    });
    expect(await fileCount()).toBe(SHARDS_NEEDING_FILES);
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run paces governed batches against embedded PostgreSQL.
test(
  "a run whose audit row cannot be written is reported, then fails naming the audit write",
  async () => {
    await listShardsWithoutFiles();
    const run = await runTask({ auditWriteFails: true });
    expect(run.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "drained",
      "caseLawSitemap.filesMissing": SHARDS_NEEDING_FILES,
    });
    expect(await fileCount()).toBe(SHARDS_NEEDING_FILES);
    expect(run.outcome?.isErr()).toBe(true);
    expect(run.outcome?.isErr() ? run.outcome.error.message : "").toContain(
      "audit write failed",
    );
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run paces governed batches against embedded PostgreSQL.
test(
  "a run its budget ends stops quietly, and an audit write failing after it still fails the run",
  async () => {
    await listShardsWithoutFiles();
    // The budget ends after the plan and one render (steps 1 and 2).
    const quiet = await runTask({ budgetEndsAfterStep: 2 });
    expect(quiet.outcome?.isOk()).toBe(true);
    expect(quiet.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "budget",
      "caseLawSitemap.filesMissing": 1,
    });
    expect(await fileCount()).toBe(1);

    // The audit row of a run its budget ended is written after that end:
    // its failure is the audit write's, not the budget's.
    await listShardsWithoutFiles();
    const audited = await runTask({
      budgetEndsAfterStep: 2,
      auditWriteFails: true,
    });
    expect(audited.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "budget",
      "caseLawSitemap.filesMissing": 1,
    });
    expect(audited.outcome?.isErr()).toBe(true);
    expect(
      audited.outcome?.isErr() ? audited.outcome.error.message : "",
    ).toContain("audit write failed");
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run renders five shards against embedded PostgreSQL.
test(
  "a shard whose read the run's time stopped ends the run quietly, stores nothing, and goes last to the next run",
  async () => {
    await listShardsWithoutFiles();
    const render = spyOn(
      sitemapShardFiles,
      "renderCaseLawSitemapShardFile",
    ).mockResolvedValueOnce({ outcome: "stopped" });
    try {
      const stopped = await runTask();
      expect(render).toHaveBeenCalledTimes(1);
      expect(stopped.outcome?.isOk()).toBe(true);
      expect(stopped.failures).toEqual([]);
      expect(stopped.logged).toMatchObject({
        "caseLawSitemap.fileRenderStop": "budget",
        "caseLawSitemap.filesMissing": 0,
        "caseLawSitemap.filesFailed": 0,
        "caseLawSitemap.filesDeferred": 1,
      });
      expect(await fileCount()).toBe(0);
      expect(await deferredCursor()).toBe(JSON.stringify(["CZE|2025|01|all"]));
    } finally {
      render.mockRestore();
    }
    const drained = await runTask();
    expect(drained.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "drained",
      "caseLawSitemap.filesMissing": SHARDS_NEEDING_FILES,
    });
    expect(await fileCount()).toBe(SHARDS_NEEDING_FILES);
    expect(await deferredCursor()).toBe(JSON.stringify([]));
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run tries the lane until its wait ends on an embedded Postgres.
test(
  "a run the schema lane refuses yields without rendering",
  async () => {
    await listShardsWithoutFiles();
    const yielded = await runTask({ laneRefused: true });
    expect(yielded.outcome?.isOk()).toBe(true);
    expect(yielded.laneTries).toBeGreaterThan(1);
    expect(yielded.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "yielded",
      "caseLawSitemap.filePlans": 0,
    });
    expect(await fileCount()).toBe(0);
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run reads the governor once on an embedded Postgres.
test(
  "a run the load governor stops renders nothing",
  async () => {
    await listShardsWithoutFiles();
    const held = await runTask({
      readVerdict: async () => ({ kind: "stop", signals: [] }),
    });
    expect(held.outcome?.isOk()).toBe(true);
    expect(held.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "held",
      "caseLawSitemap.filePlans": 0,
    });
    expect(await fileCount()).toBe(0);
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run renders five shards against embedded PostgreSQL.
test(
  "a shard whose render fails or times out is skipped, the others render, the run then fails, and the next run tries it after the others",
  async () => {
    await listShardsWithoutFiles();
    // The first shard's body does not decode back to itself, and the second
    // shard's read is cancelled as a statement timeout cancels it (step 3:
    // the plan, then one step per shard). Neither is stored, neither holds
    // the run, and the run goes on to the next shard.
    const decode = spyOn(
      sitemapShardFile,
      "decodeSitemapShardBody",
    ).mockReturnValueOnce(null);
    try {
      const failed = await runTask({ cancelSavepointInStep: 3 });
      expect(decode).toHaveBeenCalled();
      expect(failed.outcome?.isErr()).toBe(true);
      expect(failed.failures).toEqual([
        expect.objectContaining({
          "caseLawSitemap.shard": "CZE|2025|01|all",
          "error.type": "SitemapShardFileEncodingError",
        }),
        expect.objectContaining({ "caseLawSitemap.shard": "CZE|2025|02|all" }),
      ]);
      expect(failed.logged).toMatchObject({
        "caseLawSitemap.fileRenderStop": "drained",
        "caseLawSitemap.filesMissing": SHARDS_NEEDING_FILES - 2,
        "caseLawSitemap.filesTimedOut": 1,
        "caseLawSitemap.filesFailed": 2,
      });
      expect(await files("2025", "01")).toEqual([]);
      expect(await files("2025", "02")).toEqual([]);
      expect(await fileCount()).toBe(SHARDS_NEEDING_FILES - 2);
    } finally {
      decode.mockRestore();
    }
    // The run hands both to the next one, newest failure first.
    expect(await deferredCursor()).toBe(
      JSON.stringify(["CZE|2025|02|all", "CZE|2025|01|all"]),
    );
    // Three more shards lose their files. The next run tries the two again,
    // after those three: a shard that fails every run delays no other.
    await db
      .delete(caseLawSitemapShardFiles)
      .where(eq(caseLawSitemapShardFiles.country, "CZE"));
    const retried = await runTask({ batchMs: 1000 });
    expect(retried.outcome?.isOk()).toBe(true);
    expect(await fileCount()).toBe(SHARDS_NEEDING_FILES);
    const renderOrder = (
      await db
        .select({
          month: caseLawSitemapShardFiles.month,
          renderedAt: caseLawSitemapShardFiles.renderedAt,
        })
        .from(caseLawSitemapShardFiles)
        .where(eq(caseLawSitemapShardFiles.country, "CZE"))
    )
      .toSorted(
        (left, right) => left.renderedAt.getTime() - right.renderedAt.getTime(),
      )
      .map(({ month }) => month);
    expect(renderOrder).toEqual(["03", "04", "05", "01", "02"]);
    // Rendered, they leave the list.
    expect(await deferredCursor()).toBe(JSON.stringify([]));
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the scheduled run plans once against embedded PostgreSQL.
test(
  "a run whose lock wait runs out stops quietly",
  async () => {
    await listShardsWithoutFiles();
    const stopped = await runTask({
      stepFailure: (step) =>
        step === 2
          ? new BackfillLockWaitError({
              message: "Backfill batch waited on a lock past its timeout",
              relation: "case_law_sitemap_shard_files",
              cause: undefined,
            })
          : undefined,
    });
    expect(stopped.outcome?.isOk()).toBe(true);
    expect(stopped.failures).toEqual([]);
    expect(stopped.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "lockWait",
      "caseLawSitemap.filePlans": 1,
      "caseLawSitemap.filesMissing": 0,
    });
    expect(await fileCount()).toBe(0);
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the refresh and the renderer each run twice on an embedded Postgres.
test(
  "a language version in another month leaving publication stops its month's file being served",
  async () => {
    await db
      .delete(caseLawSitemapShardFiles)
      .where(eq(caseLawSitemapShardFiles.country, "CZE"));
    await db
      .delete(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.country, "CZE"));
    // The listed version is the group's smallest id, dated in September; its
    // English version is dated in October.
    const ids = [
      createSafeId<"caseLawDecision">(),
      createSafeId<"caseLawDecision">(),
    ].toSorted(compareCodeUnit);
    const listedId = ids[0] ?? panic("Expected two ids");
    const siblingId = ids[1] ?? panic("Expected two ids");
    const version = {
      sourceId,
      caseNumber: "7 Cdo 2025",
      court: "Nejvyšší soud",
      country: "CZE",
      languageGroupKey: "sibling-elsewhere",
      updatedAt: new Date("2026-01-05T00:00:00.000Z"),
    };
    await db.insert(caseLawDecisions).values([
      { ...version, id: listedId, language: "cs", decisionDate: "2025-09-10" },
      { ...version, id: siblingId, language: "en", decisionDate: "2025-10-10" },
    ]);
    await refreshUntilDone();
    const september = { year: "2025", month: "09", bucket: SITEMAP_ALL_BUCKET };
    const septemberRows = async () =>
      await db
        .select()
        .from(caseLawSitemapShards)
        .where(
          and(
            eq(caseLawSitemapShards.year, "2025"),
            eq(caseLawSitemapShards.month, "09"),
          ),
        );
    const shardBefore = await septemberRows();
    expect(shardBefore).toHaveLength(1);
    await renderAll();
    const listed = await serve(september);
    expect(listed.how).toBe("stored");
    expect(
      itemsOf(listed.response).flatMap(({ languageAlternates }) =>
        languageAlternates.map(({ id }) => id),
      ),
    ).toEqual([listedId, siblingId]);

    // The October version leaves publication. September's row keeps its count
    // and last modification, but the change logged for it stops its file
    // being served at once, and its recount discards the file: it is read
    // live, without the alternate.
    await db
      .update(caseLawDecisions)
      .set({ redactedAt: new Date("2026-02-01T00:00:00.000Z") })
      .where(eq(caseLawDecisions.id, siblingId));
    const beforeRecount = await serve(september);
    expect(beforeRecount.how).toBe("live");
    expect(
      itemsOf(beforeRecount.response).map(
        ({ languageAlternates }) => languageAlternates.length,
      ),
    ).toEqual([0]);
    await refreshUntilDone();
    expect(await septemberRows()).toEqual(shardBefore);
    const afterRedaction = await serve(september);
    expect(afterRedaction.how).toBe("live");
    expect(
      itemsOf(afterRedaction.response).map(({ id, languageAlternates }) => ({
        id,
        alternates: languageAlternates.length,
      })),
    ).toEqual([{ id: listedId, alternates: 0 }]);

    // Rendered again, the file drops the alternate.
    expect((await renderAll()).rendered.missing).toBe(1);
    const rerendered = await serve(september);
    expect(rerendered.how).toBe("stored");
    expect(rerendered.response).toEqual(afterRedaction.response);
    await db
      .delete(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the refresh and the renderer each run once on an embedded Postgres.
test(
  "a shard lists the language versions of its own country only",
  async () => {
    await clearFixtureMonths();
    await db
      .delete(caseLawSitemapShardFiles)
      .where(eq(caseLawSitemapShardFiles.country, "SVK"));
    await db
      .delete(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.country, "SVK"));
    // A second source, in another country, states the same group key (an
    // identifier both publish) for its own version of the decision.
    const otherSourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        id: otherSourceId,
        adapterKey: "sitemap-files-other-country",
      }),
    );
    const ids = [
      createSafeId<"caseLawDecision">(),
      createSafeId<"caseLawDecision">(),
      createSafeId<"caseLawDecision">(),
    ].toSorted(compareCodeUnit);
    const czech = ids[0] ?? panic("Expected three ids");
    const english = ids[1] ?? panic("Expected three ids");
    const slovak = ids[2] ?? panic("Expected three ids");
    const version = {
      caseNumber: "7 Cdo 2025",
      court: "Nejvyšší soud",
      languageGroupKey: "shared-across-countries",
      decisionDate: "2025-09-10",
      updatedAt: new Date("2026-01-05T00:00:00.000Z"),
    };
    await db.insert(caseLawDecisions).values([
      { ...version, id: czech, sourceId, country: "CZE", language: "cs" },
      { ...version, id: english, sourceId, country: "CZE", language: "en" },
      {
        ...version,
        id: slovak,
        sourceId: otherSourceId,
        country: "SVK",
        language: "sk",
      },
    ]);
    try {
      await refreshUntilDone();
      const september = {
        year: "2025",
        month: "09",
        bucket: SITEMAP_ALL_BUCKET,
      };
      const listed = async (country: string) => {
        const served = await serve({ ...september, country });
        return {
          how: served.how,
          items: itemsOf(served.response).map(({ id, languageAlternates }) => ({
            id,
            alternates: languageAlternates.map((alternate) => alternate.id),
          })),
        };
      };
      // The Czech shard lists its Czech and English versions, not the
      // Slovak one; the Slovak shard lists its version with no alternates.
      const czechShard = [{ id: czech, alternates: [czech, english] }];
      const slovakShard = [{ id: slovak, alternates: [] }];
      expect(await listed("cze")).toEqual({ how: "live", items: czechShard });
      expect(await listed("svk")).toEqual({ how: "live", items: slovakShard });
      await renderAll();
      expect(await listed("cze")).toEqual({ how: "stored", items: czechShard });
      expect(await listed("svk")).toEqual({
        how: "stored",
        items: slovakShard,
      });
    } finally {
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, otherSourceId));
      await db
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, otherSourceId));
      await clearFixtureMonths();
      await db
        .delete(caseLawSitemapShardFiles)
        .where(eq(caseLawSitemapShardFiles.country, "SVK"));
      await db
        .delete(caseLawSitemapShards)
        .where(eq(caseLawSitemapShards.country, "SVK"));
      await drainChangeLog();
    }
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the renderer reads its candidates once on an embedded Postgres.
test(
  "shards without a file render newest last modification first",
  async () => {
    await db
      .delete(caseLawSitemapShardFiles)
      .where(eq(caseLawSitemapShardFiles.country, "CZE"));
    await db
      .delete(caseLawSitemapShards)
      .where(eq(caseLawSitemapShards.country, "CZE"));
    await drainChangeLog();
    // February was modified last, January first.
    const modifiedOn = { "01": 1, "02": 3, "03": 2 } as const;
    await db.insert(caseLawSitemapShards).values(
      Object.entries(modifiedOn).map(([month, day]) => ({
        country: "CZE",
        year: "2024",
        month,
        bucket: SITEMAP_ALL_BUCKET,
        total: 1,
        lastModifiedAt: new Date(Date.UTC(2026, 0, day)),
      })),
    );
    const planned = await plan();
    expect(planned.candidates.map(({ state }) => state.month)).toEqual([
      "02",
      "03",
      "01",
    ]);
    // A plan names no more than its limit, and says more may wait.
    const first = await plan({ limit: 1 });
    expect(first.candidates.map(({ state }) => state.month)).toEqual(["02"]);
    expect(first.full).toBe(true);
    // A shard an earlier run failed to render comes after every other one,
    // and a plan takes it only once the others leave room.
    const deferred = ["CZE|2024|02|all"];
    expect(
      (await plan({ deferred })).candidates.map(({ state }) => state.month),
    ).toEqual(["03", "01", "02"]);
    expect(
      (await plan({ deferred, limit: 2 })).candidates.map(
        ({ state }) => state.month,
      ),
    ).toEqual(["03", "01"]);
  },
  DB_TEST_TIMEOUT_MS,
);

const renderTransaction = async <T>(
  work: (tx: RenderTransaction) => Promise<T>,
) =>
  await db.transaction(
    async (tx) => await work(asTestRaw<RenderTransaction>(tx)),
  );

/** Plan the fixture month's shard and read its body, each in its own transaction. */
const planAndRead = async () => {
  const candidate =
    (await plan()).candidates.find(
      ({ state }) => state.year === MONTH.year && state.month === MONTH.month,
    ) ?? panic("The fixture month is planned");
  const read = await renderTransaction(
    async (tx) =>
      await readSitemapShardFileBody(tx, candidate, () => UNSPENT_RUN_MS),
  );
  return {
    candidate,
    body: read.type === "body" ? read.body : panic("The month's body is read"),
  };
};

const writeRead = async (read: {
  candidate: SitemapShardFileCandidate;
  body: Buffer;
}) =>
  await renderTransaction(
    async (tx) =>
      await writeSitemapShardFile(tx, { ...read, renderedAt: RENDERED_AT }),
  );

const clearFixtureMonths = async () => {
  await db
    .delete(caseLawSitemapShardFiles)
    .where(eq(caseLawSitemapShardFiles.country, "CZE"));
  await db
    .delete(caseLawSitemapShards)
    .where(eq(caseLawSitemapShards.country, "CZE"));
  await db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId));
  await drainChangeLog();
};

// timeout: the refresh, the fold and the renderer each run several times on an embedded Postgres.
test(
  "a write that finds its shard moved since the plan read it stores nothing",
  async () => {
    await clearFixtureMonths();
    const first = decisionIn(4, new Date("2026-06-01T00:00:00.000Z"));
    await db.insert(caseLawDecisions).values(first);
    await refreshUntilDone();

    // A recount commits between the read and the write: the row is another
    // version, so the body read for the old one is not stored.
    const beforeRecount = await planAndRead();
    await db
      .insert(caseLawDecisions)
      .values(decisionIn(11, new Date("2026-05-20T00:00:00.000Z")));
    await refreshUntilDone();
    expect(await writeRead(beforeRecount)).toBe(false);
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);
    const recounted = await serve(ALL);
    expect(recounted.how).toBe("live");
    expect(itemsOf(recounted.response)).toHaveLength(2);

    // A change is logged between the read and the write, and not yet
    // recounted: nothing is stored either.
    const beforeChange = await planAndRead();
    await db
      .insert(caseLawDecisions)
      .values(decisionIn(15, new Date("2026-05-21T00:00:00.000Z")));
    expect(await writeRead(beforeChange)).toBe(false);
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);
    await refreshUntilDone();

    // A fold raises the row in place between the read and the write.
    const beforeFold = await planAndRead();
    await db
      .update(caseLawDecisions)
      .set({ updatedAt: new Date("2026-08-01T00:00:00.000Z") })
      .where(eq(caseLawDecisions.id, first.id));
    await foldAllTouches();
    expect(await writeRead(beforeFold)).toBe(false);
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);

    // Nothing in between: the file is stored for the row it was read for.
    const unchanged = await planAndRead();
    expect(await writeRead(unchanged)).toBe(true);
    const served = await serve(ALL);
    expect(served.how).toBe("stored");
    expect(itemsOf(served.response)).toHaveLength(3);
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the refresh and the renderer each run twice on an embedded Postgres.
test(
  "a source that stops allowing redistribution has its months' files served again only once rendered after their recount",
  async () => {
    await clearFixtureMonths();
    const otherSourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        id: otherSourceId,
        adapterKey: "sitemap-files-withdrawn",
      }),
    );
    const kept = decisionIn(6, new Date("2026-06-01T00:00:00.000Z"));
    const withdrawn = {
      ...decisionIn(8, new Date("2026-06-02T00:00:00.000Z")),
      sourceId: otherSourceId,
    };
    await db.insert(caseLawDecisions).values([kept, withdrawn]);
    await refreshUntilDone();
    await renderAll();
    const listed = await serve(ALL);
    expect(listed.how).toBe("stored");
    expect(itemsOf(listed.response).map(({ id }) => id)).toEqual([
      kept.id,
      withdrawn.id,
    ]);

    // The flip logs one every-country change; no month is recounted yet, and
    // the file is still there, but it is not served, nor rendered again.
    await db.execute(sql`
      UPDATE case_law_sources
      SET descriptor = jsonb_build_object('allowsRedistribution', false)
      WHERE id = ${otherSourceId}
    `);
    expect(await files(MONTH.year, MONTH.month)).toHaveLength(1);
    const flipped = await serve(ALL);
    expect(flipped.how).toBe("live");
    expect(itemsOf(flipped.response).map(({ id }) => id)).toEqual([kept.id]);
    expect(await renderAll()).toEqual(noRenders());

    // The recount discards the file; rendered again, it lists only the
    // decisions still redistributable.
    await refreshUntilDone();
    expect(await files(MONTH.year, MONTH.month)).toEqual([]);
    expect((await renderAll()).rendered.missing).toBe(1);
    const rerendered = await serve(ALL);
    expect(rerendered.how).toBe("stored");
    expect(rerendered.response).toEqual(flipped.response);

    await db
      .delete(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, otherSourceId));
    await db.delete(caseLawSources).where(eq(caseLawSources.id, otherSourceId));
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

/** An earlier build's render sources; its evidence is what a test records. */
const EARLIER_SOURCES = "earlier-render-sources";
const EARLIER_FORMAT = sitemapShardFileFormat(EARLIER_SOURCES);

/** This build after an earlier one seen to list and answer `evidence`. */
const buildsAfter = (evidence: SitemapShardEvidence): SitemapShardBuilds => ({
  ...SITEMAP_SHARD_BUILDS,
  predecessors: [{ renderSourceSha256: EARLIER_SOURCES, evidence }],
});
const AFTER_EQUAL_BUILD = buildsAfter(SITEMAP_SHARD_BUILDS.recorded.evidence);

const setFileFormat = async (bodyFormat: string) =>
  await db
    .update(caseLawSitemapShardFiles)
    .set({ bodyFormat })
    .where(eq(caseLawSitemapShardFiles.country, "CZE"));

/** The stored body the shard read serves for `ALL`, or null when it reads live. */
const storedBody = async (builds: SitemapShardBuilds) => {
  const listed = await withPublicLawReaderRole(
    db,
    async (roleTx) =>
      await listedShardFileQuery(
        asTestRaw<CaseLawPublicReadTransaction>(roleTx),
        { country: "CZE", ...ALL },
        builds,
      ),
  );
  const { body } = listed.at(0) ?? panic("The shard is listed");
  return body === null
    ? null
    : (decodeSitemapShardBody(body) ?? panic("The stored body decodes"));
};

const plannedReasons = async (
  options: Parameters<typeof plan>[0],
): Promise<string[]> =>
  (await plan(options)).candidates.map(
    ({ reason, state }) => `${reason} ${state.month}`,
  );

/** One rendered month whose file an earlier build stored. */
const listMonthOfEarlierBuild = async () => {
  await clearFixtureMonths();
  await db
    .insert(caseLawDecisions)
    .values([
      decisionIn(4, new Date("2026-06-01T00:00:00.000Z")),
      decisionIn(9, new Date("2026-06-02T00:00:00.000Z")),
    ]);
  await refreshUntilDone();
  const { how, response } = await serve(ALL);
  expect(how).toBe("live");
  expect((await renderAll()).rendered.missing).toBe(1);
  await setFileFormat(EARLIER_FORMAT);
  return "items" in response ? response : panic("Expected a served shard");
};

// timeout: the refresh and the renderer each run on an embedded Postgres.
test(
  "a file of an earlier build that answers alike is served until its successor is stored",
  async () => {
    const live = await listMonthOfEarlierBuild();
    expect(await storedBody(AFTER_EQUAL_BUILD)).toEqual(live);
    expect(await plannedReasons({ builds: AFTER_EQUAL_BUILD })).toEqual([
      "outdated 05",
    ]);
    // A build that records no predecessor reads the shard live.
    expect(await storedBody(SITEMAP_SHARD_BUILDS)).toBeNull();
    expect(await plannedReasons({})).toEqual(["stale 05"]);
    expect((await serve(ALL)).how).toBe("live");

    // Rendered again, only this build's file is left, and it answers for
    // both; nothing is left to render.
    expect((await renderAll({ builds: AFTER_EQUAL_BUILD })).rendered).toEqual({
      ...noRenders().rendered,
      outdated: 1,
    });
    expect(
      (await db.select().from(caseLawSitemapShardFiles)).map(
        ({ bodyFormat }) => bodyFormat,
      ),
    ).toEqual([SITEMAP_SHARD_FILE_FORMAT]);
    expect(await storedBody(AFTER_EQUAL_BUILD)).toEqual(live);
    expect(await storedBody(SITEMAP_SHARD_BUILDS)).toEqual(live);
    expect(await renderAll({ builds: AFTER_EQUAL_BUILD })).toEqual(noRenders());
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the refresh and the renderer each run on an embedded Postgres.
test(
  "a file of an earlier build is read live once its shard's data moved",
  async () => {
    const live = await listMonthOfEarlierBuild();
    const listed = await shardOf(SITEMAP_ALL_BUCKET);
    const month = eq(caseLawSitemapShards.month, MONTH.month);
    const anId = createSafeId<"caseLawDecision">();
    const movedRows = {
      count: { total: listed.total + 1 },
      "last modification": {
        lastModifiedAt: new Date(listed.lastModifiedAt.getTime() + 1),
      },
      "range start": { rangeStartDate: "2025-05-02", rangeStartId: anId },
      "range end": { rangeEndDate: "2025-05-30", rangeEndId: anId },
    } satisfies Record<string, Partial<typeof listed>>;
    for (const [moved, change] of Object.entries(movedRows)) {
      await db.update(caseLawSitemapShards).set(change).where(month);
      expect([moved, await storedBody(AFTER_EQUAL_BUILD)]).toEqual([
        moved,
        null,
      ]);
      expect(await plannedReasons({ builds: AFTER_EQUAL_BUILD })).toEqual([
        "stale 05",
      ]);
      await db.update(caseLawSitemapShards).set(listed).where(month);
      expect(await storedBody(AFTER_EQUAL_BUILD)).toEqual(live);
    }

    // A logged change no recount has followed: read live, and not rendered
    // before its recount.
    const pendingChanges = [
      { country: "CZE", ...MONTH },
      {
        country: "CZE",
        year: SITEMAP_WHOLE_COUNTRY,
        month: SITEMAP_WHOLE_COUNTRY,
      },
      {
        country: SITEMAP_WHOLE_COUNTRY,
        year: SITEMAP_WHOLE_COUNTRY,
        month: SITEMAP_WHOLE_COUNTRY,
      },
    ];
    for (const change of pendingChanges) {
      await db.insert(caseLawSitemapChanges).values(change);
      expect([change, await storedBody(AFTER_EQUAL_BUILD)]).toEqual([
        change,
        null,
      ]);
      expect(await plannedReasons({ builds: AFTER_EQUAL_BUILD })).toEqual([]);
      await drainChangeLog();
      expect(await storedBody(AFTER_EQUAL_BUILD)).toEqual(live);
    }
    // Another month's change leaves the file served.
    await db
      .insert(caseLawSitemapChanges)
      .values({ country: "CZE", year: MONTH.year, month: "06" });
    expect(await storedBody(AFTER_EQUAL_BUILD)).toEqual(live);
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the refresh and the renderer each run on an embedded Postgres.
test(
  "a file of an earlier build that listed or answered otherwise is read live",
  async () => {
    const live = await listMonthOfEarlierBuild();
    const { evidence } = SITEMAP_SHARD_BUILDS.recorded;
    const other = "0".repeat(64);
    const differing = {
      listingSources: { ...evidence, listingSources: other },
      statements: { ...evidence, statements: other },
      answers: { ...evidence, answers: other },
      method: { ...evidence, method: other },
    } satisfies Record<keyof SitemapShardEvidence, SitemapShardEvidence>;
    for (const [part, unequal] of Object.entries(differing)) {
      const builds = buildsAfter(unequal);
      expect([part, await storedBody(builds)]).toEqual([part, null]);
      expect(await plannedReasons({ builds })).toEqual(["stale 05"]);
    }
    expect(await storedBody(AFTER_EQUAL_BUILD)).toEqual(live);
    // A build with equal evidence that stored another body schema: its format
    // then followed that schema, so none of its files is named today.
    await setFileFormat(
      `gzip-json-${Bun.hash(`${EARLIER_SOURCES}\0{"type":"object"}`)
        .toString(16)
        .padStart(16, "0")}`,
    );
    expect(await storedBody(AFTER_EQUAL_BUILD)).toBeNull();
    expect(await plannedReasons({ builds: AFTER_EQUAL_BUILD })).toEqual([
      "stale 05",
    ]);
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

/**
 * One shard to render for each reason, `AFTER_EQUAL_BUILD` being the build, by
 * the month it lists, in the order the renderer takes them.
 */
const SHARD_OF_EACH_REASON = [
  { reason: "missing", month: "04" },
  { reason: "stale", month: "03" },
  { reason: "outdated", month: "02" },
  { reason: "aged", month: "01" },
] as const;
const REASONS_IN_ORDER = SHARD_OF_EACH_REASON.map(
  ({ month, reason }) => `${reason} ${month}`,
);

const listShardOfEachReason = async () => {
  await listShardsWithoutFiles();
  await renderAll();
  const file = (month: string) => eq(caseLawSitemapShardFiles.month, month);
  const agedAt = new Date(
    RENDERED_AT.getTime() - SITEMAP_SHARD_FILE_MAX_AGE_MS - 1,
  );
  // Listed against the order they are taken in, and the served ones older.
  await db
    .update(caseLawSitemapShardFiles)
    .set({ renderedAt: agedAt })
    .where(file("01"));
  await db
    .update(caseLawSitemapShardFiles)
    .set({
      bodyFormat: EARLIER_FORMAT,
      renderedAt: new Date(agedAt.getTime() - 1),
    })
    .where(file("02"));
  await db.update(caseLawSitemapShardFiles).set({ total: 2 }).where(file("03"));
  await db.delete(caseLawSitemapShardFiles).where(file("04"));
};

// timeout: the scheduled run paces governed batches against embedded PostgreSQL.
test(
  "shards read live are rendered before those an earlier build's file answers for",
  async () => {
    await listShardOfEachReason();
    expect(await plannedReasons({ builds: AFTER_EQUAL_BUILD })).toEqual(
      REASONS_IN_ORDER,
    );
    for (let limit = 1; limit <= REASONS_IN_ORDER.length; limit += 1) {
      expect(
        await plannedReasons({ builds: AFTER_EQUAL_BUILD, limit }),
      ).toEqual(REASONS_IN_ORDER.slice(0, limit));
    }

    // A run renders all four and counts each under its reason.
    const run = await runTask({ builds: AFTER_EQUAL_BUILD });
    expect(run.outcome?.isOk()).toBe(true);
    expect(run.logged).toMatchObject({
      "caseLawSitemap.fileRenderStop": "drained",
      "caseLawSitemap.filesMissing": 1,
      "caseLawSitemap.filesStale": 1,
      "caseLawSitemap.filesOutdated": 1,
      "caseLawSitemap.filesAged": 1,
    });
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the renderer fills the fixture's files on an embedded Postgres.
test(
  "a shard with a logged change waits for its recount, whatever its file",
  async () => {
    await listShardOfEachReason();
    const planned = async () =>
      await plannedReasons({ builds: AFTER_EQUAL_BUILD });
    expect(await planned()).toEqual(REASONS_IN_ORDER);

    // A month's own change leaves out that month alone.
    for (const { month, reason } of SHARD_OF_EACH_REASON) {
      await db
        .insert(caseLawSitemapChanges)
        .values({ country: "CZE", year: "2025", month });
      expect([month, await planned()]).toEqual([
        month,
        REASONS_IN_ORDER.filter((label) => label !== `${reason} ${month}`),
      ]);
      await drainChangeLog();
    }
    // A country's, or every country's, leaves out every one.
    for (const country of ["CZE", SITEMAP_WHOLE_COUNTRY]) {
      await db.insert(caseLawSitemapChanges).values({
        country,
        year: SITEMAP_WHOLE_COUNTRY,
        month: SITEMAP_WHOLE_COUNTRY,
      });
      expect([country, await planned()]).toEqual([country, []]);
      await drainChangeLog();
    }
    expect(await planned()).toEqual(REASONS_IN_ORDER);
    await clearFixtureMonths();
  },
  DB_TEST_TIMEOUT_MS,
);

type PlanNode = Record<string, unknown>;

const planNodes = (node: PlanNode): PlanNode[] => {
  const children = node["Plans"];
  if (children === undefined) {
    return [node];
  }
  if (!isUnknownArray(children) || !children.every(isRecord)) {
    return panic("Sitemap plan children are malformed");
  }
  return [node, ...children.flatMap(planNodes)];
};

const changeLogReads = (root: PlanNode): PlanNode[] =>
  planNodes(root).filter(
    (node) => node["Relation Name"] === "case_law_sitemap_changes",
  );

test("the renderer's plan reads the change log once for each reason", async () => {
  for (const builds of [SITEMAP_SHARD_BUILDS, AFTER_EQUAL_BUILD]) {
    const candidates = sitemapShardFileCandidatesSql({
      builds,
      deferred: [],
      limit: SHARD_OF_EACH_REASON.length,
      renderedBefore: RENDERED_AT,
      skipped: [],
    });
    const root = explainRoot(
      await db.execute(sql`EXPLAIN (FORMAT JSON) ${candidates}`),
    );
    expect(changeLogReads(root)).toHaveLength(SHARD_OF_EACH_REASON.length);
  }
});

// timeout: seeds and analyzes a change log on an embedded Postgres.
test(
  "the served read probes the change log once, by its month key, whatever builds it serves",
  async () => {
    // A change log large enough that a scan of it would show.
    await db.execute(sql`
      INSERT INTO case_law_sitemap_changes (country, year, month, xact)
      SELECT 'CZE', (1900 + g % 100)::text, lpad((g % 12 + 1)::text, 2, '0'),
        (g + 1000)::text::xid8
      FROM generate_series(1, 20000) AS g
    `);
    await db.execute(sql`ANALYZE case_law_sitemap_changes`);
    try {
      for (const builds of [SITEMAP_SHARD_BUILDS, AFTER_EQUAL_BUILD]) {
        const explained = await withPublicLawReaderRole(
          db,
          async (roleTx) =>
            await roleTx.execute(
              sql`EXPLAIN (FORMAT JSON) ${listedShardFileQuery(
                asTestRaw<CaseLawPublicReadTransaction>(roleTx),
                { country: "CZE", ...ALL },
                builds,
              )}`,
            ),
        );
        const root = explainRoot(explained);
        // The one read of the change log is the month-key probe.
        expect(changeLogReads(root)).toHaveLength(1);
        const probes = indexedAccessPaths(root, "case_law_sitemap_changes", {
          accessKind: "index-only",
        });
        expect(probes).toHaveLength(1);
        for (const probe of probes) {
          expect(probe.branches.map(({ indexName }) => indexName)).toEqual([
            "case_law_sitemap_changes_month_xact_key",
          ]);
          const condition = probe.branches[0]?.indexCondition ?? "";
          for (const column of ["country", "year", "month"]) {
            expect(condition).toContain(`${column} =`);
          }
        }
      }
    } finally {
      await drainChangeLog();
    }
  },
  DB_TEST_TIMEOUT_MS,
);
