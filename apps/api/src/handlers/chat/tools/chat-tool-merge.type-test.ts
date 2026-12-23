import type {
  joinChatTools,
  mergeChatTools,
} from "@/api/handlers/chat/tools/chat-tool-merge";
import type { LoadedExternalMcpTools } from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ChatTool, ChatToolMap } from "@/api/lib/chat/chat-tool-types";

declare const merge: typeof mergeChatTools;
declare const join: typeof joinChatTools;

declare const named: { "ask-user": ChatTool };
declare const conditional: { remember: ChatTool } | Record<never, never>;
declare const widened: ChatToolMap;
declare const widenedConditional: ChatToolMap | Record<never, never>;
declare const unknownName: { "example-new-tool": ChatTool };
declare const unknownConditional: typeof unknownName | Record<never, never>;
declare const connectors: LoadedExternalMcpTools["tools"];
declare const lookalike: Pick<typeof connectors, "toMap"> & typeof unknownName;

export const complete = () => merge(named, conditional, {});
// @ts-expect-error A map that lost its tools' names is refused.
export const widenedMap = () => merge(named, widened, conditional);
// @ts-expect-error So is one that only a condition adds.
export const widenedConditionalMap = () => merge(named, widenedConditional);
// @ts-expect-error A tool the contract does not name is refused.
export const unknownTool = () => merge(named, unknownName);
// @ts-expect-error So is one that only a condition adds.
export const unknownConditionalTool = () => merge(named, unknownConditional);
// @ts-expect-error A connector's tools do not join as built-in ones.
export const connectorAsBuiltIn = () => merge(named, connectors.toMap());

type JoinOptions = Parameters<typeof joinChatTools>[0];
declare const policyKinds: JoinOptions["policyKinds"];
declare const checked: JoinOptions["builtIn"];
declare const spreadChecked: Pick<typeof checked, "toMap"> & typeof unknownName;
const options = {
  policyKinds,
  builtIn: checked,
  external: connectors,
  subagent: checked,
};

export const joined = () =>
  join({ ...options, builtIn: merge(named), subagent: merge(conditional) });
export const widenedBuiltIn = () =>
  // @ts-expect-error Only the merge makes what a turn joins.
  join({ ...options, builtIn: widened });
export const namedBuiltIn = () =>
  // @ts-expect-error Not even a map whose names are all known.
  join({ ...options, builtIn: named });
export const spreadBuiltIn = () =>
  // @ts-expect-error A merged map with more tools spread in is not one.
  join({ ...options, builtIn: { ...checked.toMap(), ...widened } });
export const lookalikeBuiltIn = () =>
  // @ts-expect-error Nor is one shaped like it.
  join({ ...options, builtIn: spreadChecked });
export const unknownSubagentTool = () =>
  // @ts-expect-error A subagent tool is checked like a built-in one.
  join({ ...options, subagent: unknownConditional });
export const handWrittenConnector = () =>
  // @ts-expect-error Connector tools come from the connector loader only.
  join({ ...options, external: unknownName });
export const lookalikeConnector = () =>
  // @ts-expect-error Nor does a map shaped like the loader's.
  join({ ...options, external: lookalike });
