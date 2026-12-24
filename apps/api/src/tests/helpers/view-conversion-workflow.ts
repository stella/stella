import { asc, inArray } from "drizzle-orm";

import { auditLogs, workspaceViews } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { ViewLayout } from "@/api/lib/views-schema";
import type { getRlsFixture } from "@/api/tests/security/rls-fixture";

type Fixture = Pick<
  Awaited<ReturnType<typeof getRlsFixture>>,
  "testDb" | "ids"
>;

/** Two table views of one matter: the one to convert, and its neighbor. */
const seedViewConversion = async ({
  testDb,
  ids: { orgA: organizationId, wsA1: workspaceId, userA1: userId },
}: Fixture) => {
  const layout = {
    type: "table",
    version: 1,
    filters: [
      {
        type: "predicate",
        operand: { type: "kind" },
        op: "in",
        value: ["document"],
      },
    ],
    sorts: [{ propertyId: "_name", desc: true }],
    hiddenProperties: ["_kind"],
    calculations: [],
    columnOrder: ["_name", "_kind"],
    columnPinning: ["_name"],
  } as const satisfies ViewLayout;
  const view = {
    id: createSafeId<"workspaceView">(),
    workspaceId,
    name: "Signed contracts",
    layout,
    position: 0,
    createdAt: new Date("2026-03-16T08:30:00Z"),
  };
  const neighbor = {
    ...view,
    id: createSafeId<"workspaceView">(),
    name: "Drafts",
    position: 1,
  };
  const viewIds = [view.id, neighbor.id];
  const seeded = inArray(workspaceViews.id, viewIds);
  await testDb.insert(workspaceViews).values([view, neighbor]);

  const context = () => {
    const request = new Request(
      `https://example.test/v1/views/${workspaceId}/view/${view.id}/convert`,
      { method: "POST" },
    );
    return {
      workspaceId,
      params: { workspaceId, viewId: view.id },
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      request,
      route: "/v1/views/:workspaceId/view/:viewId/convert",
      safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
      scopedDb: createScopedDb(testDb, [workspaceId], organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId,
        userId,
        request,
        server: null,
      }),
    };
  };

  const read = async () => ({
    views: await testDb
      .select({
        id: workspaceViews.id,
        workspaceId: workspaceViews.workspaceId,
        name: workspaceViews.name,
        layout: workspaceViews.layout,
        position: workspaceViews.position,
        createdAt: workspaceViews.createdAt,
      })
      .from(workspaceViews)
      .where(seeded)
      .orderBy(asc(workspaceViews.position)),
    events: await testDb
      .select({
        userId: auditLogs.userId,
        workspaceId: auditLogs.workspaceId,
        action: auditLogs.action,
        resourceId: auditLogs.resourceId,
        changes: auditLogs.changes,
      })
      .from(auditLogs)
      .where(inArray(auditLogs.resourceId, viewIds)),
  });

  return { context, layout, neighbor, read, seeded, userId, view, workspaceId };
};

export const withViewConversion = async (
  fixture: Fixture,
  run: (
    conversion: Awaited<ReturnType<typeof seedViewConversion>>,
  ) => Promise<void>,
) => {
  const conversion = await seedViewConversion(fixture);
  try {
    await run(conversion);
  } finally {
    await fixture.testDb.delete(workspaceViews).where(conversion.seeded);
  }
};
