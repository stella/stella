import { panic, Result } from "better-result";
import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import type { SkillState } from "@stll/api-contract";
import {
  listSkillMetadata,
  loadSkill,
  readSkillRequiredTools,
  readSkillResource,
} from "@stll/skills";
import type { SkillResource } from "@stll/skills";
import {
  readDocumentedChatReads,
  readExcludedChatTools,
  readSkillDisplayName,
} from "@stll/skills/frontmatter";
import type { SkillInvocation, SkillMetadata } from "@stll/skills/frontmatter";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  agentSkillDrafts,
  type AgentSkillOrigin,
  agentSkills,
  type AgentSkillScope,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  canReadActiveSkillBody,
  skillEditAccess,
} from "@/api/lib/agent-skills/access";
import { skillBindingCondition, UNBOUND } from "@/api/lib/agent-skills/binding";
import type {
  SkillBinding,
  SkillBindingScope,
} from "@/api/lib/agent-skills/binding";
import { publishedCopyVersion } from "@/api/lib/agent-skills/copy-version";
import { skillIconOf } from "@/api/lib/agent-skills/fixed-skill-icon";
import {
  readSkillCopy,
  readSkillFolder,
  readSkillFolderFiles,
  readSkillFolderPaths,
  skillNotPublished,
} from "@/api/lib/agent-skills/skill-folder";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded, readLeading } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

/**
 * Where a chat skill comes from: an `agent_skills` row, or a skill shipped
 * with stella (`@stll/skills`), which every organization has with no row, so
 * it carries no id, owner, content hash, or revisions.
 */
export const CHAT_SKILL_SOURCE = {
  builtIn: "built-in",
  installed: "installed",
} as const;

/** The subject a skill read is audited and reported under. */
export type ChatSkillRef =
  | {
      source: typeof CHAT_SKILL_SOURCE.installed;
      id: SafeId<"agentSkill">;
      origin: AgentSkillOrigin;
    }
  | { source: typeof CHAT_SKILL_SOURCE.builtIn };

/** The `origin` a served skill reports: its row's, or built-in. */
export const chatSkillOrigin = (
  skill: ChatSkillRef,
): AgentSkillOrigin | typeof CHAT_SKILL_SOURCE.builtIn => {
  switch (skill.source) {
    case CHAT_SKILL_SOURCE.installed:
      return skill.origin;
    case CHAT_SKILL_SOURCE.builtIn:
      return CHAT_SKILL_SOURCE.builtIn;
    default: {
      skill satisfies never;
      return panic("chat skill has an unknown source");
    }
  }
};

/** A served skill's row id; `null` for a built-in, which has no row. */
export const chatSkillId = (
  skill:
    | { source: typeof CHAT_SKILL_SOURCE.installed; id: SafeId<"agentSkill"> }
    | { source: typeof CHAT_SKILL_SOURCE.builtIn },
): SafeId<"agentSkill"> | null => {
  switch (skill.source) {
    case CHAT_SKILL_SOURCE.installed:
      return skill.id;
    case CHAT_SKILL_SOURCE.builtIn:
      return null;
    default: {
      skill satisfies never;
      return panic("chat skill has an unknown source");
    }
  }
};

export type AvailableChatSkill = SkillMetadata & {
  displayName: string;
  /** Applied by `offerSkillsToModel` before any model sees the skill. */
  invocation: SkillInvocation;
} & (
    | {
        source: typeof CHAT_SKILL_SOURCE.installed;
        id: SafeId<"agentSkill">;
        /** The word that starts it from a message box, when it has one. */
        command: string | null;
        scope: AgentSkillScope;
      }
    | { source: typeof CHAT_SKILL_SOURCE.builtIn }
  );

/** Shipped skills by name, parsed once from the deployed bytes. */
let builtInSkillNames: ReadonlySet<string> | undefined;

const isBuiltInSkill = (skillName: string): boolean => {
  builtInSkillNames ??= new Set(listSkillMetadata().map(({ name }) => name));
  return builtInSkillNames.has(skillName);
};

/**
 * Whether `slug` names a built-in for this caller: an enabled installed row
 * the caller can use shadows the built-in with the same slug, everywhere a
 * skill is resolved by name. `enabledInstalledSlugs` holds those rows' slugs.
 */
export const resolvesToBuiltInSkill = (
  slug: string,
  enabledInstalledSlugs: { has: (slug: string) => boolean },
): boolean => !enabledInstalledSlugs.has(slug) && isBuiltInSkill(slug);

