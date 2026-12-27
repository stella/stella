import { and, eq } from "drizzle-orm";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";

import { auditLogs, taskAssignees } from "@/api/db/schema";
import passOnInboxItem from "@/api/handlers/inbox/passed-on/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInboxFirm } from "@/api/tests/helpers/inbox-firm";
import type { FirmPerson } from "@/api/tests/helpers/inbox-firm";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  passOnInboxItem,
  "a task goes only to a colleague who can open it, and then stays with others for whoever passed it on",
  async (verify, databaseUrl) => {
    await withInboxFirm(databaseUrl, async (firm) => {
      const { db } = firm;
      type Input = Parameters<typeof passOnInboxItem.handler>[0];
      const TODAY = "2026-12-28";
      const matter = await firm.matter({
        name: "Harbour Lane lease",
        assigned: ["alice", "bob"],
      });
      const task = await firm.task({ matter, people: ["alice"], due: TODAY });
      const ids = async (
        person: FirmPerson,
        view: "needs-you" | "with-others",
      ) => (await firm.inbox(person, view, TODAY)).map(({ id }) => id);
      const read = async () => ({
        alice: await ids("alice", INBOX_LIST.NEEDS_YOU),
        withOthers: await ids("alice", INBOX_LIST.WITH_OTHERS),
        bob: await ids("bob", INBOX_LIST.NEEDS_YOU),
        assigned: await db
          .select({ userId: taskAssignees.userId })
          .from(taskAssignees)
          .where(eq(taskAssignees.entityId, task)),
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
      const passOnTo = (person: FirmPerson) =>
        createTestHandlerContext<Input>({
          ...firm.request("alice", {
            method: "PUT",
            route: "/v1/inbox/passed-on",
          }),
          body: {
            item: { type: INBOX_ITEM_TYPE.TASK, taskId: task },
            toUserId: firm.people[person],
            asOf: TODAY,
          },
        });
      await verify({
        read,
        before: {
          alice: [task],
          withOthers: [],
          bob: [],
          assigned: [{ userId: firm.people.alice }],
          audited: [],
        },
        refused: passOnTo("iva"),
        refusal: {
          code: 400,
          response: {
            code: "inbox_person_without_access",
            message: "Choose someone who can open this item",
          },
        },
        retry: passOnTo("bob"),
        success: { toUserId: firm.people.bob },
        after: {
          alice: [],
          withOthers: [task],
          bob: [task],
          assigned: [{ userId: firm.people.bob }],
          audited: [{ by: firm.people.alice, about: task, matter }],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
