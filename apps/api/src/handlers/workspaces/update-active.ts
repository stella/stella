import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { prewarmScopedDownloadSigning } from "@/api/lib/s3-presign";

const config = {
  effect: "write",
  contract: "patch",
  // permissions-exempt: the write touches only the caller's own last-active
  // workspace pointer on their member row — navigation state no colleague
  // sees. Every role that may open a matter may move its own pointer, so
  // workspace:read is the grant, not a floor under a missing one.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "write",
} satisfies WorkspaceHandlerConfig;

const updateActiveWorkspace = createSafeHandler(
  config,
  async function* ({ safeDb, user, session, workspaceId }) {
    // Opening a workspace is the earliest signal that file presigns for it
    // are imminent; warming the scoped signing session here (detached, off
    // the response path) hides the first presign's STS AssumeRole round
    // trip, which otherwise lands on the first document open as a >1s
    // GET /files/:id/url tail.
    // loss-ok: the first document opened starts the same signing session
    // itself, only slower
    detached(
      async () =>
        prewarmScopedDownloadSigning({
          organizationId: session.activeOrganizationId,
          workspaceId,
        }),
      "workspaces.prewarm-scoped-signing",
    );

    yield* Result.await(
      safeDb(async (tx) => {
        // audit: skip — last-active workspace pointer is ephemeral UI
        // navigation state; not SOC 2 / ISO 27001 relevant and fires
        // frequently on every workspace switch.
        await tx
          .update(member)
          .set({ lastActiveWorkspaceId: workspaceId })
          .where(
            and(
              eq(member.userId, user.id),
              eq(member.organizationId, session.activeOrganizationId),
            ),
          );
      }),
    );

    return Result.ok({});
  },
);

export default updateActiveWorkspace;
