import type { SkillIconName } from "@stll/api-contract/skill-icon";

import type { InstalledSkillListRow } from "@/lib/knowledge/queries";

/** Saved prompts are installed skills with a composer shortcut. */
export type PromptScope = InstalledSkillListRow["scope"];

export type ChatPrompt = {
  /** The icon of the skill the prompt comes from. */
  icon?: SkillIconName | undefined;
  id: string;
  scope: PromptScope;
  /** Short label shown on the chip and in the slash menu. */
  name: string;
  /**
   * The slash command handle (without the leading `/`). Used for
   * filtering when the user types `/foo` in the composer.
   */
  command?: string | undefined;
  /**
   * The body inserted into the composer when the prompt is picked.
   * Plain text — entity mentions get added by the user after.
   */
  body: string;
};

/**
 * What the empty-state chips need of a prompt. A saved prompt satisfies it;
 * so does a built-in question, which belongs to no scope and answers to no
 * slash command.
 */
export type PromptSuggestion = Pick<
  ChatPrompt,
  "body" | "command" | "id" | "name"
>;
