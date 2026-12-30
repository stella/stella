import { maxIterations } from "@tanstack/ai";
/**
 * Wires stella `load-skill` / `read-skill-resource` tools into the one-shot
 * template field generators when (and only when) a field's AI instruction
 * references a skill via the canonical `[label](#stella-skill-ref=slug)`
 * markdown link the prompt inputs emit.
 *
 * The chat composer resolves these refs through a multi-step tool loop; the
 * field generators are otherwise single-shot, so without this they would treat
 * a skill ref as inert text. Detecting a ref and attaching the reusable
 * `createSkillTools` set lets the model load the referenced methodology before
 * drafting the value, while a ref-free prompt keeps the old no-tools path.
 *
 * Reusable beyond the docx generators: the extraction (properties) generators
 * can adopt the same `maybeSkillTools` seam later without changing this module.
 */
import { Result } from "better-result";

import { SKILL_REF_HREF_PREFIX } from "@stll/api-contract";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import { offerSkillsToModel } from "@/api/lib/agent-skills/invocation";
import { REQUESTED_SKILLS_PRELOAD_MAX } from "@/api/lib/agent-skills/requested-skills";
import { filterSkillsWithAvailableTools } from "@/api/lib/agent-skills/required-tools";
import { extractSkillRefSlugs } from "@/api/lib/agent-skills/skill-refs";
import { createSkillTools } from "@/api/lib/agent-skills/skill-tools";
import {
  ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS,
  type ChatSkillLoadError,
  listAvailableChatSkillMetadata,
  loadAvailableChatSkills,
  type LoadedChatSkill,
} from "@/api/lib/agent-skills/skills";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ChatToolMap,
  chatToolMapToArray,
} from "@/api/lib/chat/chat-tool-types";
import { type FailureSink, failureSink } from "@/api/lib/observability/failure";

/** Server-validated identity the skill tools resolve skills against. */
export type SkillToolsContext = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

/**
 * The skills a one-shot generator may use for `prompt`, and the slugs its
 * author linked: the caller's enabled team and private skills and the
 * built-ins, private first on a slug collision.
 */
const offeredSkills = async (prompt: string, ctx: SkillToolsContext) => {
  const referencedSlugs = new Set(extractSkillRefSlugs(prompt));
  if (referencedSlugs.size === 0) {
    return Result.ok(null);
  }
  // A field generator has no conversation matter: unbound skills only.
  const listed = await listAvailableChatSkillMetadata({
    ...ctx,
    bindingScope: NO_SKILL_BINDING_SCOPE,
  });
  if (Result.isError(listed)) {
    return Result.err(listed.error);
  }
  // A one-shot generator offers no tool besides the skill reads, so a skill
  // that requires any tool cannot finish here and is not offered. The refs in
  // the instruction are its author's explicit invocation; any other `manual`
  // skill stays out of the model's reach.
  const skills = offerSkillsToModel({
    invokedSkillNames: referencedSlugs,
    skills: filterSkillsWithAvailableTools({
      offeredToolNames: () => new Set(),
      skills: listed.value,
    }),
  });
  return Result.ok({ referencedSlugs, skills });
};

/**
 * Returns the `load-skill` + `read-skill-resource` tool set when `prompt`
 * references at least one skill in the catalog, otherwise `undefined` so the
 * caller keeps its existing no-tools behaviour. The catalog is the one chat
 * serves: the caller's enabled team and private skills and the built-ins,
 * private first on a slug collision. `ctx` is omitted at boundaries that
 * cannot wire the skill identity; in that case skill refs stay inert (no
 * tools).
 */
export const maybeSkillTools = async (
  prompt: string,
  ctx: SkillToolsContext | undefined,
): Promise<Result<ChatToolMap | undefined, SafeDbError>> => {
  if (ctx === undefined) {
    return Result.ok(undefined);
  }
  const offered = await offeredSkills(prompt, ctx);
  if (Result.isError(offered)) {
    return Result.err(offered.error);
  }
  if (offered.value === null) {
    return Result.ok(undefined);
  }
  const { referencedSlugs, skills } = offered.value;
  if (!skills.some(({ name }) => referencedSlugs.has(name))) {
    return Result.ok(undefined);
  }
  return Result.ok(
    createSkillTools({
      bindingScope: NO_SKILL_BINDING_SCOPE,
      organizationId: ctx.organizationId,
      safeDb: ctx.safeDb,
      skills,
      userId: ctx.userId,
    }),
  );
};

/**
 * One-shot guidance equivalent to chat's POST-LOAD-SKILL rule: load the
 * referenced skill, apply its methodology to the field, and return only the
 * field value — never a "loaded the skill" confirmation.
 */
export const SKILL_REF_GENERATOR_GUIDANCE =
  "If the instruction contains a markdown link of the form " +
  `[label](${SKILL_REF_HREF_PREFIX}slug), call load-skill with that slug first, ` +
  "then apply the skill's methodology to draft this field. Do not narrate " +
  "loading the skill; return only the field value.";

/**
 * The linked skills' own text, for a model that has no tool to load them: the
 * same skills, under the same rights, as `maybeSkillTools` offers, bounded as
 * a message's own linked skills are. What is left out is named, so the model
 * does not answer as if it had read it. Null where `prompt` links none.
 */
