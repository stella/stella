import type { SuggestedSkill } from "./use-suggested-skills";

export type PromptSuggestion =
  | { type: "question"; id: string; name: string; body: string }
  | { type: "skill"; skill: SuggestedSkill };
