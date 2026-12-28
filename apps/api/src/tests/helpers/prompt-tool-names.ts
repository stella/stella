import { BUILT_IN_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract/chat-tool-policy";
import type { SkillMetadata } from "@stll/skills/frontmatter";

import { chatScriptReadToolNames } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { SCRIPT_FUNCTION_PREFIX } from "@/api/handlers/chat/tools/execute/script-function-name";
import { chatToolNamesForTurn } from "@/api/handlers/chat/tools/skill-tool-availability";
import type { ChatSkillToolContext } from "@/api/handlers/chat/tools/skill-tool-availability";
import {
  type ModelOfferedSkills,
  noModelOfferedSkills,
} from "@/api/lib/agent-skills/invocation";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import {
  chatSkillToolContext,
  TOOL_CONTEXT_WORKSPACE_ID,
} from "@/api/tests/helpers/chat-skill-tool-context";

export const WEB_SEARCH = {
  webSearchEnabled: true,
  webSearchProviders: {
    webSearchProvider: {
      name: "tavily",
      search: async () => await Promise.resolve({ results: [] }),
    },
    urlFetcher: null,
  },
} as const satisfies Partial<ChatSkillToolContext>;

export const cloudContext = (
  overrides: Partial<ChatSkillToolContext>,
): ChatSkillToolContext =>
  chatSkillToolContext({
    requestWorkspaceId: TOOL_CONTEXT_WORKSPACE_ID,
    workspaceId: TOOL_CONTEXT_WORKSPACE_ID,
    ...overrides,
  });

/** The tools a turn on stella's models can call, its scripts' reads included. */
export const cloudOffered = (
  context: ChatSkillToolContext,
  skillMetadata: ModelOfferedSkills<SkillMetadata> = noModelOfferedSkills(),
): ReadonlySet<string> =>
  new Set<string>([
    ...chatToolNamesForTurn({ ...context, skillMetadata }),
    ...chatScriptReadToolNames(context).map(
      (name) => `${SCRIPT_FUNCTION_PREFIX}${name}`,
    ),
  ]);

/**
 * Every tool name derived from its owner: all built-in chat tools (including
 * active-skill, browser-extension, visual, turn-app, and skill-loader tools),
 * every script read binding, and every MCP server tool.
 *
 * One-word names ("search", "fetch") stay out because they are also ordinary
 * English words in prompt prose.
 */
const ALL_TOOL_NAMES = [
  ...new Set([
    ...Object.keys(BUILT_IN_CHAT_TOOL_POLICY_KINDS),
    ...chatScriptReadToolNames(
      cloudContext({
        ...WEB_SEARCH,
        libraryReadable: true,
      }),
    ).map((name) => `${SCRIPT_FUNCTION_PREFIX}${name}`),
    ...DEFAULT_MCP_TOOL_DEFINITIONS.map(({ name }) => name),
  ]),
].filter((name) => /[-_]/u.test(name));

const TOOL_NAME = new RegExp(
  `(?<![\\w-])(?:${ALL_TOOL_NAMES.join("|")})(?![\\w-])`,
  "gu",
);

/** Every tool of the chat and of stella's MCP server that `prompt` names. */
export const toolsNamedIn = (prompt: string): string[] => [
  ...new Set([...prompt.matchAll(TOOL_NAME)].map(([name]) => name)),
];
