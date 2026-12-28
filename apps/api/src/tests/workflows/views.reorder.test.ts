import * as v from "valibot";

import reorderTabs from "@/api/handlers/views/reorder";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectNoChange,
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { savedViews } from "@/api/tests/helpers/saved-view-workflow";

testRlsWriteWorkflow(
  reorderTabs,
  "a matter's tabs stand in their new order for a colleague too, sending it again records nothing, and an order that leaves one out moves none",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, ids } = actors;
    const views = savedViews(actors);
    const files = await views.tab("Files", 0);
    const leases = await views.tab("Leases", 1);
    const letters = await views.tab("Letters", 2);
    const wanted = [letters, leases, files];
    const input = (
      by: keyof typeof people,
      order = wanted,
      opened = [files, leases, letters],
    ) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(reorderTabs, {
        by,
        matter,
        method: "POST",
        route: "/v1/views/:workspaceId/reorder",
        params: { workspaceId: matter },
        body: v.parse(reorderTabs.config.body, {
          expectedOrder: opened.map((view) => view.id).join(","),
          viewIds: order.map(({ id }) => id),
        }),
      });
    };
    const read = async () => ({
      tabs: await views.tabs(),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VIEW),
    });
    const refusal = {
      code: 400,
      response: { message: "View IDs must include all views in the workspace" },
    };
    await expectRefusals(reorderTabs, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal },
    ]);
    const moved = (resourceId: string) => ({
      userId: people.lawyer.userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.VIEW,
      resourceId,
    });
    await verify({
      read,
      before: { tabs: [files, leases, letters], events: new Set() },
      refused: input("lawyer", [letters, files]),
      refusal,
      retry: input("lawyer"),
      success: {},
      after: {
        tabs: wanted.map((view, position) => ({ ...view, position })),
        events: new Set([moved(files.id), moved(letters.id)]),
      },
    });
    await expectNoChange(reorderTabs, read, {
      input: input("lawyer", wanted, wanted),
      value: {},
    });
  },
);
