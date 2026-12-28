import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

const groupGrant = v.pipe(
  v.object({ granteeGroupId: identifier, skillId: v.null() }),
  v.transform(({ granteeGroupId }) => ({ groupId: granteeGroupId })),
);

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
  twoTabs: "@core-organization-two-tabs",
  twoTabsPhone: "@core-organization-two-tabs-phone",
  switchDuringUpload: "@core-organization-switch-upload",
  switchElsewhereDuringUpload: "@core-organization-upload-elsewhere",
  formerPage: "@core-organization-former-page",
  switchWithMarkdownText: "@core-organization-markdown-text",
  billingVisibility: "@core-billing-visibility",
  firmIdentity: "@core-firm-identity",
  dictationWords: "@core-dictation-words",
  notifications: "@core-notifications",
  ownAccount: "@core-own-account",
  matterNumbers: "@core-matter-numbers",
  accountDeletion: "@core-account-deletion",
  dataBoxes: "@core-data-boxes",
  firmTools: "@core-firm-tools",
  twoFactorRequired: "@core-two-factor-required",
  companySignIn: "@core-company-sign-in",
  agentApproval: "@core-agent-approval",
  linkedPage: "@core-linked-page",
  signInRecovery: "@core-sign-in-recovery",
  toolCatalogue: "@core-tool-catalogue",
} as const;

const listedDevices = v.array(v.object({ id: v.string() }));

