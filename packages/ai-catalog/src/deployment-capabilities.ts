import {
  BYOK_DOCUMENT_INPUT_MODEL_OPTIONS,
  BYOK_MODEL_OPTIONS,
  CHAT_PDF_ATTACHMENT_MODEL_OPTIONS,
  getModelImageInputCapability,
  getModelReasoningEfforts,
  getOutputTokenLimit,
  normalizeModelCatalogId,
  shouldEmitTemperature,
  supportsStreamingToolUse,
} from "./index";
import type {
  BYOKProvider,
  ModelOverrideGroup,
  TanStackAIProvider,
  TanStackDeploymentAIProvider,
} from "./index";

/**
 * What stella decides per request on what the model behind it can do. Each
 * deployment family declares every one (`CapabilityDeclarations`), so adding
 * a capability here fails typecheck until every family has decided it, and
 * every gate on a deployment reads the declaration rather than naming a
 * provider or family.
 *
 * - `catalog-output-limit`: the catalog's output and context limits size
 *   requests (otherwise the provider default ceiling and the conservative
 *   context window apply).
 * - `deferred-service-tier`: flex/batch processing for deferrable work.
 * - `reasoning-replay`: reasoning from earlier turns is sent back.
 */
export const RUNTIME_CAPABILITIES = [
  "streaming-tool-use",
  "structured-output",
  "image-input",
  "pdf-input",
  "textual-document-input",
  "reasoning-effort",
  "reasoning-replay",
  "temperature",
  "prompt-caching",
  "deferred-service-tier",
  "catalog-output-limit",
] as const;

export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number];

/** The capabilities the catalog answers per model id. */
export const PER_MODEL_CAPABILITIES = [
  "streaming-tool-use",
  "image-input",
  "pdf-input",
  "textual-document-input",
  "reasoning-effort",
  "temperature",
  "catalog-output-limit",
] as const satisfies readonly RuntimeCapability[];

export type PerModelCapability = (typeof PER_MODEL_CAPABILITIES)[number];

/**
 * Why a capability is declared unsupported:
 * - `endpoint-lacks-feature`: the provider's endpoint does not offer it.
 * - `unverified-on-endpoint`: the adapter could send it, but nothing shows
 *   the endpoint accepts it, so stella refuses before dispatch.
 * - `no-replay-provenance`: reasoning carries no provenance stella can match
 *   to a deployment, so none is replayed.
 */
export const UNSUPPORTED_CAPABILITY_REASONS = [
  "endpoint-lacks-feature",
  "unverified-on-endpoint",
  "no-replay-provenance",
] as const;

export type UnsupportedCapabilityReason =
  (typeof UNSUPPORTED_CAPABILITY_REASONS)[number];

/** A capability's answer for one request. */
export type CapabilityAnswer = "supported" | "unsupported" | "unknown";

type FixedCapabilityDeclaration =
  | { status: "supported" }
  | { status: "unsupported"; reason: UnsupportedCapabilityReason }
  | { status: "unknown" };

/**
 * A family's decision on one capability. `per-model` reads the catalog row of
 * the deployment's underlying model when stella knows it (recorded at
 * validation and mapped to the family's catalog), and `unknownModel` when it
 * does not.
 */
export type CapabilityDeclaration =
  | FixedCapabilityDeclaration
  | { status: "per-model"; unknownModel: FixedCapabilityDeclaration };

export type CapabilityDeclarations = {
  readonly [
    TCapability in RuntimeCapability
  ]: TCapability extends PerModelCapability
    ? CapabilityDeclaration
    : FixedCapabilityDeclaration;
};

/**
 * The model families an Azure AI Foundry deployment can serve, each on its
 * own endpoint and adapter. An admin names a deployment's family when adding
 * it; Microsoft's catalog has more formats (Mistral, Llama, ...) that stella
 * does not run.
 */
export const AZURE_FOUNDRY_MODEL_FAMILIES = ["openai", "anthropic"] as const;

export type AzureFoundryModelFamily =
  (typeof AZURE_FOUNDRY_MODEL_FAMILIES)[number];

export const isAzureFoundryModelFamily = (
  value: string,
): value is AzureFoundryModelFamily =>
  AZURE_FOUNDRY_MODEL_FAMILIES.some((family) => family === value);

type AzureFoundryFamilyDeclaration = {
  /** The catalog whose rows describe the family's underlying models. */
  catalogProvider: BYOKProvider;
  capabilities: CapabilityDeclarations;
};

