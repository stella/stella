import { keysOf } from "@/lib/record-keys";
/** The label of each kind filter's pill, in the order the pills show them. */
export const TOOLS_CATALOGUE_KIND_LABEL_KEYS = {
  all: "common.all",
  skill: "catalogue.filter.skills",
  mcp: "catalogue.filter.mcps",
} as const;

export const TOOLS_CATALOGUE_KINDS = keysOf(TOOLS_CATALOGUE_KIND_LABEL_KEYS);
