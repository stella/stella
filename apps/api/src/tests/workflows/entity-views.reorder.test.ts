import * as v from "valibot";

import reorderViews from "@/api/handlers/entity-views/reorder";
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
  reorderViews,
  "a lawyer's views stand in the order they were put, sending it again records nothing, and an order that leaves one out moves none",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout } = actors;
    const views = savedViews(actors);
    const first = await views.ownView("lawyer", "Open work", 0);
    const second = await views.ownView("lawyer", "Deadlines", 1);
    const third = await views.ownView("lawyer", "Leases", 2);
    const colleague = await views.ownView("owner", "Everything", 0);
    const wanted = [second, first, third];
    const input = (
      by: keyof typeof people,
      order = wanted,
      opened = [first, second, third],
    ) =>
      request(reorderViews, {
        by,
        method: "POST",
        route: "/v1/entity-views/reorder",
        body: v.parse(reorderViews.config.body, {
          expectedOrder: opened.map((view) => view.id).join(","),
          viewIds: order.map(({ id }) => id),
        }),
      });
    const read = async () => ({
      own: await views.ownViews("lawyer"),
      colleague: await views.ownViews("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VIEW),
    });
    const refusal = {
      code: 400,
      response: { message: "Supply every saved view exactly once" },
    };
    await expectRefusals(reorderViews, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("owner"), refusal },
    ]);
    const moved = (resourceId: string) => ({
      userId: people.lawyer.userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.VIEW,
      resourceId,
    });
    await verify({
      read,
      before: {
        own: [first, second, third],
        colleague: [colleague],
        events: new Set(),
      },
      refused: input("lawyer", [second, first]),
      refusal,
      retry: input("lawyer"),
      success: {},
      after: {
        own: wanted.map((view, position) => ({ ...view, position })),
        colleague: [colleague],
        events: new Set([moved(first.id), moved(second.id)]),
      },
    });
    await expectNoChange(reorderViews, read, {
      input: input("lawyer", wanted, wanted),
      value: {},
    });
  },
);
