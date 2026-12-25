import { eq } from "drizzle-orm";
import * as v from "valibot";

import { organizationSettings } from "@/api/db/schema";
import addDataBox from "@/api/handlers/organization-settings/correspondence/data-boxes/create";
import readDataBoxes from "@/api/handlers/organization-settings/correspondence/data-boxes/get";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { FORBIDDEN, rlsActors, shownBy } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  addDataBox,
  "an administrator's data box is listed once however it is typed beside the one already there, colleagues see it, another firm does not, and a lawyer cannot add one",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids, testDb } =
      await rlsActors(fixture);
    await testDb
      .update(organizationSettings)
      .set({ dataBoxIds: ["xyz9abc"] })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    const input = (by: "owner" | "lawyer", boxId: string) =>
      request(addDataBox, {
        by,
        method: "POST",
        route: "/v1/organization-settings/correspondence/data-boxes",
        body: v.parse(addDataBox.config.body, { boxId }),
      });
    const boxes = async (by: "lawyer" | "stranger") =>
      await shownBy(
        readDataBoxes,
        v.object({ boxIds: v.array(v.string()) }),
        request(readDataBoxes, {
          by,
          method: "GET",
          route: "/v1/organization-settings/correspondence/data-boxes",
        }),
      );
    const sent = ["ABC2def", "abc2DEF"];
    const added = { boxIds: ["xyz9abc", "abc2def"] };
    await verify({
      read: async () => ({
        own: await boxes("lawyer"),
        elsewhere: await boxes("stranger"),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
      }),
      before: {
        own: { boxIds: ["xyz9abc"] },
        elsewhere: { boxIds: [] },
        events: new Set(),
      },
      refused: input("lawyer", "abc2def"),
      refusal: FORBIDDEN,
      retry: () => input("owner", sent.shift() ?? "abc2def"),
      replay: "same-success",
      success: added,
      after: {
        own: added,
        elsewhere: { boxIds: [] },
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: ids.orgA,
          },
        ]),
      },
    });
  },
);
