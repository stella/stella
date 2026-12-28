import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  caseLawDecisions,
  caseLawSitemapChanges,
  caseLawSitemapShardFiles,
  caseLawSitemapShards,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  SITEMAP_SHARD_BUILDS,
  sitemapShardChangePendingSql,
} from "@/api/lib/case-law/sitemap-shard-file";
import {
  readSitemapShardFileBody,
  sitemapShardKeyText,
  writeSitemapShardFile,
} from "@/api/lib/case-law/sitemap-shard-files";
import type { SitemapShardFileCandidate } from "@/api/lib/case-law/sitemap-shard-files";
import { renderSitemapShardBody } from "@/api/lib/case-law/sitemap-shard-render";
import {
  SITEMAP_ALL_BUCKET,
  SITEMAP_WHOLE_COUNTRY,
} from "@/api/lib/case-law/sitemap-shard-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  observeSitemapShardRenders,
  sitemapShardBuildOf,
} from "@/api/tests/helpers/sitemap-shard-evidence";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type RenderTransaction = Parameters<typeof writeSitemapShardFile>[0];

const COUNTRY = "XSF";
const SHARD = {
  country: COUNTRY,
  year: "2024",
  month: "03",
  bucket: SITEMAP_ALL_BUCKET,
} as const;
const LAST_MODIFIED_AT = new Date("2024-04-01T00:00:00.000Z");

const shardKey = and(
  eq(caseLawSitemapShards.country, SHARD.country),
  eq(caseLawSitemapShards.year, SHARD.year),
  eq(caseLawSitemapShards.month, SHARD.month),
  eq(caseLawSitemapShards.bucket, SHARD.bucket),
);

const shardRow = {
  ...SHARD,
  total: 1,
  lastModifiedAt: LAST_MODIFIED_AT,
};

/** The shard as a plan names it, at its row's current version. */
const candidateFor = async (
  db: GatedTestDb,
): Promise<SitemapShardFileCandidate> => {
  const { version } = v.parse(
    v.object({ version: v.string() }),
    executedRows(
      await db.execute(sql`
        SELECT xmin::text AS version FROM case_law_sitemap_shards
        WHERE country = ${SHARD.country} AND year = ${SHARD.year}
          AND month = ${SHARD.month} AND bucket = ${SHARD.bucket}
      `),
    ).at(0),
  );
  return {
    reason: "missing",
    key: sitemapShardKeyText(SHARD),
    version,
    state: { ...SHARD, total: 1, range: { start: null, end: null } },
  };
};

const fileCount = async (db: GatedTestDb) =>
  (
    await db
      .select({ bucket: caseLawSitemapShardFiles.bucket })
      .from(caseLawSitemapShardFiles)
      .where(eq(caseLawSitemapShardFiles.country, COUNTRY))
  ).length;

/** Whether the change log holds the shard's month pending, as a write reads it. */
const changePending = async (db: GatedTestDb): Promise<boolean> =>
  v.parse(
    v.object({ pending: v.boolean() }),
    executedRows(
      await db.execute(
        sql`SELECT ${sitemapShardChangePendingSql({
          country: sql`${SHARD.country}`,
          year: sql`${SHARD.year}`,
          month: sql`${SHARD.month}`,
        })} AS pending`,
      ),
    ).at(0),
  ).pending;

/** One listed decision and its shard row, with the change it logged drained. */
const withFixture = async (fn: (db: GatedTestDb) => Promise<void>) => {
  const databaseUrl =
    process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required");
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values(
      caseLawSourceRow({
        id: sourceId,
        adapterKey: `sitemap-files-${sourceId}`,
        name: "Sitemap file source",
      }),
    );
    try {
      await db.insert(caseLawDecisions).values({
        id: createSafeId<"caseLawDecision">(),
        sourceId,
        country: COUNTRY,
        court: "Court",
        language: "en",
        caseNumber: "1/2024",
        decisionDate: "2024-03-05",
        updatedAt: LAST_MODIFIED_AT,
      });
      // Drain every change that holds the shard's month pending: its own
      // country's and the every-country ones (the change log's seed row, a
      // source's redistribution), so a write is refused only for what a test
      // does. Each job's database runs its files one at a time.
      await db
        .delete(caseLawSitemapChanges)
        .where(
          inArray(caseLawSitemapChanges.country, [
            COUNTRY,
            SITEMAP_WHOLE_COUNTRY,
          ]),
        );
      await db.insert(caseLawSitemapShards).values(shardRow);
      // A test that expects no write then proves the race it stages, not a
      // pending change.
      expect(await changePending(db)).toBe(false);
      await fn(db);
    } finally {
      await db
        .delete(caseLawSitemapShardFiles)
        .where(eq(caseLawSitemapShardFiles.country, COUNTRY));
      await db
        .delete(caseLawSitemapShards)
        .where(eq(caseLawSitemapShards.country, COUNTRY));
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId));
      await db
        .delete(caseLawSitemapChanges)
        .where(eq(caseLawSitemapChanges.country, COUNTRY));
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    }
  });
};

