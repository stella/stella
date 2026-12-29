import { panic, Result } from "better-result";

import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import {
  narrowModelOfferedSkills,
  offerSkillsToModel,
  SKILL_INVOCATION,
} from "@/api/lib/agent-skills/invocation";
import type { ModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import {
  anySkillRequiresTools,
  resolveSkillToolAvailability,
  SKILL_TOOL_AVAILABILITY_STATUS,
} from "@/api/lib/agent-skills/required-tools";
import type { SkillToolAvailability } from "@/api/lib/agent-skills/required-tools";
import {
  CHAT_SKILL_SOURCE,
  listAvailableChatSkillMetadata,
  loadAvailableChatSkill,
  readAvailableChatSkillResource,
  SKILL_RESOURCE_READ_STATUS,
} from "@/api/lib/agent-skills/skills";
import type {
  AvailableChatSkill,
  ChatSkillLoadError,
  ChatSkillRef,
  LoadedChatSkill,
} from "@/api/lib/agent-skills/skills";
import { captureError } from "@/api/lib/analytics/capture";
import {
  collisionSafeToolName,
  namespaceSkillToolName,
} from "@/api/lib/mcp-upstream/namespace";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestResources } from "@/api/mcp/context";
import { McpGatewayLoadError } from "@/api/mcp/errors";
import { isMcpDescriptorFeatureEnabled } from "@/api/mcp/feature-access";
import {
  modeAllowsSkillTools,
  servesBuiltInSkillTools,
  SKILL_TOOL_SCOPE,
} from "@/api/mcp/gateway/mode-policy";
import {
  loadOfferedStaticMcpToolDefinitions,
  usableStaticMcpToolNames,
} from "@/api/mcp/gateway/static-tool-visibility";

const AVAILABLE: SkillToolAvailability = {
  status: SKILL_TOOL_AVAILABILITY_STATUS.available,
};

/**
 * A skill as `tools/list` serves it: catalog metadata only. Instruction
 * bodies and resources are read for the one skill a call names.
 */
export type ResolvedSkillTool = AvailableChatSkill & {
  /** Whether this session offers every tool the skill requires. */
  availability: SkillToolAvailability;
  exposedName: string;
};

/**
 * The skill catalog starts from the one chat serves so installed rows keep
 * chat's private-over-team precedence and continue to shadow a built-in with
 * the same slug. Built-ins are tools only for an agent run
 * (`servesBuiltInSkillTools`); other clients read their guidance as
 * resources. Exposed names are assigned over the whole catalog, so hiding an
 * unavailable skill never renames another one.
 */
const loadSkillTools = async ({
  context,
  mode,
  scopes,
}: {
  context: McpRequestResources;
  mode: McpMode;
  scopes: readonly string[] | undefined;
}): Promise<ResolvedSkillTool[]> => {
  // A load fault propagates instead of `[]`, so a transient DB outage is not
  // mistaken for "no skills": dispatch maps it to a retryable error and
  // `tools/list` fails loudly rather than silently dropping skill tools.
  const skills = throwOnLoadFault(
    await listAvailableChatSkillMetadata({
      // An MCP session has no conversation matter: unbound skills only.
      bindingScope: NO_SKILL_BINDING_SCOPE,
      organizationId: context.organizationId,
      safeDb: context.safeDb,
      userId: context.userId,
    }),
  );
  const exposed = exposeSkillTools(skills, {
    includeBuiltIns: servesBuiltInSkillTools(context),
  });
  if (!anySkillRequiresTools(skills)) {
    return exposed.map((skill) => ({ ...skill, availability: AVAILABLE }));
  }

  const offeredToolNames = usableStaticMcpToolNames(
    await loadOfferedStaticMcpToolDefinitions({
      context,
      mode,
      scopes,
      audience: "model",
    }),
    scopes,
  );
  return exposed.map((skill) => ({
    ...skill,
    availability: resolveSkillToolAvailability({
      metadata: skill.metadata,
      offeredToolNames,
    }),
  }));
};

/**
 * The skills this session offers as tools: a skill whose required tools the
 * session does not list is left out, so a client cannot start a skill it
 * cannot finish. A tool call is the model's own pick, so a `manual` skill is
 * never a tool; it is served as a prompt (`loadSkillPrompts`), which the
 * user starts. `scopes` are the session's granted scopes (`undefined` grants
 * all, as for `tools/list` without a scope filter).
 */
