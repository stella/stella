import * as v from "valibot";

import approveSender from "@/api/handlers/organization-settings/correspondence/allowed-senders/create";
import listSenders from "@/api/handlers/organization-settings/correspondence/allowed-senders/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  approveSender,
  "a shared mailbox may file mail into the one matter it was approved for, never into another firm's, and the same address is approved once",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids } = await rlsActors(fixture);
    const address = "office@example.test";
    const input = (
      by: "owner" | "lawyer",
      { matter = ids.wsA1, sent = address } = {},
    ) =>
      request(approveSender, {
        by,
        method: "POST",
        route: "/v1/organization-settings/correspondence/allowed-senders",
        body: v.parse(approveSender.config.body, {
          address: sent,
          scope: "matters",
          matterIds: [matter],
        }),
      });
    const senders = async (by: "owner" | "stranger") => {
      const { items } = await shownBy(
        listSenders,
        v.object({
          items: v.array(
            v.object({
              id: v.string(),
              address: v.string(),
              scope: v.string(),
              approvedBy: v.nullable(v.string()),
              matterIds: v.array(v.string()),
              active: v.boolean(),
            }),
          ),
        }),
        request(listSenders, {
          by,
          method: "GET",
          route: "/v1/organization-settings/correspondence/allowed-senders",
          query: {},
        }),
      );
      return items;
    };
    const read = async () => ({
      own: await senders("owner"),
      elsewhere: await senders("stranger"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
    });
    await expectRefusals(approveSender, read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { own: [], elsewhere: [], events: new Set() },
      refused: input("owner", { matter: ids.wsB1 }),
      refusal: {
        code: 400,
        response: {
          message:
            "One or more matters do not belong to the active organization",
        },
      },
      retry: input("owner", { sent: "Office@Example.Test" }),
      seededIds: [ids.orgA],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({
          id,
          address,
          kind: "shared_mailbox",
          scope: "matters",
          matterIds: [ids.wsA1],
        }),
      },
      created: (id) => ({
        own: [
          {
            id,
            address,
            scope: "matters",
            approvedBy: people.owner.userId,
            matterIds: [ids.wsA1],
            active: true,
          },
        ],
        elsewhere: [],
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: ids.orgA,
          },
        ]),
      }),
    });
    await expectRefusals(approveSender, read, [
      {
        input: input("owner"),
        refusal: {
          code: 409,
          response: { message: "This address is already approved" },
        },
      },
    ]);
  },
);