export const ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS = 30_000;

type ChatSkillCaller = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

type ChatSkillContext = ChatSkillCaller & {
  /**
   * Where the conversation may use a bound skill. Required on every read
   * that serves a skill to a model, so none can skip the binding.
   */
  bindingScope: SkillBindingScope;
};

/**
 * A built-in has no row, so `skillName` alone names it, unless an enabled
 * installed row with that slug shadows it, as on every other path.
 */
type ActiveChatSkillRequest = {
  skillId?: SafeId<"agentSkill"> | undefined;
  skillName: string;
  /** `draft` for a chat its editor opened; published when absent. */
  state?: SkillState | undefined;
};

/** The active skill as a turn reads it, resolved once per send. */
export type ActiveSkillRead = { id: SafeId<"agentSkill">; state: SkillState };

type ChatMemberRole = AuthorizedMemberRole;

/**
 * The active skill as resolved from its source, before any surface acts on
 * it. The two frontmatter lists are the declared strings: which names chat
 * can honour is a chat decision, made once in
 * `handlers/chat/active-skill-context.ts`, which is the type chat code reads.
 */
export type ActiveSkillContext = {
  body: string;
  /**
   * The skill's binding, checked against the turn's binding scope once the
   * turn's matters are known (`skillBindingAllows`); null on both for an
   * unbound or built-in skill.
   */
  binding: SkillBinding;
  description: string;
  displayName: string;
  /** `stella-chat-documented-reads`, as declared. */
  documentedChatReads: readonly string[];
  /** `stella-chat-excluded-tools`, as declared. */
  excludedChatTools: readonly string[];
  /** `stella-required-tools`, as declared. */
  requiredTools: readonly string[];
  resources: SkillResource[];
  toolName: string;
  version: string | null;
} & (
  | {
      source: typeof CHAT_SKILL_SOURCE.installed;
      editable: boolean;
      /** The state this turn reads, after the caller's rights are applied. */
      state: SkillState;
      /** The turn reads changes nobody but the skill's editors gets yet. */
      unpublishedChanges: boolean;
      /** Names the copy this turn read; an edit hands it back. */
      copyVersion: string;
      id: SafeId<"agentSkill">;
      origin: AgentSkillOrigin;
    }
  | {
      source: typeof CHAT_SKILL_SOURCE.builtIn;
      editable: false;
      id: null;
      origin: typeof CHAT_SKILL_SOURCE.builtIn;
    }
);

/** How a turn's reads of its active skill find it; a built-in has no row. */
export const activeSkillRead = (
  skill:
    | Pick<
        Extract<ActiveSkillContext, { source: "installed" }>,
        "id" | "source" | "state"
      >
    | Pick<Extract<ActiveSkillContext, { source: "built-in" }>, "source">
    | null
    | undefined,
): ActiveSkillRead | undefined =>
  skill?.source === CHAT_SKILL_SOURCE.installed
    ? { id: skill.id, state: skill.state }
    : undefined;

/**
 * Resolved before the turn's matters are known, so it reads any skill row
 * security lets the caller see; the turn then checks `binding` against its
 * binding scope and refuses a skill bound elsewhere.
 */
export const resolveActiveSkillContext = async ({
  activeSkill,
  memberRole,
  organizationId,
  safeDb,
  userId,
}: ChatSkillCaller & {
  activeSkill: ActiveChatSkillRequest | undefined;
  memberRole: ChatMemberRole;
}): Promise<
  Result<ActiveSkillContext | null, HandlerError<403 | 404 | 409> | SafeDbError>
