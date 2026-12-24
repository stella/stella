import { panic, Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs } from "@/api/db/schema";
import { toMatterActivityFilters } from "@/api/handlers/workspaces/matter-activity-query";
import { readOverviewActivityPage } from "@/api/handlers/workspaces/read-overview-activity.query";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";

const PAGE_LIMIT = 50;
/** Each item's own row, and the rows its target is resolved from. */
const ROWS_PER_ITEM = 10;
const PAGE_ROWS = (PAGE_LIMIT + 1) * ROWS_PER_ITEM;
/** Two walks, each down three levels and over the leaves its page takes. */
const PAGE_INDEX_BLOCKS = 2 * (3 + 2);

type ActivityQuery = Parameters<typeof toMatterActivityFilters>[0];

type ActivityFilter = { filter: string; query: ActivityQuery };

/** Read at every size of the table, each from its first page. */
const FIRST_PAGES = [
  { filter: "all", query: {} },
  { filter: "court", query: { category: "court" } },
  { filter: "actor", query: { actorId: "often" } },
  { filter: "action", query: { action: "update" } },
  {
    filter: "court of an actor",
    query: { category: "court", actorId: "often" },
  },
] as const satisfies readonly ActivityFilter[];

/** Read to their last page, at the largest size. */
const EVERY_PAGE = [
  { filter: "all", query: {} },
  { filter: "documents", query: { category: "documents" } },
] as const satisfies readonly ActivityFilter[];

/** The matter's own entries, and newer ones of its organization outside it. */
const OWN_ENTRIES = 1000;
const ORGANIZATION_ENTRIES = 500;
/** Entries of others: what the statistics know, and how far the table grows. */
const KNOWN_ENTRIES = 500;
const GROWTH_STEP = 250;
const GROWTH_STEPS = 30;

type ActivityPageOptions = Parameters<typeof readOverviewActivityPage>[0];
type ActivityTransaction = Parameters<
  Parameters<ActivityPageOptions["safeDb"]>[0]
>[0];

export type ActivityMatter = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

export type ActivityPageDatabase = {
  execute: (query: SQL) => PromiseLike<unknown>;
  /** One transaction under the tenant's role and scope, as a request has. */
  inScope: <T>(
    matter: ActivityMatter,
    run: (tx: ActivityTransaction) => Promise<T>,
  ) => Promise<T>;
};

type SeedEntriesOptions = {
  matter: ActivityMatter;
  place: "matter" | "organization";
  count: number;
};

const seedEntries = async (
  database: ActivityPageDatabase,
  { matter, place, count }: SeedEntriesOptions,
) => {
  const scope =
    place === "matter"
      ? sql`${matter.workspaceId}::uuid, timestamptz '2026-01-01 00:00:00Z'`
      : sql`NULL::uuid, timestamptz '2026-02-01 00:00:00Z'`;
  await database.execute(sql`
    INSERT INTO ${auditLogs} (
      id, organization_id, workspace_id, user_id, performer_id, action,
      resource_type, resource_id, performer_type, activity_category, created_at
    )
    SELECT gen_random_uuid(), ${matter.organizationId}, scope.workspace_id,
      ${matter.userId}, 'often', 'update', 'entity', gen_random_uuid()::text,
      'user',
      CASE WHEN n % 100 = 1 THEN 'court' WHEN n % 100 = 2 THEN NULL
        WHEN n % 3 = 0 THEN 'team' ELSE 'documents' END,
      scope.newest - n * interval '1 second'
    FROM (SELECT ${scope}) AS scope (workspace_id, newest),
      generate_series(1, ${count}::int) AS n
  `);
};

type AuditLogReads = { rows: number; indexBlocks: number };
const CountedReads = v.array(
  v.object({ rows: v.number(), indexBlocks: v.number() }),
);

/**
 * What this transaction read of the audit log so far: its rows, and the
 * blocks of the indexes that could order a page. The blocks also show the
 * entries a scan passes in an index without fetching their rows.
 */
const countReads = async (tx: ActivityTransaction): Promise<AuditLogReads> =>
  v
    .parse(
      CountedReads,
      executedRows(
        await tx.execute(sql`
          SELECT (seq_tup_read + coalesce(idx_tup_fetch, 0))::float8 AS rows, (
              SELECT sum(
                pg_catalog.pg_stat_get_xact_blocks_fetched(entry.indexrelid)
              )::float8
              FROM pg_catalog.pg_index AS entry
              JOIN pg_catalog.pg_class AS index ON index.oid = entry.indexrelid
              WHERE entry.indrelid = audit_log.relid
                AND index.relname <> 'audit_logs_org_resource_created_id_idx'
            ) AS "indexBlocks"
          FROM pg_catalog.pg_stat_xact_user_tables AS audit_log
          WHERE schemaname = 'public' AND relname = 'audit_logs'
        `),
      ),
    )
    .at(0) ?? panic("The audit log was not counted");

