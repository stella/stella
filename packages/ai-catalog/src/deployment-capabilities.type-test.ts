import { expectTypeOf } from "bun:test";

import { AZURE_FOUNDRY_FAMILIES } from "./deployment-capabilities";
import type {
  AzureFoundryModelFamily,
  CapabilityDeclarations,
} from "./deployment-capabilities";
import { AI_PROVIDER_RUNTIME } from "./index";
import type { AIProvider, AIProviderWithoutRuntime } from "./index";

type ProviderRuntimeTable = {
  [TProvider in AIProvider]: TProvider extends AIProviderWithoutRuntime
    ? "without-runtime"
    : "catalog" | "deployment";
};

expectTypeOf<typeof AI_PROVIDER_RUNTIME>().toExtend<ProviderRuntimeTable>();

const { azure_foundry: _droppedRuntime, ...withoutAzureRuntime } =
  AI_PROVIDER_RUNTIME;
// A provider whose runtime row is deleted no longer satisfies the table.
// @ts-expect-error azure_foundry has no runtime row.
export const missingProvider: ProviderRuntimeTable = withoutAzureRuntime;

// Only a listed provider may be without a runtime.
export const unlistedWithoutRuntime: ProviderRuntimeTable = {
  ...AI_PROVIDER_RUNTIME,
  // @ts-expect-error anthropic is not in AI_PROVIDERS_WITHOUT_RUNTIME.
  anthropic: "without-runtime",
};

const { anthropic: _droppedFamily, ...withoutAnthropic } =
  AZURE_FOUNDRY_FAMILIES;
// A family table without one family fails.
// @ts-expect-error the anthropic family has no row.
export const missingFamily: Record<AzureFoundryModelFamily, unknown> =
  withoutAnthropic;

const { "pdf-input": _droppedCapability, ...withoutPdf } =
  AZURE_FOUNDRY_FAMILIES.anthropic.capabilities;
// A declaration without one capability fails.
// @ts-expect-error pdf-input is not declared.
export const missingCapability: CapabilityDeclarations = withoutPdf;

// A capability the catalog cannot answer per model takes no per-model row.
export const perModelPromptCaching: CapabilityDeclarations = {
  ...AZURE_FOUNDRY_FAMILIES.anthropic.capabilities,
  "prompt-caching": {
    // @ts-expect-error prompt-caching is not a per-model capability.
    status: "per-model",
    unknownModel: { status: "unknown" },
  },
};