> => {
  if (!activeSkill) {
    return Result.ok(null);
  }

  const { skillId, skillName, state = "published" } = activeSkill;
  if (skillId !== undefined) {
    return await resolveInstalledActiveSkill({
      activeSkill: { skillId, state },
      memberRole,
      organizationId,
      safeDb,
      userId,
    });
  }

  const installed = await findInstalledSkills({
    bindingScope: ANY_READABLE_BINDING,
    organizationId,
    safeDb,
    skillNames: [skillName],
    userId,
  });
  if (Result.isError(installed)) {
    return Result.err(installed.error);
  }
  if (!resolvesToBuiltInSkill(skillName, installed.value)) {
    const row = installed.value.get(skillName);
    if (!row) {
      return Result.err(
        new HandlerError({ status: 404, message: "Skill not found" }),
      );
    }
    return await resolveInstalledActiveSkill({
      activeSkill: { skillId: row.id, state },
      memberRole,
      organizationId,
      safeDb,
      userId,
    });
  }

  const skill = loadSkill(skillName);
  return Result.ok({
    binding: UNBOUND,
    body: skill.body,
    description: skill.description,
    displayName: readSkillDisplayName(skill),
    documentedChatReads: readDocumentedChatReads(skill.metadata),
    editable: false,
    excludedChatTools: readExcludedChatTools(skill.metadata),
    id: null,
    origin: CHAT_SKILL_SOURCE.builtIn,
    requiredTools: readSkillRequiredTools(skill.metadata),
    resources: skill.resources,
    source: CHAT_SKILL_SOURCE.builtIn,
    toolName: skill.name,
    version: skill.version,
  });
};

const resolveInstalledActiveSkill = async ({
  activeSkill,
  memberRole,
  organizationId,
  safeDb,
  userId,
}: ChatSkillCaller & {
  activeSkill: { skillId: SafeId<"agentSkill">; state: SkillState };
  memberRole: ChatMemberRole;
}): Promise<
  Result<ActiveSkillContext, HandlerError<403 | 404 | 409> | SafeDbError>
> => {
  const read = await safeDb(
    async (tx) =>
      await readSkillCopy(
        tx,
        {
          organizationId,
          skillId: activeSkill.skillId,
          state: activeSkill.state,
        },
        async ({ published, tier }) => {
          const canEdit =
            skillEditAccess({
              memberRole,
              skill: { origin: published.origin, tier },
            }) === "content";
          // A thread keeps the skill it was opened with. One whose member may
          // no longer edit the skill goes on with what everybody gets.
          const state = canEdit ? activeSkill.state : "published";
          const paths = await readSkillFolderPaths(tx, {
            skillId: published.id,
            state,
          });
          return Result.ok({ canEdit, paths, state });
        },
      ),
  );
  if (Result.isError(read)) {
    return Result.err(read.error);
  }
  if (Result.isError(read.value)) {
    return Result.err(read.value.error);
  }
  const folder = read.value.value;
  const {
    contents: { canEdit, paths, state },
    draft,
    published,
    tier,
  } = folder;
  const skill = state === activeSkill.state ? folder.skill : published;
  if (state === "published" && published.publication === "unpublished") {
    return Result.err(skillNotPublished());
  }

  if (skill.scope === "private" && skill.userId !== userId) {
    return Result.err(
      new HandlerError({ status: 404, message: "Skill not found" }),
    );
  }
  if (
    !canReadActiveSkillBody({
      memberRole,
      skill: { ...skill, tier },
      userId,
    })
  ) {
    return Result.err(new HandlerError({ status: 403, message: "Forbidden" }));
  }

  return Result.ok({
    binding: {
      boundClientId: skill.boundClientId,
      boundWorkspaceId: skill.boundWorkspaceId,
    },
    body: skill.body,
    description: skill.description,
    displayName: skill.name,
    documentedChatReads: readDocumentedChatReads(skill.metadata),
    copyVersion:
      state === activeSkill.state
        ? folder.copyVersion
        : publishedCopyVersion({
            draftWrites: draft?.copyWrites ?? 0,
            pending: true,
            skillWrites: published.copyWrites,
          }),
    // Edits go to the draft: only a chat that reads it may write to it.
    editable: canEdit && (state === "draft" || draft === null),
    state,
    unpublishedChanges: state === "draft" && draft !== null,
    excludedChatTools: readExcludedChatTools(skill.metadata),
    id: skill.id,
    origin: skill.origin,
    requiredTools: readSkillRequiredTools(skill.metadata),
    resources: paths.map((path) => ({ path })),
    source: CHAT_SKILL_SOURCE.installed,
    toolName: skill.slug,
    version: skill.version,
  });
};

// JavaScript counts a supplementary character twice against the prompt
// limit. PostgreSQL counts it once. Only inspect text near the limit.
const supplementary = "[\u{10000}-\u{10ffff}]";
const instructionsTooLong = sql<boolean>`case
  when octet_length(${agentSkills.body}) <= ${ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS} then false
  when char_length(${agentSkills.body}) > ${ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS} then true
  else char_length(${agentSkills.body}) + regexp_count(${agentSkills.body} collate "C", ${supplementary}) > ${ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS}
end`;

