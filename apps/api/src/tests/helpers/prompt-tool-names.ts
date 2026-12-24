import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";

import { chatScriptReadToolNames } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { SCRIPT_FUNCTION_PREFIX } from "@/api/handlers/chat/tools/execute/script-function-name";
import { chatToolNamesForSkills } from "@/api/handlers/chat/tools/skill-tool-availability";
import type { ChatSkillToolContext } from "@/api/handlers/chat/tools/skill-tool-availability";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import {
  chatSkillToolContext,
  TOOL_CONTEXT_WORKSPACE_ID,
} from "@/api/tests/helpers/chat-skill-tool-context";

const SKILL_LOADERS = ["load-skill", "read-skill-resource"];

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
  skills: "none" | "one",
): ReadonlySet<string> =>
  new Set<string>([
    ...chatToolNamesForSkills(context),
    ...chatScriptReadToolNames(context).map(
      (name) => `${SCRIPT_FUNCTION_PREFIX}${name}`,
    ),
    ...(skills === "one" ? SKILL_LOADERS : []),
  ]);

const ALL_TOOL_NAMES = [
  ...new Set([
    ...cloudOffered(
      cloudContext({
        ...WEB_SEARCH,
        editApplyMode: CHAT_EDIT_APPLY_MODE.manual,
        hasActiveDocxEditClient: true,
        hasActiveDocxFileClient: true,
        libraryReadable: true,
      }),
      "one",
    ),
    ...DEFAULT_MCP_TOOL_DEFINITIONS.map(({ name }) => name),
  ]),
  // A one-word name ("search", "fetch") is also an ordinary word.
].filter((name) => /[-_]/u.test(name));

const TOOL_NAME = new RegExp(
  `(?<![\\w-])(?:${ALL_TOOL_NAMES.join("|")})(?![\\w-])`,
  "gu",
);

/** Every tool of the chat and of stella's MCP server that `prompt` names. */
export const toolsNamedIn = (prompt: string): string[] => [
  ...new Set([...prompt.matchAll(TOOL_NAME)].map(([name]) => name)),
];
