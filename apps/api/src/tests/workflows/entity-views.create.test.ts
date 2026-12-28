import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entityViews } from "@/api/db/schema";
import saveView from "@/api/handlers/entity-views/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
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
  saveView,
  "a lawyer's new view across matters stands last among their own with its layout, once even when it is sent twice, a colleague does not get it, and a layout that needs one matter is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, testDb } = actors;
    const views = savedViews(actors);
    const first = await views.ownView("lawyer", "Open work", 0);
    const colleague = await views.ownView("owner", "Everything", 0);
    const input = (
      by: keyof typeof people,
      layout: (typeof LAYOUT)[keyof typeof LAYOUT] = LAYOUT.table,
    ) =>
      request(saveView, {
        by,
        method: "PUT",
        route: "/v1/entity-views",
        body: v.parse(saveView.config.body, { name: " Leases ", layout }),
      });
    const read = async () => ({
      own: await views.ownViews("lawyer"),
      colleague: await views.ownViews("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VIEW),
    });
    await expectRefusals(saveView, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { own: [first], colleague: [colleague], events: new Set() },
      refused: input("lawyer", LAYOUT.overview),
      refusal: {
        code: 400,
        response: {
          message: "Cross-matter views support table and kanban layouts",
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [first.id, colleague.id],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({
          version: 1,
          id,
          name: "Leases",
          layout: LAYOUT.table,
          position: 1,
        }),
        timestampFormat: "iso",
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({
              createdAt: entityViews.createdAt,
              updatedAt: entityViews.updatedAt,
            })
            .from(entityViews)
            .where(eq(entityViews.id, toSafeId<"workspaceView">(id)));
          return {
            updatedAt: row?.updatedAt ?? new Date(Number.NaN),
            createdAt: row?.createdAt ?? new Date(Number.NaN),
          };
        },
      },
      created: (id) => ({
        own: [first, { id, name: "Leases", position: 1, layout: TABLE_SHOWN }],
        colleague: [colleague],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.VIEW,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
