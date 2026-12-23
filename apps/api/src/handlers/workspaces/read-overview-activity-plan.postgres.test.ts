import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { auditLogs } from "@/api/db/schema";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { explainAsStella } from "@/api/tests/explain-as-stella";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { capturedStatementQuery } from "@/api/tests/query-perf/statement-measurement";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

import { toMatterActivityFilters } from "./matter-activity-query";
import { readOverviewActivityPage } from "./read-overview-activity.query";

const planNodes = (
  node: Record<string, unknown>,
): Record<string, unknown>[] => {
  const children = node["Plans"];
  return isUnknownArray(children)
    ? [node, ...children.filter(isRecord).flatMap(planNodes)]
    : [node];
};

test.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "plan of one activity page by matter size",
  async () => {
    await withGatedTestClients(
      process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
      async ({ openClient }) => {
        const statements: { text: string; params: readonly unknown[] }[] = [];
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
        try {
          let seeded = 0;
          for (const size of [1000, 4000]) {
            await db.execute(sql`
              INSERT INTO ${auditLogs} (
                id, organization_id, workspace_id, user_id, action,
                resource_type, resource_id, changes, performer_type,
                activity_category, created_at
              )
              SELECT gen_random_uuid(), ${organizationId}, ${workspaceId},
                ${userId}, 'update', 'entity', gen_random_uuid()::text,
                '{"name":{"old":"Draft","new":"Agreement"}}'::jsonb,
                'user', 'documents',
                timestamptz '2026-01-01 00:00:00Z' - n * interval '1 second'
              FROM generate_series(${seeded + 1}::int, ${size}::int) AS n
            `);
            seeded = size;
            await db.execute(sql`ANALYZE ${auditLogs}`);
            const readPage = async (cursor: string | null) => {
              statements.length = 0;
              const page = await readOverviewActivityPage({
                cursor,
                limit: 50,
                filters: toMatterActivityFilters({}),
                featureAccessSnapshot: fixture.context.featureAccessSnapshot,
                organizationId,
                userId,
                workspaceId,
                safeDb: async (read) => Result.ok(await db.transaction(read)),
              });
              const statement = statements.find(({ text }) =>
                text.includes("created_at_cursor"),
              );
              return {
                next: page.unwrap().nextCursor,
                statement: statement ?? panic("No activity statement ran"),
              };
            };
            const first = await readPage(null);
            let last = first;
            while (last.next !== null) {
              last = await readPage(last.next);
            }
            for (const [position, { statement }] of Object.entries({
              first,
              last,
            })) {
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
                query: capturedStatementQuery(statement),
              });
              const root = plan ?? panic("No plan");
              process.stdout.write(
                `activity-plan ${JSON.stringify({ size, position, ms: root["Execution Time"] })}\n`,
              );
              for (const node of planNodes(root.Plan)) {
                if (node["Relation Name"] !== "audit_logs") {
                  continue;
                }
                process.stdout.write(
                  `activity-plan-node ${JSON.stringify({
                    size,
                    position,
                    alias: node["Alias"],
                    node: node["Node Type"],
                    index: node["Index Name"],
                    indexCond: node["Index Cond"],
                    loops: node["Actual Loops"],
                    rows: node["Actual Rows"],
                    removed: node["Rows Removed by Filter"],
                  })}\n`,
                );
              }
            }
          }
          expect(seeded).toBe(4000);
        } finally {
          await db
            .delete(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId));
          await fixture.cleanup();
        }
      },
    );
  },
  600_000, // timeout: walks and analyzes every page at two sizes
);
