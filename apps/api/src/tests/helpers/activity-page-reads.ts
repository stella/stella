import { panic, Result } from "better-result";
import type { Logger, SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs } from "@/api/db/schema";
import { toMatterActivityFilters } from "@/api/handlers/workspaces/matter-activity-query";
import { readOverviewActivityPage } from "@/api/handlers/workspaces/read-overview-activity.query";
import type { SafeId } from "@/api/lib/branded-types";
import { readLinkedDecisionNames } from "@/api/lib/case-law/linked-decision-names";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readInIndexOrder } from "@/api/lib/db/index-order-read";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { planLines } from "@/api/tests/helpers/explain-plan";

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

type EarlierEntries = {
  organizations: number;
  perOrganization: number;
  /** Out of a hundred. */
  withoutCategory: number;
  growthSteps: number;
};

/**
 * What the table holds before the matter's organization comes. The sizes
 * decide between two indexes that both order a read, so each of them is one
 * where a read that names its index too loosely takes the wider one.
 */
export const EARLIER_ENTRIES = {
  /** The table grows through the sizes at which its indexes gain a level. */
  none: {
    organizations: 0,
    perOrganization: 0,
    withoutCategory: 0,
    growthSteps: 30,
  },
  /** An index of the entries without a category is as deep as one of all. */
  uncategorized: {
    organizations: 100,
    perOrganization: 200,
    withoutCategory: 100,
    growthSteps: 2,
  },
  /** An index with the resource in front is deeper than the matter's. */
  mixed: {
    organizations: 100,
    perOrganization: 20,
    withoutCategory: 30,
    growthSteps: 12,
  },
} as const satisfies Record<string, EarlierEntries>;

export const mintEarlierOrganizations = ({ organizations }: EarlierEntries) =>
  Array.from({ length: organizations }, () =>
    mintAuthProviderId<"organization">(),
  );

type ActivityPageOptions = Parameters<typeof readOverviewActivityPage>[0];
type ActivityTransaction = Parameters<
  Parameters<ActivityPageOptions["safeDb"]>[0]
>[0];

type ActivityMatter = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type LoggedStatement = { query: string; params: unknown[] };

/** Hand `logger` to the client whose pages are measured. */
export const createStatementLog = () => {
  const statements: LoggedStatement[] = [];
  return {
    statements,
    logger: {
      logQuery: (query, params) => {
        statements.push({ query, params });
      },
    } satisfies Logger,
  };
};

