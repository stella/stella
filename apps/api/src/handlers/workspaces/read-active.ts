import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: {
    workspace: ["read"],
  },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
} satisfies HandlerConfig;

const readActiveWorkspace = createSafeRootHandler(
  config,
  async function* ({ safeDb, user, session }) {
    const result = yield* Result.await(
      safeDb((tx) =>
        tx.query.member.findFirst({
          where: {
            userId: user.id,
            organizationId: { eq: session.activeOrganizationId },
          },
          columns: {
            lastActiveWorkspaceId: true,
          },
        }),
      ),
    );

    if (!result) {
      return Result.err(
        new HandlerError({ status: 404, message: "Member not found" }),
      );
    }

    return Result.ok({
      lastActiveWorkspaceId: result.lastActiveWorkspaceId,
    });
  },
);

export default readActiveWorkspace;