export const loadVisibleSkillTools = async ({
  invokedSkillNames = new Set<string>(),
  context,
  mode,
  scopes,
}: {
  invokedSkillNames?: ReadonlySet<string>;
  context: McpRequestResources;
  mode: McpMode;
  scopes?: readonly string[] | undefined;
}): Promise<ModelOfferedSkills<ResolvedSkillTool>> =>
  narrowModelOfferedSkills(
    offerSkillsToModel({
      invokedSkillNames,
      skills: await loadSkillTools({ context, mode, scopes }),
    }),
    isSkillToolAvailable,
  );

/**
 * The `manual` skills this session serves as prompts: the user picks one in
 * the client, which is the explicit invocation such a skill needs. Same
 * availability rule as the tools.
 */
export const loadSkillPrompts = async ({
  context,
  mode,
  scopes,
}: {
  context: McpRequestResources;
  mode: McpMode;
  scopes?: readonly string[] | undefined;
}): Promise<ResolvedSkillTool[]> =>
  (await loadSkillTools({ context, mode, scopes })).filter(
    (skill) =>
      skill.invocation === SKILL_INVOCATION.manual &&
      isSkillToolAvailable(skill),
  );

const isSkillToolAvailable = ({
  availability,
}: Pick<ResolvedSkillTool, "availability">): boolean =>
  availability.status === SKILL_TOOL_AVAILABILITY_STATUS.available;

/**
 * Resolves a called skill by its exposed name, unavailable and `manual` ones
 * included, so a call naming a hidden skill is refused with the reason rather
 * than as an unknown tool. Dispatch refuses a `manual` one
 * (`modelMayStartUninvoked`) before reading anything.
 */
export const resolveSkillTool = async ({
  context,
  mode,
  toolName,
}: {
  context: McpRequestResources;
  mode: McpMode;
  toolName: string;
}): Promise<ResolvedSkillTool | null> => {
  if (!context.grantedScopes.includes(SKILL_TOOL_SCOPE)) {
    return null;
  }
  return (
    (
      await loadSkillTools({ context, mode, scopes: context.grantedScopes })
    ).find((skill) => skill.exposedName === toolName) ?? null
  );
};

export const SKILL_TOOL_READ_TYPE = {
  resource: "resource",
  resourceNotFound: "resource-not-found",
  skill: "skill",
} as const;

export type SkillToolRead =
  | { type: typeof SKILL_TOOL_READ_TYPE.skill; skill: LoadedChatSkill }
  | {
      type: typeof SKILL_TOOL_READ_TYPE.resource;
      content: string;
      path: string;
      skill: ResolvedSkillTool;
    }
  | {
      type: typeof SKILL_TOOL_READ_TYPE.resourceNotFound;
      path: string;
      skill: ResolvedSkillTool;
    };

/**
 * Reads what one skill call asks for: the instructions and resource list of
 * the skill it resolved to, or one of its resource files. `null` means the
 * skill stopped being available between resolution and this read (deleted or
 * disabled). The read re-resolves by slug, so a row other than the resolved
 * one (a team skill behind a private one disabled since) also counts as gone:
 * the caller audits the resolved row, and what it serves must come from it.
 */
export const readSkillTool = async ({
  context,
  resourcePath,
  skill,
}: {
  context: McpRequestResources;
  resourcePath: string | undefined;
  skill: ResolvedSkillTool;
}): Promise<SkillToolRead | null> => {
  const scope = {
    bindingScope: NO_SKILL_BINDING_SCOPE,
    organizationId: context.organizationId,
    safeDb: context.safeDb,
    skillName: skill.name,
    userId: context.userId,
  };

  if (resourcePath === undefined) {
    const loaded = throwOnLoadFault(await loadAvailableChatSkill(scope));
    return loaded === null || !isResolvedSkill({ read: loaded, skill })
      ? null
      : { type: SKILL_TOOL_READ_TYPE.skill, skill: loaded };
  }

  const read = throwOnLoadFault(
    await readAvailableChatSkillResource({ ...scope, path: resourcePath }),
  );
  switch (read.status) {
    case SKILL_RESOURCE_READ_STATUS.skillNotFound:
      return null;
    case SKILL_RESOURCE_READ_STATUS.resourceNotFound:
      return isResolvedSkill({ read: read.skill, skill })
        ? {
            type: SKILL_TOOL_READ_TYPE.resourceNotFound,
            path: resourcePath,
            skill,
          }
        : null;
    case SKILL_RESOURCE_READ_STATUS.found:
      return isResolvedSkill({ read: read.skill, skill })
        ? {
            type: SKILL_TOOL_READ_TYPE.resource,
            content: read.content,
            path: resourcePath,
            skill,
          }
        : null;
    default: {
      read satisfies never;
      return panic("skill resource read returned an unknown status");
    }
  }
};

