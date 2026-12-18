import { panic } from "better-result";

import { toMcpTools } from "@/api/mcp/gateway/list-tools";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  listStaticMcpToolDefinitions,
} from "@/api/mcp/static-tool-definitions";
import { isMcpToolVisibleTo } from "@/api/mcp/tool-visibility";

/**
 * Connect-time weight of the MCP tool list: what a client loads into its
 * context when it connects. One estimator shared by the committed per-tool
 * weight files (apps/api/scripts/export-mcp-tool-registry.ts), the budget test
 * and the ratchet metrics that sum those files in the base and head trees.
 */
export const CONNECT_WEIGHT_ESTIMATOR = {
  proseCharactersPerToken: 3,
  jsonCharactersPerToken: 2.4,
  note: "Estimate = ceil((name + description chars) / 3 + input-schema JSON chars / 2.4). Character counts use JavaScript string length.",
} as const;

type ConnectTool = {
  name: string;
  description: string;
  inputSchema: unknown;
};

export type ConnectToolWeight = {
  name: string;
  nameChars: number;
  descriptionChars: number;
  inputSchemaChars: number;
  totalChars: number;
  estimatedTokens: number;
};

export const measureConnectTool = ({
  name,
  description,
  inputSchema,
}: ConnectTool): ConnectToolWeight => {
  const nameChars = name.length;
  const descriptionChars = description.length;
  const inputSchemaChars = JSON.stringify(inputSchema).length;
  return {
    name,
    nameChars,
    descriptionChars,
    inputSchemaChars,
    totalChars: nameChars + descriptionChars + inputSchemaChars,
    estimatedTokens: Math.ceil(
      (nameChars + descriptionChars) /
        CONNECT_WEIGHT_ESTIMATOR.proseCharactersPerToken +
        inputSchemaChars / CONNECT_WEIGHT_ESTIMATOR.jsonCharactersPerToken,
    ),
  };
};

/**
 * One tool's committed weight file. `modelVisibleTokens` is the estimate of
 * the tool as the default audience hands it to a model (its wire listing,
 * deprecated aliases included), and null where the model is not shown it.
 */
export type ConnectWeightShard = ConnectToolWeight & {
  modelVisibleTokens: number | null;
};

/**
 * Every default tool's weight file, keyed by its file name. One file per
 * tool, and no stored total, so two changes to different tools never touch
 * the same file; the totals are the ratchet's to sum.
 */
export const defaultConnectWeightShards = (): ReadonlyMap<string, string> => {
  const modelVisible = new Map(
    toMcpTools(listStaticMcpToolDefinitions("default"), { mode: "default" })
      .filter((tool) => isMcpToolVisibleTo(tool, "model"))
      .map((tool) => [
        tool.name,
        measureConnectTool({ ...tool, description: tool.description ?? "" })
          .estimatedTokens,
      ]),
  );
  const unlisted = [...modelVisible.keys()].filter(
    (name) => !DEFAULT_MCP_TOOL_DEFINITIONS.some((tool) => tool.name === name),
  );
  if (unlisted.length > 0) {
    return panic(
      `A model sees tools no default definition lists, so no weight file counts them: ${unlisted.join(", ")}`,
    );
  }
  return new Map(
    DEFAULT_MCP_TOOL_DEFINITIONS.map((tool) => {
      const shard: ConnectWeightShard = {
        ...measureConnectTool(tool),
        modelVisibleTokens: modelVisible.get(tool.name) ?? null,
      };
      return [`${tool.name}.json`, `${JSON.stringify(shard, null, 2)}\n`];
    }),
  );
};
