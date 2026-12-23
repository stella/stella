import type { agentSkills } from "@/api/db/schema";

/**
 * How a new skill enters use. A skill an author makes here starts unpublished,
 * however they make it; one that arrives finished starts published.
 */

export type SkillUse = Pick<
  typeof agentSkills.$inferSelect,
  "enabled" | "publication"
>;

/** A skill an author makes here: its editors' alone until published. */
export const NEW_SKILL_USE = {
  enabled: false,
  publication: "unpublished",
} as const satisfies SkillUse;

/** A finished skill: an import, a catalogue install, a default skill. */
export const INSTALLED_SKILL_USE = {
  enabled: true,
  publication: "published",
} as const satisfies SkillUse;

/** What the first publication of a skill makes of it. */
export const FIRST_PUBLICATION_USE = {
  enabled: true,
  publication: "published",
} as const satisfies SkillUse;
