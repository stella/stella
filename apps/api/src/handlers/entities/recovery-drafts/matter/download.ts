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
    "Download a kept draft of the matter, its document deleted or not. Its " +
    "author may, and administrators. No document is changed or restored.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  transport: RECOVERY_DRAFT_TRANSPORT,
  params: workspaceParams({
    sessionId: resourceIdSchema("desktopEditSession"),
  }),
} satisfies WorkspaceHandlerConfig;

const downloadMatterDraft = createSafeHandler(
  config,
  async function* ({
    memberRole,
    safeDb,
    workspaceId,
    params: { sessionId },
    session,
    user,
    recordAuditEvent,
    request,
  }) {
    return yield* deliverRecoveryDraft({
      read: readTenantStoredFile,
      safeDb,
      recordAuditEvent,
      request,
      target: {
        workspaceId,
        sessionId,
        userId: user.id,
        memberRole,
        organizationId: session.activeOrganizationId,
      },
    });
  },
);

export default downloadMatterDraft;
