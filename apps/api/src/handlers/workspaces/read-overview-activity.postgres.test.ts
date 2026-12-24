import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { organization } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { auditLogs, contacts, entities, entityVersions } from "@/api/db/schema";
import type { TransactionOf } from "@/api/db/scoped";
import { setScopedTransactionSettings } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  createStatementLog,
  disturbance,
  EARLIER_ENTRIES,
  measurePagesOfUnknownMatter,
  mintEarlierOrganizations,
} from "@/api/tests/helpers/activity-page-reads";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

import { toMatterActivityFilters } from "./matter-activity-query";
import { readOverviewActivityPage } from "./read-overview-activity.query";

const PAGE_LIMIT = 50;
const SIZES = [1000, 4000] as const;
/** Each row itself, and the rows its target is resolved from. */
const ROWS_PER_ITEM = 10;

const COUNTED_TABLES = [
  "audit_logs",
  "contacts",
  "entities",
  "entity_versions",
] as const;
type TableRows = Record<(typeof COUNTED_TABLES)[number], number>;

const RowsRead = v.array(
  v.object({ name: v.picklist(COUNTED_TABLES), rows: v.number() }),
);

/** Rows this transaction has read; another suite's reads never count. */
const readTableRows = async (
  tx: TransactionOf<GatedTestDb>,
): Promise<TableRows> => {
  const read = new Map(
    v
      .parse(
        RowsRead,
        executedRows(
          await tx.execute(sql`
            SELECT relname AS name,
              (seq_tup_read + coalesce(idx_tup_fetch, 0))::float8 AS rows
            FROM pg_catalog.pg_stat_xact_user_tables
            WHERE schemaname = 'public'
              AND relname IN ${COUNTED_TABLES}
          `),
        ),
      )
      .map(({ name, rows }) => [name, rows]),
  );
  return {
    audit_logs: read.get("audit_logs") ?? 0,
    contacts: read.get("contacts") ?? 0,
    entities: read.get("entities") ?? 0,
    entity_versions: read.get("entity_versions") ?? 0,
  };
};

const rowsSince = (before: TableRows, after: TableRows): TableRows => ({
  audit_logs: after.audit_logs - before.audit_logs,
  contacts: after.contacts - before.contacts,
  entities: after.entities - before.entities,
  entity_versions: after.entity_versions - before.entity_versions,
});

