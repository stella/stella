import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

type StoredSkill = {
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
