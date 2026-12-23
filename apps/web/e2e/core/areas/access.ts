import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

const tags = {
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  permissionsTwoPeople: "@core-permissions-two-people",
  legalHold: "@core-legal-hold",
  inviteAccept: "@core-invite-accept",
  memberRemoved: "@core-member-removed",
  signUp: "@core-sign-up",
  twoFactor: "@core-two-factor",
  dataExportDelete: "@core-data-export-delete",
} as const;

const listedDevices = v.array(v.object({ id: v.string() }));

const listedOrganizations = v.array(v.object({ id: v.string() }));

const listedMatters = v.object({
  workspaces: v.array(v.object({ id: v.string() })),
});

export const accessArea = {
  tags,
  required: {
    [tags.organizationLogin]: ["activate", "navigation", "session"],
    [tags.professionalUse]: ["accept", "acceptance", "matter-list"],
    [tags.permissionsTwoPeople]: [
      "add-member",
      "matter-members",
      "matter",
      "remove-member",
      "matter-members",
      "navigation",
    ],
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
      "navigation",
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
    "create-matter": {
      pattern: /^PUT \/v1\/workspaces$/u,
      domain: "matters",
      creates: {
        target: "workspaceId",
        id: responseId("id" satisfies keyof ApiOk<"v1/workspaces", "put">),
      },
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
    "end-membership": {
      pattern: /^POST \/api\/auth\/organization\/remove-member$/u,
      domain: null,
    },
    "assign-task": {
      pattern: /^POST \/v1\/tasks\/(?<workspaceId>[^/]+)\/assignees$/u,
      domain: "tasks",
      body: v.object({ taskId: identifier }),
    },
    "add-member": {
      pattern: /^PUT \/v1\/workspaces\/(?<workspaceId>[^/]+)\/members$/u,
      domain: "matters",
      body: v.pipe(
        v.object({ userId: identifier }),
        v.transform(({ userId }) => ({ memberUserId: userId })),
      ),
    },
    "delete-matter": {
      pattern: /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u,
      domain: "matters",
    },
    "remove-member": {
      pattern:
        /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)\/members\/(?<memberUserId>[^/]+)$/u,
      domain: "matters",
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
    // Counts only when the deleted matter is no longer listed.
    matters: {
      pattern: /^GET \/v1\/workspaces$/u,
      accepts: ({ value, targets }) => {
        const list = v.safeParse(listedMatters, value);
        const deleted = targets.get("workspaceId");
        return (
          list.success &&
          deleted !== undefined &&
          !list.output.workspaces.some(({ id }) => id === deleted)
        );
      },
    },
    "organization-members": {
      pattern: /^GET \/api\/auth\/organization\/list-members$/u,
    },
    "matter-members": {
      pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/members$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
