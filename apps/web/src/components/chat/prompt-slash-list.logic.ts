import type { SlashItem } from "@/components/chat/prompt-slash-extension";
import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";

// Prompts and SKILL.md skills are one user-facing concept ("skills"), so
// they share section headers grouped by scope rather than split by feed;
// chat commands (/new, /rename-chat) follow under their own header.
export const SECTION_LABEL_KEYS = {
  private: "chat.skills.scope.private",
  team: "chat.skills.scope.team",
  "built-in": "knowledge.agentSkills.builtInSection",
  commands: "chat.commandsSection",
} as const satisfies Record<string, TranslationKey>;

type SlashSectionKey = keyof typeof SECTION_LABEL_KEYS;
const SECTION_ORDER = keysOf(SECTION_LABEL_KEYS);

export type SlashItemGroup = {
  section: SlashSectionKey;
  items: SlashItem[];
};

const getSectionKey = (item: SlashItem): SlashSectionKey => {
  if (item.kind === "command") {
    return "commands";
  }
  return item.kind === "prompt" ? item.prompt.scope : item.skill.scope;
};

export const groupSlashItemsBySection = (
  items: SlashItem[],
): SlashItemGroup[] => {
  const groups = new Map<SlashSectionKey, SlashItem[]>();

  for (const item of items) {
    const key = getSectionKey(item);
    const list = groups.get(key);
    if (list) {
      list.push(item);
    } else {
      groups.set(key, [item]);
    }
  }

  const result: SlashItemGroup[] = [];
  for (const section of SECTION_ORDER) {
    const group = groups.get(section);
    if (group && group.length > 0) {
      result.push({ section, items: group });
    }
  }
  return result;
};

export const getSlashItemsInRenderOrder = (
  groups: SlashItemGroup[],
): SlashItem[] => groups.flatMap((group) => group.items);
