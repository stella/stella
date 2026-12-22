import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  legalListColumns,
  legalLists,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { env } from "@/api/env";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import {
  LIST_COLUMN_LIMIT_ERROR_CODE,
  LIST_COLUMN_OVERFLOW_ERROR_CODE,
} from "@/api/lib/lists/column-error-codes";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

import readList from "../get";
import createColumn from "./create";

const testState = createTestState({ file: import.meta.path, config: env });

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgres) {
  describe.skip("list column admission on PostgreSQL", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
} else {
  test("column binding observes a concurrent property removal and admits one writer at the final slot", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db: rootDb, sql: observer } = openClient();
      const db = markRlsDatabase(rootDb);
      const { db: controlDb } = openClient();
      const workerDbs = Array.from({ length: 4 }, () =>
        markRlsDatabase(openClient({ max: 1 }).db),
      );
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const listId = createSafeId<"legalList">();
      const propertyIds = Array.from(
        { length: LIMITS.legalListColumnsPerList + workerDbs.length },
        () => createSafeId<"property">(),
      );
      await db.insert(organization).values({
        id: organizationId,
        name: "List column fixture",
        slug: organizationId,
        createdAt: new Date(),
      });
      await db.insert(user).values({
        id: userId,
        name: "Fixture user",
        email: `${userId}@example.test`,
        emailVerified: true,
      });
      testState.setConfig(
        "API_FEATURE_ACCESS_GRANTS",
        organizationFeatureGrants(organizationId, [LEGAL_LISTS_FEATURE_ID]),
      );
      try {
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "owner",
          createdAt: new Date(),
        });
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Fixture matter",
          reference: Bun.randomUUIDv7(),
        });
        await db.insert(legalLists).values({
          id: listId,
          workspaceId,
          name: "Fixture list",
          createdBy: userId,
        });
        const retiring = createSafeId<"property">();
        await db.insert(properties).values(
          [...propertyIds, retiring].map((id) => ({
            id,
            workspaceId,
            name: id,
            status: "fresh" as const,
            content: { version: 1 as const, type: "text" as const },
            tool: { version: 1 as const, type: "manual-input" as const },
          })),
        );
        const initial = propertyIds.slice(
          0,
          LIMITS.legalListColumnsPerList - 1,
        );
        await db.insert(legalListColumns).values(
          initial.map((propertyId, position) => ({
            id: createSafeId<"legalListColumn">(),
            workspaceId,
            listId,
            propertyId,
            position,
          })),
        );
        const auditedOperations: unknown[] = [];
        const baseContext = {
          audit: auditRecorderDouble((events) => {
            auditedOperations.push(
              ...events.map((event) => event.metadata?.["operation"]),
            );
          }),
          workspaceId,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
        };
        const read = async () =>
          await readList.handler(
            createTestHandlerContext<Parameters<typeof readList.handler>[0]>({
              scopedDb: NO_DB,
              ...baseContext,
              safeDb: createSafeDb(db, [workspaceId], organizationId, userId),
              params: { listId, workspaceId },
            }),
          );
        const before = await read();
        if (before instanceof HttpStatusResponse) {
          panic("Fixture list must be readable");
        }
        expect(before.columns.map((column) => column.propertyId)).toEqual(
          initial,
        );

        const workers = await Promise.all(
          workerDbs.map(async (workerDb, index) => {
            const pidRows = await workerDb.execute<{ pid: number }>(
              sql`SELECT pg_backend_pid() AS pid`,
            );
            const pid =
              pidRows.at(0)?.pid ?? panic("Worker session must exist");
            const propertyId =
              propertyIds.at(initial.length + index) ??
              panic("Worker property must exist");
            return {
              pid,
              create: async (id = propertyId) =>
                await createColumn.handler(
                  createTestHandlerContext<
                    Parameters<typeof createColumn.handler>[0]
                  >({
                    scopedDb: NO_DB,
                    ...baseContext,
                    request: new Request(
                      `https://example.test/v1/lists/${workspaceId}/columns`,
                      { method: "POST" },
                    ),
                    route: "/v1/lists/:workspaceId/columns",
                    safeDb: createSafeDb(
                      workerDb,
                      [workspaceId],
                      organizationId,
                      userId,
                    ),
                    body: { listId, propertyId: id },
                  }),
                ),
            };
          }),
        );
        const binding = workers.at(0) ?? panic("Missing binding worker");
        const attempts: ReturnType<typeof binding.create>[] = [];
        try {
          await controlDb.transaction(async (tx) => {
            const deleted = await tx
              .delete(properties)
              .where(eq(properties.id, retiring))
              .returning({ pid: sql<number>`pg_backend_pid()` });
            const holdingPid =
              deleted.at(0)?.pid ?? panic("Missing retiring property");
            attempts.push(binding.create(retiring));
            await waitForBlockedPid(observer, {
              holdingPid,
              waitingPid: binding.pid,
            });
          });
        } finally {
          await Promise.allSettled(attempts);
        }
        const [missing] = await Promise.all(attempts);
        if (!(missing instanceof HttpStatusResponse)) {
          panic("A removed property cannot be bound");
        }
        expect(missing.code).toBe(404);
        expect(missing.response).toEqual({
          message: "List or property not found",
        });
        expect(auditedOperations).toEqual([]);

        const pending: ReturnType<(typeof workers)[number]["create"]>[] = [];
        try {
          await controlDb.transaction(async (tx) => {
            await tx
              .select({ id: legalLists.id })
              .from(legalLists)
              .where(eq(legalLists.id, listId))
              .for("update");
            pending.push(
              ...workers.map(async (worker) => await worker.create()),
            );
            await waitForExternalState({
              description:
                "every column worker waits at the locked admission boundary",
              read: async () =>
                (
                  await db.execute<{ waiting: number }>(sql`
                    SELECT count(*)::integer AS waiting FROM pg_stat_activity
                    WHERE pid IN (${sql.join(
                      workers.map(({ pid }) => sql`${pid}`),
                      sql`, `,
                    )})
                      AND wait_event_type = 'Lock'`)
                ).at(0)?.waiting === workers.length,
            });
          });
        } finally {
          // Drain writers after releasing the control lock, before deleting fixture rows.
          await Promise.all(pending);
        }
        const results = await Promise.all(pending);
        expect(
          results.filter((result) => !(result instanceof HttpStatusResponse)),
        ).toHaveLength(1);
        const refused = results.filter(
          (result) => result instanceof HttpStatusResponse,
        );
        expect(refused).toHaveLength(workers.length - 1);
        // Only the admitted column is audited; refusals record nothing.
        expect(auditedOperations).toEqual(["column_added"]);
        for (const refusal of refused) {
          expect(refusal.code).toBe(400);
          expect(refusal.response).toHaveProperty(
            "code",
            LIST_COLUMN_LIMIT_ERROR_CODE,
          );
        }
        expect(
          await db.$count(
            legalListColumns,
            eq(legalListColumns.listId, listId),
          ),
        ).toBe(LIMITS.legalListColumnsPerList);
        const after = await read();
        if (after instanceof HttpStatusResponse) {
          panic("At-cap list must be readable");
        }
        expect(after.columns).toHaveLength(LIMITS.legalListColumnsPerList);
        expect(
          after.columns
            .slice(0, initial.length)
            .map((column) => column.propertyId),
        ).toEqual(initial);
        const admitted = results.find(
          (result) => !(result instanceof HttpStatusResponse),
        );
        if (!admitted || admitted instanceof HttpStatusResponse) {
          panic("One column must be admitted");
        }
        expect(after.columns.at(-1)?.id).toBe(admitted.id);

        const overflowProperty =
          propertyIds.at(-1) ?? panic("Overflow property must exist");
        await db.insert(legalListColumns).values({
          id: createSafeId<"legalListColumn">(),
          workspaceId,
          listId,
          propertyId: overflowProperty,
          position: LIMITS.legalListColumnsPerList,
        });
        const overflow = await read();
        expect(overflow).toBeInstanceOf(HttpStatusResponse);
        if (overflow instanceof HttpStatusResponse) {
          expect(overflow.code).toBe(409);
          expect(overflow.response).toHaveProperty(
            "code",
            LIST_COLUMN_OVERFLOW_ERROR_CODE,
          );
          expect(overflow.response).not.toHaveProperty("columns");
        }
        expect(
          await db.$count(
            legalListColumns,
            eq(legalListColumns.listId, listId),
          ),
        ).toBe(LIMITS.legalListColumnsPerList + 1);
      } finally {
        await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });
  }, 20_000);
}
