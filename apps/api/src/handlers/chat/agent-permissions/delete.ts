import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { agentPermissionSubjectOf } from "@stll/api-contract/chat-agent-permission-subject";
import { chatAgentPermissionDelete } from "@stll/api-contract/chat-agent-permissions";

import { chatAgentPermissions } from "@/api/db/schema";
import { ownedAgentPermissions } from "@/api/handlers/chat/agent-permissions/load";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: chatAgentPermissionDelete.params,
  response: safeHandlerResponseSchemas(chatAgentPermissionDelete.response[200]),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatToolGrants"],
  },
} satisfies HandlerConfig;

/**
 * Have one of the user's agents ask again. Idempotent, and never held back by
 * a limit of the organization: what is allowed can always be taken back.
 */
const deleteAgentPermission = createSafeRootHandler(
  config,
  async function* ({
    params: { permissionId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const owner = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        await withAggregateLock({ tx, aggregate: "chatToolGrants", id: owner });
        const row = (
          await tx
            .delete(chatAgentPermissions)
            .where(
              and(
                eq(chatAgentPermissions.id, permissionId),
                ownedAgentPermissions(owner),
              ),
            )
            .returning({
              id: chatAgentPermissions.id,
              harness: chatAgentPermissions.harness,
              subjectType: chatAgentPermissions.subjectType,
              subjectKey: chatAgentPermissions.subjectKey,
            })
        ).at(0);
        if (row === undefined) {
          return false;
        }
        const { id, harness, ...stored } = row;
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_AGENT_PERMISSION,
          resourceId: id,
          workspaceId: null,
          metadata: {
            harness,
            subject: agentPermissionSubjectOf(stored),
            scope: "always",
          },
        });
        return true;
      }),
    );
    return Result.ok({ deleted });
  },
);

export default deleteAgentPermission;
