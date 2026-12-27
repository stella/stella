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
import { workspaceParams } from "@/api/lib/custom-schema";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  description:
    "List up to 50 recent kept drafts of a matter, those of deleted " +
    "documents too. A member sees their own, an administrator all.",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({}),
} satisfies WorkspaceHandlerConfig;

const listMatterDrafts = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, user, session }) {
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await eligibleDrafts(tx, {
            workspaceId,
            userId: user.id,
            organizationId: session.activeOrganizationId,
          }),
      ),
    );
    return Result.ok({ drafts: rows.map(recoveryDraftView) });
  },
);

export default listMatterDrafts;
