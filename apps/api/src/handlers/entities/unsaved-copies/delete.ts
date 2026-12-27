import { Result } from "better-result";
import * as v from "valibot";

import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import {
  endUnsavedCopy,
  readOwnUnsavedCopy,
} from "@/api/lib/entities/unsaved-document-copies";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

import { unsavedCopyRevisionSchema } from "./schema";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: noResourceSetUpdates("Only its author sees an unsaved copy"),
  description:
    "Permanently delete one of the caller's own unsaved copies of a document.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    copyId: resourceIdSchema("unsavedDocumentCopy"),
  }),
  // The state the person decided about: a later one is not theirs to lose.
  body: v.strictObject({ revision: unsavedCopyRevisionSchema }),
} satisfies WorkspaceHandlerConfig;

const deleteUnsavedCopy = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    params: { copyId, entityId },
    body: { revision },
    user,
    session,
    recordAuditEvent,
  }) {
    const scope = {
      workspaceId,
      entityId,
      copyId,
      userId: user.id,
      organizationId: session.activeOrganizationId,
    };
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        await lockLegalHoldOrganization({
          tx,
          organizationId: scope.organizationId,
          mode: "share",
        });
        const hold = await requireNoHold({
          tx,
          organizationId: scope.organizationId,
          target: { type: "entity", entityId },
        });
        if (Result.isError(hold)) {
          return Result.err(legalHoldRefusal(hold.error));
        }
        const current = await readOwnUnsavedCopy(tx, scope);
        if (current === undefined) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "unsaved_copy_not_found",
              message: "Unsaved copy not found",
            }),
          );
        }
        const ended = await endUnsavedCopy(tx, {
          ...scope,
          throughRevision: revision,
        });
        if (!ended) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "unsaved_copy_changed",
              message: "The unsaved copy holds newer text",
              hint: "Load the list again and decide about the current text.",
            }),
          );
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: entityId,
          metadata: { unsavedCopyId: copyId, unsavedCopy: "deleted" },
        });
        return Result.ok({ ok: true as const });
      }),
    );
    return outcome;
  },
);

export default deleteUnsavedCopy;
