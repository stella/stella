import { Result } from "better-result";

import { timeEntryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import {
  deleteTimeEntryBodySchema,
  type DeleteTimeEntryHandlerProps,
  prepareTimeEntryDeletion,
} from "@/api/lib/billing/delete-time-entry";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const deleteTimeEntryHandler = async function* (
  props: Omit<DeleteTimeEntryHandlerProps, "intent">,
) {
  const deletion = yield* Result.await(
    Result.gen(() => prepareTimeEntryDeletion(props)),
  );
  if (deletion.type === "draftRequired") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Only draft time entries can be deleted",
      }),
    );
  }

  // A billed entry is attached to an invoice; writing it off here would leave
  // the invoice total stale. Match batch-delete, which excludes BILLED.
  if (deletion.type === "invoiced") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Cannot delete a billed entry; revert the invoice first",
      }),
    );
  }

  return yield* deletion.remove();
};

const deleteTimeEntryById = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Delete a time entry. A draft entry is permanently deleted; an " +
      "approved entry is written off instead (kept for the audit trail, " +
      "excluded from billing). A billed entry cannot be deleted until its " +
      "invoice is reverted. Returns whether the entry was hard-deleted.",
    permissions: { timeEntry: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: timeEntryRealtimeUpdates,
    mcp: { type: "tool", name: "delete_time_entry" },
    body: deleteTimeEntryBodySchema,
  },
  async function* ({
    memberRole,
    safeDb,
    user,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    return yield* deleteTimeEntryHandler({
      safeDb,
      workspaceId,
      actor: { userId: user.id, memberRole },
      recordAuditEvent,
      body,
    });
  },
);

export default deleteTimeEntryById;