type ChatSkillCatalogOptions = Omit<ChatSkillContext, "safeDb"> & {
  forMenu: boolean;
  catalog: "caller" | "team";
  builtIn?: ReturnType<typeof listSkillMetadata>;
  /** Extra installed rows to diagnose, never candidates for slug precedence. */
  diagnostics?: { curated: SQL; custom: SQL };
};

const readChatSkillRows = async (
  tx: Transaction,
  {
    forMenu,
    bindingScope,
    organizationId,
    userId,
    catalog,
    diagnostics,
  }: ChatSkillCatalogOptions,
) => {
  const visible = and(
    eq(agentSkills.organizationId, organizationId),
    catalog === "team"
      ? eq(agentSkills.scope, "team")
      : or(eq(agentSkills.scope, "team"), eq(agentSkills.userId, userId)),
  );
  const eligible = and(
    visible,
    eq(agentSkills.enabled, true),
    skillBindingCondition(bindingScope),
  );
  // Property extraction looks up team slugs directly. Chat and templates take
  // a leading window before precedence, even for members over today's caps.
  // C orders ASCII slugs like compareSkillMenuPosition. UUID order matches
  // their canonical text representation.
  const order = [
    sql`${agentSkills.scope} collate "C"`,
    sql`${agentSkills.slug} collate "C"`,
    agentSkills.id,
  ] as const;
  const limit = LIMITS.agentSkillsChatMetadataMax;
  const fields = {
    id: agentSkills.id,
    icon: agentSkills.icon,
    origin: agentSkills.origin,
    long: forMenu ? instructionsTooLong : sql<boolean>`false`,
    scope: agentSkills.scope,
    name: agentSkills.name,
    slug: agentSkills.slug,
    command: agentSkills.command,
    description: agentSkills.description,
    invocation: agentSkills.invocation,
    version: agentSkills.version,
    license: agentSkills.license,
    compatibility: agentSkills.compatibility,
    metadata: agentSkills.metadata,
  };
  if (diagnostics === undefined) {
    const query = tx.select(fields).from(agentSkills).where(eligible);
    return catalog === "team"
      ? await query
      : await readLeading(query.orderBy(...order), limit);
  }

  // Keep the independently bounded ID sets in SQL. Only one copy of each
  // row crosses the wire even when it belongs to several sets.
  const inCatalog =
    catalog === "team"
      ? eligible
      : inArray(
          agentSkills.id,
          tx
            .select({ id: agentSkills.id })
            .from(agentSkills)
            .where(eligible)
            .orderBy(...order)
            .limit(limit),
        );
  const idsFor = (condition: SQL | undefined) =>
    tx
      .select({ id: agentSkills.id })
      .from(agentSkills)
      .where(and(visible, condition));
  return await tx
    .select({ ...fields, inCatalog: sql<boolean>`${inCatalog}` })
    .from(agentSkills)
    .where(
      inArray(
        agentSkills.id,
        unionAll(
          idsFor(inCatalog),
          idsFor(diagnostics.custom),
          idsFor(diagnostics.curated),
        ),
      ),
    );
};

export const readChatSkillCatalog = async (
  tx: Transaction,
  options: ChatSkillCatalogOptions,
) => {
  const rows = await readChatSkillRows(tx, options);
  return {
    rows,
    skills: resolveSkillPrecedence(
      rows.filter((row) => !("inCatalog" in row) || row.inCatalog === true),
      options.builtIn,
    ),
  };
};

export const listAvailableChatSkillMetadata = async ({
  safeDb,
  ...context
}: ChatSkillContext): Promise<Result<AvailableChatSkill[], SafeDbError>> =>
  (
    await safeDb(
      async (tx) =>
        await readChatSkillRows(tx, {
          ...context,
          forMenu: false,
          catalog: "caller",
        }),
    )
  ).map(resolveSkillPrecedence);

// A person can explicitly choose a manual skill. Give the picker just its
// display and selection data, never a catalog for the model.
const chatSkillChoice = (
  skill: AvailableChatSkill,
  details: ReadonlyMap<
    string,
    { long: boolean; icon: ReturnType<typeof skillIconOf> }
  >,
) => {
  const display = {
    name: skill.name,
    displayName: skill.displayName,
    description: skill.description,
    requiresTools: readSkillRequiredTools(skill.metadata).length > 0,
  };
  return skill.source === CHAT_SKILL_SOURCE.installed
    ? ({
        ...display,
        long: details.get(skill.id)?.long ?? true,
        icon: details.get(skill.id)?.icon,
        source: skill.source,
        id: skill.id,
        command: skill.command,
        scope: skill.scope,
      } as const)
    : ({ ...display, source: skill.source } as const);
};

