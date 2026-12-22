import { SKILL_FILE_NAME } from "@stll/skills/format";

type SkillPageSearch = {
  file?: string | undefined;
  fullScreen?: boolean | undefined;
  proposalId?: string | undefined;
};

/**
 * The skill page's address with another of its files on screen. The
 * instructions have no path of their own, full screen stays as it is, and a
 * proposal closes: it stands in place of the text.
 */
export const skillFileSearch = (
  { fullScreen }: SkillPageSearch,
  path: string | undefined,
): SkillPageSearch => ({
  ...(fullScreen === true ? { fullScreen } : {}),
  ...(path === undefined || path === SKILL_FILE_NAME ? {} : { file: path }),
});
