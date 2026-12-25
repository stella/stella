import * as v from "valibot";

import { identifier, type WorkflowArea } from "./area";

const tags = {
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  inviteAccept: "@core-invite-accept",
  permissionsTwoPeople: "@core-permissions-two-people",
  documentSearch: "@core-document-search",
  roleLowered: "@core-role-lowered",
  memberRemoved: "@core-member-removed",
  signUp: "@core-sign-up",
  twoFactor: "@core-two-factor",
  dataExportDelete: "@core-data-export-delete",
  legalHold: "@core-legal-hold",
  twoFactorRequired: "@core-two-factor-required",
  companySignIn: "@core-company-sign-in",
} as const;

const listedDevices = v.array(v.object({ id: v.string() }));

const signInRule = v.object({
  requirement: v.literal("required"),
  memberCounts: v.object({ not_set_up: v.literal(0) }),
});

const connectedSignIn = v.object({
  domains: v.tuple([v.object({ status: v.literal("verified") })]),
  providers: v.tuple([v.object({ providerId: identifier })]),
});

const listedOrganizations = v.array(v.object({ id: v.string() }));

export const accessArea = {
  tags,
  covers: {
    [tags.inviteAccept]: {
      screens: ["/auth/accept-invitation/$invitationId", "/auth/joined"],
    },
    [tags.roleLowered]: {
      screens: ["/settings/organization/document-types"],
    },
    [tags.twoFactor]: {
      screens: ["/auth", "/auth/two-factor", "/settings/account/security"],
    },
    [tags.twoFactorRequired]: {
      screens: ["/admin/two-factor", "/settings/organization/two-factor"],
    },
    [tags.companySignIn]: {
      screens: ["/admin/sso", "/settings/organization/sso"],
    },
    [tags.dataExportDelete]: {
      screens: ["/settings/organization/general"],
      queues: ["account-exports", "organization-data-exports"],
    },
    [tags.memberRemoved]: { screens: ["/settings/organization/members"] },
    [tags.permissionsTwoPeople]: { screens: ["/workspaces"] },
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
    [tags.permissionsTwoPeople]: [
      "add-member",
      "matter-members",
      "matter",
      "remove-member",
      "matter-members",
      "navigation",
    ],
    [tags.documentSearch]: [
      "upload",
      "tree",
      "rename-file",
      "entity",
      "search",
      "navigation",
      "delete-file",
      "tree",
      "navigation",
    ],
    [tags.roleLowered]: [
      "create-document-type",
      "document-types",
      "set-role",
      "organization-members",
      "set-role",
      "organization-members",
      "create-document-type",
      "document-types",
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
    // The code that finishes setup, then the one that signs in.
    [tags.twoFactor]: [
      "enable-two-factor",
      "verify-authenticator",
      "verify-authenticator",
      "end-device",
      "devices",
    ],
    // The owner's authenticator, the rule taken back and set again, then the
    // colleague's authenticator.
    [tags.twoFactorRequired]: [
      "enable-two-factor",
      "verify-authenticator",
      "set-two-factor-rule",
      "set-two-factor-rule",
      "enable-two-factor",
      "verify-authenticator",
      "navigation",
      "two-factor-rule",
    ],
    // The save's first reply is lost; the second press is the one seen.
    [tags.companySignIn]: [
      "add-sign-in-domain",
      "save-sign-in-connection",
      "navigation",
      "sign-in-setup",
    ],
    [tags.dataExportDelete]: [
      "export-own-data",
      "export-activity-log",
      "delete-organization",
      "organizations",
      "navigation",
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
    "add-member": {
      pattern: /^PUT \/v1\/workspaces\/(?<workspaceId>[^/]+)\/members$/u,
      domain: "matters",
      body: v.pipe(
        v.object({ userId: identifier }),
        v.transform(({ userId }) => ({ memberUserId: userId })),
      ),
    },
    "remove-member": {
      pattern:
        /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)\/members\/(?<memberUserId>[^/]+)$/u,
      domain: "matters",
    },
    "set-role": {
      pattern: /^POST \/api\/auth\/organization\/update-member-role$/u,
      domain: null,
    },
    "export-own-data": {
      pattern: /^POST \/v1\/me\/data-exports$/u,
      domain: "account-exports",
    },
    "export-activity-log": {
      pattern: /^POST \/v1\/organizations\/audit-export$/u,
      domain: "organizations",
    },
    "delete-organization": {
      pattern: /^POST \/api\/auth\/organization\/delete$/u,
      domain: "organizations",
      body: v.object({ organizationId: identifier }),
    },
    "end-membership": {
      pattern: /^POST \/api\/auth\/organization\/remove-member$/u,
      domain: null,
    },
    "set-two-factor-rule": {
      pattern: /^PUT \/v1\/organization-settings\/two-factor\/policy$/u,
      domain: "organization-settings",
    },
    "add-sign-in-domain": {
      pattern: /^POST \/v1\/organization-settings\/sso\/domains$/u,
      domain: "organization-settings",
    },
    "save-sign-in-connection": {
      pattern: /^POST \/v1\/organization-settings\/sso\/providers\/saml$/u,
      domain: "organization-settings",
    },
    "enable-two-factor": {
      pattern: /^POST \/api\/auth\/two-factor\/enable$/u,
      domain: null,
    },
    "verify-authenticator": {
      pattern: /^POST \/api\/auth\/two-factor\/verify-totp$/u,
      domain: null,
    },
    "end-device": {
      pattern: /^POST \/api\/auth\/revoke-session-by-id$/u,
      domain: null,
      body: v.pipe(
        v.object({ sessionId: identifier }),
        v.transform(({ sessionId }) => ({ deviceId: sessionId })),
      ),
    },
  },
  asks: {},
  reads: {
    // Counts only when the rule is on and every member meets it.
    "two-factor-rule": {
      pattern: /^GET \/v1\/organization-settings\/two-factor$/u,
      accepts: ({ value }) => v.is(signInRule, value),
    },
    // Counts only with a proven domain and the connection saved for it.
    "sign-in-setup": {
      pattern: /^GET \/v1\/organization-settings\/sso$/u,
      accepts: ({ value }) => v.is(connectedSignIn, value),
    },
    "matter-members": {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/members$/u,
    },
    acceptance: { pattern: /^GET \/v1\/me\/professional-use$/u },
    // Counts only when the deleted organization is no longer listed.
    organizations: {
      pattern: /^GET \/api\/auth\/organization\/list$/u,
      accepts: ({ value, targets }) => {
        const list = v.safeParse(listedOrganizations, value);
        const deleted = targets.get("organizationId");
        return (
          list.success &&
          deleted !== undefined &&
          !list.output.some(({ id }) => id === deleted)
        );
      },
    },
    "organization-members": {
      pattern: /^GET \/api\/auth\/organization\/list-members$/u,
    },
    // Counts only when the device that was signed out is no longer listed.
    devices: {
      pattern: /^GET \/api\/auth\/list-sessions$/u,
      accepts: ({ value, targets }) => {
        const devices = v.safeParse(listedDevices, value);
        const ended = targets.get("deviceId");
        return (
          devices.success &&
          ended !== undefined &&
          !devices.output.some(({ id }) => id === ended)
        );
      },
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
