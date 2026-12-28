import * as v from "valibot";

import listPacks from "@/api/handlers/template-packs/list";
import hidePacks from "@/api/handlers/template-packs/visibility/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { FORBIDDEN, rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  hidePacks,
  "hiding the bundled template packs reaches every member of the firm and no other firm, once, and an intern cannot hide them",
  async (verify, fixture) => {
    const { request, eventsAbout, people } = await rlsActors(fixture);
    const input = (by: "intern" | "owner") =>
      request(hidePacks, {
        by,
        method: "POST",
        route: "/v1/template-packs/visibility",
        body: v.parse(hidePacks.config.body, { hidden: true }),
      });
    const hiddenFor = async (by: keyof typeof people) => {
      const { hidden } = await shownBy(
        listPacks,
        v.object({ hidden: v.boolean() }),
        request(listPacks, {
          by,
          method: "GET",
          route: "/v1/template-packs",
          query: {},
        }),
      );
      return hidden;
    };
    await verify({
      read: async () => ({
        owner: await hiddenFor("owner"),
        intern: await hiddenFor("intern"),
        stranger: await hiddenFor("stranger"),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
      }),
      before: {
        owner: false,
        intern: false,
        stranger: false,
        events: new Set(),
      },
      refused: input("intern"),
      refusal: FORBIDDEN,
      retry: () => input("owner"),
      replay: "same-success",
      success: { hidden: true },
      after: {
        owner: true,
        intern: true,
        stranger: false,
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: people.owner.organizationId,
          },
        ]),
      },
    });
  },
);
