export const TOOL_KEY_SUPPLIERS = ["exa"] as const;
export const TRANSLATION_SERVICES = ["deepl"] as const;
export const SEARCH_SERVICES = ["tavily", "exa"] as const;
export const READING_SERVICES = ["native", "jina", "exa"] as const;
export const EXA_REGIONS = ["eu", "standard"] as const;

export type ExaRegion = (typeof EXA_REGIONS)[number];
