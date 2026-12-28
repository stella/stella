import { Result } from "better-result";

import type { SkillMetadata } from "@stll/skills/frontmatter";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { SkillBindingScope } from "@/api/lib/agent-skills/binding";
import type { ModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import {
  recordSkillReadAudit,
  SKILL_READ_OUTCOME,
  SKILL_READ_SURFACE,
} from "@/api/lib/agent-skills/skill-read-audit";
import { extractSkillRefSlugs } from "@/api/lib/agent-skills/skill-refs";
import { loadAvailableChatSkills } from "@/api/lib/agent-skills/skills";
import type {
  ActiveSkillRead,
  ChatSkillLoadError,
  LoadedChatSkill,
} from "@/api/lib/agent-skills/skills";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * Skills one message can have preloaded. Each preloaded body rides in the
 * system prompt, so the bound keeps a message that references many skills
 * from crowding out the conversation; the rest stay loadable by `load-skill`.
 */
export const REQUESTED_SKILLS_PRELOAD_MAX = 3;

export type RequestedSkills = {
  /** Referenced, available, and loaded for this turn. */
  loaded: LoadedChatSkill[];
  /** Referenced and available, but past the preload bound. */
  notPreloaded: string[];
  /** Referenced but not available to the caller. */
  unavailable: string[];
};

export type ResolveRequestedSkillsOptions = {
  activeSkill?: ActiveSkillRead | undefined;
  /** Where the conversation may use a bound skill. */
  bindingScope: SkillBindingScope;
  /** The skills the caller may use in this turn (the chat catalog). */
  catalog: ModelOfferedSkills<SkillMetadata>;
  messageText: string;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

/**
 * Resolves the skills a user message references explicitly
 * (`[label](#stella-skill-ref=slug)`) through the same load path as
 * `load-skill`, audit included, so an explicit pick does not depend on the
 * model choosing to load it.
 */
export const resolveRequestedSkills = async ({
  activeSkill,
  bindingScope,
  catalog,
  messageText,
  organizationId,
  recordAuditEvent,
  safeDb,
  userId,
}: ResolveRequestedSkillsOptions): Promise<
  Result<RequestedSkills, ChatSkillLoadError>
> => {
  const available = new Set(catalog.map((skill) => skill.name));
  const referenced = extractSkillRefSlugs(messageText);
  const availableSlugs = referenced.filter((slug) => available.has(slug));
  const toLoad = availableSlugs.slice(0, REQUESTED_SKILLS_PRELOAD_MAX);
  const unavailable = referenced.filter((slug) => !available.has(slug));

  const loadResult = await loadAvailableChatSkills({
    activeSkill,
    bindingScope,
    organizationId,
    safeDb,
    skillNames: toLoad,
    userId,
  });
  if (Result.isError(loadResult)) {
    return Result.err(loadResult.error);
  }

  const loaded: LoadedChatSkill[] = [];
  for (const skillName of toLoad) {
    const skill = loadResult.value.get(skillName);
    if (skill === undefined) {
      // Disabled or deleted after the catalog was read.
      unavailable.push(skillName);
      continue;
    }
    loaded.push(skill);
  }

  if (loaded.length > 0) {
    await recordSkillReadAudit({
      reads: loaded.map((skill) => ({
        outcome: SKILL_READ_OUTCOME.success,
        path: null,
        skill,
        slug: skill.name,
        surface: SKILL_READ_SURFACE.chat,
      })),
      recordAuditEvent,
      safeDb,
      // The caller records the message's uses once its run is dispatched.
      use: { type: "not-counted" },
    });
  }

  return Result.ok({
    loaded,
    notPreloaded: availableSlugs.slice(REQUESTED_SKILLS_PRELOAD_MAX),
    unavailable,
  });
};
