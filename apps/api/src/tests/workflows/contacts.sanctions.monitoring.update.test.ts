import * as v from "valibot";

import updateMonitoring from "@/api/handlers/contacts/sanctions/monitoring/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  CONTACT_MISSING,
  screenedContacts,
} from "@/api/tests/helpers/sanctions-workflow";

testRlsWriteWorkflow(
  updateMonitoring,
  "a contact taken out of sanctions monitoring stops showing its match, its namesake keeps theirs, and the change is recorded once",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, ids } = actors;
    const { matched, seen } = await screenedContacts(actors);
    const input = (by: keyof typeof people) =>
      request(updateMonitoring, {
        by,
        method: "PUT",
        route: "/v1/contacts/:contactId/sanctions/monitoring",
        params: { contactId: ids.contactA },
        body: v.parse(updateMonitoring.config.body, { mode: "excluded" }),
      });
    const read = async () => ({
      target: await seen(ids.contactA),
      namesake: await seen(ids.contactA2),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.CONTACT),
    });
    await expectRefusals(updateMonitoring, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { target: matched, namesake: matched, events: new Set() },
      refused: input("stranger"),
      refusal: CONTACT_MISSING,
      retry: () => input("lawyer"),
      replay: "same-success",
      success: { mode: "excluded" },
      after: {
        target: { ...matched, contactMode: "excluded", matches: [] },
        namesake: matched,
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
            resourceId: ids.contactA,
          },
        ]),
      },
    });
  },
);
