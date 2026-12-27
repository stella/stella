import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "ai-disclosure-label",
  capability: "Marking generated content with the AI label and its disclosure",
  owner: ["packages/decision-reader/src/reader-ai-label.tsx"],
  summary:
    "`AiLabel` takes its disclosure as translated text, so it could carry any " +
    "sentence. What a reader is told about generated content is a closed set " +
    "(`AI_DISCLOSURES` in `@stll/api-contract/ai-disclosure`), translated in " +
    "every locale and returned to agents beside the content. The label shows " +
    "plain words on a dotted underline (`DottedDetail`), so who wrote the " +
    "text stands on the page and only the sentence waits. Surfaces name a " +
    "context through `ReaderAiLabel`, which reads the sentence from the host's " +
    "reader messages (the web app provides them app-wide, the MCP reader app " +
    "from its generated catalogue). A surface outside the reader, such as " +
    "the desktop's billing drafts, names its context and language through " +
    "`HostAiLabel`, which reads the sentence from the shared host catalogue " +
    "(`host-ai-disclosures.ts`, every UI locale required by type, English " +
    "being the agent text itself). The module is the only one that turns a " +
    "context into a sentence.",
  enforcement: {
    kind: "import",
    specifiers: ["@stll/ui/ai-label", "@stll/ui/components/ai-label"],
    allowed: [
      {
        path: "packages/ui/src/components/ai-label.test.tsx",
        reason: "Direct unit coverage for the label primitive.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
