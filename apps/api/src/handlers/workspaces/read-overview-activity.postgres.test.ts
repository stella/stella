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
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

import { toMatterActivityFilters } from "./matter-activity-query";
import { readOverviewActivityPage } from "./read-overview-activity.query";

const PAGE_LIMIT = 50;
const SIZES = [1000, 4000] as const;
/** Each row itself, and the rows its target is resolved from. */
const ROWS_PER_ITEM = 10;

const RowsRead = v.tuple([v.object({ rows: v.number() })]);

/** Rows this transaction has read; another suite's reads never count. */
const readRowCount = async (tx: TransactionOf<GatedTestDb>) => {
  const [counter] = v.parse(
    RowsRead,
    executedRows(
      await tx.execute(sql`
        SELECT coalesce(sum(seq_tup_read + coalesce(idx_tup_fetch, 0)), 0)::float8 AS rows
        FROM pg_catalog.pg_stat_xact_user_tables
        WHERE relid IN (
          'public.audit_logs'::regclass, 'public.entities'::regclass,
          'public.entity_versions'::regclass, 'public.contacts'::regclass
        )
      `),
    ),
  );
  return counter.rows;
};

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
            let rowsRead = 0;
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
                    const before = await readRowCount(tx);
                    const value = await read(tx);
                    rowsRead = (await readRowCount(tx)) - before;
                    return value;
                  }),
                ),
            });
            if (page.isErr()) {
              throw page.error;
            }
            return { page: page.value, rowsRead };
          };

          const walk = async (category: "all" | "documents") => {
            const ids = new Set<string>();
            const rowsPerPage: number[] = [];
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
                const { ids, rowsPerPage } = await walk(category);
                process.stdout.write(
                  `activity-page-rows ${JSON.stringify({ size, category, rowsPerPage })}\n`,
                );
                expect(ids.size).toBe(
                  category === "all" ? size : (size * 3) / 4,
                );
                expect(Math.min(...rowsPerPage)).toBeGreaterThan(0);
                expect(Math.max(...rowsPerPage)).toBeLessThanOrEqual(
                  (PAGE_LIMIT + 1) * ROWS_PER_ITEM,
                );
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
  },
);
