import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { auditLogs, contacts, entities, entityVersions } from "@/api/db/schema";
import type { TransactionOf } from "@/api/db/scoped";
import { setScopedTransactionSettings } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { explainAsStella } from "@/api/tests/explain-as-stella";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { capturedStatementQuery } from "@/api/tests/query-perf/statement-measurement";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

import { toMatterActivityFilters } from "./matter-activity-query";
import { readOverviewActivityPage } from "./read-overview-activity.query";

const PAGE_LIMIT = 50;
const SIZES = [1000, 4000] as const;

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

type Statement = { text: string; params: readonly unknown[] };

const printPlan = (
  label: Record<string, unknown>,
  node: Record<string, unknown>,
  depth = 0,
): void => {
  process.stdout.write(
    `activity-plan ${JSON.stringify({
      ...label,
      depth,
      node: node["Node Type"],
      parent: node["Parent Relationship"],
      sub: node["Subplan Name"],
      alias: node["Alias"],
      index: node["Index Name"],
      indexCond: node["Index Cond"],
      sortKey: node["Sort Key"],
      startup: node["Startup Cost"],
      cost: node["Total Cost"],
      planned: node["Plan Rows"],
      rows: node["Actual Rows"],
      loops: node["Actual Loops"],
      removed: node["Rows Removed by Filter"],
    })}\n`,
  );
  const children = node["Plans"];
  if (isUnknownArray(children)) {
    for (const child of children.filter(isRecord)) {
      printPlan(label, child, depth + 1);
    }
  }
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "matter activity on Postgres",
  () => {
    test("every page reads the rows of its own items", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const statements: Statement[] = [];
          const { db } = openClient({
            max: 1,
            logger: {
              logQuery: (text, params) => {
                statements.push({ text, params });
              },
            },
          });
          const fixture = await seedTimeEntryReportScaling(db, 1);
          const { organizationId, userId, workspaceId } = fixture;
          const liveEntityId = createSafeId<"entity">();

          const readPage = async (
            category: "all" | "documents",
            cursor: string | null,
          ) => {
            const counted: TableRows[] = [];
            statements.length = 0;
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
              statement:
                statements.find(({ text }) =>
                  text.includes("created_at_cursor"),
                ) ?? panic("No activity statement ran"),
              rowsRead: counted.at(0) ?? panic("The page was not counted"),
            };
          };

          const walk = async (category: "all" | "documents") => {
            const ids = new Set<string>();
            const rowsPerPage: TableRows[] = [];
            const pages: Statement[] = [];
            let cursor: string | null = null;
            do {
              // db-await-in-loop: each page starts where the one before ended
              const { page, rowsRead, statement } = await readPage(
                category,
                cursor,
              );
              pages.push(statement);
              for (const item of page.items) {
                ids.add(item.id);
              }
              rowsPerPage.push(rowsRead);
              cursor = page.nextCursor;
            } while (cursor !== null);
            return { ids, pages, rowsPerPage };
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
              // gone, beside a matter and an organization with much more.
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
                  CASE WHEN n % 4 = 3 THEN 'team' ELSE 'documents' END,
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
                const { ids, pages, rowsPerPage } = await walk(category);
                process.stdout.write(
                  `activity-page-rows ${JSON.stringify({ size, category, rowsPerPage })}\n`,
                );
                expect(ids.size).toBe(
                  category === "all" ? size : (size * 3) / 4,
                );
                const last = pages.length - 1;
                for (const page of new Set([
                  0,
                  1,
                  Math.floor(last / 2),
                  last,
                ])) {
                  // db-await-in-loop: four plans, one after another
                  const [plan] = await explainAsStella({
                    database: db,
                    organizationId,
                    userId,
                    workspaceScope: {
                      type: WORKSPACE_ACCESS_MODE.membership,
                      serverValidatedWorkspaceIds: [workspaceId],
                    },
                    featureIds: [],
                    jit: "off",
                    query: capturedStatementQuery(
                      pages[page] ?? panic("Missing page"),
                    ),
                  });
                  printPlan(
                    { size, category, page },
                    (plan ?? panic("No plan")).Plan,
                  );
                }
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
    }, 600_000); // timeout: walks every page of 1,000 and 4,000 entries twice
  },
);
