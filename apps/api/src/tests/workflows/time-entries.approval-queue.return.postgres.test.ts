import { setSystemTime } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { BILLING_STATUS } from "@/api/db/schema";
import returnTimeEntries from "@/api/handlers/time-entries/approval-queue/return";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  returnTimeEntries,
  "an owner returns submitted and approved entries to draft with a comment, and returning them again changes nothing",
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
        versionOf,
      }) => {
        const { submittedId, waitingId, submitted } = await addSubmitted();
        const { approvedId, approved } = await addApproved();
        const input = (
          role: "member" | "owner",
          ids: readonly SafeId<"timeEntry">[],
          comment = "Split the call from the review",
        ) =>
          createTestHandlerContext<
            Parameters<typeof returnTimeEntries.handler>[0]
          >({
            ...context("POST", role, {
              organizationPath: "/approval-queue/return",
            }),
            body: { ids: [...ids], comment },
          });
        const returnedIds = [submittedId, approvedId];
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
        deepStrictEqual(
          await returnTimeEntries.handler(input("member", [submittedId])),
          {
            results: [
              { id: submittedId, status: "refused", reason: "not_approver" },
            ],
          },
        );
        deepStrictEqual(await readUnordered(), before);
        const now = new Date("2026-01-03T09:00:00Z");
        setSystemTime(now);
        try {
          await verify({
            read: readUnordered,
            before,
            refused: input("owner", returnedIds, "   "),
            refusal: {
              code: 400,
              response: {
                code: "return_comment_required",
                message:
                  "A nonblank return comment of at most 2000 characters is required",
                hint: "Explain what the owner should correct, then retry.",
              },
            },
            retry: () => input("owner", returnedIds),
            replay: "same-success",
            success: {
              results: returnedIds.map((id) => ({ id, status: "returned" })),
            },
            after: {
              entries: {
                ...before.entries,
                [submittedId]: { ...submitted, status: BILLING_STATUS.DRAFT },
                [approvedId]: draft,
              },
              events: new Set(
                returnedIds.map((resourceId) => ({
                  action: AUDIT_ACTION.UPDATE,
                  resourceId,
                  userId,
                })),
              ),
            },
          });
        } finally {
          setSystemTime();
        }

        // An entry changed since the list was read: it is
        // refused with its reason, and read again it goes through.
        const decide = async (expectedUpdatedAt: string | null) =>
          await returnTimeEntries.handler(
            createTestHandlerContext<
              Parameters<typeof returnTimeEntries.handler>[0]
            >({
              ...context("POST", "owner", {
                organizationPath: "/approval-queue/return",
              }),
              body: {
                ids: [waitingId],
                comment: "Split the call from the review",
                expectedVersions: [
                  { id: waitingId, updatedAt: expectedUpdatedAt },
                ],
              },
            }),
          );
        const unchanged = await readUnordered();
        deepStrictEqual(await decide("2026-01-01T00:00:00.000Z"), {
          results: [
            { id: waitingId, status: "refused", reason: "version_conflict" },
          ],
        });
        deepStrictEqual(await readUnordered(), unchanged);
        deepStrictEqual(await decide(await versionOf(waitingId)), {
          results: [{ id: waitingId, status: "returned" }],
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