/**
 * Whether a read came from the skill the call resolved to: the same row for an
 * installed skill; for a built-in, no row having appeared for its slug since.
 */
const isResolvedSkill = ({
  read,
  skill,
}: {
  read: ChatSkillRef;
  skill: ResolvedSkillTool;
}): boolean => {
  switch (skill.source) {
    case CHAT_SKILL_SOURCE.installed:
      return (
        read.source === CHAT_SKILL_SOURCE.installed && read.id === skill.id
      );
    case CHAT_SKILL_SOURCE.builtIn:
      return read.source === CHAT_SKILL_SOURCE.builtIn;
    default: {
      skill satisfies never;
      return panic("skill tool has an unknown source");
    }
  }
};

const throwOnLoadFault = <T>(result: Result<T, ChatSkillLoadError>): T => {
  if (Result.isError(result)) {
    captureError(
      result.error,
      handlerErrorContext("gateway.throwOnLoadFault.result_error", {
        source: "mcp-gateway-skills",
      }),
    );
    // A load fault means the skills may still exist: dispatch answers a
    // retryable error rather than `unknown_tool`.
    throw new McpGatewayLoadError({
      message: "Failed to load agent skills",
      cause: result.error,
    });
  }
  return result.value;
};

/**
 * Filters and names an already precedence-resolved catalog, exported so tests
 * and the orientation eval derive collision-safe installed-skill names through
 * the served code path rather than a hand-written mirror of it. Installed
 * skills are named first, so serving built-ins as well never renames one.
 */
export const exposeSkillTools = (
  skills: readonly AvailableChatSkill[],
  { includeBuiltIns = false }: { includeBuiltIns?: boolean } = {},
): (AvailableChatSkill & { exposedName: string })[] => {
  const seenToolNames = new Set<string>();
  const exposedNames = new Map<AvailableChatSkill, string>();
  const nameAll = (source: AvailableChatSkill["source"]) => {
    for (const skill of skills) {
      if (skill.source === source) {
        exposedNames.set(
          skill,
          collisionSafeToolName({
            baseName: namespaceSkillToolName(skill.name),
            rawName: skill.name,
            seen: seenToolNames,
          }),
        );
      }
    }
  };
  nameAll(CHAT_SKILL_SOURCE.installed);
  if (includeBuiltIns) {
    nameAll(CHAT_SKILL_SOURCE.builtIn);
  }

  return skills.flatMap((skill) => {
    const exposedName = exposedNames.get(skill);
    return exposedName === undefined ? [] : [{ ...skill, exposedName }];
  });
};

/**
 * The skill tools a session is served, exactly as `tools/list` lists them:
 * the surface and the credential allow skill tools, the session holds
 * `stella:skills`, and each tool's name is enabled for the caller. The prompt
 * of a run on the member's computer lists the same set
 * (`handlers/chat/local-run-skills.ts`), so its catalog and its MCP server
 * cannot disagree.
 */
export const loadServedSkillTools = async ({
  invokedSkillNames = new Set<string>(),
  context,
  mode,
  scopes,
}: {
  invokedSkillNames?: ReadonlySet<string>;
  context: McpRequestResources;
  mode: McpMode;
  scopes?: readonly string[] | undefined;
}): Promise<readonly ResolvedSkillTool[]> => {
  const effectiveScopes =
    scopes === undefined
      ? context.grantedScopes
      : context.grantedScopes.filter((scope) => scopes.includes(scope));
  if (
    !modeAllowsSkillTools(mode, context) ||
    !effectiveScopes.includes(SKILL_TOOL_SCOPE)
  ) {
    return [];
  }
  return (
    await loadVisibleSkillTools({
      context,
      mode,
      scopes: effectiveScopes,
      invokedSkillNames,
    })
  ).filter((skill) =>
    isMcpDescriptorFeatureEnabled({
      context,
      kind: "tools",
      id: skill.exposedName,
    }),
  );
};
