import { and, eq } from "drizzle-orm";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";

import { auditLogs } from "@/api/db/schema";
import markInboxItemSeen from "@/api/handlers/inbox/seen/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { hearingEvidence, withInboxFirm } from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson } from "@/api/tests/helpers/inbox-firm";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  markInboxItemSeen,
  "a task that can be finished cannot be marked seen, and a seen hearing stays with colleagues",
  async (verify, databaseUrl) => {
    await withInboxFirm(databaseUrl, async (firm) => {
      const { db } = firm;
      type Input = Parameters<typeof markInboxItemSeen.handler>[0];
      const TODAY = "2026-12-28";
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const task = await firm.task({
        matter,
        people: ["alice"],
        due: TODAY,
      });
      const hearing = await firm.signal({
        matter,
        evidence: hearingEvidence("2027-01-05T08:30:00.000Z"),
      });
      const views = async (person: FirmPerson) => {
        const ids = async (view: "needs-you" | "later" | "done") =>
          (await firm.inbox(person, view, TODAY)).map(({ id }) => id);
        return {
          needsYou: await ids(INBOX_LIST.NEEDS_YOU),
          later: await ids(INBOX_LIST.LATER),
          done: await ids(INBOX_LIST.DONE),
        };
      };
      const read = async () => ({
        alice: await views("alice"),
        bob: await views("bob"),
        audited: await db
          .select({
            by: auditLogs.userId,
            about: auditLogs.resourceId,
            matter: auditLogs.workspaceId,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, firm.organizationId),
              eq(auditLogs.userId, firm.people.alice),
            ),
          ),
      });
      const input = (body: Input["body"]) =>
        createTestHandlerContext<Input>({
          ...firm.request("alice", { method: "PUT", route: "/v1/inbox/seen" }),
          body,
        });
      const bob = { needsYou: [hearing], later: [], done: [] };
      await verify({
        read,
        before: {
          alice: { needsYou: [task, hearing], later: [], done: [] },
          bob,
          audited: [],
        },
        refused: input({
          item: { type: INBOX_ITEM_TYPE.TASK, taskId: task },
          seen: true,
          asOf: TODAY,
        }),
        refusal: {
          code: 409,
          response: {
            code: "inbox_item_needs_decision",
            message: "This item has to be finished or dismissed",
          },
        },
        retry: input({
          item: { type: INBOX_ITEM_TYPE.SIGNAL, signalId: hearing },
          seen: true,
          asOf: TODAY,
        }),
        success: { seen: true },
        after: {
          alice: { needsYou: [task], later: [], done: [hearing] },
          bob,
          audited: [{ by: firm.people.alice, about: hearing, matter }],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
