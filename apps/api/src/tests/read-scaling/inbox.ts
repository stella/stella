import { panic } from "better-result";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";

import countInbox from "@/api/handlers/inbox/count";
import getInboxItem from "@/api/handlers/inbox/item";
import listInbox from "@/api/handlers/inbox/list";
import listInboxRecipients from "@/api/handlers/inbox/recipients";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import type { InboxFirm } from "@/api/tests/helpers/inbox-firm";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const TODAY = "2026-12-28";
const PAGE_SIZE = 10;

/** Work for one person and as much for a colleague in the same matter. */
export const seedInboxScaling = async (firm: InboxFirm, size: number) => {
  const matter = await firm.matter({
    name: "Harbour Lane lease",
    assigned: ["alice", "bob"],
  });
  for (const person of ["alice", "bob"] as const) {
    for (let index = 0; index < size; index += 1) {
      // db-await-in-loop: seeding, before anything is measured.
      await firm.task({ matter, people: [person], due: TODAY });
    }
  }
};

export const inboxScalingScenarios = [
  {
    name: "inbox list",
    definition: listInbox,
    measure: async (firm: InboxFirm) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listInbox.handler(
          asTestRaw<Parameters<typeof listInbox.handler>[0]>({
            ...firm.request("alice", { method: "GET", route: "/v1/inbox" }),
            query: { asOf: TODAY, limit: PAGE_SIZE },
          }),
        );
        if (response instanceof HttpStatusResponse || !("items" in response)) {
          return panic("Inbox scaling requires a successful list");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.items.length,
        };
      }),
  },
  {
    name: "inbox count",
    definition: countInbox,
    measure: async (firm: InboxFirm) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await countInbox.handler(
          asTestRaw<Parameters<typeof countInbox.handler>[0]>({
            ...firm.request("alice", {
              method: "GET",
              route: "/v1/inbox/count",
            }),
            query: { asOf: TODAY },
          }),
        );
        if (
          response instanceof HttpStatusResponse ||
          !("needsYou" in response)
        ) {
          return panic("Inbox scaling requires a successful count");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: 1,
        };
      }),
  },
  {
    name: "inbox item",
    definition: getInboxItem,
    measure: async (firm: InboxFirm) => {
      const matter = await firm.matter({
        name: "Send the draft",
        assigned: ["alice", "bob"],
      });
      // Dated last of its day's work, so it is on no first page.
      const taskId = await firm.task({ matter, people: ["alice"], due: TODAY });
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await getInboxItem.handler(
          asTestRaw<Parameters<typeof getInboxItem.handler>[0]>({
            ...firm.request("alice", {
              method: "GET",
              route: "/v1/inbox/item",
            }),
            query: {
              type: INBOX_ITEM_TYPE.TASK,
              taskId,
              view: INBOX_LIST.NEEDS_YOU,
              asOf: TODAY,
            },
          }),
        );
        if (
          response instanceof HttpStatusResponse ||
          !("item" in response) ||
          response.item?.id !== taskId
        ) {
          return panic("Inbox scaling requires the item it asked for");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: 1,
        };
      });
    },
  },
  {
    name: "inbox recipients",
    definition: listInboxRecipients,
    measure: async (firm: InboxFirm) => {
      const matter = await firm.matter({
        name: "Send the draft",
        assigned: ["alice", "bob"],
      });
      const taskId = await firm.task({
        matter,
        people: ["alice"],
        due: "2000-01-01",
      });
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listInboxRecipients.handler(
          asTestRaw<Parameters<typeof listInboxRecipients.handler>[0]>({
            ...firm.request("alice", {
              method: "GET",
              route: "/v1/inbox/recipients",
            }),
            query: { type: INBOX_ITEM_TYPE.TASK, taskId },
          }),
        );
        if (
          response instanceof HttpStatusResponse ||
          !("people" in response) ||
          !response.people.some((person) => person.userId === firm.people.bob)
        ) {
          return panic("Inbox scaling requires an eligible recipient");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.people.length,
        };
      });
    },
  },
];
