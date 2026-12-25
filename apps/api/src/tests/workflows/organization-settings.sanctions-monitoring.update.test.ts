import * as v from "valibot";

import updateFirmMonitoring from "@/api/handlers/organization-settings/sanctions-monitoring/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { FORBIDDEN, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { screenedContacts } from "@/api/tests/helpers/sanctions-workflow";

testRlsWriteWorkflow(
  updateFirmMonitoring,
  "an administrator switches sanctions monitoring off for the whole firm once, another firm keeps its matches, and a lawyer cannot do it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, ids } = actors;
    const { matched, seen } = await screenedContacts(actors);
    const input = (by: "lawyer" | "owner") =>
      request(updateFirmMonitoring, {
        by,
        method: "PUT",
        route: "/v1/organization-settings/sanctions-monitoring",
        body: v.parse(updateFirmMonitoring.config.body, { mode: "disabled" }),
      });
    const off = { ...matched, firmMode: "disabled", matches: [] };
    await verify({
      read: async () => ({
        first: await seen(ids.contactA),
        second: await seen(ids.contactA2),
        elsewhere: await seen(ids.contactB, "stranger"),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
      }),
      before: {
        first: matched,
        second: matched,
        elsewhere: matched,
        events: new Set(),
      },
      refused: input("lawyer"),
      refusal: FORBIDDEN,
      retry: () => input("owner"),
      replay: "same-success",
      success: { mode: "disabled" },
      after: {
        first: off,
        second: off,
        elsewhere: matched,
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
