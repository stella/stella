import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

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
} as const;

const listedDevices = v.array(v.object({ id: v.string() }));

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
    [tags.dataExportDelete]: {
      screens: ["/settings/organization/general"],
      queues: ["account-exports", "organization-data-exports"],
    },
    [tags.memberRemoved]: { screens: ["/settings/organization/members"] },
    [tags.firmIdentity]: { screens: ["/settings/organization/audit-logs"] },
    [tags.dictationWords]: { screens: ["/settings/organization/dictation"] },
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
        "/settings/organization/matter-numbering",
      ],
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
    "delete-group": {
      pattern:
        /^DELETE \/v1\/organization-settings\/groups\/(?<groupId>[^/]+)$/u,
      domain: "organization-settings",
    },
  },
  asks: {},
  reads: {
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
