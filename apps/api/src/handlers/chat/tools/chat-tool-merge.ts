import type { BUILT_IN_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract";

import type { LoadedExternalMcpTools } from "@/api/handlers/chat/tools/external-mcp-tools";
import {
  applyChatToolPolicies,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import type { ChatToolPolicyKind } from "@/api/handlers/chat/tools/tool-policy";
import type { ChatTool, ChatToolMap } from "@/api/lib/chat/chat-tool-types";

// From the contract, not from the builders' types: a builder that lost its
// names would otherwise widen the very union it is checked against.
type ClassifiedToolName = keyof typeof BUILT_IN_CHAT_TOOL_POLICY_KINDS;
type ClassifiedToolMap = Partial<
  Record<ClassifiedToolName, ChatTool | undefined>
>;

type UnclassifiedToolName<TTools> = TTools extends unknown
  ? Exclude<keyof TTools, ClassifiedToolName>
  : never;

/** Refuses a map with an unknown name, or one that lost its names. */
type ClassifiedTools<TTools> = [UnclassifiedToolName<TTools>] extends [never]
  ? TTools
  : never;

/**
 * Tool maps `mergeChatTools` checked. The class stays in this module and its
 * field is private, so neither a plain map nor a spread of this one passes.
 */
class CheckedChatTools {
  readonly #tools: ClassifiedToolMap;

  constructor(tools: ClassifiedToolMap) {
    this.#tools = tools;
  }

  toMap(): ClassifiedToolMap {
    return this.#tools;
  }
}

/**
 * Joins the hand-built tool maps, a later one winning. Each map is checked on
 * its own: a spread would drop a map without names from the joined type.
 */
export const mergeChatTools = <TMaps extends readonly ClassifiedToolMap[]>(
  ...maps: TMaps & {
    [TIndex in keyof TMaps]: ClassifiedTools<TMaps[TIndex]>;
  }
): CheckedChatTools =>
  new CheckedChatTools(
    Object.fromEntries(maps.flatMap((tools) => Object.entries(tools))),
  );

export const connectorToolMap = (
  tools: LoadedExternalMcpTools["tools"] | undefined,
): ChatToolMap => tools?.toMap() ?? {};

type JoinChatToolsOptions = {
  policyKinds: Record<ClassifiedToolName, ChatToolPolicyKind>;
  builtIn: CheckedChatTools;
  external: LoadedExternalMcpTools["tools"] | undefined;
  subagent: CheckedChatTools;
};

/** Every tool of a turn: built-in, then connector, then subagent tools. */
export const joinChatTools = ({
  policyKinds,
  builtIn,
  external,
  subagent,
}: JoinChatToolsOptions): ChatToolMap => ({
  ...applyChatToolPolicies({ policyKinds, tools: builtIn.toMap() }),
  ...applyChatToolPolicies({
    defaultPolicyKind: CHAT_TOOL_POLICY_KIND.external,
    tools: connectorToolMap(external),
  }),
  ...applyChatToolPolicies({ policyKinds, tools: subagent.toMap() }),
});
