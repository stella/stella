import { Result } from "better-result";

import {
  canRecoverDrafts,
  listEligibleDrafts,
} from "@/api/handlers/entities/recovery-drafts/eligible";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  description:
    "List up to 50 recent saved drafts available to administrators after matter access was removed.",
  permissions: { workspace: ["read"], organizationSettings: ["update"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({ entityId: resourceIdSchema("entity") }),
} satisfies WorkspaceHandlerConfig;

const listRecoveryDrafts = createSafeHandler(
  config,
  async function* ({ memberRole, safeDb, workspaceId, params, user, session }) {
    if (!canRecoverDrafts(memberRole)) {
      return Result.err(
        new HandlerError({ status: 403, message: "Forbidden" }),
      );
    }
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await listEligibleDrafts(tx, {
            workspaceId,
            userId: user.id,
            organizationId: session.activeOrganizationId,
            entityId: params.entityId,
          }),
      ),
    );
    return Result.ok({
      drafts: rows.map(
        ({ id, fileName, checkpointedAt, sizeBytes, expiresAt }) => ({
          id,
          fileName,
          checkpointedAt,
          sizeBytes,
          expiresAt,
        }),
      ),
    });
  },
);
export default listRecoveryDrafts;
