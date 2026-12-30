import { Result } from "better-result";

import { CHAT_AGENT_PERMISSIONS_MAX } from "@stll/api-contract/chat-agent-permission-subject";
import {
  agentPermissionLimitOf,
  CHAT_AGENT_PERMISSION_REFUSAL_CODE,
  chatAgentPermissionCreate,
  type ChatAgentPermissionLimit,
} from "@stll/api-contract/chat-agent-permissions";

import { storeAgentPermissionOnTx } from "@/api/handlers/chat/agent-permissions/store";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readLocalRunSettingsOnTx } from "@/api/lib/chat/local-run-settings";
import { lockChatOwnerStoredContentTransitionOnTx } from "@/api/lib/chat/thread-stored-content-egress";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  body: chatAgentPermissionCreate.body,
  response: safeHandlerResponseSchemas(chatAgentPermissionCreate.response[200]),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatOwnerStoredContentEgress", "chatToolGrants"],
  },
} satisfies HandlerConfig;

/** Why nothing is stored while the organization's limit would leave it unused. */
const LIMIT_REFUSAL = {
  approvals: {
    code: CHAT_AGENT_PERMISSION_REFUSAL_CODE.approvalsLimited,
    message:
      "Your organization has every run on a computer ask before it acts, so an agent cannot be allowed to do this without asking",
  },
  network: {
    code: CHAT_AGENT_PERMISSION_REFUSAL_CODE.networkLimited,
    message:
      "Your organization limits what a run on a computer reaches on the internet, so an agent cannot be allowed to do this without asking",
  },
} as const satisfies Record<
  Exclude<ChatAgentPermissionLimit, "none">,
  { code: string; message: string }
>;

/**
 * Let one agent on the user's computers do one kind of action without asking.
 * The runs that start later carry it. Storing it again answers the stored
 * entry (unique per user, organization, agent and action).
 */
const createAgentPermission = createSafeRootHandler(
  config,
  async function* ({
    body: { harness, subject },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const owner = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };

    return yield* Result.await(
      safeDb(async (tx) => {
        // Member removal takes this fence before it deletes the member's
        // permissions, so one either lands before the removal deletes it, or
        // waits and then finds the member gone.
        await lockChatOwnerStoredContentTransitionOnTx(tx, owner);
        const membership = await holdMemberAccessOnTx(tx, {
          ...owner,
          workspaceIds: [],
        });
        if (membership.type === "not-member") {
          return Result.err(
            new HandlerError({
              code: "forbidden",
              status: 403,
              message: "Only a member of the organization can allow this",
            }),
          );
        }
        const settings = await readLocalRunSettingsOnTx(
          tx,
          owner.organizationId,
        );
        const limit = agentPermissionLimitOf({
          maxApprovals: settings.maxApprovals,
          network: settings.network.mode,
        });
        if (limit !== "none") {
          return Result.err(
            new HandlerError({ ...LIMIT_REFUSAL[limit], status: 409 }),
          );
        }
        const outcome = await storeAgentPermissionOnTx(tx, {
          owner,
          harness,
          subject,
          recordAuditEvent,
        });
        return outcome.type === "stored"
          ? Result.ok({ id: outcome.id, harness, subject })
          : Result.err(
              new HandlerError({
                code: CHAT_AGENT_PERMISSION_REFUSAL_CODE.limitReached,
                status: 409,
                message: `At most ${CHAT_AGENT_PERMISSIONS_MAX} actions can be allowed; remove one in settings first`,
              }),
            );
      }),
    );
  },
  { authorize: authorizeOrganizationReplay },
);

export default createAgentPermission;
