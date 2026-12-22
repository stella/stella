import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "anthropic-thinking",
  capability: "Deciding a Claude model's thinking on the Messages API",
  owner: ["apps/api/src/lib/ai-generation/anthropic-thinking.ts"],
  summary:
    "The owner turns a model and an effort into request options, decides whether a continued tool-use turn may turn thinking off, and sizes `max_tokens` for reasoning. Models differ in what they accept, so other modules pass its results on.",
  enforcement: {
    kind: "import",
    specifiers: ["@stll/ai-catalog"],
    names: ["getAnthropicThinkingSupport"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
