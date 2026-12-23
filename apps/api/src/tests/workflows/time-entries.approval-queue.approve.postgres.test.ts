import { setSystemTime } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { BILLING_STATUS } from "@/api/db/schema";
import approveTimeEntries from "@/api/handlers/time-entries/approval-queue/approve";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  approveTimeEntries,
  "an owner approves a member's submitted entry and leaves the others, and approving it again changes nothing",
  async (verify, databaseUrl) => {
    await withTimeEntryWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        entryId,
        neighborId,
        userId,
        draft,
        addSubmitted,
        addApproved,
      }) => {
        const { submittedId, waitingId, submitted } = await addSubmitted();
        const { approvedId, approved } = await addApproved();
        const input = (role: "member" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof approveTimeEntries.handler>[0]
          >({
            ...context("POST", role, { organizationPath: "/approve" }),
            body: { ids: [submittedId] },
          });
        const readUnordered = async () => {
          const { entries, events } = await read();
          return { entries, events: new Set(events) };
        };
        const before = {
          entries: {
            [entryId]: draft,
            [neighborId]: draft,
            [submittedId]: submitted,
            [waitingId]: submitted,
            [approvedId]: approved,
          },
          events: new Set(),
        };
        // A colleague who is not the approver is answered per entry.
        deepStrictEqual(await approveTimeEntries.handler(input("member")), {
          results: [
            { id: submittedId, status: "refused", reason: "not_approver" },
          ],
        });
        deepStrictEqual(await readUnordered(), before);
        const now = new Date("2026-01-03T09:00:00Z");
        setSystemTime(now);
        try {
          await verify({
            read: readUnordered,
            before,
            refused: {
              ...input("owner"),
              memberRole: sessionMemberRole("external"),
            },
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: () => input("owner"),
            replay: "same-success",
            success: { results: [{ id: submittedId, status: "approved" }] },
            after: {
              entries: {
                ...before.entries,
                [submittedId]: {
                  ...submitted,
                  status: BILLING_STATUS.APPROVED,
                  approvedByUserId: userId,
                  approvedAt: now,
                },
              },
              events: new Set([
                {
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: submittedId,
                  userId,
                },
              ]),
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
