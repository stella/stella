import { SKILL_FILE_NAME } from "@stll/skills/format";

type SkillPageSearch = {
  draft?: boolean | undefined;
  file?: string | undefined;
  fullScreen?: boolean | undefined;
  proposalId?: string | undefined;
};

/**
 * The skill page's address with another of its files on screen. The
 * instructions have no path of their own, the copy of the skill and full screen
 * stay as they are, and a proposal closes: it stands in place of the text.
 */
export const skillFileSearch = (
  { draft, fullScreen }: SkillPageSearch,
  path: string | undefined,
): SkillPageSearch => ({
  ...(draft === true ? { draft } : {}),
  ...(fullScreen === true ? { fullScreen } : {}),
  ...(path === undefined || path === SKILL_FILE_NAME ? {} : { file: path }),
});
