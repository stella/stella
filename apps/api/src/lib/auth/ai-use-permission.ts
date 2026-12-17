import type { PermissionInput } from "@stll/permissions";

import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

const AI_USE_PERMISSION = {
  chat: ["create"],
} as const satisfies PermissionInput;

/**
 * Whether a linked desktop's member may use AI. The desktop endpoints that
 * run a model check it here, and desktop feature access reports it for AI the
 * desktop runs on the member's own computer, so the two cannot differ.
 */
export const mayUseAI = (memberRole: AuthorizedMemberRole): boolean =>
  hasMemberPermission(memberRole, AI_USE_PERMISSION);
