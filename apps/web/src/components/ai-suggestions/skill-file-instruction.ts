import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";

/** The entry file is the skill itself. Only supporting files need a path. */
export const useSkillFileInstruction = (path: string) => {
  const t = useTranslations();
  return path === SKILL_FILE_NAME
    ? t("knowledge.agentSkills.skillInstruction")
    : t("knowledge.agentSkills.fileInstruction", { name: path });
};
