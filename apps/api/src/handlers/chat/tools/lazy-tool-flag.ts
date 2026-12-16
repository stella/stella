import type { AnyServerTool } from "@tanstack/ai";

export const stripLazyToolFlag = (tool: AnyServerTool): AnyServerTool => {
  const { lazy: _lazy, ...eagerTool } = tool;
  return eagerTool;
};
