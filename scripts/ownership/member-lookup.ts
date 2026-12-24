import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "member-lookup",
  capability: "Reading the member a request acts as",
  owner: ["apps/api/src/lib/auth.ts"],
  summary:
    "A request's member is read in one statement that also reads what the caller proved: for a browser session the stored session itself, for every kind the organization's sign-in requirements. The organization is the one the request names: a browser that still sends the snapshot from before a switch is answered in the earlier organization while the person is a member there. Routes receive the member from their access step (`session`, `member`, `workspace`); only a boundary that checks a credential of its own looks a member up, and it names that kind.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/auth"],
    names: [
      "resolveMemberAuthorization",
      "resolveCredentialMemberAuthorization",
      "resolveCredentialMemberAdmission",
    ],
    allowed: [
      {
        path: "apps/api/src/mcp/api-key-auth.ts",
        reason: "Admits a verified organization API key for its member.",
      },
      {
        path: "apps/api/src/mcp/context.ts",
        reason: "Admits a verified access token's member to MCP.",
      },
      {
        path: "apps/api/src/handlers/account-exports/download.ts",
        reason:
          "Serves an account export to an access token's member; a browser goes through `authenticateSession`.",
      },
      {
        path: "apps/api/src/handlers/dictation/desktop-transcription.ts",
        reason: "Admits the member a desktop dictation grant names.",
      },
      {
        path: "apps/api/src/lib/business-registries/desktop/auth.ts",
        reason: "Admits the member a desktop registry credential names.",
      },
      {
        path: "apps/api/src/lib/business-registries/desktop/link-grants.ts",
        reason: "Admits the member a desktop link grant names.",
      },
      {
        path: "apps/api/src/lib/chat/credential-member-execution-context.ts",
        reason: "Reads the member again when a credential's chat run executes.",
      },
      {
        path: "apps/api/src/lib/chat/server-started-member.ts",
        reason:
          "Reads the member again when the server starts their chat work.",
      },
      {
        path: "apps/api/src/lib/flows/start-automated-flow-run.ts",
        reason:
          "Reads a flow's author again before a schedule or an upload starts a run.",
      },
      {
        path: "apps/api/src/lib/push/timer-activity-actions.ts",
        reason: "Admits the member a Lock Screen timer key names.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