type ActivityPageDatabase = {
  execute: (query: SQL) => PromiseLike<unknown>;
  /** Every statement the client sent, oldest first. */
  statements: LoggedStatement[];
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
      resource_type, resource_id, performer_type, activity_category, changes,
      created_at
    )
    SELECT gen_random_uuid(), ${matter.organizationId}, scope.workspace_id,
      ${matter.userId}, 'often', 'update',
      CASE n % 5 WHEN 3 THEN 'entity_version' WHEN 4 THEN 'workspace_contact'
        ELSE 'entity' END,
      gen_random_uuid()::text, 'user',
      CASE WHEN n % 100 = 1 THEN 'court' WHEN n % 100 = 2 THEN NULL
        WHEN n % 3 = 0 THEN 'team' ELSE 'documents' END,
      -- Names a contact, so that the page looks its deletion up.
      CASE n % 5 WHEN 4 THEN jsonb_build_object('created',
        jsonb_build_object('new',
          jsonb_build_object('contactId', gen_random_uuid()))) END,
      scope.newest - n * interval '1 second'
    FROM (SELECT ${scope}) AS scope (workspace_id, newest),
      generate_series(1, ${count}::int) AS n
  `);
};

const seedEarlierEntries = async (
  database: ActivityPageDatabase,
  { perOrganization, withoutCategory }: EarlierEntries,
  organizationIds: readonly SafeId<"organization">[],
) => {
  await database.execute(sql`
    INSERT INTO ${auditLogs} (
      id, organization_id, workspace_id, user_id, action, resource_type,
      resource_id, activity_category, created_at
    )
    SELECT gen_random_uuid(), organization.id,
      md5('matter of ' || organization.id)::uuid, 'someone', 'update',
      'entity', gen_random_uuid()::text,
      CASE WHEN n % 100 < ${withoutCategory}::int THEN NULL
        ELSE 'documents' END,
      timestamptz '2025-01-01 00:00:00Z' + n * interval '1 minute'
    FROM jsonb_array_elements_text(
        ${JSON.stringify(organizationIds)}::text::jsonb
      ) AS organization (id),
      generate_series(1, ${perOrganization}::int) AS n
  `);
};

type AuditLogReads = { rows: number; indexBlocks: number };
const CountedReads = v.array(
  v.object({
    rows: v.number(),
    indexes: v.record(
      v.string(),
      v.object({ scans: v.number(), blocks: v.number() }),
    ),
  }),
);
type AuditLogCounters = v.InferOutput<typeof CountedReads>[number];

/**
 * What this transaction read of the audit log so far: its rows, and the scans
 * and blocks of each index that could order a page. The blocks also show the
 * entries a scan passes in an index without fetching their rows.
 */
const countReads = async (tx: ActivityTransaction): Promise<AuditLogCounters> =>
  v
    .parse(
      CountedReads,
      executedRows(
        await tx.execute(sql`
          SELECT (seq_tup_read + coalesce(idx_tup_fetch, 0))::float8 AS rows, (
              SELECT jsonb_object_agg(
                index.relname,
                jsonb_build_object(
                  'scans',
                  pg_catalog.pg_stat_get_xact_numscans(entry.indexrelid),
                  'blocks',
                  pg_catalog.pg_stat_get_xact_blocks_fetched(entry.indexrelid)
                )
              )
              FROM pg_catalog.pg_index AS entry
              JOIN pg_catalog.pg_class AS index ON index.oid = entry.indexrelid
              WHERE entry.indrelid = audit_log.relid
                AND index.relname <> 'audit_logs_org_resource_created_id_idx'
            ) AS indexes
          FROM pg_catalog.pg_stat_xact_user_tables AS audit_log
          WHERE schemaname = 'public' AND relname = 'audit_logs'
        `),
      ),
    )
    .at(0) ?? panic("The audit log was not counted");

/**
 * What a read took between two counts, without what its planning took. A
 * plan reads the head of every B-tree index of the table, whatever it scans,
 * unless the session still has it cached. Another session's schema change,
 * also one to other tables, can empty that cache at any time and more than
 * once. An index that was not scanned was read for its head alone, so it tells
 * how often that happened, give or take one when the cache is emptied while
 * the plan is made. If every index was scanned, none can tell.
 */
const readsBetween = (
  before: AuditLogCounters,
  after: AuditLogCounters,
): AuditLogReads => {
  const indexes = Object.entries(after.indexes).map(
    ([index, { scans, blocks }]) => ({
      scanned: scans > (before.indexes[index]?.scans ?? 0),
      blocks: blocks - (before.indexes[index]?.blocks ?? 0),
    }),
  );
  const unscanned = indexes.filter(({ scanned }) => !scanned);
  if (unscanned.length === 0) {
    panic(
      "The page scanned every index of the audit log, so none is left to tell what its planning read",
    );
  }
  const headReads = Math.max(...unscanned.map(({ blocks }) => blocks));
  return {
    rows: after.rows - before.rows,
    indexBlocks: indexes
      .filter(({ scanned }) => scanned)
      .reduce(
        (total, { blocks }) => total + Math.max(blocks - headReads, 0),
        0,
      ),
  };
};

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
  database.statements.length = 0;
  const page = await readOverviewActivityPage({
    ...matter,
    readDecisionNames: readLinkedDecisionNames,
    cursor,
    limit: PAGE_LIMIT,
    filters: toMatterActivityFilters(query),
    featureAccessSnapshot: undefined,
    safeDb: async (read) =>
      Result.ok(
        await database.inScope(matter, async (tx) => {
          // A parallel worker's reads miss the counters.
          await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
          const before = await countReads(tx);
          const value = await read(tx);
          const after = await countReads(tx);
          counted.push(readsBetween(before, after));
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
    statement:
      database.statements.find((logged) =>
        logged.query.includes("created_at_cursor"),
      ) ?? panic("The page's statement was not logged"),
  };
};

/** The logged statement again, each value bound where it was. */
const bindStatement = ({ query, params }: LoggedStatement): SQL => {
  const texts = query.split(/\$\d+/u);
  if (texts.length !== params.length + 1) {
    return panic("The logged statement and its values do not match");
  }
  return sql.join(
    texts.flatMap((text, index) =>
      index === 0
        ? [sql.raw(text)]
        : [sql`${params[index - 1]}`, sql.raw(text)],
    ),
  );
};

type ExplainPageOptions = {
  matter: ActivityMatter;
  statement: LoggedStatement;
};

/** How the page is read, under the settings and the scope it was read with. */
const explainPage = async (
  database: ActivityPageDatabase,
  { matter, statement }: ExplainPageOptions,
) =>
  await database.inScope(matter, async (tx) => {
    await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
    return await readInIndexOrder(tx, async () =>
      planLines(
        await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF) ${bindStatement(statement)}`,
        ),
      ),
    );
  });

