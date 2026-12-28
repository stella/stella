import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

type StoredSkill = {
  body: string;
  copyVersion: string;
  resources: readonly { content: string; path: string }[];
};

/**
 * Bring a skill's open files up to a state the server replaced as a whole:
 * a file that is gone closes, one with other text opens it afresh, and the
 * rest only learn which copy they are part of now.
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
      skill.copyVersion,
      content === tab.content ? undefined : { skillId },
    );
  }
};

/** Whether files of the skill are open beside the page. */
export const hasOpenSkillTabs = (skillId: string): boolean =>
  useInspectorTabsStore
    .getState()
    .tabs.some(
      (tab) => tab.type === "skill-resource" && tab.skillId === skillId,
    );
