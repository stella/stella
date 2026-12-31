import {
  deliverRecoveryDraft,
  RECOVERY_DRAFT_TRANSPORT,
} from "@/api/handlers/entities/recovery-drafts/deliver";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Download a kept draft of a document as a separate file. Its author may, and administrators. The document and its version history are unchanged.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  transport: RECOVERY_DRAFT_TRANSPORT,
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    sessionId: resourceIdSchema("desktopEditSession"),
  }),
} satisfies WorkspaceHandlerConfig;

export const createDraftDownload = (read = readTenantStoredFile) =>
  createSafeHandler(
    config,
    async function* ({
      memberRole,
      safeDb,
      workspaceId,
      params: { entityId, sessionId },
      session,
      user,
      recordAuditEvent,
      request,
    }) {
      return yield* deliverRecoveryDraft({
        read,
        safeDb,
        recordAuditEvent,
        request,
        target: {
          workspaceId,
          entityId,
          sessionId,
          userId: user.id,
          memberRole,
          organizationId: session.activeOrganizationId,
        },
      });
    },
  );

export default createDraftDownload();
