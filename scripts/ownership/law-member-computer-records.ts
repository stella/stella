import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  group: "root-connection",
  id: "law-member-computer-records",
  capability:
    "Which members' computers write an organization's law suggestions, across members",
  owner: [
    "apps/api/src/lib/agent-skills/law-member-computer-effects.ts",
    "apps/api/src/lib/agent-skills/law-suggestion-status.ts",
  ],
  summary:
    "Row security lets a member reach only their own answer, and a request none of the waiting drafts. " +
    "What follows an answer or the organization's switch (ending runs, waking waiting drafts), and what a screen says of them all, uses the owner connection here. " +
    "Callers name an organization, a member or a draft they have shown the reader may see, and never receive a database handle or a colleague's answer.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@/api/lib/agent-skills/law-member-computer-effects",
      "@/api/lib/agent-skills/law-suggestion-status",
    ],
    allowed: [
      {
        path: "apps/api/src/handlers/organization-settings/law-suggestions/update.ts",
        reason:
          "Ends the members' runs once an administrator turned suggestions off.",
      },
      {
        path: "apps/api/src/handlers/organization-settings/my-law-suggestions/update.ts",
        reason:
          "Wakes the waiting drafts when a member agrees, and ends their run when they decline.",
      },
      {
        path: "apps/api/src/handlers/organization-settings/my-law-suggestions/stop/create.ts",
        reason: "Ends the member's own run.",
      },
      {
        path: "apps/api/src/handlers/organization-settings/read-ai-config.ts",
        reason: "Says whether an own key or a member's computer writes them.",
      },
      {
        path: "apps/api/src/handlers/signals/get.ts",
        reason: "Says until when the draft of a signal the reader sees waits.",
      },
      {
        path: "apps/api/src/handlers/skills/get.ts",
        reason: "Says until when a draft of a skill the reader edits waits.",
      },
      {
        path: "apps/api/src/handlers/skills/proposals/get.ts",
        reason: "Says where a suggestion was written.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
