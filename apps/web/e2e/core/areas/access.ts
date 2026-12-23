import type { WorkflowArea } from "./area";

const tags = {
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  inviteAccept: "@core-invite-accept",
  memberRemoved: "@core-member-removed",
  signUp: "@core-sign-up",
  legalHold: "@core-legal-hold",
} as const;

export const accessArea = {
  tags,
  covers: {
    [tags.inviteAccept]: {
      screens: ["/auth/accept-invitation/$invitationId", "/auth/joined"],
    },
    [tags.memberRemoved]: { screens: ["/settings/organization/members"] },
  },
  required: {
    [tags.organizationLogin]: ["activate", "navigation", "session"],
    [tags.professionalUse]: ["accept", "acceptance", "matter-list"],
    [tags.inviteAccept]: [
      "invite",
      "join",
      "session",
      "organization-members",
      "navigation",
    ],
    [tags.memberRemoved]: [
      "end-membership",
      "organization-members",
      "assign-task",
      "task",
      "navigation",
    ],
    [tags.signUp]: [
      "create-organization",
      "create-matter",
      "session",
      "matter",
      "matter-list",
    ],
    // A refused deletion is no evidence; only the two that went through count.
    [tags.legalHold]: [
      "delete-file",
      "tree",
      "delete-matter",
      "matters",
      "matter-list",
    ],
  },
  writes: {
    activate: {
      pattern: /^POST \/api\/auth\/organization\/set-active$/u,
      domain: null,
    },
    accept: { pattern: /^POST \/v1\/me\/professional-use$/u, domain: null },
    invite: {
      pattern: /^POST \/api\/auth\/organization\/invite-member$/u,
      domain: null,
    },
    join: {
      pattern: /^POST \/api\/auth\/organization\/accept-invitation$/u,
      domain: null,
    },
    "create-organization": {
      pattern: /^POST \/v1\/organizations$/u,
      domain: "organizations",
    },
    "end-membership": {
      pattern: /^POST \/api\/auth\/organization\/remove-member$/u,
      domain: null,
    },
  },
  asks: {},
  reads: {
    acceptance: { pattern: /^GET \/v1\/me\/professional-use$/u },
    "organization-members": {
      pattern: /^GET \/api\/auth\/organization\/list-members$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
