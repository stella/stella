import type { OwnershipEntry } from "../ownership-types.ts";

const id = "chat-page-tools";

export default {
  id,
  capability: "Defining a chat tool that the web page runs itself",
  owner: ["packages/api-contract/src/chat-page-tools.ts"],
  summary:
    "The server offers a page tool and the page answers its calls, and the chat runtime accepts an answer only when both hold the same schemas. " +
    "The name, the input and output schemas and the need for approval are therefore stated once in `CHAT_PAGE_TOOLS`, which both spread into their own `toolDefinition`. " +
    "A schema built from the browser command or result anywhere else would be a second definition.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@stll/api-contract",
      "@stll/api-contract/browser-control",
      "packages/api-contract/src/browser-control.ts",
    ],
    names: [
      "browserControlCommandSchema",
      "browserControlResultSchema",
      "browserControlRetainedResultSchema",
    ],
    within: ["apps/api/", "apps/web/", "packages/api-contract/"],
    rollout: id,
    allowed: [
      {
        path: "apps/api/src/handlers/chat/chat-subagent-parts.test.ts",
        reason: "Checks stored outputs; defines no tool.",
      },
      {
        path: "apps/api/src/handlers/chat/tool-result-retention.test.ts",
        reason: "Checks stored outputs; defines no tool.",
      },
      {
        path: "apps/api/src/handlers/chat/tools/tool-schema.test.ts",
        reason:
          "Compares the definition with the projection earlier approvals were asked with.",
      },
      {
        path: "apps/api/src/tests/helpers/subagent-part-fixtures.ts",
        reason: "Builds page results for tests; defines no tool.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