type ReadPageOptions = {
  matter: ActivityMatter;
  query: ActivityQuery;
  cursor: string | null;
};

const readPage = async (
  database: ActivityPageDatabase,
  { matter, query, cursor }: ReadPageOptions,
) => {
  const counted: AuditLogReads[] = [];
  const page = await readOverviewActivityPage({
    ...matter,
    cursor,
    limit: PAGE_LIMIT,
    filters: toMatterActivityFilters(query),
    featureAccessSnapshot: undefined,
    safeDb: async (read) =>
      Result.ok(
        await database.inScope(matter, async (tx) => {
          // A parallel worker's reads miss the counters. The first plan over
          // a table reads the head of each of its indexes, whatever it scans.
          await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
          await tx.execute(sql`SELECT FROM ${auditLogs} LIMIT 0`);
          const before = await countReads(tx);
          const value = await read(tx);
          const after = await countReads(tx);
          counted.push({
            rows: after.rows - before.rows,
            indexBlocks: after.indexBlocks - before.indexBlocks,
          });
          return value;
        }),
      ),
  });
  if (page.isErr()) {
    throw page.error;
  }
  return {
    items: page.value.items.length,
    nextCursor: page.value.nextCursor,
    reads: counted.at(0) ?? panic("The page was not counted"),
  };
};

type MeasuredPage = AuditLogReads & {
  /** Entries of others in the table when the page was read. */
  others: number;
  filter: string;
  /** Counted from one, the newest. */
  page: number;
  items: number;
};

/** The pages that read more than their own items need, or found none. */
export const pagesBeyondTheirItems = (measured: readonly MeasuredPage[]) =>
  measured.filter(
    ({ items, rows, indexBlocks }) =>
      items === 0 || rows > PAGE_ROWS || indexBlocks > PAGE_INDEX_BLOCKS,
  );

type MeasureOptions = { matter: ActivityMatter; other: ActivityMatter };

/**
 * Reads the pages of a matter whose organization the statistics do not know,
 * while the table grows. Every index then promises one row, so all that sets
 * two of them apart is how deep each one is: at some of the sizes one of the
 * wider indexes is the shallower. Leaves its entries behind.
 */
export const measurePagesOfUnknownMatter = async (
  database: ActivityPageDatabase,
  { matter, other }: MeasureOptions,
): Promise<MeasuredPage[]> => {
  // The depth has to follow the entries there are now.
  await database.execute(sql`REINDEX TABLE ${auditLogs}`);
  await seedEntries(database, {
    matter: other,
    place: "matter",
    count: KNOWN_ENTRIES,
  });
  await database.execute(sql`ANALYZE ${auditLogs}`);
  await seedEntries(database, { matter, place: "matter", count: OWN_ENTRIES });
  await seedEntries(database, {
    matter,
    place: "organization",
    count: ORGANIZATION_ENTRIES,
  });

  let others = KNOWN_ENTRIES;
  const measured: MeasuredPage[] = [];
  const measure = async (
    { filter, query }: ActivityFilter,
    { page, cursor }: { page: number; cursor: string | null },
  ) => {
    const { items, nextCursor, reads } = await readPage(database, {
      matter,
      query,
      cursor,
    });
    measured.push({ others, filter, page, items, ...reads });
    return nextCursor;
  };

  for (let step = 0; step <= GROWTH_STEPS; step += 1) {
    if (step > 0) {
      // db-await-in-loop: each size is measured after the one before
      await seedEntries(database, {
        matter: other,
        place: "matter",
        count: GROWTH_STEP,
      });
      others += GROWTH_STEP;
    }
    for (const entry of FIRST_PAGES) {
      await measure(entry, { page: 1, cursor: null });
    }
  }
  for (const entry of EVERY_PAGE) {
    let cursor: string | null = null;
    let page = 0;
    do {
      page += 1;
      // db-await-in-loop: each page starts where the one before ended
      cursor = await measure(entry, { page, cursor });
    } while (cursor !== null);
  }
  return measured;
};
