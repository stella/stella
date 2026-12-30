import { Result } from "better-result";
import * as v from "valibot";

import { organizationWorkspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { confirmedUnsavedTextSchema } from "@/api/lib/entities/ending-text";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  WorkspaceBillingHistoryError,
  WorkspaceStorageTeardownBoundError,
} from "@/api/lib/organization-storage-teardown";
import {
  executeAuthorizedWorkspaceDeletionWithRoot,
  WORKSPACE_DELETION_PERMISSIONS,
} from "@/api/lib/workspace-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete a matter with its documents, tasks, fields and " +
    "chat history, unpublished changes included; irreversible. Refused (409) " +
    "when it has time, expenses or invoices: archive it instead.",
  body: v.optional(
    v.strictObject({ confirmedUnsavedText: confirmedUnsavedTextSchema }),
  ),
  permissions: WORKSPACE_DELETION_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: organizationWorkspaceRealtimeUpdates,
  mcp: { type: "tool", name: "delete_matter" },
} satisfies WorkspaceHandlerConfig;

export type DeleteWorkspaceHandlerProps = {
  actorUserId: SafeId<"user">;
  /** The value of the question the person said yes to; without it, text asks. */
  confirmedUnsavedText: string | undefined;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  workspaceId: SafeId<"workspace">;
};

// Shared matter-delete logic reused by HTTP and MCP. The inner command repeats
// authorization in the transaction that owns the privileged teardown.
// oxlint-disable-next-line require-yield -- generator keeps the shared handler Result contract
export const deleteWorkspaceHandler = async function* ({
  confirmedUnsavedText,
  ...props
}: DeleteWorkspaceHandlerProps) {
  const outcome = await executeAuthorizedWorkspaceDeletionWithRoot({
    ...props,
    unpublishedText: { type: "ask", confirmed: confirmedUnsavedText },
  });
  if (Result.isError(outcome)) {
    if (LegalHoldActiveError.is(outcome.error)) {
      return Result.err(legalHoldRefusal(outcome.error));
    }
    if (HandlerError.is(outcome.error)) {
      return Result.err(outcome.error);
    }
    if (outcome.error instanceof WorkspaceBillingHistoryError) {
      return Result.err(
        new HandlerError({ status: 409, message: outcome.error.message }),
      );
    }
    if (outcome.error instanceof WorkspaceStorageTeardownBoundError) {
      return Result.err(
        new HandlerError({ status: 400, message: outcome.error.message }),
      );
    }
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to delete workspace records",
        cause: outcome.error,
      }),
    );
  }

  if (outcome.value.status === "deleted") {
    return Result.ok({});
  }
  if (outcome.value.status === "not-authorized") {
    return Result.err(
      new HandlerError({
        status: 403,
        message: "Workspace access was revoked",
      }),
    );
  }
  if (outcome.value.status === "not-found") {
    return Result.err(
      new HandlerError({ status: 404, message: "Workspace not found" }),
    );
  }
  return Result.err(
    new HandlerError({
      status: 409,
      message:
        "Wait for document processing or another deletion attempt to finish",
    }),
  );
};

const deleteWorkspace = createSafeHandler(
  config,
  async function* ({ workspaceId, session, user, recordAuditEvent, body }) {
    return yield* deleteWorkspaceHandler({
      actorUserId: user.id,
      confirmedUnsavedText: body?.confirmedUnsavedText,
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      workspaceId,
    });
  },
);

export default deleteWorkspace;
