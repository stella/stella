import type { WorkflowArea } from "./area";

const tags = {
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  inviteAccept: "@core-invite-accept",
  signUp: "@core-sign-up",
  legalHold: "@core-legal-hold",
  twoTabs: "@core-organization-two-tabs",
  twoTabsPhone: "@core-organization-two-tabs-phone",
  switchDuringUpload: "@core-organization-switch-upload",
  switchElsewhereDuringUpload: "@core-organization-upload-elsewhere",
  formerPage: "@core-organization-former-page",
} as const;

export const accessArea = {
  tags,
  covers: {
    [tags.inviteAccept]: {
      screens: ["/auth/accept-invitation/$invitationId", "/auth/joined"],
    },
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
    [tags.twoTabs]: [
      "activate",
      "session",
      "save-organization-settings",
      "organization-settings",
      "navigation",
    ],
    [tags.twoTabsPhone]: [
      "activate",
      "session",
      "save-organization-settings",
      "organization-settings",
      "navigation",
    ],
    [tags.switchDuringUpload]: ["upload", "activate", "navigation", "tree"],
    [tags.switchElsewhereDuringUpload]: ["activate", "upload", "tree"],
    [tags.formerPage]: ["activate", "navigation", "session"],
  },
  writes: {
    "save-organization-settings": {
      pattern: /^POST \/v1\/organization-settings$/u,
      domain: "organization-settings",
    },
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
  },
  asks: {},
  reads: {
    "organization-settings": {
      pattern: /^GET \/v1\/organization-settings$/u,
    },
    acceptance: { pattern: /^GET \/v1\/me\/professional-use$/u },
    "organization-members": {
      pattern: /^GET \/api\/auth\/organization\/list-members$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
