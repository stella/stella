import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { workspaceContacts } from "@/api/db/schema";
import { workspaceContactRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { flushWorkspaceSearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueWorkspaceSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { flushSearchAfterCommit } from "@/api/lib/search/search-after-commit";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remove one contact from a matter's party list, deleting the link with the " +
    "party role and notes recorded on it. The contact stays in the " +
    "organization address book; use contacts.delete to remove it from there.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: workspaceContactRealtimeUpdates,
  mcp: { type: "covered", by: "link_matter_contact" },
  params: workspaceParams({
    workspaceContactId: resourceIdSchema("workspaceContact"),
  }),
} satisfies WorkspaceHandlerConfig;

export type DeleteWorkspaceContactHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  workspaceContactId: SafeId<"workspaceContact">;
  recordAuditEvent: AuditRecorder;
};

// Shared matter-contact unlink logic reused by the HTTP handler and the
// `link_matter_contact` MCP tool, so both emit identical audit events
// and search-index writes.
export const deleteWorkspaceContactHandler = async function* ({
  safeDb,
  organizationId,
  workspaceId,
  workspaceContactId,
  recordAuditEvent,
}: DeleteWorkspaceContactHandlerProps) {
  const deletedRows = yield* Result.await(
    safeDb(async (tx) => {
      const hold = await requireNoHold({
        tx,
        organizationId,
        target: { type: "matter", workspaceId },
      });
      if (hold.isErr()) {
        return hold;
      }
      const rows = await tx
        .delete(workspaceContacts)
        .where(
          and(
            eq(workspaceContacts.id, workspaceContactId),
            eq(workspaceContacts.workspaceId, workspaceId),
          ),
        )
        .returning({
          id: workspaceContacts.id,
          contactId: workspaceContacts.contactId,
          role: workspaceContacts.role,
        });

      const deletedRow = rows.at(0);
      if (deletedRow) {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT,
          resourceId: workspaceContactId,
          changes: {
            deleted: {
              old: {
                contactId: deletedRow.contactId,
                role: deletedRow.role,
              },
              new: null,
            },
          },
        });
        // Removing a party leaves its name in the matter's searchable text.
        // No surviving row's timestamp moves, so nothing but this mark
        // records that the matter has to be reprojected.
        await enqueueWorkspaceSearchRepairs(tx, [workspaceId]);
      }

      return Result.ok(rows);
    }),
  );
  if (deletedRows.isErr()) {
    return Result.err(legalHoldRefusal(deletedRows.error));
  }
  const deleted = deletedRows.value.at(0);

  if (!deleted) {
    return Result.err(
      new HandlerError({ status: 404, message: "Party not found" }),
    );
  }

  flushSearchAfterCommit(() => {
    detached(
      async () =>
        flushWorkspaceSearchRepairs([workspaceId]).catch(
          createErrorCapture(
            handlerErrorContext(
              "deleteWorkspaceContactHandler.flushWorkspaceSearchRepairs",
            ),
          ),
        ),
      "contacts-delete.flush-workspace-search-repairs",
    );
  });

  return Result.ok({ id: deleted.id });
};

const deleteWorkspaceContact = createSafeHandler(
  config,
  async function* ({
    safeDb,
    session,
    workspaceId,
    params: { workspaceContactId },
    recordAuditEvent,
  }) {
    return yield* deleteWorkspaceContactHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      workspaceId,
      workspaceContactId,
      recordAuditEvent,
    });
  },
);

export default deleteWorkspaceContact;
