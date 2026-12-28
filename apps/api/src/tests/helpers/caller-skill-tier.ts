import type { SkillTier } from "@/api/db/schema";
import type { CallerSkillTier } from "@/api/lib/agent-skills/skill-tier";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** A tier as the database would answer it, for a rule tested without one. */
export const callerTierOf = (tier: SkillTier) =>
  asTestRaw<CallerSkillTier>(tier);
