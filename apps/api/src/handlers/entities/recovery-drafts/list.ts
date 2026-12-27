import { Result } from "better-result";

import {
  eligibleDrafts,
  recoveryDraftView,
} from "@/api/handlers/entities/recovery-drafts/eligible";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  description:
    "List up to 50 recent kept drafts of a document: text saved in an edit " +
    "that somebody else ended. A member sees their own, an administrator all.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({ entityId: resourceIdSchema("entity") }),
} satisfies WorkspaceHandlerConfig;

const listRecoveryDrafts = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, user, session }) {
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await eligibleDrafts(tx, {
            workspaceId,
            userId: user.id,
            organizationId: session.activeOrganizationId,
            entityId: params.entityId,
          }),
      ),
    );
    return Result.ok({ drafts: rows.map(recoveryDraftView) });
  },
);
export default listRecoveryDrafts;
