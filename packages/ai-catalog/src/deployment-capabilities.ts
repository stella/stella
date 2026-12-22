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
 * Whether an organization's model on its OpenAI-compatible server calls
 * tools, as the admin declared it: such servers do not report it, and a
 * model that cannot is refused for turns that offer tools.
 */
export const OPENAI_COMPATIBLE_TOOL_CALLING = [
  "supported",
  "unsupported",
] as const;

export type OpenAICompatibleToolCalling =
  (typeof OPENAI_COMPATIBLE_TOOL_CALLING)[number];

/**
 * Where a model on an OpenAI-compatible server starts its reply: in its
 * answer, or inside reasoning because its chat template opens a `<think>`
 * block in the prompt (the reply then closes it with `</think>`).
 */
export const OPENAI_COMPATIBLE_REPLY_STARTS = ["answer", "reasoning"] as const;

export type OpenAICompatibleReplyStart =
  (typeof OPENAI_COMPATIBLE_REPLY_STARTS)[number];

/**
 * What stella runs on an organization's OpenAI-compatible server (Chat
 * Completions), total over capabilities. The catalog knows none of its
 * models, so nothing is read per model: tool calling is the admin's
 * declaration (`OpenAICompatibleDeploymentModel`), and everything a server
 * may or may not accept is refused before dispatch or left to the server.
 * Images go through and a model without vision rejects them; Chat
 * Completions has no document part the servers share; reasoning effort and
 * replayed reasoning are not part of the shared surface; servers reuse a
 * shared prompt prefix on their own.
 */
export const OPENAI_COMPATIBLE_CAPABILITIES = {
  "streaming-tool-use": UNKNOWN,
  "structured-output": UNKNOWN,
  "image-input": UNKNOWN,
  "pdf-input": { status: "unsupported", reason: "unverified-on-endpoint" },
  "textual-document-input": {
    status: "unsupported",
    reason: "unverified-on-endpoint",
  },
  "reasoning-effort": {
    status: "unsupported",
    reason: "unverified-on-endpoint",
  },
  "reasoning-replay": { status: "unsupported", reason: "no-replay-provenance" },
  temperature: SUPPORTED,
  "prompt-caching": SUPPORTED,
  "deferred-service-tier": {
    status: "unsupported",
    reason: "endpoint-lacks-feature",
  },
  "catalog-output-limit": {
    status: "unsupported",
    reason: "unverified-on-endpoint",
  },
} as const satisfies CapabilityDeclarations;

/**
 * Capabilities no deployment has, whatever its provider or family: code that
 * serves deployments may rely on their absence. Declaring one of them fails
 * here until that code learns to serve it.
 */
type DeclaredForEveryFamily<
  TCapability extends RuntimeCapability,
  TStatus extends CapabilityDeclaration["status"],
> =
  | (typeof AZURE_FOUNDRY_FAMILIES)[AzureFoundryModelFamily]["capabilities"][TCapability]["status"]
  | (typeof OPENAI_COMPATIBLE_CAPABILITIES)[TCapability]["status"] extends TStatus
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
  provider: "azure_foundry";
  family: AzureFoundryModelFamily;
  /** The catalog id of the underlying model, when stella knows it. */
  catalogModelId: string | undefined;
};

/**
 * One model on an organization's OpenAI-compatible server as its
 * capabilities are read: what the admin declared for it.
 */
export type OpenAICompatibleDeploymentModel = {
  provider: "openai_compatible";
  toolCalling: OpenAICompatibleToolCalling;
  replyStart: OpenAICompatibleReplyStart;
  contextWindowTokens: number;
};

/** An organization's own model on a deployment provider. */
export type DeploymentModel =
  AzureFoundryDeploymentModel | OpenAICompatibleDeploymentModel;

true satisfies Exclude<
  TanStackDeploymentAIProvider,
  DeploymentModel["provider"]
> extends never
  ? true
  : never;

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
      deployment: DeploymentModel;
    };

/**
 * A capability's answer for one deployment: its Azure family's declaration,
 * or the OpenAI-compatible declaration with the admin's tool-calling answer.
 */
export const resolveDeploymentCapability = (
  model: DeploymentModel,
  capability: RuntimeCapability,
): CapabilityAnswer => {
  if (model.provider === "openai_compatible") {
    return capability === "streaming-tool-use"
      ? model.toolCalling
      : declaredAnswer({
          capability,
          declaration: OPENAI_COMPATIBLE_CAPABILITIES[capability],
          model: undefined,
        });
  }
  // Narrowed to the Azure branch: a further deployment provider fails to
  // compile here until it is handled above.
  const { catalogProvider, capabilities } =
    AZURE_FOUNDRY_FAMILIES[model.family];
  return declaredAnswer({
    capability,
    declaration: capabilities[capability],
    model:
      model.catalogModelId === undefined
        ? undefined
        : { provider: catalogProvider, modelId: model.catalogModelId },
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

/**
 * The provider whose request shape a deployment speaks: what the stream
 * contract reads its output ceiling and transcript rules from. An Azure
 * deployment speaks its family's provider, stop reasons included. An
 * OpenAI-compatible server speaks Chat Completions with `max_tokens`, the
 * request shape stella's Mistral adapter sends; its stream ends with Chat
 * Completions finish reasons, which the API decides on their own.
 */
export const deploymentWireProvider = (
  model: DeploymentModel,
): TanStackAIProvider =>
  model.provider === "openai_compatible"
    ? "mistral"
    : AZURE_FOUNDRY_FAMILIES[model.family].catalogProvider;

/** Whether a deployment can serve a role, from its declaration. */
export const deploymentServesRole = (
  model: DeploymentModel,
  role: ModelOverrideGroup,
): boolean =>
  ROLE_REQUIRED_CAPABILITIES[role].every(
    (capability: RuntimeCapability) =>
      resolveDeploymentCapability(model, capability) === "supported",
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
