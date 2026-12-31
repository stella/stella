import { DEFAULT_SKILL_ICON } from "@stll/ui/skill-icon";
import type { SkillIconName } from "@stll/ui/skill-icon";

import type { SlashItem } from "@/components/chat/prompt-slash-extension";

/** The icon of the skill a menu item stands for. */
export const slashItemIcon = (item: SlashItem): SkillIconName => {
  if (item.kind === "skill") {
    return item.skill.icon;
  }
  return DEFAULT_SKILL_ICON;
};