const UNKNOWN = { status: "unknown" } as const;
const SUPPORTED = { status: "supported" } as const;
const UNSUPPORTED_WHEN_UNKNOWN = {
  status: "unsupported",
  reason: "unverified-on-endpoint",
} as const;

/**
 * What each Azure AI Foundry family runs, total over families and
 * capabilities.
 *
 * `openai`: Azure OpenAI deployments through the Responses API. A PDF goes as
 * a base64 `input_file`, which Azure takes on models that read text and images,
 * so a deployment of a catalogued model reads PDFs as that model does. Textual
 * documents stay refused: the TanStack adapter throws on a `document` part that
 * is not a PDF.
 *
 * `anthropic`: Claude deployments through the Messages API, at the feature
 * set of a deployment hosted on Azure (an API key cannot tell the hosting
 * option, so the narrower one is assumed). That set has no Files API, so
 * documents go as base64 `document` blocks; no Message Batches, service
 * tiers or server-side `fallbacks`; no Models API, so validation sends a
 * Messages request; no code execution, programmatic tool calling, Agent
 * Skills or web tool versions after the basic ones, none of which stella
 * sends to any provider.
 */
export const AZURE_FOUNDRY_FAMILIES = {
  openai: {
    catalogProvider: "openai",
    capabilities: {
      "streaming-tool-use": SUPPORTED,
      "structured-output": SUPPORTED,
      "image-input": { status: "per-model", unknownModel: UNKNOWN },
      "pdf-input": {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
      "textual-document-input": {
        status: "unsupported",
        reason: "unverified-on-endpoint",
      },
      "reasoning-effort": {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
      "reasoning-replay": {
        status: "unsupported",
        reason: "no-replay-provenance",
      },
      temperature: {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
      "prompt-caching": SUPPORTED,
      "deferred-service-tier": {
        status: "unsupported",
        reason: "endpoint-lacks-feature",
      },
      "catalog-output-limit": {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
    },
  },
  anthropic: {
    catalogProvider: "anthropic",
    capabilities: {
      "streaming-tool-use": SUPPORTED,
      "structured-output": SUPPORTED,
      "image-input": SUPPORTED,
      "pdf-input": SUPPORTED,
      "textual-document-input": SUPPORTED,
      "reasoning-effort": {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
      "reasoning-replay": {
        status: "unsupported",
        reason: "no-replay-provenance",
      },
      temperature: {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
      "prompt-caching": SUPPORTED,
      "deferred-service-tier": {
        status: "unsupported",
        reason: "endpoint-lacks-feature",
      },
      "catalog-output-limit": {
        status: "per-model",
        unknownModel: UNSUPPORTED_WHEN_UNKNOWN,
      },
    },
  },
} as const satisfies Record<
  AzureFoundryModelFamily,
  AzureFoundryFamilyDeclaration
>;

/**
 * Capabilities no deployment has, whatever its family: code that serves
 * deployments may rely on their absence. Declaring one of them for a family
 * fails here until that code learns to serve it.
 */
type DeclaredForEveryFamily<
  TCapability extends RuntimeCapability,
  TStatus extends CapabilityDeclaration["status"],
> = (typeof AZURE_FOUNDRY_FAMILIES)[AzureFoundryModelFamily]["capabilities"][TCapability]["status"] extends TStatus
  ? true
  : never;

true satisfies DeclaredForEveryFamily<"reasoning-replay", "unsupported">;
true satisfies DeclaredForEveryFamily<"deferred-service-tier", "unsupported">;

type CatalogCapabilityTarget = { provider: BYOKProvider; modelId: string };

const answer = (supported: boolean): CapabilityAnswer =>
  supported ? "supported" : "unsupported";

/** How the catalog answers each per-model capability for one of its ids. */
const CATALOG_MODEL_CAPABILITY = {
  "streaming-tool-use": ({ modelId }) =>
    answer(supportsStreamingToolUse(modelId)),
  "image-input": (target) => getModelImageInputCapability(target) ?? "unknown",
  "pdf-input": ({ provider, modelId }) =>
    answer(
      CHAT_PDF_ATTACHMENT_MODEL_OPTIONS[provider].some((id) => id === modelId),
    ),
  "textual-document-input": ({ provider, modelId }) =>
    answer(
      BYOK_DOCUMENT_INPUT_MODEL_OPTIONS[provider].some((id) => id === modelId),
    ),
  "reasoning-effort": ({ modelId }) =>
    answer((getModelReasoningEfforts(modelId)?.length ?? 0) > 0),
  temperature: ({ modelId }) => answer(shouldEmitTemperature(modelId)),
  "catalog-output-limit": ({ modelId }) =>
    answer(getOutputTokenLimit(modelId) !== undefined),
} as const satisfies Record<
  PerModelCapability,
  (target: CatalogCapabilityTarget) => CapabilityAnswer
>;

const isPerModelCapability = (
  capability: RuntimeCapability,
): capability is PerModelCapability =>
  PER_MODEL_CAPABILITIES.some((candidate) => candidate === capability);

/** One Azure AI Foundry deployment as its capabilities are read. */
export type AzureFoundryDeploymentModel = {
  family: AzureFoundryModelFamily;
  /** The catalog id of the underlying model, when stella knows it. */
  catalogModelId: string | undefined;
};

/**
 * The model a request names, as capability checks read it: a catalog id on a
 * catalog provider, or an organization's deployment with how its
 * capabilities are read.
 */
export type ModelRuntimeTarget =
  | { provider: TanStackAIProvider; modelId: string; deployment?: undefined }
  | {
      provider: TanStackDeploymentAIProvider;
      /** The organization's own deployment name. */
      modelId: string;
      deployment: AzureFoundryDeploymentModel;
    };

/** A capability's answer for one deployment, from its family's declaration. */
export const resolveAzureFoundryCapability = (
  { family, catalogModelId }: AzureFoundryDeploymentModel,
  capability: RuntimeCapability,
): CapabilityAnswer => {
  const { catalogProvider, capabilities } = AZURE_FOUNDRY_FAMILIES[family];
  return declaredAnswer({
    capability,
    declaration: capabilities[capability],
    model:
      catalogModelId === undefined
        ? undefined
        : { provider: catalogProvider, modelId: catalogModelId },
  });
};

const declaredAnswer = ({
  capability,
  declaration,
  model,
}: {
  capability: RuntimeCapability;
  declaration: CapabilityDeclaration;
  model: CatalogCapabilityTarget | undefined;
}): CapabilityAnswer => {
  if (declaration.status !== "per-model") {
    return declaration.status;
  }
  return model !== undefined && isPerModelCapability(capability)
    ? CATALOG_MODEL_CAPABILITY[capability](model)
    : declaration.unknownModel.status;
};

/**
 * What a role's task needs of its model, total over roles: the PDF role's
 * calls send a PDF as a `document` part and every other document as text, so
 * it needs PDF input; the other roles need nothing a deployment can lack.
 */
const ROLE_REQUIRED_CAPABILITIES = {
  fast: [],
  chat: [],
  reasoning: [],
  pdf: ["pdf-input"],
  browse: [],
} as const satisfies Record<ModelOverrideGroup, readonly RuntimeCapability[]>;

/** Whether a deployment can serve a role, from its family's declaration. */
export const azureFoundryDeploymentServesRole = (
  model: AzureFoundryDeploymentModel,
  role: ModelOverrideGroup,
): boolean =>
  ROLE_REQUIRED_CAPABILITIES[role].every(
    (capability: RuntimeCapability) =>
      resolveAzureFoundryCapability(model, capability) === "supported",
  );

/** A date stamp a provider appends to a model id (`-2025-04-14`, `-20250929`). */
const MODEL_ID_DATE_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/u;

/**
 * The catalog id of the model a deployment serves, from what the provider
 * reported at validation, or undefined when it names no model of the family's
 * catalog. A report that only repeats the deployment's name says nothing: the
 * name is the admin's choice, so it is never read as the model.
 */
export const azureFoundryCatalogModelId = ({
  family,
  deploymentName,
  servedModel,
}: {
  family: AzureFoundryModelFamily;
  deploymentName: string;
  servedModel: string | undefined;
}): string | undefined => {
  if (servedModel === undefined || servedModel === deploymentName) {
    return undefined;
  }
  const offered: readonly string[] =
    BYOK_MODEL_OPTIONS[AZURE_FOUNDRY_FAMILIES[family].catalogProvider];
  return [servedModel, servedModel.replace(MODEL_ID_DATE_SUFFIX, "")]
    .map(normalizeModelCatalogId)
    .find((candidate) => offered.includes(candidate));
};
