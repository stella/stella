import { Result } from "better-result";

import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { listOwnUnsavedCopies } from "@/api/lib/entities/unsaved-document-copies";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "List the caller's own unsaved copies of one document, newest first.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({ entityId: resourceIdSchema("entity") }),
} satisfies WorkspaceHandlerConfig;

const listUnsavedCopies = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, user, session }) {
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await listOwnUnsavedCopies(tx, {
            workspaceId,
            userId: user.id,
            organizationId: session.activeOrganizationId,
            entityId: params.entityId,
          }),
      ),
    );
    return Result.ok({
      copies: rows.map(({ keptAt, ...copy }) => ({
        ...copy,
        keptAt: keptAt.toISOString(),
      })),
    });
  },
);

export default listUnsavedCopies;