const linkedSkillsText = async (
  prompt: string,
  ctx: SkillToolsContext | undefined,
): Promise<Result<string | null, ChatSkillLoadError>> => {
  if (ctx === undefined) {
    return Result.ok(null);
  }
  const offered = await offeredSkills(prompt, ctx);
  if (Result.isError(offered)) {
    return Result.err(offered.error);
  }
  if (offered.value === null) {
    return Result.ok(null);
  }
  const { referencedSlugs, skills } = offered.value;
  const available = skills
    .map(({ name }) => name)
    .filter((name) => referencedSlugs.has(name));
  const loaded = await loadAvailableChatSkills({
    ...ctx,
    bindingScope: NO_SKILL_BINDING_SCOPE,
    skillNames: available.slice(0, REQUESTED_SKILLS_PRELOAD_MAX),
  });
  if (Result.isError(loaded)) {
    return Result.err(loaded.error);
  }
  return Result.ok(formatLinkedSkills(referencedSlugs, loaded.value));
};

export type LinkedSkillReader = (names: ReadonlySet<string>) => Promise<
  Result<
    readonly {
      name: string;
      read: () => Promise<Result<LoadedChatSkill | null, Error>>;
    }[],
    Error
  >
>;

export type TemplateSkillAccess =
  { type: "member" } | { type: "session"; reader: LinkedSkillReader };
export type TemplateSkillSource =
  (TemplateSkillAccess & SkillToolsContext) | { type: "plain-text" };

/** Only the stored instruction selects reads. Values and document text join later. */
export const applyLinkedSkills = async (
  instruction: string,
  source: TemplateSkillAccess | { type: "plain-text" },
) => {
  if (source.type !== "session") {
    return Result.ok(instruction);
  }
  const names = new Set(extractSkillRefSlugs(instruction));
  if (names.size === 0) {
    return Result.ok(instruction);
  }
  const skills = await source.reader(names);
  if (Result.isError(skills)) {
    return Result.err(skills.error);
  }
  const loaded = new Map<string, LoadedChatSkill>();
  for (const skill of skills.value.slice(0, REQUESTED_SKILLS_PRELOAD_MAX)) {
    const read = await skill.read();
    if (Result.isError(read)) {
      return Result.err(read.error);
    }
    if (read.value !== null) {
      loaded.set(skill.name, read.value);
    }
  }
  return Result.ok(`${formatLinkedSkills(names, loaded)}\n\n${instruction}`);
};

const formatLinkedSkills = (
  referencedSlugs: ReadonlySet<string>,
  loaded: ReadonlyMap<string, LoadedChatSkill>,
) => {
  const sections = [
    `LINKED SKILLS: The instruction contains a link of the form [label](${SKILL_REF_HREF_PREFIX}slug). Apply that skill's method, given below, and do not narrate it.`,
    ...[...loaded].map(([slug, { body, resources }]) => {
      const cut = body.length > ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS;
      const limits = cut
        ? ` (first ${String(ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS)} characters; the rest is cut)`
        : "";
      const files =
        resources.length === 0
          ? ""
          : `\nIts further files are not included here: ${resources.map(({ path }) => path).join(", ")}. Work from the instructions alone.`;
      return `SKILL ${slug} instructions${limits}:\n${body.slice(0, ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS)}${files}`;
    }),
  ];
  const missing = [...referencedSlugs].filter((slug) => !loaded.has(slug));
  if (missing.length > 0) {
    sections.push(
      `These linked skills are not available here: ${missing.join(", ")}. Answer without them.`,
    );
  }
  return sections.join("\n\n");
};

type PromptWithLinkedSkillsOptions = {
  /** The author's instruction, whose links name the skills. */
  instruction: string;
  system: string | undefined;
  prompt: string;
  skillContext: SkillToolsContext | undefined;
};

/**
 * What a member's computer is asked: the cloud model's own prompt, with the
 * text of the linked skills in place of the tools that load them.
 */
export const promptWithLinkedSkills = async ({
  instruction,
  prompt,
  skillContext,
  system,
}: PromptWithLinkedSkillsOptions) => {
  const skills = await linkedSkillsText(instruction, skillContext);
  return skills.map((text) => ({
    system,
    prompt: text === null ? prompt : `${text}\n\n${prompt}`,
  }));
};

const CONDITION_SKILL_MAX_STEPS = 4;

export const conditionSkillCapability = (prompt: string) =>
  extractSkillRefSlugs(prompt).length > 0
    ? { requiredCapability: "tools" as const }
    : {};

/** Fill and preview must expose the same skill reads and capability requirement. */
export const prepareConditionSkills = async (
  prompt: string,
  context: SkillToolsContext | undefined,
) => {
  const tools = await maybeSkillTools(prompt, context);
  if (Result.isError(tools)) {
    return Result.err(tools.error);
  }
  return Result.ok({
    question: tools.value === undefined ? {} : conditionSkillCapability(prompt),
    generation:
      tools.value === undefined
        ? {}
        : {
            system: SKILL_REF_GENERATOR_GUIDANCE,
            tools: chatToolMapToArray(tools.value),
            agentLoopStrategy: maxIterations(CONDITION_SKILL_MAX_STEPS),
          },
  });
};

// Loading the caller's skill catalog failed before any model call, so it is a
// database failure of this adapter rather than a generation outcome.
export const SKILL_CATALOG_LOAD_SINK: FailureSink = failureSink({
  event: "ai_field.skill_catalog_load_failed",
  expected: [],
});