const listedDataBoxes = v.object({ boxIds: v.array(v.string()) });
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
    [tags.accountDeletion]: {
      screens: ["/settings/account/profile"],
      queues: ["account-deletion-cleanup"],
    },
    [tags.firmTools]: {
      screens: [
        "/settings/organization/models",
        "/settings/organization/connections",
        "/settings/organization/sharepoint",
        "/settings/organization/tools",
      ],
    },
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
    [tags.firmIdentity]: {
      screens: [
        "/settings/organization/security",
        "/settings/organization/audit-logs",
      ],
    },
    [tags.dictationWords]: {
      screens: [
        "/settings/organization/ai",
        "/settings/organization/dictation",
      ],
    },
    [tags.permissionsTwoPeople]: { screens: ["/workspaces"] },
    [tags.notifications]: {
      screens: ["/settings/account/notifications"],
      queues: ["notification-emails"],
    },
    [tags.ownAccount]: {
      screens: [
        "/settings/account/profile",
        "/settings/account/desktop",
        "/settings/account/beta",
      ],
    },
    [tags.matterNumbers]: {
      screens: [
        "/admin/matter-numbering",
        "/settings/organization/matters",
        "/settings/organization/matter-numbering",
      ],
    },
    [tags.agentApproval]: { screens: ["/agent-claim"] },
    [tags.linkedPage]: {
      screens: ["/auth/handoff", "/auth/reauth"],
    },
    [tags.signInRecovery]: { screens: ["/auth/error"] },
    [tags.signUp]: { screens: ["/auth/otp", "/onboarding"] },
    [tags.organizationLogin]: { screens: ["/auth/organization"] },
    [tags.professionalUse]: { screens: ["/auth/professional-use"] },
    [tags.toolCatalogue]: {
      screens: [
        "/knowledge/tools",
        "/knowledge/tools/catalogue",
        "/knowledge/tools/$entry",
        "/knowledge/tools/contribute",
        "/mcp/oauth-callback",
      ],
    },
  },
  required: {
    [tags.accountDeletion]: ["send", "delete-account", "navigation", "task"],
    [tags.dataBoxes]: [
      "add-data-box",
      "add-data-box",
      "remove-data-box",
      "navigation",
      "data-boxes",
    ],
    [tags.firmTools]: [
      "set-billing-drafts",
      "switch-tool",
      "switch-tool",
      "switch-tool",
      "navigation",
      "tools",
      "billing-drafts",
    ],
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
    [tags.twoTabs]: [
      "activate",
      "session",
      "update-org-settings",
      "org-settings",
      "navigation",
    ],
    [tags.twoTabsPhone]: [
      "activate",
      "session",
      "update-org-settings",
      "org-settings",
      "navigation",
    ],
    [tags.switchDuringUpload]: ["upload", "activate", "navigation", "tree"],
    [tags.switchElsewhereDuringUpload]: ["activate", "upload", "tree"],
    [tags.formerPage]: ["activate", "navigation", "session"],
    [tags.switchWithMarkdownText]: [
      "save-text",
      "activate",
      "navigation",
      "versions",
      "download",
    ],
    [tags.billingVisibility]: [
      "set-billing-access",
      "navigation",
      "invoice",
      "create-group",
      "add-group-member",
      "groups",
      "navigation",
      "set-group-skill-access",
      "group-skill-grants",
      "remove-group-skill-access",
      "group-skill-grants",
      "delete-group",
      "groups",
      "navigation",
      "set-billing-access",
      "organization-members",
      "navigation",
    ],
    [tags.dictationWords]: [
      "add-dictation-words",
      "navigation",
      "dictation-words",
      "add-dictation-words",
      "navigation",
      "dictation-words",
      "remove-dictation-words",
      "navigation",
      "remove-dictation-words",
      "navigation",
      "dictation-words",
    ],
    [tags.notifications]: [
      "read-notification",
      "matter-list",
      "notifications",
      "read-all-notifications",
      "notifications",
      "set-notification-channel",
      "navigation",
      "notifications",
      "set-notification-channel",
      "matter-list",
      "notifications",
    ],
    [tags.ownAccount]: [
      "update-own-account",
      "update-own-account",
      "update-own-account",
      "update-own-account",
      "navigation",
      "session",
      "navigation",
      "enrol-feature",
      "navigation",
      "feature-enrolments",
      "leave-feature",
      "navigation",
      "feature-enrolments",
    ],
    [tags.matterNumbers]: [
      "update-org-settings",
      "navigation",
      "matter",
      "navigation",
      "update-org-settings",
      "navigation",
      "update-org-settings",
      "navigation",
      "org-settings",
    ],
    [tags.firmIdentity]: [
      "set-handle",
      "set-jurisdictions",
      "navigation",
      "org-settings",
      "set-letterhead",
      "create-blank-document",
      "entity",
      "download",
      "remove-letterhead",
      "navigation",
      "entity",
      "download",
      "navigation",
    ],
    // The first press's reply is lost; the second is the one seen. No page
    // lists the access, so the agent's own read proves it.
    [tags.agentApproval]: ["approve-agent", "agent-matters"],
    [tags.linkedPage]: ["send", "share-chat", "chat-shares"],
    // The code after the refusal, then the one after starting over.
    [tags.signInRecovery]: [
      "sign-in-by-code",
      "matter",
      "sign-in-by-code",
      "matter",
    ],
    [tags.toolCatalogue]: ["switch-tool", "navigation", "tools"],
  },
  writes: {
    "delete-account": {
      pattern: /^POST \/v1\/me\/delete\/verify$/u,
      domain: null,
      // The one open task that somebody takes over.
      body: v.pipe(
        v.object({
          reassignments: v.strictTuple([v.object({ entityId: identifier })]),
        }),
        v.transform(({ reassignments: [{ entityId }] }) => ({
          taskId: entityId,
        })),
      ),
    },
    "add-data-box": {
      pattern:
        /^POST \/v1\/organization-settings\/correspondence\/data-boxes$/u,
      domain: "organization-settings",
    },
    "remove-data-box": {
      pattern:
        /^DELETE \/v1\/organization-settings\/correspondence\/data-boxes\/(?<dataBoxId>[^/]+)$/u,
      domain: "organization-settings",
    },
    "set-billing-drafts": {
      pattern: /^POST \/v1\/organization-settings\/billing-drafts$/u,
      domain: "organization-settings",
    },
    "switch-tool": {
      pattern: /^PATCH \/v1\/mcp\/native-tools\/[^/]+$/u,
      domain: null,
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
    "update-own-account": {
      pattern: /^POST \/api\/auth\/update-user$/u,
      domain: null,
    },
    "enrol-feature": {
      pattern: /^PUT \/v1\/organization-settings\/feature-enrolments\/[^/]+$/u,
      domain: "organization-settings",
    },
    "leave-feature": {
      pattern:
        /^DELETE \/v1\/organization-settings\/feature-enrolments\/[^/]+$/u,
      domain: "organization-settings",
    },
    "set-billing-access": {
      pattern: /^PUT \/v1\/organization-settings\/members\/[^/]+\/billing$/u,
      domain: "organization-settings",
    },
    "read-notification": {
      pattern: /^PATCH \/v1\/notifications\/[^/]+\/read$/u,
      domain: "notifications",
    },
    "read-all-notifications": {
      pattern: /^POST \/v1\/notifications\/read-all$/u,
      domain: "notifications",
    },
    "set-notification-channel": {
      pattern: /^PATCH \/v1\/me\/notification-preferences$/u,
      domain: null,
    },
    "add-dictation-words": {
      pattern: /^POST \/v1\/organization-settings\/dictation-vocabulary$/u,
      domain: "organization-settings",
    },
    "remove-dictation-words": {
      pattern: /^DELETE \/v1\/organization-settings\/dictation-vocabulary$/u,
      domain: "organization-settings",
    },
    "set-handle": {
      pattern: /^POST \/v1\/organizations\/slug$/u,
      domain: "organizations",
    },
    "set-jurisdictions": {
      pattern: /^POST \/v1\/organization-settings\/practice-jurisdictions$/u,
      domain: "organization-settings",
    },
    "set-letterhead": {
      pattern: /^POST \/v1\/organization-settings\/letterhead$/u,
      domain: "organization-settings",
    },
    "remove-letterhead": {
      pattern: /^DELETE \/v1\/organization-settings\/letterhead$/u,
      domain: "organization-settings",
    },
    "create-blank-document": {
      pattern: /^PUT \/v1\/entities\/(?<workspaceId>[^/]+)\/blank-document$/u,
      domain: "entities",
      creates: {
        target: "entityId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<
            "v1/entities/:workspaceId/blank-document",
            "put"
          >,
        ),
      },
    },
    "create-group": {
      pattern: /^POST \/v1\/organization-settings\/groups$/u,
      domain: "organization-settings",
      creates: {
        target: "groupId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/organization-settings/groups", "post">,
        ),
      },
    },
    "add-group-member": {
      pattern:
        /^PUT \/v1\/organization-settings\/groups\/(?<groupId>[^/]+)\/members\/[^/]+$/u,
      domain: "organization-settings",
    },
    "set-group-skill-access": {
      pattern: /^POST \/v1\/skills\/access\/set$/u,
      domain: "skills",
      body: groupGrant,
    },
    "remove-group-skill-access": {
      pattern: /^POST \/v1\/skills\/access\/remove$/u,
      domain: "skills",
      body: groupGrant,
    },
    "delete-group": {
      pattern:
        /^DELETE \/v1\/organization-settings\/groups\/(?<groupId>[^/]+)$/u,
      domain: "organization-settings",
    },
    "approve-agent": {
      pattern: /^POST \/agent\/identity\/confirm$/u,
      domain: null,
    },
    "sign-in-by-code": {
      pattern: /^POST \/api\/auth\/sign-in\/email-otp$/u,
      domain: null,
    },
  },
  asks: {},
  reads: {
    "billing-drafts": {
      pattern: /^GET \/v1\/organization-settings\/billing-drafts$/u,
    },
    // Counts only when the box that was removed is no longer listed.
    "data-boxes": {
      pattern: /^GET \/v1\/organization-settings\/correspondence\/data-boxes$/u,
      accepts: ({ value, targets }) => {
        const list = v.safeParse(listedDataBoxes, value);
        const removed = targets.get("dataBoxId");
        return (
          list.success &&
          removed !== undefined &&
          !list.output.boxIds.includes(removed)
        );
      },
    },
    tools: { pattern: /^GET \/v1\/mcp\/connectors$/u },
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
    // What an agent outside the browser reads with the access it was given.
    "agent-matters": {
      pattern: /^POST \/mcp$/u,
      accepts: ({ value }) =>
        v.is(v.object({ tool: v.literal("list_matters") }), value),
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
    "dictation-words": {
      pattern: /^GET \/v1\/organization-settings\/dictation-vocabulary$/u,
    },
    "group-skill-grants": {
      pattern: /^GET \/v1\/skills\/access\/list$/u,
      accepts: ({ query, targets }) =>
        query.size === 1 && query.get("groupId") === targets.get("groupId"),
    },
    groups: { pattern: /^GET \/v1\/organization-settings\/groups$/u },
    "feature-enrolments": {
      pattern: /^GET \/v1\/organization-settings\/feature-enrolments$/u,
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
