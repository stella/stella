export const CHAT_PROMPT_IMPROVEMENT_STRATEGY = {
  decompose: "decompose",
  specifyOutput: "specify-output",
  structure: "structure",
  verify: "verify",
} as const;

export type ChatPromptImprovementStrategy =
  (typeof CHAT_PROMPT_IMPROVEMENT_STRATEGY)[keyof typeof CHAT_PROMPT_IMPROVEMENT_STRATEGY];

export const CHAT_PROMPT_IMPROVEMENT_STRATEGIES = [
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.structure,
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.specifyOutput,
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.decompose,
  CHAT_PROMPT_IMPROVEMENT_STRATEGY.verify,
] as const;

type MissingChatPromptImprovementStrategy = Exclude<
  ChatPromptImprovementStrategy,
  (typeof CHAT_PROMPT_IMPROVEMENT_STRATEGIES)[number]
>;

true satisfies MissingChatPromptImprovementStrategy extends never
  ? true
  : never;
