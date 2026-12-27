import {
  catalogueSkillIcon,
  DEFAULT_SKILL_ICON,
} from "@stll/api-contract/skill-icon";
import type {
  FixedSkillIconName,
  SkillIconName,
} from "@stll/api-contract/skill-icon";
import { findCatalogueEntry } from "@stll/catalogue";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import type { agentSkills } from "@/api/db/schema";

// A starter skill without a sign of its own does not compile.
STARTER_SKILLS satisfies readonly { icon: FixedSkillIconName }[];

type SkillIconRow = Pick<
  typeof agentSkills.$inferSelect,
  "icon" | "origin" | "slug"
>;

/** The sign of a skill stella brought, or undefined for any other. */
export const fixedSkillIcon = ({
  origin,
  slug,
}: Pick<SkillIconRow, "origin" | "slug">): FixedSkillIconName | undefined => {
  if (origin === "default") {
    return STARTER_SKILLS.find((skill) => skill.slug === slug)?.icon;
  }
  const entry =
    origin === "bundled" ? findCatalogueEntry("skill", slug) : undefined;
  return entry?.kind === "skill" ? catalogueSkillIcon(entry) : undefined;
};

/** What a skill is shown with: what someone picked, else its own sign, else the common one. */
export const skillIconOf = (skill: SkillIconRow): SkillIconName =>
  skill.icon ?? fixedSkillIcon(skill) ?? DEFAULT_SKILL_ICON;