export type ChatSkillChoice = ReturnType<typeof chatSkillChoice>;

export const listChatSkillChoices = async ({
  forActiveSkill,
  ...context
}: ChatSkillContext & { forActiveSkill: boolean }): Promise<
  Result<ChatSkillChoice[], SafeDbError>
> => {
  const available = await context.safeDb(
    async (tx) =>
      await readChatSkillRows(tx, {
        ...context,
        forMenu: true,
        catalog: "caller",
      }),
  );
  if (Result.isError(available)) {
    return Result.err(available.error);
  }
  const details = new Map(
    available.value.map(
      (row) => [row.id, { long: row.long, icon: skillIconOf(row) }] as const,
    ),
  );
  const skills = resolveSkillPrecedence(available.value).map((skill) =>
    chatSkillChoice(skill, details),
  );
  if (!forActiveSkill) {
    return Result.ok(skills);
  }
  const { organizationId, safeDb, userId } = context;
  // An active built-in is selected by name. Like resolveActiveSkillContext,
  // check shadowing before applying the matter binding. An installed row
  // outside this matter must neither be selected nor stand in for a built-in.
  const installed = await findInstalledSkills({
    bindingScope: ANY_READABLE_BINDING,
    organizationId,
    safeDb,
    skillNames: skills.flatMap((skill) =>
      skill.source === CHAT_SKILL_SOURCE.builtIn ? [skill.name] : [],
    ),
    userId,
  });
  if (Result.isError(installed)) {
    return Result.err(installed.error);
  }
  return Result.ok(
    skills.filter(
      (skill) =>
        skill.source === CHAT_SKILL_SOURCE.installed ||
        resolvesToBuiltInSkill(skill.name, installed.value),
    ),
  );
};

/** A skill the caller can load right now, with the source it came from. */
export type LoadedChatSkill = {
  body: string;
  compatibility: string | null;
  contentHash: string | null;
  description: string;
  license: string | null;
  metadata: Record<string, string>;
  /** The skill slug: the name the catalog and the skill tools use. */
  name: string;
  resources: { path: string }[];
  /** Names this copy for a save; a built-in skill has none. */
  copyVersion: string | null;
  version: string | null;
} & ChatSkillRef;

/** The database failed, or the skill kept changing while it was read. */
export type ChatSkillLoadError = HandlerError<404 | 409> | SafeDbError;

/**
 * Resolves `skillName` against the caller's skills when the tool runs, not
 * when the catalog was built. `null` means the skill is no longer available
 * (deleted, disabled, or renamed since), which callers report as not found.
 */
export const loadAvailableChatSkill = async ({
  skillName,
  ...context
}: ChatSkillContext & {
  activeSkill?: ActiveSkillRead | undefined;
  skillName: string;
}): Promise<Result<LoadedChatSkill | null, ChatSkillLoadError>> =>
  (await loadAvailableChatSkills({ ...context, skillNames: [skillName] })).map(
    (loaded) => loaded.get(skillName) ?? null,
  );

/**
 * `loadAvailableChatSkill` for several names. A name missing
 * from the result is not available to the caller. An enabled row shadows the
 * built-in with the same slug, as in the catalog.
 */
