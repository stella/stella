import {
  draftsPageQuery,
  readDraftsPage,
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
    "List the kept drafts of a document, 50 at a time: text saved in an " +
    "edit that somebody else ended. A member sees their own, an " +
    "administrator all. Follow nextCursor to read the next page.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({ entityId: resourceIdSchema("entity") }),
  query: draftsPageQuery,
} satisfies WorkspaceHandlerConfig;

const listRecoveryDrafts = createSafeHandler(
  config,
  async function* ({
    memberRole,
    params: { entityId },
    query,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    return yield* readDraftsPage({
      safeDb,
      cursor: query.cursor,
      scope: {
        workspaceId,
        entityId,
        userId: user.id,
        memberRole,
        organizationId: session.activeOrganizationId,
      },
    });
  },
);
export default listRecoveryDrafts;
