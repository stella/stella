import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { workspaceViews } from "@/api/db/schema";
import createTab from "@/api/handlers/views/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { LAYOUT } from "@/api/tests/helpers/saved-view-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createTab,
  "a new tab sent twice is stored once, and a second overview is refused",
  async (verify, databaseUrl) => {
    await withPostgresActor(databaseUrl, async (fixture) => {
      const { testDb } = fixture;
      const { context, trailOf, workspaceId } = matterActor(fixture);
      const overviewId = createSafeId<"workspaceView">();
      await testDb.insert(workspaceViews).values({
        id: overviewId,
        workspaceId,
        name: "Overview",
        position: 0,
        layout: LAYOUT.overview,
      });
      const id = createSafeId<"workspaceView">();
      const input = (layout: (typeof LAYOUT)["overview" | "table"]) =>
        createTestHandlerContext<Parameters<typeof createTab.handler>[0]>({
          ...context({ method: "PUT", route: "/v1/views/:workspaceId" }),
          params: { workspaceId },
          body: v.parse(createTab.config.body, { id, name: "Leases", layout }),
        });
      await verify({
        read: async () => {
          const saved = await testDb
            .select({
              id: workspaceViews.id,
              position: workspaceViews.position,
            })
            .from(workspaceViews)
            .where(
              and(
                eq(workspaceViews.workspaceId, workspaceId),
                eq(workspaceViews.name, "Leases"),
              ),
            );
          const { events } = await trailOf(saved.map((view) => view.id));
          return { saved, events };
        },
        before: { saved: [], events: [] },
        refused: input(LAYOUT.overview),
        refusal: {
          code: 400,
          response: { message: "A matter holds only one overview view" },
        },
        retry: () => input(LAYOUT.table),
        replay: "stored-response",
        seededIds: [overviewId],
        createdResponse: {
          idKey: "id",
          expected: (viewId) => ({
            version: 1,
            id: viewId,
            name: "Leases",
            layout: LAYOUT.table,
            position: 1,
          }),
          timestampFormat: "iso",
          readStoredTimestamps: async (viewId) => {
            const [row] = await testDb
              .select({ createdAt: workspaceViews.createdAt })
              .from(workspaceViews)
              .where(eq(workspaceViews.id, toSafeId<"workspaceView">(viewId)));
            return { createdAt: row?.createdAt ?? new Date(Number.NaN) };
          },
        },
        created: (viewId) => ({
          saved: [{ id: viewId, position: 1 }],
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.VIEW,
              resourceId: viewId,
            },
          ],
        }),
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
