import { Result } from "better-result";

import {
  agentPermissionLimitOf,
  chatAgentPermissionList,
} from "@stll/api-contract/chat-agent-permissions";

import { readAgentPermissionsOnTx } from "@/api/handlers/chat/agent-permissions/load";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readLocalRunSettingsOnTx } from "@/api/lib/chat/local-run-settings";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  access: "read",
  response: safeHandlerResponseSchemas(chatAgentPermissionList.response[200]),
} satisfies HandlerConfig;

/**
 * What the user lets the agents on their computers do without asking, and
 * whether the organization lets it apply. Bounded by the per-user cap, so the
 * list is one page.
 */
const listAgentPermissions = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const { permissions, settings } = yield* Result.await(
      safeDb(async (tx) => ({
        permissions: await readAgentPermissionsOnTx(tx, {
          organizationId,
          userId: user.id,
        }),
        settings: await readLocalRunSettingsOnTx(tx, organizationId),
      })),
    );
    return Result.ok({
      permissions,
      organizationLimit: agentPermissionLimitOf({
        maxApprovals: settings.maxApprovals,
        network: settings.network.mode,
      }),
    });
  },
);

export default listAgentPermissions;
