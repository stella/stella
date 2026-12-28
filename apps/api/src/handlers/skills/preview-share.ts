import { Result } from "better-result";

import { reviewSource, shareParams } from "@/api/handlers/skills/share-source";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  type HandlerConfig,
} from "@/api/lib/api-handlers";

const config = {
  effect: "read",
  contract: "patch",
  access: "read",
  description:
    "Review the published skill and its files before giving others access.",
  contentDelivery: {
    type: "none",
    reason:
      "Inspects files on the server and returns review summaries and version identifiers only.",
  },
  permissions: { agentSkill: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "human_confirmation" },
  params: shareParams,
} satisfies HandlerConfig;
const previewShare = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, user, memberRole }) {
    const { files, reviewId, copyVersion, draftVersion } = yield* Result.await(
      reviewSource({
        safeDb,
        organizationId: session.activeOrganizationId,
        skillId: params.skillId,
        userId: user.id,
        memberRole,
      }),
    );
    return Result.ok({
      hasDraft: draftVersion !== null,
      files: files.map(({ summary }) => summary),
      reviewId,
      copyVersion,
    });
  },
);
export default previewShare;