export const loadAvailableChatSkills = async ({
  activeSkill,
  bindingScope,
  organizationId,
  safeDb,
  skillNames,
  userId,
}: ChatSkillContext & {
  activeSkill?: ActiveSkillRead | undefined;
  skillNames: readonly string[];
}): Promise<Result<Map<string, LoadedChatSkill>, ChatSkillLoadError>> => {
  const rowsResult = await findInstalledSkills({
    activeSkill,
    bindingScope,
    organizationId,
    safeDb,
    skillNames,
    userId,
  });
  if (Result.isError(rowsResult)) {
    return Result.err(rowsResult.error);
  }
  const rows = [...rowsResult.value.values()];
  const builtIns = skillNames
    .filter((name) => resolvesToBuiltInSkill(name, rowsResult.value))
    .map((name): [string, LoadedChatSkill] => [name, loadBuiltInSkill(name)]);
  if (rows.length === 0) {
    return Result.ok(new Map(builtIns));
  }

  // Text, files and version of each skill come from one copy of it.
  const read = await safeDb(
    async (
      tx,
    ): Promise<
      Result<[string, LoadedChatSkill][], HandlerError<404 | 409>>
    > => {
      const loaded: [string, LoadedChatSkill][] = [];
      for (const { id, slug } of rows) {
        const state = activeSkill?.id === id ? activeSkill.state : "published";
        // db-await-in-loop: one skill, or the at most REQUESTED_SKILLS_PRELOAD_MAX (3) a message names; each is read twice to prove one copy
        const copy = await readSkillCopy(
          tx,
          { organizationId, skillId: id, state },
          async () =>
            Result.ok(await readSkillFolderPaths(tx, { skillId: id, state })),
        );
        if (Result.isOk(copy)) {
          const { contents: paths, copyVersion, skill } = copy.value;
          // The slug stays the published one: it names the tool in this chat.
          loaded.push([
            slug,
            {
              body: skill.body,
              contentHash: skill.contentHash,
              compatibility: skill.compatibility,
              description: skill.description,
              id,
              license: skill.license,
              metadata: skill.metadata,
              name: slug,
              origin: skill.origin,
              resources: paths.map((path) => ({ path })),
              source: CHAT_SKILL_SOURCE.installed,
              copyVersion,
              version: skill.version,
            },
          ]);
        } else if (copy.error.status !== 404) {
          return Result.err(copy.error);
        }
      }
      return Result.ok(loaded);
    },
  );
  if (Result.isError(read)) {
    return Result.err(read.error);
  }
  return read.value.map((loaded) => new Map([...loaded, ...builtIns]));
};

const loadBuiltInSkill = (skillName: string): LoadedChatSkill => {
  const skill = loadSkill(skillName);
  return {
    body: skill.body,
    compatibility: skill.compatibility ?? null,
    contentHash: null,
    description: skill.description,
    license: skill.license ?? null,
    metadata: skill.metadata ?? {},
    name: skill.name,
    resources: skill.resources,
    source: CHAT_SKILL_SOURCE.builtIn,
    copyVersion: null,
    version: skill.version,
  };
};

export const SKILL_RESOURCE_READ_STATUS = {
  found: "found",
  resourceNotFound: "resource-not-found",
  skillNotFound: "skill-not-found",
} as const;

export type AvailableChatSkillResourceRead =
  | {
      status: typeof SKILL_RESOURCE_READ_STATUS.found;
      content: string;
      contentHash: string | null;
      skill: ChatSkillRef;
    }
  | {
      status: typeof SKILL_RESOURCE_READ_STATUS.resourceNotFound;
      skill: ChatSkillRef;
    }
  | { status: typeof SKILL_RESOURCE_READ_STATUS.skillNotFound };

export const readAvailableChatSkillResource = async ({
  activeSkill,
  bindingScope,
  organizationId,
  path,
  safeDb,
  skillName,
  userId,
}: ChatSkillContext & {
  activeSkill?: ActiveSkillRead | undefined;
  path: string;
  skillName: string;
}): Promise<Result<AvailableChatSkillResourceRead, SafeDbError>> => {
  const rowResult = await findInstalledSkills({
    activeSkill,
    bindingScope,
    organizationId,
    safeDb,
    skillNames: [skillName],
    userId,
  });
  if (Result.isError(rowResult)) {
    return Result.err(rowResult.error);
  }

  const row = rowResult.value.get(skillName);
  if (!row) {
    return Result.ok(readBuiltInSkillResource({ path, skillName }));
  }
  const skill: ChatSkillRef = {
    source: CHAT_SKILL_SOURCE.installed,
    id: row.id,
    origin: row.origin,
  };

  const resources = await safeDb(
    async (tx) =>
      await readSkillFolderFiles(tx, {
        selection: { path },
        skillId: row.id,
        state: activeSkill?.id === row.id ? activeSkill.state : "published",
      }),
  );
  if (Result.isError(resources)) {
    return Result.err(resources.error);
  }

  const resource = resources.value.unwrapOr([]).at(0);
  if (!resource) {
    return Result.ok({
      status: SKILL_RESOURCE_READ_STATUS.resourceNotFound,
      skill,
    });
  }

  return Result.ok({
    status: SKILL_RESOURCE_READ_STATUS.found,
    content: resource.content,
    contentHash: row.contentHash,
    skill,
  });
};

