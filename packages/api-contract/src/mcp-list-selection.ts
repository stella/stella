/** The inputs every list tool selects records and their depth with. */
export const MCP_LIST_IDS_INPUT = "ids";
export const MCP_LIST_DETAIL_INPUT = "detail";
export const MCP_LIST_DETAIL_LEVELS = ["summary", "full"] as const;
export type McpListDetailLevel = (typeof MCP_LIST_DETAIL_LEVELS)[number];
/** The key of a listed record that holds what `detail: "full"` adds. */
export const MCP_LIST_ITEM_DETAIL = "detail";
