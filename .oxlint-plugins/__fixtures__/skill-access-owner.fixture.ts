// Passive regression fixture for `skill-access-owner/skill-access-owner`: the
// member role does not decide what somebody may do to one skill.

import {
  type AuthorizedMemberRole,
  hasManagementPermission,
} from "@/api/lib/permission-authorization";

export const mayEdit = (memberRole: AuthorizedMemberRole) =>
  // oxlint-disable-next-line skill-access-owner/skill-access-owner -- decides a skill write from the role
  hasManagementPermission(memberRole, { agentSkill: ["update"] });

// expect-clean: skill-access-owner/skill-access-owner
export const mayCreate = (memberRole: AuthorizedMemberRole) =>
  hasManagementPermission(memberRole, { agentSkill: ["create"] });
