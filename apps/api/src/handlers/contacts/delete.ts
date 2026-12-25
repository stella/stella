import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { contacts, workspaceContacts, workspaces } from "@/api/db/schema";
import { lockContactCapacity } from "@/api/handlers/contacts/contact-capacity";
import { contactRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { PG_ERROR } from "@/api/lib/pg-error";
import {
  announceContactSetChanged,
  announceSignalSetChanged,
} from "@/api/lib/resource-realtime";
import {
  flushSearchRepairsAfterCommit,
  flushWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueWorkspaceSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const deleteContactParamsSchema = v.object({
  contactId: resourceIdSchema("contact", {
    description: "Contact ID to delete",
  }),
});

export type DeleteContactHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  contactId: SafeId<"contact">;
  recordAuditEvent: AuditRecorder;
  flushWorkspaceSearchRepairs: typeof flushWorkspaceSearchRepairs;
};

// Shared contact-delete logic reused by the HTTP handler and the
// `delete_contact` MCP tool, so both emit identical audit events and
// search-index writes.
export const deleteContactHandler = async function* ({
  safeDb,
  organizationId,
  contactId,
  recordAuditEvent,
  flushWorkspaceSearchRepairs: flushDeletedContactSearchRepairs,
}: DeleteContactHandlerProps) {
  const txResult = await safeDb(async (tx) => {
    const hold = await requireNoHold({
      tx,
      organizationId,
      target: { type: "contactIds", ids: [contactId] },
    });
    if (hold.isErr()) {
      return {
        ok: false as const,
        status: 409 as const,
        message: hold.error.message,
        error: hold.error,
      };
    }
    await lockContactCapacity(tx, organizationId);

    const contact = await tx
      .select({ id: contacts.id, displayName: contacts.displayName })
      .from(contacts)
      .where(
        and(
          eq(contacts.id, contactId),
          eq(contacts.organizationId, organizationId),
        ),
      )
      .for("update")
      .limit(1)
      .then((rows) => rows.at(0) ?? null);

    if (!contact) {
      return {
        ok: false as const,
        status: 404 as const,
        message: "Contact not found",
      };
    }

    const clientMatterCount = await tx.$count(
      workspaces,
      and(
        eq(workspaces.clientId, contactId),
        eq(workspaces.organizationId, organizationId),
      ),
    );

    if (clientMatterCount > 0) {
      return {
        ok: false as const,
        status: 409 as const,
        message: `Reassign or delete ${clientMatterCount} matter${
          clientMatterCount === 1 ? "" : "s"
        } before deleting this contact`,
      };
    }

    const affectedWorkspaces = await tx
      .select({ id: workspaceContacts.workspaceId })
      .from(workspaceContacts)
      .where(
        and(
          eq(workspaceContacts.contactId, contactId),
          eq(workspaceContacts.organizationId, organizationId),
        ),
      );

    const [deleted] = await tx
      .delete(contacts)
      .where(
        and(
          eq(contacts.id, contactId),
          eq(contacts.organizationId, organizationId),
        ),
      )
      .returning({ id: contacts.id, displayName: contacts.displayName });
    if (!deleted) {
      return panic("Locked contact delete returned no row");
    }

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
      resourceId: deleted.id,
      workspaceId: null,
      changes: {
        deleted: {
          old: { displayName: deleted.displayName },
          new: null,
        },
      },
    });

    // The matters this contact was a party to keep its name in their
    // searchable text until they are reprojected.
    const affectedWorkspaceIds = affectedWorkspaces.map(({ id }) => id);
    await enqueueWorkspaceSearchRepairs(tx, affectedWorkspaceIds);

    return { ok: true as const, affectedWorkspaceIds };
  });

  if (Result.isError(txResult)) {
    if (
      DatabaseError.is(txResult.error) &&
      txResult.error.code === PG_ERROR.FOREIGN_KEY_VIOLATION
    ) {
      return yield* Result.err(
        new HandlerError({
          status: 409,
          message:
            "Reassign or delete this contact's matters and delete its invoices before deleting it. If an invoice cannot be deleted, the contact stays on record too.",
        }),
      );
    }
    return yield* Result.err(txResult.error);
  }

  if (!txResult.value.ok) {
    if ("error" in txResult.value) {
      return Result.err(legalHoldRefusal(txResult.value.error));
    }
    return yield* Result.err(
      new HandlerError({
        status: txResult.value.status,
        message: txResult.value.message,
      }),
    );
  }

  const flushedWorkspaceIds = txResult.value.affectedWorkspaceIds;
  flushSearchRepairsAfterCommit({
    flush: flushDeletedContactSearchRepairs,
    ids: flushedWorkspaceIds,
    context: handlerErrorContext(
      "deleteContactHandler.flushWorkspaceSearchRepairs",
    ),
  });

  announceContactSetChanged(organizationId);
  // The skills bound to a client go with it, and their law signals with them.
  announceSignalSetChanged(organizationId);
  return Result.ok({});
};

const deleteContactById = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Permanently delete a contact from the organization address book. " +
      "Rejected while the contact is still the client of any matter. This is " +
      "irreversible.",
    permissions: { contact: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: contactRealtimeUpdates,
    mcp: { type: "tool", name: "delete_contact" },
    params: deleteContactParamsSchema,
  },
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    return yield* deleteContactHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      contactId: params.contactId,
      recordAuditEvent,
      flushWorkspaceSearchRepairs,
    });
  },
);

export default deleteContactById;
