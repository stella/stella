import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "chat-runtime-shown-messages",
  capability: "Replacing the messages a chat runtime shows",
  owner: ["apps/web/src/features/chat/chat-runtime-registry.ts"],
  summary:
    "The registry rebuilds an idle chat runtime from a thread read only when " +
    "that read did not set out before the runtime last learned of the " +
    "thread. Every replacement of a runtime's messages therefore goes " +
    "through the registry, which names what it shows: a stored write " +
    "(`showSavedChatMessages`), a read outside the thread query " +
    "(`showReadChatMessages`), an older history page " +
    "(`showOlderChatMessages`) or a page-local derivation " +
    "(`showLocalChatMessages`), and moves the runtime's known point to match.",
  enforcement: {
    kind: "import",
    specifiers: ["@/features/chat/chat-runtime"],
    names: ["chatRuntimeMessageWriter"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
