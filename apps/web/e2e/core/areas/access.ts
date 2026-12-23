import * as v from "valibot";

import { identifier, type WorkflowArea } from "./area";

const tags = {
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  inviteAccept: "@core-invite-accept",
  memberRemoved: "@core-member-removed",
  signUp: "@core-sign-up",
  twoFactor: "@core-two-factor",
  dataExportDelete: "@core-data-export-delete",
  legalHold: "@core-legal-hold",
} as const;

const listedDevices = v.array(v.object({ id: v.string() }));

const listedOrganizations = v.array(v.object({ id: v.string() }));

export const accessArea = {
  tags,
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
  },
  asks: {},
  reads: {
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
