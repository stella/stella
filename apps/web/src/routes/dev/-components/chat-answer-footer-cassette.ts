import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";

// An earlier answer for pointer and keyboard checks, then an answer with a consulted source.
export const CHAT_ANSWER_FOOTER_CASSETTE = [
  {
    createdAt: new Date("2026-10-15T16:26:00.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586a71",
    role: "user",
    revision: 0,
    parts: [{ type: "text", content: "When does the lease end?" }],
  },
  {
    createdAt: new Date("2026-10-15T16:26:08.000Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586a72",
    role: "assistant",
    revision: 0,
    metadata: { turnTiming: { status: "finished", durationMs: 8000 } },
    parts: [{ type: "text", content: "The lease ends on 31 March." }],
  },
  {
    createdAt: new Date("2026-10-15T16:27:07.174Z"),
    edited: false,
    id: "01a14063-8701-7101-8768-774f6e586a70",
    role: "user",
    revision: 0,
    parts: [
      { type: "text", content: "What does the notice period depend on?" },
    ],
  },
  {
    createdAt: new Date("2026-10-15T16:27:26.143Z"),
    edited: false,
    id: "01a14063-899e-72ff-9165-ae0a26f7a85b",
    metadata: {
      sourceDocuments: [
        {
          entityId: "01a14063-899e-72ff-9165-ae0a26f7a85c",
          kind: "document",
          mimeType: "application/pdf",
          title: "Sample lease agreement",
          workspaceId: "01a14063-899e-72ff-9165-ae0a26f7a85d",
        },
      ],
      turnTiming: { status: "finished", durationMs: 19_000 },
    },
    parts: [
      {
        type: "text",
        content: "The notice period depends on how long the lease has run.",
      },
    ],
    revision: 0,
    role: "assistant",
  },
] satisfies readonly PersistedChatMessage[];
