import * as v from "valibot";

import {
  CHAT_AGENT_PERMISSION_SUBJECT_TYPES,
  type ChatAgentPermissionSubject,
  chatAgentPermissionSubjectSchema,
  type ChatAgentPermissionSubjectType,
  NO_RUN_AGENT_PERMISSIONS,
  type RunAgentPermissions,
} from "./chat-agent-permission-subject";
import {
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalRunHarness,
  isApprovalModeWithin,
} from "./chat-run-target";
import type { DesktopRunnerApprovalMode } from "./desktop-runner-stored";
import type { LocalRunNetworkMode } from "./local-run-network";
import { resourceIdSchema } from "./resource-id";

export { CHAT_AGENT_PERMISSION_REFUSAL_CODE } from "./refusal-constants";

/**
 * A member's standing permissions for the agents on their computers: one
 * person in one organization lets one agent do one thing without asking.
 * Off until the member stores one, and gone once they remove it.
 *
 * A card's "always" does two things: it stores the permission
 * (`POST /v1/chat/agent-permissions`) for the runs that start later, and
 * answers the request `approve_for_session` for the run that asked.
 */
const chatAgentPermissionSchema = v.object({
  id: resourceIdSchema("chatAgentPermission"),
  harness: v.picklist(CHAT_LOCAL_RUN_HARNESSES),
  subject: chatAgentPermissionSubjectSchema,
});

/**
 * Which of the organization's limits leaves the member's standing permissions
 * without effect:
 *
 * - `none`: they apply.
 * - `approvals`: the organization lets no run go beyond Ask.
 * - `network`: the organization limits what a run reaches on the internet.
 *
 * A stored permission stays under a limit, unused, and applies again once the
 * limit is lifted. It can be removed at any time.
 */
export const CHAT_AGENT_PERMISSION_LIMITS = [
  "none",
  "approvals",
  "network",
] as const;
export type ChatAgentPermissionLimit =
  (typeof CHAT_AGENT_PERMISSION_LIMITS)[number];

export const agentPermissionLimitOf = ({
  maxApprovals,
  network,
}: {
  maxApprovals: DesktopRunnerApprovalMode;
  network: LocalRunNetworkMode;
}): ChatAgentPermissionLimit => {
  if (!isApprovalModeWithin("auto", maxApprovals)) {
    return "approvals";
  }
  return network === "open" ? "none" : "network";
};

/**
 * What a run is sent of its member's standing permissions: those for its
 * harness, of the kinds the computer said it understands, and none while a
 * limit of the organization holds them.
 */
export const runAgentPermissionsOf = ({
  harness,
  limit,
  permissions,
  understood,
}: {
  harness: ChatLocalRunHarness;
  limit: ChatAgentPermissionLimit;
  permissions: readonly {
    harness: ChatLocalRunHarness;
    subject: ChatAgentPermissionSubject;
  }[];
  understood: readonly ChatAgentPermissionSubjectType[];
}): RunAgentPermissions =>
  limit === "none"
    ? {
        granted: permissions.flatMap((permission) =>
          permission.harness === harness &&
          understood.includes(permission.subject.type)
            ? [permission.subject]
            : [],
        ),
        offered: CHAT_AGENT_PERMISSION_SUBJECT_TYPES.filter((type) =>
          understood.includes(type),
        ),
      }
    : NO_RUN_AGENT_PERMISSIONS;

export const chatAgentPermissionList = {
  response: {
    200: v.object({
      permissions: v.array(chatAgentPermissionSchema),
      organizationLimit: v.picklist(CHAT_AGENT_PERMISSION_LIMITS),
    }),
  },
} as const;

export const chatAgentPermissionCreate = {
  body: v.strictObject({
    harness: v.picklist(CHAT_LOCAL_RUN_HARNESSES),
    subject: chatAgentPermissionSubjectSchema,
  }),
  response: { 200: chatAgentPermissionSchema },
} as const;

export const chatAgentPermissionDelete = {
  params: v.object({ permissionId: resourceIdSchema("chatAgentPermission") }),
  response: { 200: v.object({ deleted: v.boolean() }) },
} as const;
