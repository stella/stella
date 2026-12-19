import updateTimeEntry from "@/api/handlers/time-entries/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateTimeEntry,
  "correcting a draft after a missing work item bills the next six-minute unit exactly once",
  async (verify, databaseUrl) => {
    await withTimeEntryWorkflow(
      databaseUrl,
      async ({ context, read, entryId, neighborId, userId, draft }) => {
        const input = (workItemId: SafeId<"entity"> | null) =>
          createTestHandlerContext<
            Parameters<typeof updateTimeEntry.handler>[0]
          >({
            ...context("PATCH", "owner"),
            body: {
              id: entryId,
              workItemId,
              durationMinutes: 61,
              narrative: "Reviewed lease",
            },
          });
        await verify({
          read,
          before: {
            entries: { [entryId]: draft, [neighborId]: draft },
            events: [],
          },
          // Direct entity references pass the visibility gate before the
          // handler can check whether a visible work item belongs to this matter.
          refused: input(createSafeId<"entity">()),
          refusal: { code: 404, response: { message: "Not found" } },
          retry: input(null),
          success: { id: entryId },
          after: {
            entries: {
              [entryId]: {
                ...draft,
                narrative: "Reviewed lease",
                durationMinutes: 61,
                billedMinutes: 66,
              },
              [neighborId]: draft,
            },
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: entryId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