const readBody = async (
  tx: RenderTransaction,
  candidate: SitemapShardFileCandidate,
) => {
  // A run's remaining time no read here comes near.
  const read = await readSitemapShardFileBody(tx, candidate, () => 60_000);
  return read.type === "body" ? read.body : panic("The shard's body is read");
};

describe.skipIf(!enabled)("sitemap file render locking (postgres)", () => {
  test("a recount runs while a render reads, and the render then stores nothing", async () => {
    const databaseUrl =
      process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required");
    await withFixture(async (db) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const candidate = await candidateFor(db);
        const read = Promise.withResolvers<undefined>();
        const recounted = Promise.withResolvers<undefined>();
        const rendering = openClient().db.transaction(async (tx) => {
          const renderTx = asTestRaw<RenderTransaction>(tx);
          const body = await readBody(renderTx, candidate);
          read.resolve(undefined);
          await recounted.promise;
          return await writeSitemapShardFile(renderTx, {
            candidate,
            body,
            renderedAt: LAST_MODIFIED_AT,
          });
        });
        await read.promise;
        // The recount's writes, while the render's transaction is open and
        // has read: under a lock timeout far below a cold shard read, they
        // neither wait nor fail.
        await openClient().db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
          await tx.delete(caseLawSitemapShards).where(shardKey);
          await tx.insert(caseLawSitemapShards).values(shardRow);
          await tx
            .delete(caseLawSitemapShardFiles)
            .where(eq(caseLawSitemapShardFiles.country, COUNTRY));
        });
        recounted.resolve(undefined);
        expect(await rendering).toBe(false);
        expect(await fileCount(db)).toBe(0);
      });
    });
  });

  test("a write skips a shard row a deleter holds instead of waiting for it", async () => {
    const databaseUrl =
      process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required");
    await withFixture(async (db) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const candidate = await candidateFor(db);
        const body = await db.transaction(
          async (tx) =>
            await readBody(asTestRaw<RenderTransaction>(tx), candidate),
        );
        const held = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        // A recount deleting the row, not yet committed; it then rolls back.
        const holding = Result.tryPromise(
          async () =>
            await openClient().db.transaction(async (tx) => {
              await tx.delete(caseLawSitemapShards).where(shardKey);
              held.resolve(undefined);
              await release.promise;
              throw new Error("roll the held delete back");
            }),
        );
        await held.promise;
        const write = async () =>
          await openClient().db.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
            return await writeSitemapShardFile(
              asTestRaw<RenderTransaction>(tx),
              { candidate, body, renderedAt: LAST_MODIFIED_AT },
            );
          });
        try {
          expect(await write()).toBe(false);
          expect(await fileCount(db)).toBe(0);
        } finally {
          release.resolve(undefined);
        }
        expect((await holding).isErr()).toBe(true);
        // The delete rolled back: the row is the version the body was read
        // for, and the write stores it.
        expect(await write()).toBe(true);
        expect(await fileCount(db)).toBe(1);
      });
    });
  });
});

describe.skipIf(!enabled)("sitemap shard build evidence (postgres)", () => {
  // The guard that asks for the record runs on the embedded database
  // (`sitemap-shard-builds.db.test.ts`); the migrated one agrees with it.
  test("the recorded build is what the render lists and answers on a migrated database", async () => {
    const databaseUrl =
      process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required");
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const [observations] = await observeSitemapShardRenders(
        (logger) => openClient({ logger }).db,
        [{ render: renderSitemapShardBody }],
      );
      expect(
        await sitemapShardBuildOf(
          observations ?? panic("The render was observed"),
        ),
      ).toEqual(SITEMAP_SHARD_BUILDS.recorded);
    });
  });
});
