import { readSkillRequiredTools } from "@stll/skills";

import type { Transaction } from "@/api/db/types";
import {
  chatSkillId,
  readChatSkillCatalog,
} from "@/api/lib/agent-skills/skills";

export const promptSkillCatalog = async (
  tx: Transaction,
  options: Omit<
    Parameters<typeof readChatSkillCatalog>[1],
    "forMenu" | "diagnostics"
  >,
) => {
  const { skills } = await readChatSkillCatalog(tx, {
    ...options,
    forMenu: false,
  });
  return skills
    .filter((skill) => readSkillRequiredTools(skill.metadata).length === 0)
    .map((skill) => ({
      id: chatSkillId(skill) ?? skill.name,
      slug: skill.name,
    }));
};
