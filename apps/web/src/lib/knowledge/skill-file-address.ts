import { SKILL_FILE_NAME } from "@stll/skills/format";

import type { SkillEditorTab } from "./skill-view.logic";

type SkillPageSearch = {
  view?: SkillEditorTab | undefined;
  draft?: boolean | undefined;
  file?: string | undefined;
  fullScreen?: boolean | undefined;
  proposalId?: string | undefined;
};

export const skillPageView = ({
  view,
  file,
  proposalId,
  fullScreen,
}: SkillPageSearch): SkillEditorTab => {
  if (fullScreen) {
    return "text";
  }
  return (
    view ??
    (file !== undefined || proposalId !== undefined ? "text" : "overview")
  );
};

/**
 * The skill page's address with another of its files on screen. The
 * instructions have no path of their own, the copy of the skill and full screen
 * stay as they are, and a proposal closes: it stands in place of the text.
 */
export const skillFileSearch = (
  { draft, fullScreen }: Pick<SkillPageSearch, "draft" | "fullScreen">,
  path: string | undefined,
): SkillPageSearch => ({
  ...(draft === true ? { draft } : {}),
  ...(fullScreen === true ? { fullScreen } : {}),
  ...(path === undefined || path === SKILL_FILE_NAME
    ? { view: "text" }
    : { file: path }),
});
