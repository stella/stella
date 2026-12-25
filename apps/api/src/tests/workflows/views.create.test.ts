import { eq } from "drizzle-orm";
import * as v from "valibot";

import { workspaceViews } from "@/api/db/schema";
import createTab from "@/api/handlers/views/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  LAYOUT,
  savedViews,
  TABLE_SHOWN,
} from "@/api/tests/helpers/saved-view-workflow";

testRlsWriteWorkflow(
  createTab,
  "a new tab stands last in the matter with its layout for a colleague too, an intern adds none, and a second overview is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, ids, testDb } = actors;
    const views = savedViews(actors);
    const files = await views.tab("Files", 0);
    const overviewId = createSafeId<"workspaceView">();
    await testDb.insert(workspaceViews).values({
      id: overviewId,
      workspaceId: ids.wsA1,
      name: "Overview",
      position: 1,
      layout: LAYOUT.overview,
    });
    const overview = {
      id: overviewId,
      name: "Overview",
      position: 1,
      layout: { type: "overview", hiddenProperties: [] },
    };
    const id = createSafeId<"workspaceView">();
    const input = (
      by: keyof typeof people,
      layout: (typeof LAYOUT)[keyof typeof LAYOUT] = LAYOUT.table,
    ) =>
      request(createTab, {
        by,
        matter: ids.wsA1,
        method: "PUT",
        route: "/v1/views/:workspaceId",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(createTab.config.body, { id, name: "Leases", layout }),
      });
    const read = async () => ({
      tabs: await views.tabs(),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VIEW),
    });
    await expectRefusals(createTab, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { tabs: [files, overview], events: new Set() },
      refused: input("lawyer", LAYOUT.overview),
      refusal: {
        code: 400,
        response: { message: "A matter holds only one overview view" },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [files.id, overview.id],
      createdResponse: {
        idKey: "id",
        expected: (viewId) => ({
          version: 1,
          id: viewId,
          name: "Leases",
          layout: LAYOUT.table,
          position: 2,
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
        tabs: [
          files,
          overview,
          { id: viewId, name: "Leases", position: 2, layout: TABLE_SHOWN },
        ],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.VIEW,
            resourceId: viewId,
          },
        ]),
      }),
    });
  },
);
