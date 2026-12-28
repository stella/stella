import {
  draftsPageQuery,
  readDraftsPage,
} from "@/api/handlers/entities/recovery-drafts/eligible";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { workspaceParams } from "@/api/lib/custom-schema";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  description:
    "List the kept drafts of a matter, those of deleted documents too, 50 " +
    "at a time. A member sees their own, an administrator all. Follow " +
    "nextCursor to read the next page.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({}),
  query: draftsPageQuery,
} satisfies WorkspaceHandlerConfig;

const listMatterDrafts = createSafeHandler(
  config,
  async function* ({ memberRole, query, safeDb, session, user, workspaceId }) {
    return yield* readDraftsPage({
      safeDb,
      cursor: query.cursor,
      scope: {
        workspaceId,
        userId: user.id,
        memberRole,
        organizationId: session.activeOrganizationId,
      },
    });
  },
);

export default listMatterDrafts;
