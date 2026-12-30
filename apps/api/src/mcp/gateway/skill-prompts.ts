import type {
  GetPromptResult,
  Prompt,
  PromptMessage,
} from "@modelcontextprotocol/server";
import { Result, TaggedError } from "better-result";

import { mapWithConcurrency } from "@stll/concurrency";

import { offerSkillsToModel } from "@/api/lib/agent-skills/invocation";
import { filterSkillsWithAvailableTools } from "@/api/lib/agent-skills/required-tools";
import {
  recordSkillReadAudit,
  SKILL_READ_OUTCOME,
  SKILL_READ_SURFACE,
} from "@/api/lib/agent-skills/skill-read-audit";
import type { LinkedSkillReader } from "@/api/lib/docx/ai-skill-tools";
import { freshLibraryUseOperationKey } from "@/api/lib/templates/library-usage/record";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestResources } from "@/api/mcp/context";
import { toDynamicToolTitle } from "@/api/mcp/gateway/list-tools";
import { modeAllowsGatewayTools } from "@/api/mcp/gateway/mode-policy";
import { skillPromptResourceUri } from "@/api/mcp/gateway/skill-prompt-resource-uri";
import {
  loadSessionSkillCatalog,
  loadSkillPrompts,
  readSkillTool,
  SKILL_TOOL_READ_TYPE,
} from "@/api/mcp/gateway/skills";
import type { ResolvedSkillTool } from "@/api/mcp/gateway/skills";
import { hasGrantedScope } from "@/api/mcp/gateway/static-tool-visibility";

/**
 * Optional free text the user adds when starting a skill prompt: what to
 * apply the skill to. It rides after the instructions, as a slash command's
 * arguments do in chat.
 */
const SKILL_PROMPT_REQUEST_ARGUMENT = "request";

/**
 * Resource files ride in the prompt as embedded resources, because a
 * `manual` skill has no tool through which the model could read them later.
 * Files past this many characters in total are named but not embedded.
 */
const SKILL_PROMPT_RESOURCE_BUDGET_CHARS = 60_000;

/**
 * The skills a session serves as prompts. A prompt is started by the user in
 * the client, so this is the MCP surface for `manual` skills; `auto` skills
 * are tools. Gated by the same scope and mode as the skill tools.
 */
export const listSkillPrompts = async ({
  context,
  mode,
  scopes,
}: {
  context: McpRequestResources;
  mode: McpMode;
  scopes: readonly string[] | undefined;
}): Promise<Prompt[]> => {
  if (!servesSkillPrompts({ mode, scopes })) {
    return [];
  }
  return (await loadSkillPrompts({ context, mode, scopes })).map(
    (skill): Prompt => ({
      arguments: [
        {
          description: "What to apply the skill to (optional).",
          name: SKILL_PROMPT_REQUEST_ARGUMENT,
          required: false,
        },
      ],
      description: skill.description,
      name: skill.exposedName,
      title: toDynamicToolTitle(skill.displayName) || skill.exposedName,
    }),
  );
};

export class UnknownSkillPromptError extends TaggedError(
  "UnknownSkillPromptError",
)<{
  message: string;
}> {}

/**
 * One skill prompt: the skill's instructions, its resource files embedded up
 * to a budget, and the user's request. Every file read is audited like a
 * skill tool read on the MCP surface. An unknown or no longer available name
 * is an invalid-params protocol error, as for an unknown resource.
 */
export const getSkillPrompt = async ({
  args,
  context,
  mode,
  name,
}: {
  args: Readonly<Record<string, string>> | undefined;
  context: McpRequestResources;
  mode: McpMode;
  name: string;
}): Promise<Result<GetPromptResult, UnknownSkillPromptError>> => {
  const skill = servesSkillPrompts({ mode, scopes: context.grantedScopes })
    ? ((
        await loadSkillPrompts({ context, mode, scopes: context.grantedScopes })
      ).find(({ exposedName }) => exposedName === name) ?? null)
    : null;
  if (skill === null) {
    return Result.err(
      new UnknownSkillPromptError({ message: `Unknown prompt: ${name}` }),
    );
  }

  const read = await readSkillTool({ context, resourcePath: undefined, skill });
  if (read?.type !== SKILL_TOOL_READ_TYPE.skill) {
    // Disabled or deleted between listing and this read.
    await auditReads({ context, paths: [null], skill, success: false });
    return Result.err(
      new UnknownSkillPromptError({ message: `Unknown prompt: ${name}` }),
    );
  }

  const embedded = await embedResources({
    context,
    paths: read.skill.resources.map(({ path }) => path),
    skill,
  });
  await auditReads({
    context,
    paths: [null, ...embedded.pathsRead],
    skill,
    success: true,
  });

  const request = args?.[SKILL_PROMPT_REQUEST_ARGUMENT]?.trim() ?? "";
  const omitted =
    embedded.omitted.length > 0
      ? `\n\nThese skill files were too large to include: ${embedded.omitted.join(", ")}.`
      : "";
  const requestText = request === "" ? "" : `\n\nMy request:\n${request}`;
  const messages: PromptMessage[] = [
    {
      content: {
        text: `Apply the stella skill "${skill.displayName}" to my request. Its instructions follow; its files are attached.${omitted}\n\n${read.skill.body}${requestText}`,
        type: "text",
      },
      role: "user",
    },
    ...embedded.read.map(({ content, path }): PromptMessage => ({
      content: {
        resource: {
          mimeType: "text/plain",
          text: content,
          uri: skillPromptResourceUri({ name: skill.name, path }),
        },
        type: "resource",
      },
      role: "user",
    })),
  ];
  return Result.ok({ description: skill.description, messages });
};