const readBuiltInSkillResource = ({
  path,
  skillName,
}: {
  path: string;
  skillName: string;
}): AvailableChatSkillResourceRead => {
  if (!isBuiltInSkill(skillName)) {
    return { status: SKILL_RESOURCE_READ_STATUS.skillNotFound };
  }
  const skill: ChatSkillRef = { source: CHAT_SKILL_SOURCE.builtIn };
  const resource = readSkillResource({
    resourcePath: path,
    skillId: skillName,
  });
  if (resource === null) {
    return { status: SKILL_RESOURCE_READ_STATUS.resourceNotFound, skill };
  }
  return {
    status: SKILL_RESOURCE_READ_STATUS.found,
    content: resource.content,
    contentHash: null,
    skill,
  };
};

/**
 * Active-skill resolution only: any row the caller may read, whatever its
 * binding, because the turn checks the binding once its matters are known.
 */
const ANY_READABLE_BINDING = Symbol("any readable binding");

/**
 * The row each name resolves to for the caller, keyed by slug. A row outside
 * `bindingScope` is not a candidate, so a bound skill can neither be served
 * nor shadow an unbound one with the same slug outside its binding.
 */
const findInstalledSkills = async ({
  activeSkill,
  bindingScope,
  organizationId,
  safeDb,
  skillNames,
  userId,
}: ChatSkillCaller & {
  activeSkill?: ActiveSkillRead | undefined;
  bindingScope: SkillBindingScope | typeof ANY_READABLE_BINDING;
  skillNames: readonly string[];
}) => {
  if (skillNames.length === 0) {
    return Result.ok(new Map<string, InstalledSkillRow>());
  }
  // A switched-off skill serves only the chat opened from it, and one nobody
  // has published yet only the chat that reads its draft.
  const enabledOrActive =
    activeSkill === undefined
      ? eq(agentSkills.enabled, true)
      : or(
          eq(agentSkills.enabled, true),
          and(
            eq(agentSkills.id, activeSkill.id),
            activeSkill.state === "draft"
              ? undefined
              : eq(agentSkills.publication, "published"),
          ),
        );

  const rows = await safeDb((tx) =>
    tx
      .select({
        contentHash: agentSkills.contentHash,
        id: agentSkills.id,
        origin: agentSkills.origin,
        scope: agentSkills.scope,
        slug: agentSkills.slug,
      })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, organizationId),
          enabledOrActive,
          inArray(agentSkills.slug, [...skillNames]),
          or(eq(agentSkills.scope, "team"), eq(agentSkills.userId, userId)),
          bindingScope === ANY_READABLE_BINDING
            ? undefined
            : skillBindingCondition(bindingScope),
        ),
      )
      .limit(LIMITS.agentSkillsPerUser),
  );
  if (Result.isError(rows)) {
    return Result.err(rows.error);
  }

  const bySlug = new Map<string, InstalledSkillRow>();
  for (const row of rows.value.toSorted(
    (a, b) =>
      activeSkillPriority(a.id, activeSkill?.id) -
        activeSkillPriority(b.id, activeSkill?.id) ||
      scopePriority(a.scope) - scopePriority(b.scope) ||
      // oxlint-disable-next-line require-cached-collator/require-cached-collator -- id tiebreak for deterministic ordering, not display text
      a.id.localeCompare(b.id),
  )) {
    if (!bySlug.has(row.slug)) {
      bySlug.set(row.slug, row);
    }
  }
  if (activeSkill?.state !== "draft") {
    return Result.ok(bySlug);
  }
  const drafted = [...bySlug.values()].find(({ id }) => id === activeSkill.id);
  if (drafted === undefined) {
    return Result.ok(bySlug);
  }
  const folder = await safeDb(
    async (tx) =>
      await readSkillFolder(tx, {
        organizationId,
        skillId: activeSkill.id,
        state: "draft",
      }),
  );
  if (Result.isError(folder)) {
    return Result.err(folder.error);
  }
  if (Result.isOk(folder.value)) {
    const { contentHash } = folder.value.value.skill;
    bySlug.set(drafted.slug, { ...drafted, contentHash });
  }
  return Result.ok(bySlug);
};

type InstalledSkillRow = {
  contentHash: string;
  id: SafeId<"agentSkill">;
  origin: AgentSkillOrigin;
  scope: "team" | "private";
  slug: string;
};

