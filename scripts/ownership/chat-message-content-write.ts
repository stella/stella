import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "chat-message-content-write",
  capability: "Changing the content of a stored chat message",
  owner: ["apps/api/src/lib/chat/stored-message-content.ts"],
  summary:
    "Saving a drafted document and putting local files back leave their mark inside the message's content. changeStoredMessageContentOnTx keeps those marks, in the update itself, when a writer replaces the content it built earlier.",
  enforcement: {
    kind: "table-column-update",
    specifiers: ["@/api/db/schema", "@/api/db/schema/chat"],
    table: "chatMessages",
    columns: ["content"],
    allowed: [
      {
        path: "apps/api/scripts/seed-marketing-case-law.ts",
        reason:
          "A seeding script puts its own fixed messages back to their first text; none holds a draft or local files.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
