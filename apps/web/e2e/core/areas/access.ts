import * as v from "valibot";

import { identifier, type WorkflowArea } from "./area";

const tags = {
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  permissionsTwoPeople: "@core-permissions-two-people",
  legalHold: "@core-legal-hold",
  inviteAccept: "@core-invite-accept",
} as const;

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
