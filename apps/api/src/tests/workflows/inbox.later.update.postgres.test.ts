import { and, eq } from "drizzle-orm";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";

import { auditLogs } from "@/api/db/schema";
import putOffInboxItem from "@/api/handlers/inbox/later/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInboxFirm } from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson } from "@/api/tests/helpers/inbox-firm";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  putOffInboxItem,
  "a colleague's task cannot be put off, and an own one leaves only the own list",
  async (verify, databaseUrl) => {
    await withInboxFirm(databaseUrl, async (firm) => {
      const { db } = firm;
      type Input = Parameters<typeof putOffInboxItem.handler>[0];
      const TODAY = "2026-12-28";
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const mine = await firm.task({
        matter,
        people: ["alice", "bob"],
        due: "2027-01-02",
      });
      const bobs = await firm.task({
        matter,
        people: ["bob"],
        due: "2027-01-03",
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
          ...firm.request("alice", { method: "PUT", route: "/v1/inbox/later" }),
          body,
        });
      const bob = { needsYou: [mine, bobs], later: [], done: [] };
      const putOff = (taskId: typeof mine) =>
        input({
          item: { type: INBOX_ITEM_TYPE.TASK, taskId },
          laterUntil: "2026-12-30",
          asOf: TODAY,
        });
      await verify({
        read,
        before: {
          alice: { needsYou: [mine], later: [], done: [] },
          bob,
          audited: [],
        },
        refused: putOff(bobs),
        refusal: {
          code: 404,
          response: {
            code: "inbox_item_not_found",
            message: "Inbox item not found",
          },
        },
        retry: putOff(mine),
        success: { laterUntil: "2026-12-30" },
        after: {
          alice: { needsYou: [], later: [mine], done: [] },
          bob,
          audited: [{ by: firm.people.alice, about: mine, matter }],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
