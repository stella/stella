import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  group: "root-connection",
  id: "desktop-runner-access-ended",
  capability: "Ending the runs on members' computers whose access ended",
  owner: ["apps/api/src/lib/desktop-runner/access-ended.ts"],
  summary:
    "A change that takes a member's access away calls `endRunsWithoutAccessSoon`, or `endRunsWithoutMattersSoon` when it takes a matter from several members, once it committed. " +
    "The rows decide which runs end, on the owner connection that alone writes runs; callers name an account or an organization and never receive a database handle. " +
    "The module loads neither the gateway nor the auth server, so both may call it.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/desktop-runner/access-ended"],
    allowed: [
      {
        path: "apps/api/src/lib/desktop-runner/runtime.ts",
        reason:
          "Ends a member's runs when they turn agents on their computer off.",
      },
      {
        path: "apps/api/src/handlers/desktop-registry/request.ts",
        reason: "Ends the runs of a computer that was unlinked.",
      },
      {
        path: "apps/api/src/handlers/workspaces/members/remove.ts",
        reason: "Ends the runs of a member removed from a matter.",
      },
      {
        path: "apps/api/src/handlers/workspaces/update.ts",
        reason: "Ends the runs that lost a matter whose visibility narrowed.",
      },
      {
        path: "apps/api/src/lib/workspace-deletion.ts",
        reason: "Ends the runs that hold a matter being deleted.",
      },
      {
        path: "apps/api/src/lib/auth.ts",
        reason: "Ends the runs a member's new role no longer reaches.",
      },
      {
        path: "apps/api/src/lib/auth/organization-member-removal.ts",
        reason: "Ends the runs of a member who left or was removed.",
      },
      {
        path: "apps/api/src/lib/auth/scim-provisioning.ts",
        reason: "Ends the runs of a member the directory removed.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
