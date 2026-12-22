import { SKILL_FILE_NAME } from "@stll/skills/format";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { matchesSkillBuffers } from "@/components/inspector/skill-history/skill-file-buffers";

export type StoredSkill = {
  body: string;
  resources: readonly { content: string; path: string }[];
  updatedAt: string;
};

/**
 * Bring a skill's open files up to a state the server replaced as a whole:
 * a file that is gone closes, one with other text opens it afresh, and the
 * rest only learn the version they may save against.
 */
export const syncSkillTabs = (skillId: string, skill: StoredSkill) => {
  const { closeTab, tabs, updateSkillResourceTabContent } =
    useInspectorTabsStore.getState();
  for (const tab of tabs) {
    if (tab.type !== "skill-resource" || tab.skillId !== skillId) {
      continue;
    }
    const content =
      tab.target === "body"
        ? skill.body
        : skill.resources.find(({ path }) => path === tab.resourcePath)
            ?.content;
    if (content === undefined) {
      closeTab(tab.id);
      continue;
    }
    updateSkillResourceTabContent(
      tab.id,
      content,
      skill.updatedAt,
      content === tab.content ? undefined : { skillId },
    );
  }
};

/** Whether an open editor of the skill holds text that is not saved yet. */
export const hasUnsavedSkillText = (
  skillId: string,
  { body, resources }: Pick<StoredSkill, "body" | "resources">,
): boolean => {
  const stored = new Map(resources.map(({ content, path }) => [path, content]));
  stored.set(SKILL_FILE_NAME, body);
  return !matchesSkillBuffers(skillId, stored, new Set(stored.keys()));
};

/** Whether files of the skill are open beside the page. */
export const hasOpenSkillTabs = (skillId: string): boolean =>
  useInspectorTabsStore
    .getState()
    .tabs.some(
      (tab) => tab.type === "skill-resource" && tab.skillId === skillId,
    );