/**
 * What the planner knew: each index, and the columns the walks begin with;
 * and which kind of plan the statement ran with so far. The printed plan is
 * always one for the statement's own values.
 */
const describeAuditLog = async (
  database: ActivityPageDatabase,
  { query }: LoggedStatement,
) => ({
  plans: executedRows(
    await database.execute(sql`
      SELECT custom_plans::int AS custom, generic_plans::int AS generic
      FROM pg_catalog.pg_prepared_statements WHERE statement = ${query}
    `),
  ),
  indexes: executedRows(
    await database.execute(sql`
      SELECT index.relname AS name, entry.indisvalid AS valid,
        entry.indisready AS ready, entry.indcheckxmin AS "checkXmin",
        index.relpages AS pages, index.reltuples AS entries,
        pg_catalog.pg_relation_size(index.oid) / 8192 AS "pagesNow"
      FROM pg_catalog.pg_index AS entry
      JOIN pg_catalog.pg_class AS index ON index.oid = entry.indexrelid
      WHERE entry.indrelid = 'public.audit_logs'::regclass
      ORDER BY index.oid
    `),
  ),
  statistics: executedRows(
    await database.execute(sql`
      SELECT attname AS name, null_frac AS nulls, n_distinct AS "distinct",
        most_common_freqs::text AS common
      FROM pg_catalog.pg_stats
      WHERE schemaname = 'public' AND tablename = 'audit_logs'
        AND attname IN (
          'organization_id', 'workspace_id', 'activity_category', 'created_at'
        )
    `),
  ),
});

type MeasuredPage = AuditLogReads & {
  /** Entries of others in the table when the page was read. */
  others: number;
  filter: string;
  /** Counted from one, the newest. */
  page: number;
  items: number;
};

/** Whether a page read more than its own items need, or found none. */
const isBeyondItsItems = ({ items, rows, indexBlocks }: MeasuredPage) =>
  items === 0 || rows > PAGE_ROWS || indexBlocks > PAGE_INDEX_BLOCKS;

type MeasuredPages = {
  pages: number;
  /**
   * The pages beyond their items. The first one of each filter says how it
   * was read and what the planner knew.
   */
  beyond: (MeasuredPage & {
    plan?: string[];
    auditLog?: Awaited<ReturnType<typeof describeAuditLog>>;
  })[];
};

type MeasureOptions = {
  matter: ActivityMatter;
  other: ActivityMatter;
  earlier: EarlierEntries;
  /** Of `mintEarlierOrganizations`, stored where the database asks for it. */
  earlierOrganizationIds: readonly SafeId<"organization">[];
};

/**
 * Reads the pages of a matter whose organization the statistics do not know,
 * while the table grows. Every index then promises one row, so all that sets
 * two of them apart is how deep each one is: at some of the sizes one of the
 * wider indexes is the shallower. Leaves its entries behind.
 */
export const measurePagesOfUnknownMatter = async (
  database: ActivityPageDatabase,
  { matter, other, earlier, earlierOrganizationIds }: MeasureOptions,
): Promise<MeasuredPages> => {
  await seedEarlierEntries(database, earlier, earlierOrganizationIds);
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
  const measured: MeasuredPages = { pages: 0, beyond: [] };
  const measure = async (
    { filter, query }: ActivityFilter,
    { page, cursor }: { page: number; cursor: string | null },
  ) => {
    const { items, nextCursor, reads, statement } = await readPage(database, {
      matter,
      query,
      cursor,
    });
    const result = { others, filter, page, items, ...reads };
    measured.pages += 1;
    if (isBeyondItsItems(result)) {
      const explained = measured.beyond.some((seen) => seen.filter === filter);
      measured.beyond.push(
        explained
          ? result
          : {
              ...result,
              plan: await explainPage(database, { matter, statement }),
              auditLog: await describeAuditLog(database, statement),
            },
      );
    }
    return nextCursor;
  };

  for (let step = 0; step <= earlier.growthSteps; step += 1) {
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