/**
 * Resolves installed skills already loaded into chat history by immutable row
 * id, never by their reusable slug. Current row visibility remains authoritative:
 * an inaccessible or deleted identity is absent and therefore withheld.
 */
export type ReadableChatSkillBinding = SkillBinding & {
  /** The published folder's hash and, while there is one, the draft's. */
  contentHashes: readonly string[];
};

export const loadReadableChatSkillBindings = async ({
  organizationId,
  safeDb,
  skillIds,
  userId,
}: ChatSkillCaller & {
  skillIds: readonly SafeId<"agentSkill">[];
}): Promise<Result<Map<string, ReadableChatSkillBinding>, SafeDbError>> => {
  const uniqueSkillIds = [...new Set(skillIds)];
  if (uniqueSkillIds.length === 0) {
    return Result.ok(new Map());
  }
  const rows = await safeDb(async (tx) => {
    const read = await readBounded(
      tx
        .select({
          boundClientId: agentSkills.boundClientId,
          boundWorkspaceId: agentSkills.boundWorkspaceId,
          contentHash: agentSkills.contentHash,
          draftContentHash: agentSkillDrafts.contentHash,
          id: agentSkills.id,
        })
        .from(agentSkills)
        .leftJoin(
          agentSkillDrafts,
          eq(agentSkillDrafts.skillId, agentSkills.id),
        )
        .where(
          and(
            eq(agentSkills.organizationId, organizationId),
            inArray(agentSkills.id, uniqueSkillIds),
            or(eq(agentSkills.scope, "team"), eq(agentSkills.userId, userId)),
          ),
        ),
      uniqueSkillIds.length,
    );
    if (read.type === "overflow") {
      return panic("Readable chat skill bindings exceeded their bounded read", {
        cap: read.cap,
      });
    }
    return read.rows;
  });
  if (Result.isError(rows)) {
    return Result.err(rows.error);
  }
  return Result.ok(
    new Map(
      rows.value.map(
        ({
          boundClientId,
          boundWorkspaceId,
          contentHash,
          draftContentHash,
          id,
        }) => [
          id,
          {
            boundClientId,
            boundWorkspaceId,
            contentHashes: [
              contentHash,
              ...(draftContentHash === null ? [] : [draftContentHash]),
            ],
          },
        ],
      ),
    ),
  );
};

type InstalledSkillMetadataRow = {
  command: string | null;
  compatibility: string | null;
  description: string;
  id: SafeId<"agentSkill">;
  invocation: SkillInvocation;
  license: string | null;
  metadata: Record<string, string>;
  name: string;
  scope: "team" | "private";
  slug: string;
  version: string | null;
};

/**
 * One entry per slug: a private row shadows a team row, and an enabled row
 * shadows the built-in with the same slug. The row cap bounds installed rows
 * only, so an organization at the cap still has every shipped skill.
 */
const resolveSkillPrecedence = (
  installedRows: readonly InstalledSkillMetadataRow[],
  builtIn = listSkillMetadata(),
): AvailableChatSkill[] => {
  const skills: AvailableChatSkill[] = [];
  const seen = new Set<string>();

  for (const row of installedRows.toSorted(
    (a, b) => scopePriority(a.scope) - scopePriority(b.scope),
  )) {
    if (seen.has(row.slug)) {
      continue;
    }
    seen.add(row.slug);
    skills.push({
      command: row.command,
      compatibility: row.compatibility,
      description: row.description,
      displayName: row.name,
      id: row.id,
      invocation: row.invocation,
      license: row.license,
      metadata: row.metadata,
      name: row.slug,
      scope: row.scope,
      source: CHAT_SKILL_SOURCE.installed,
      version: row.version,
    });
  }

  for (const skill of builtIn) {
    if (seen.has(skill.name)) {
      continue;
    }
    seen.add(skill.name);
    skills.push({
      ...skill,
      displayName: readSkillDisplayName(skill),
      source: CHAT_SKILL_SOURCE.builtIn,
    });
  }

  // oxlint-disable-next-line require-cached-collator/require-cached-collator -- `name` here is the skill slug (machine identifier); `displayName` carries the user-facing text
  return skills.toSorted((a, b) => a.name.localeCompare(b.name));
};

const scopePriority = (scope: "team" | "private") =>
  scope === "private" ? 0 : 1;

const activeSkillPriority = (
  skillId: SafeId<"agentSkill">,
  activeSkillId: SafeId<"agentSkill"> | undefined,
) => (skillId === activeSkillId ? 0 : 1);
