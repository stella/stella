import { SKILL_FILE_NAME } from "@stll/skills/format";

import type { SkillCopyWrite } from "./skill-text-owner";

type MovedCopy = {
  body: string;
  copyVersion: string;
  resources: readonly { content: string; path: string }[];
};

/**
 * The skill as last read with a move of files in it, for editors that open
 * before the next read. One read from another copy stays as it is: its other
 * parts may be older than the one the move was made on.
 */
export const withMovedFiles = <TSkill extends MovedCopy>(
  skill: TSkill,
  { copyVersion, expectedCopyVersion, moves, rewritten }: SkillCopyWrite,
) => {
  if (skill.copyVersion !== expectedCopyVersion) {
    return skill;
  }
  const texts = new Map(rewritten.map(({ content, path }) => [path, content]));
  return {
    ...skill,
    body: texts.get(SKILL_FILE_NAME) ?? skill.body,
    copyVersion,
    resources: skill.resources.map((file) => {
      const path = moves.get(file.path) ?? file.path;
      return { ...file, content: texts.get(path) ?? file.content, path };
    }),
  };
};
