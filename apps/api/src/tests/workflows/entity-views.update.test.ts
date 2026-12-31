import * as v from "valibot";

import updateView from "@/api/handlers/entity-views/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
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
  updateView,
  "a lawyer's changed view keeps its new name and layout in the same place, their other view stays as it was, and a colleague cannot change it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout } = actors;
    const views = savedViews(actors);
    const view = await views.ownView("lawyer", "Open work", 0);
    const other = await views.ownView("lawyer", "Deadlines", 1);
    const expectedUpdatedAt = v.parse(
      v.object({ updatedAt: v.string() }),
      await views.storedView(view.id),
    ).updatedAt;
    const input = (by: keyof typeof people) =>
      request(updateView, {
        by,
        method: "PATCH",
        route: "/v1/entity-views/:viewId",
        params: { viewId: view.id },
        body: v.parse(updateView.config.body, {
          expectedUpdatedAt,
          name: "Leases",
          layout: LAYOUT.table,
        }),
      });
    const read = async () => ({
      own: await views.ownViews("lawyer"),
      colleague: await views.ownViews("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VIEW),
    });
    const refusal = { code: 404, response: { message: "View not found" } };
    await expectRefusals(updateView, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal },
    ]);
    await verify({
      read,
      before: { own: [view, other], colleague: [], events: new Set() },
      refused: input("owner"),
      refusal,
      retry: input("lawyer"),
      storedSuccess: async () => await views.storedView(view.id),
      after: {
        own: [{ ...view, name: "Leases", layout: TABLE_SHOWN }, other],
        colleague: [],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.VIEW,
            resourceId: view.id,
          },
        ]),
      },
    });
  },
);