const servesSkillPrompts = ({
  mode,
  scopes,
}: {
  mode: McpMode;
  scopes: readonly string[] | undefined;
}): boolean =>
  hasGrantedScope(scopes, "stella:skills") && modeAllowsGatewayTools(mode);

const embedResources = async ({
  context,
  paths,
  skill,
}: {
  context: McpRequestResources;
  paths: readonly string[];
  skill: ResolvedSkillTool;
}): Promise<{
  omitted: string[];
  pathsRead: string[];
  read: { content: string; path: string }[];
}> => {
  const read: { content: string; path: string }[] = [];
  const omitted: string[] = [];
  const pathsRead: string[] = [];
  let remaining = SKILL_PROMPT_RESOURCE_BUDGET_CHARS;
  await mapWithConcurrency({
    items: paths,
    // The remaining budget belongs to the preceding read, so process one at a time.
    limit: 1,
    operation: async (path) => {
      if (remaining === 0) {
        omitted.push(path);
        return;
      }
      const resource = await readSkillTool({
        context,
        resourcePath: path,
        skill,
      });
      if (resource?.type !== SKILL_TOOL_READ_TYPE.resource) {
        return;
      }
      pathsRead.push(path);
      if (resource.content.length > remaining) {
        omitted.push(path);
        return;
      }
      remaining -= resource.content.length;
      read.push({ content: resource.content, path });
    },
  });
  return { omitted, pathsRead, read };
};

/** Concurrent fields share each attempt. A later field can retry a failed read. */
const sharedRead = <T>(load: () => Promise<T>) => {
  const attempt = async () => {
    const result = await Result.tryPromise(load);
    if (Result.isError(result)) {
      pending = undefined;
    }
    return result;
  };
  let pending: ReturnType<typeof attempt> | undefined;
  return async () => {
    pending ??= attempt();
    return await pending;
  };
};

export const templateSkillReader = (
  context: McpRequestResources,
  mode: McpMode,
): LinkedSkillReader => {
  const operationKey = freshLibraryUseOperationKey("mcp-call");
  const catalog = sharedRead(async () =>
    filterSkillsWithAvailableTools({
      skills: await loadSessionSkillCatalog({ context, mode }),
      offeredToolNames: () => new Set(),
    }).map((skill) => ({
      name: skill.name,
      invocation: skill.invocation,
      read: sharedRead(async () => {
        const read = await readSkillTool({
          context,
          skill,
          resourcePath: undefined,
        });
        const loaded =
          read?.type === SKILL_TOOL_READ_TYPE.skill ? read.skill : null;
        await auditReads({
          context,
          paths: [null],
          skill,
          success: loaded !== null,
          operationKey,
        });
        return loaded;
      }),
    })),
  );
  return async (names) =>
    (await catalog()).map((skills) =>
      offerSkillsToModel({
        skills: skills.filter((skill) => names.has(skill.name)),
        invokedSkillNames: servesSkillPrompts({
          mode,
          scopes: context.grantedScopes,
        })
          ? names
          : new Set(),
      }),
    );
};

const auditReads = async ({
  context,
  operationKey = freshLibraryUseOperationKey("mcp-call"),
  paths,
  skill,
  success,
}: {
  context: McpRequestResources;
  operationKey?: ReturnType<typeof freshLibraryUseOperationKey>;
  paths: readonly (string | null)[];
  skill: ResolvedSkillTool;
  success: boolean;
}) =>
  await recordSkillReadAudit({
    reads: paths.map((path) => ({
      outcome: success ? SKILL_READ_OUTCOME.success : SKILL_READ_OUTCOME.error,
      path,
      skill,
      slug: skill.name,
      surface: SKILL_READ_SURFACE.mcp,
    })),
    recordAuditEvent: context.recordAuditEvent,
    safeDb: context.safeDb,
    // Repeated reads across fields count once per MCP call.
    use: {
      type: "counted",
      organizationId: context.organizationId,
      userId: context.userId,
      operationKey,
    },
  });
