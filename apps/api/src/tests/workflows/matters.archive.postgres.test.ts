import { and, eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import archive from "@/api/handlers/workspaces/archive";
import { unwrapStatus } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  archive,
  "archiving a matter clears its selection once and leaves a neighboring matter with a running timer active",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const {
        db,
        organizationId,
        actorUserId: userId,
        targetUserId: colleague,
        cleanup,
      } = await seedMemberBillingScaling(openClient().db, 2);
      try {
        const matter = (name: string) => ({
          id: createSafeId<"workspace">(),
          name,
          status: WORKSPACE_STATUS.active,
        });
        const target = matter("Lease renewal");
        const running = matter("Lease dispute");
        const pair = [target, running];
        const ids = pair.map(({ id }) => id);
        await db
          .insert(workspaces)
          .values(
            pair.map((row) => ({ ...row, organizationId, reference: row.id })),
          );
        await db.insert(workspaceMembers).values([
          { userId, workspaceId: target.id },
          { userId, workspaceId: running.id },
          { userId: colleague, workspaceId: running.id },
        ]);
        const active = { userId, workspaceId: target.id };
        const retained = { userId: colleague, workspaceId: running.id };
        for (const selection of [active, retained]) {
          await db
            .update(member)
            .set({ lastActiveWorkspaceId: selection.workspaceId })
            .where(
              and(
                eq(member.organizationId, organizationId),
                eq(member.userId, selection.userId),
              ),
            );
        }
        const timer = {
          id: createSafeId<"timeEntry">(),
          workspaceId: running.id,
          timerStartedAt: new Date("2026-10-11T08:30:00Z"),
        };
        await db.insert(timeEntries).values({
          ...timer,
          organizationId,
          userId,
          dateWorked: "2026-10-11",
          timezoneId: "Europe/Prague",
          durationMinutes: 1,
          billedMinutes: 1,
          rateAtEntry: cents(0),
          currency: "CZK",
          narrative: "Reviewing proposed lease amendments",
        });
        const database = markRlsDatabase(db);
        const input = (workspaceId: typeof target.id) => {
          const request = new Request(
            `https://example.test/v1/workspaces/${workspaceId}/archive`,
            { method: "POST" },
          );
          return createTestHandlerContext<
            Parameters<typeof archive.handler>[0]
          >({
            workspaceId,
            params: { workspaceId },
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            request,
            safeDb: createSafeDb(database, ids, organizationId, userId),
            scopedDb: createScopedDb(database, ids, organizationId, userId),
            audit: createAuditRecorder({
              organizationId,
              userId,
              workspaceId,
              request,
              server: null,
            }),
          });
        };
        const read = async () => ({
          matters: new Set(
            await db
              .select({
                id: workspaces.id,
                name: workspaces.name,
                status: workspaces.status,
              })
              .from(workspaces)
              .where(eq(workspaces.organizationId, organizationId)),
          ),
          selections: new Set(
            await db
              .select({
                userId: member.userId,
                workspaceId: member.lastActiveWorkspaceId,
              })
              .from(member)
              .where(eq(member.organizationId, organizationId)),
          ),
          timers: await db
            .select({
              id: timeEntries.id,
              workspaceId: timeEntries.workspaceId,
              timerStartedAt: timeEntries.timerStartedAt,
            })
            .from(timeEntries)
            .where(inArray(timeEntries.workspaceId, ids)),
          events: await db
            .select({
              userId: auditLogs.userId,
              workspaceId: auditLogs.workspaceId,
              resourceId: auditLogs.resourceId,
              resourceType: auditLogs.resourceType,
              action: auditLogs.action,
              changes: auditLogs.changes,
            })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId)),
        });
        const event = (workspaceId: typeof target.id) => ({
          userId,
          workspaceId,
          resourceId: workspaceId,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          action: AUDIT_ACTION.UPDATE,
          changes: {
            status: {
              old: WORKSPACE_STATUS.active,
              new: WORKSPACE_STATUS.archived,
            },
          },
        });
        await verify({
          read,
          before: {
            matters: new Set(pair),
            selections: new Set([active, retained]),
            timers: [timer],
            events: [],
          },
          refused: input(running.id),
          refusal: {
            code: 409,
            response: {
              message: "Stop active timers before archiving this matter",
            },
          },
          retry: () => input(target.id),
          replay: "same-success",
          success: { success: true },
          after: {
            matters: new Set([
              { ...target, status: WORKSPACE_STATUS.archived },
              running,
            ]),
            selections: new Set([{ userId, workspaceId: null }, retained]),
            timers: [timer],
            events: [event(target.id)],
          },
        });

        await db
          .update(timeEntries)
          .set({ timerStartedAt: null })
          .where(eq(timeEntries.id, timer.id));
        deepStrictEqual(
          unwrapStatus(await archive.handler(input(running.id))),
          {
            code: undefined,
            value: { success: true },
          },
        );
        const recovered = await read();
        deepStrictEqual(
          recovered.matters,
          new Set(
            pair.map((row) => ({ ...row, status: WORKSPACE_STATUS.archived })),
          ),
        );
        deepStrictEqual(
          recovered.selections,
          new Set(
            [userId, colleague].map((id) => ({
              userId: id,
              workspaceId: null,
            })),
          ),
        );
        deepStrictEqual(recovered.timers, [{ ...timer, timerStartedAt: null }]);
        deepStrictEqual(recovered.events.length, 2);
        deepStrictEqual(new Set(recovered.events), new Set(ids.map(event)));
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
