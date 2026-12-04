import type { OrganizationAIProvider } from "@stll/ai-catalog";

import type { DataRegion } from "@/api/lib/ai-config";

/** Every provider a text model resolves to: catalog and deployment ones. */
export type TanStackTextProvider = OrganizationAIProvider;

export type ResolvedTanStackTextModelInfo = {
  keySource: "byok" | "instance";
  provider: TanStackTextProvider;
  modelId: string;
  region?: DataRegion | undefined;
  availability: "available" | "unavailable";
};
