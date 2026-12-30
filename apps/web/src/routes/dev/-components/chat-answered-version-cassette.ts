import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";

// An answer that read an earlier version, then one that read the current one.
export const CHAT_ANSWERED_VERSION_CASSETTE = [
  {
    createdAt: new Date("2026-10-15T16:26:00.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586b71",
    role: "user",
    revision: 0,
    parts: [{ type: "text", content: "Who repairs the roof?" }],
  },
  {
    createdAt: new Date("2026-10-15T16:26:08.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586b72",
    role: "assistant",
    revision: 0,
    metadata: {
      answeredFromVersion: 2,
      turnTiming: { status: "finished", durationMs: 8000 },
    },
    parts: [
      {
        type: "text",
        content:
          "The tenant repairs the roof. Clause 7.2 puts all repairs on the tenant, and clause 7.3 excepts only damage the landlord caused.",
      },
    ],
  },
  {
    createdAt: new Date("2026-10-15T16:27:07.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586b73",
    role: "user",
    revision: 0,
    parts: [{ type: "text", content: "And in the current version?" }],
  },
  {
    createdAt: new Date("2026-10-15T16:27:15.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586b74",
    role: "assistant",
    revision: 0,
    metadata: { turnTiming: { status: "finished", durationMs: 8000 } },
    parts: [{ type: "text", content: "The landlord repairs the roof." }],
  },
] satisfies readonly PersistedChatMessage[];