const totalRows = (rows: TableRows) =>
  COUNTED_TABLES.reduce((total, table) => total + rows[table], 0);

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "matter activity on Postgres",
  () => {
    test("every page reads the rows of its own items", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          const fixture = await seedTimeEntryReportScaling(db, 1);
          const { organizationId, userId, workspaceId } = fixture;
          const liveEntityId = createSafeId<"entity">();

          const readPage = async (
            category: "all" | "documents",
            cursor: string | null,
          ) => {
            const counted: TableRows[] = [];
            const page = await readOverviewActivityPage({
              cursor,
              limit: PAGE_LIMIT,
              filters: toMatterActivityFilters({ category }),
              featureAccessSnapshot: fixture.context.featureAccessSnapshot,
              organizationId,
              userId,
              workspaceId,
              safeDb: async (read) =>
                Result.ok(
                  await db.transaction(async (tx) => {
                    await setScopedTransactionSettings({
                      tx,
                      organizationId,
                      userId,
                      workspaceScope: {
                        type: WORKSPACE_ACCESS_MODE.membership,
                        serverValidatedWorkspaceIds: [workspaceId],
                      },
                      featureIds: [],
                    });
                    // A parallel worker's reads miss these counters.
                    await tx.execute(
                      sql`SET LOCAL max_parallel_workers_per_gather = 0`,
                    );
                    const before = await readTableRows(tx);
                    const value = await read(tx);
                    counted.push(rowsSince(before, await readTableRows(tx)));
                    return value;
                  }),
                ),
            });
            if (page.isErr()) {
              throw page.error;
            }
            return {
              page: page.value,
              rowsRead: counted.at(0) ?? panic("The page was not counted"),
            };
          };

          const walk = async (category: "all" | "documents") => {
            const ids = new Set<string>();
            const rowsPerPage: TableRows[] = [];
            let cursor: string | null = null;
            do {
              // db-await-in-loop: each page starts where the one before ended
              const { page, rowsRead } = await readPage(category, cursor);
              for (const item of page.items) {
                ids.add(item.id);
              }
              rowsPerPage.push(rowsRead);
              cursor = page.nextCursor;
            } while (cursor !== null);
            return { ids, rowsPerPage };
          };

          try {
            await db.insert(entities).values({
              id: liveEntityId,
              workspaceId,
              kind: "document",
              name: "Agreement",
            });
            let seeded = 0;
            for (const size of SIZES) {
              // Entities that are gone, versions without an entity id, one
              // document that is edited again and again, and contacts that are
              // gone, beside a matter and an organization with much more. Some
              // entries come from before the category was stored.
              // db-await-in-loop: each size is measured after the one before
              await db.execute(sql`
                INSERT INTO ${auditLogs} (
                  id, organization_id, workspace_id, user_id, action,
                  resource_type, resource_id, changes, performer_type,
                  activity_category, created_at
                )
                SELECT gen_random_uuid(), ${organizationId}, ${workspaceId},
                  ${userId}, 'update',
                  CASE n % 4 WHEN 1 THEN 'entity_version'
                    WHEN 3 THEN 'workspace_contact' ELSE 'entity' END,
                  CASE WHEN n % 4 = 2 THEN ${liveEntityId}::text
                    ELSE gen_random_uuid()::text END,
                  CASE WHEN n % 4 = 3 THEN jsonb_build_object(
                    'created', jsonb_build_object('old', null, 'new',
                      jsonb_build_object('contactId', gen_random_uuid())))
                    ELSE jsonb_build_object('name', jsonb_build_object(
                      'old', 'Draft', 'new', 'Agreement')) END,
                  'user',
                  CASE WHEN n % 8 = 0 THEN NULL WHEN n % 4 = 3 THEN 'team'
                    ELSE 'documents' END,
                  timestamptz '2026-01-01 00:00:00Z' - n * interval '1 second'
                FROM generate_series(${seeded + 1}::int, ${size}::int) AS n
              `);
              await db.execute(sql`
                INSERT INTO ${auditLogs} (
                  id, organization_id, user_id, action, resource_type,
                  resource_id, performer_type
                )
                SELECT gen_random_uuid(), ${organizationId}, ${userId},
                  'update', 'contact', gen_random_uuid()::text, 'user'
                FROM generate_series(${seeded + 1}::int, ${size}::int)
              `);
              await db.execute(sql`
                INSERT INTO ${entities} (id, workspace_id, kind, name)
                SELECT gen_random_uuid(), ${workspaceId}, 'document', 'Other'
                FROM generate_series(${seeded + 1}::int, ${size}::int)
              `);
              await db.execute(sql`
                INSERT INTO ${entityVersions} (id, workspace_id, entity_id)
                SELECT gen_random_uuid(), ${workspaceId}, ${entities.id}
                FROM ${entities}
                WHERE ${entities.workspaceId} = ${workspaceId}
                  AND NOT EXISTS (
                    SELECT 1 FROM ${entityVersions}
                    WHERE ${entityVersions.entityId} = ${entities.id}
                  )
              `);
              await insertOwnerContacts(
                db,
                Array.from({ length: size - seeded }, () => ({
                  organizationId,
                  type: "person" as const,
                  displayName: "Other",
                })),
              );
              seeded = size;
              await db.execute(
                sql`ANALYZE ${auditLogs}, ${entities}, ${entityVersions}, ${contacts}`,
              );
              for (const category of ["all", "documents"] as const) {
                const { ids, rowsPerPage } = await walk(category);
                process.stdout.write(
                  `activity-page-rows ${JSON.stringify({ size, category, rowsPerPage })}\n`,
                );
                expect(ids.size).toBe(
                  category === "all" ? size : (size * 3) / 4,
                );
                // Each page, with what it read of each table.
                expect(
                  rowsPerPage.filter((rows) => {
                    const total = totalRows(rows);
                    return (
                      total === 0 || total > (PAGE_LIMIT + 1) * ROWS_PER_ITEM
                    );
                  }),
                ).toEqual([]);
              }
            }
          } finally {
            await db
              .delete(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId));
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: walks every page of 1,000 and 4,000 entries twice

    // timeout: reads some two hundred pages while the table grows
    test.each(Object.entries(EARLIER_ENTRIES))(
      "a page stays in the index of its own rows, earlier entries: %s",
      async (_name, earlier) => {
        await withGatedTestClients(
          process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
          async ({ openClient }) => {
            const { statements, logger } = createStatementLog();
            const { db } = openClient({ max: 1, logger });
            const elsewhere = openClient({ max: 1 }).db;
            let calls = 0;
            disturbance.run = async () => {
              calls += 1;
              if (calls <= 3) {
                // More changes in one commit than the shared queue holds.
                await elsewhere.execute(sql`DO $$ BEGIN
                  FOR i IN 1..500 LOOP
                    EXECUTE format('CREATE TABLE proof_flood_%s (id int PRIMARY KEY)', i);
                    EXECUTE format('DROP TABLE proof_flood_%s', i);
                  END LOOP;
                END $$`);
                return;
              }
              await elsewhere.execute(sql`DO $$ DECLARE name text; BEGIN
                FOR name IN SELECT index.relname FROM pg_index AS entry
                  JOIN pg_class AS index ON index.oid = entry.indexrelid
                  JOIN pg_am AS method ON method.oid = index.relam
                  WHERE entry.indrelid = 'public.audit_logs'::regclass
                    AND method.amname = 'btree'
                LOOP
                  EXECUTE format('ALTER INDEX public.%I SET (fillfactor = 90)', name);
                END LOOP;
              END $$`);
            };
            const matter = await seedTimeEntryReportScaling(db, 1);
            const other = await seedTimeEntryReportScaling(db, 1);
            const earlierOrganizationIds = mintEarlierOrganizations(earlier);
            try {
              if (earlierOrganizationIds.length > 0) {
                await db.insert(organization).values(
                  earlierOrganizationIds.map((id) => ({
                    id,
                    name: "Earlier fixture",
                    slug: id,
                    createdAt: new Date("2020-01-01"),
                  })),
                );
              }
              const measured = await measurePagesOfUnknownMatter(
                {
                  statements,
                  execute: async (query) => await db.execute(query),
                  inScope: async (
                    { organizationId, userId, workspaceId },
                    run,
                  ) =>
                    await db.transaction(async (tx) => {
                      await setScopedTransactionSettings({
                        tx,
                        organizationId,
                        userId,
                        workspaceScope: {
                          type: WORKSPACE_ACCESS_MODE.membership,
                          serverValidatedWorkspaceIds: [workspaceId],
                        },
                        featureIds: [],
                      });
                      return await run(tx);
                    }),
                },
                { matter, other, earlier, earlierOrganizationIds },
              );
              expect(measured.pages).toBeGreaterThan(0);
              expect(measured.beyond).toEqual([]);
            } finally {
              await db
                .delete(auditLogs)
                .where(
                  inArray(auditLogs.organizationId, [
                    matter.organizationId,
                    other.organizationId,
                    ...earlierOrganizationIds,
                  ]),
                );
              await deleteOrganizationsForTest(db, earlierOrganizationIds);
              await matter.cleanup();
              await other.cleanup();
            }
          },
        );
      },
      120_000,
    ); // timeout: reads some two hundred pages while the table grows
  },
);
