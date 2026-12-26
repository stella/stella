import { panic } from "better-result";

import {
  AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN,
  AZURE_FOUNDRY_MAX_DEPLOYMENTS,
  BYOK_DEFAULT_MODELS,
  BYOK_MODEL_OPTIONS,
  DECISION_MODEL_CATALOG,
  DECISION_MODEL_PROVIDERS,
  inheritedOverrideGroup,
  isBYOKModelRoleSupported,
  isBYOKProviderRoleSupported,
  isOptionalModelOverrideGroup,
  isTanStackDeploymentAIProvider,
  MODEL_OVERRIDE_GROUPS,
  OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS,
  OPENAI_COMPATIBLE_MAX_MODELS,
  OPENAI_COMPATIBLE_MODEL_ID_PATTERN,
  resolveCurrentBYOKModelId,
  TANSTACK_DEPLOYMENT_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type {
  ModelOverrideGroup,
  OrganizationAIProvider,
  TanStackAIProvider,
  TanStackDeploymentAIProvider,
} from "@stll/ai-catalog";
import {
  AZURE_FOUNDRY_MODEL_FAMILIES,
  deploymentServesRole,
  OPENAI_COMPATIBLE_REPLY_STARTS,
  OPENAI_COMPATIBLE_TOOL_CALLING,
} from "@stll/ai-catalog/deployment-capabilities";
import type {
  AzureFoundryModelFamily,
  OpenAICompatibleReplyStart,
  OpenAICompatibleToolCalling,
} from "@stll/ai-catalog/deployment-capabilities";
import {
  azureFoundryEndpoint,
  openAICompatibleEndpoint,
} from "@stll/api-contract/organization-ai-endpoint";

import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";

const CATALOG_PROVIDER_LABELS = {
  google: "Google",
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  mistral: "Mistral",
  bedrock: "Bedrock",
} as const satisfies Record<TanStackAIProvider, string>;

export const PROVIDER_KEYS = keysOf(CATALOG_PROVIDER_LABELS);

/**
 * Every provider an organization can add. Azure AI Foundry and an
 * OpenAI-compatible server run the organization's own models, so they have no
 * catalog models: their model ids are the deployments or models listed on
 * their row.
 */
export const ORGANIZATION_PROVIDER_KEYS = [
  ...PROVIDER_KEYS,
  ...TANSTACK_DEPLOYMENT_AI_PROVIDERS,
] as const;

/**
 * The providers one row can hold: a pasted key, or an OpenAI-compatible
 * server with its base URL and models beside it. An Azure AI Foundry row
 * needs its deployment families, which the organization's AI settings page
 * edits; a stored Azure row still shows under its own name.
 */
export const KEY_ROW_PROVIDER_KEYS = [
  ...PROVIDER_KEYS,
  "openai_compatible",
] as const satisfies readonly ProviderValue[];

/**
 * How a provider is named: by its brand, which no locale translates, or by a
 * message for a provider named by what it is.
 */
type ProviderLabel =
  { kind: "brand"; name: string } | { kind: "message"; key: ProviderLabelKey };

/** The `organization.aiConfig` messages that name a provider. */
type ProviderLabelKey = "openAICompatible.provider";

/** Translates a provider's name from the `organization.aiConfig` messages. */
export type ProviderLabelTranslate = (key: ProviderLabelKey) => string;

const PROVIDER_LABELS = {
  google: { kind: "brand", name: CATALOG_PROVIDER_LABELS.google },
  anthropic: { kind: "brand", name: CATALOG_PROVIDER_LABELS.anthropic },
  openai: { kind: "brand", name: CATALOG_PROVIDER_LABELS.openai },
  openrouter: { kind: "brand", name: CATALOG_PROVIDER_LABELS.openrouter },
  mistral: { kind: "brand", name: CATALOG_PROVIDER_LABELS.mistral },
  bedrock: { kind: "brand", name: CATALOG_PROVIDER_LABELS.bedrock },
  azure_foundry: { kind: "brand", name: "Azure AI Foundry" },
  openai_compatible: { kind: "message", key: "openAICompatible.provider" },
} as const satisfies Record<OrganizationAIProvider, ProviderLabel>;

/** A provider's name in the reader's language. */
export const providerLabel = (
  provider: ProviderValue,
  translate: ProviderLabelTranslate,
): string => {
  const label: ProviderLabel = PROVIDER_LABELS[provider];
  switch (label.kind) {
    case "brand":
      return label.name;
    case "message":
      return translate(label.key);
    default:
      label satisfies never;
      return panic("Unhandled provider label");
  }
};

const MODEL_GROUP_DISPLAY_ORDER = {
  chat: 0,
  fast: 1,
  reasoning: 2,
  pdf: 3,
  browse: 4,
} as const satisfies Record<ModelOverrideGroup, number>;
export const ROLE_KEYS = MODEL_OVERRIDE_GROUPS.toSorted(
  (left, right) =>
    MODEL_GROUP_DISPLAY_ORDER[left] - MODEL_GROUP_DISPLAY_ORDER[right],
);

export type ProviderValue = (typeof ORGANIZATION_PROVIDER_KEYS)[number];
export type CatalogProviderValue = (typeof PROVIDER_KEYS)[number];
// The settings list every provider the API accepts, and nothing else.
true satisfies Exclude<OrganizationAIProvider, ProviderValue> extends never
  ? true
  : never;
true satisfies Exclude<ProviderValue, OrganizationAIProvider> extends never
  ? true
  : never;
// Azure's and the OpenAI-compatible server's rows and drafts are the only
// deployment-provider UI: another deployment provider needs its own fields
// before it can be offered.
true satisfies Exclude<
  TanStackDeploymentAIProvider,
  "azure_foundry" | "openai_compatible"
> extends never
  ? true
  : never;

type RegionValue = Extract<
  OrganizationAIConfig,
  { configured: true }
>["providers"][number]["region"];
export type RoleValue = (typeof ROLE_KEYS)[number];

type ProviderCredentialFields = {
  apiKey: string;
  apiKeyMasked?: string | undefined;
  /** Names the saved key without telling anything of it; its mask may be
   *  another key's too. */
  apiKeyId?: string | undefined;
  region: RegionValue;
  replacingKey: boolean;
  /**
   * `retype`: another admin moved the address under a key typed here, so the
   * address shown needs its key typed before a save.
   */
  keyEntry?: "retype" | undefined;
};

export type CatalogProviderDraft = ProviderCredentialFields & {
  provider: CatalogProviderValue;
  anthropicWorkspaceId?: string | undefined;
};

/**
 * What the API holds for an Azure row's deployments: `needs-validation` for a
 * configuration saved before deployments were validated, which loads but
 * cannot run until the admin lists them and saves; `unsaved` for a new row.
 */
type AzureDeploymentsStatus = "validated" | "needs-validation" | "unsaved";

/**
 * One deployment on an Azure row: its name exactly as in Azure (the model id
 * roles pick), the model family the admin says it serves, and the catalog
 * model the last validation found it serving, if any.
 */
export type AzureDeploymentDraft = {
  name: string;
  family: AzureFoundryModelFamily;
  catalogModelId?: string | undefined;
};

export const AZURE_DEPLOYMENT_FAMILIES = AZURE_FOUNDRY_MODEL_FAMILIES;

export type AzureFoundryProviderDraft = ProviderCredentialFields & {
  provider: "azure_foundry";
  endpoint: string;
  /** The address the saved key is for. */
  savedEndpoint?: string | undefined;
  deployments: readonly AzureDeploymentDraft[];
  savedDeployments: AzureDeploymentsStatus;
};

/**
 * What the API holds for an OpenAI-compatible server's models: `validated`
 * once a save found the server serving every one, `needs-validation` when
 * its stored address is no longer allowed and must be saved again, `unsaved`
 * for a new row.
 */
type OpenAICompatibleModelsStatus =
  "validated" | "needs-validation" | "unsaved";

/**
 * One model on an OpenAI-compatible server: the id the server serves it
 * under (the model id roles pick) and what the admin declares about it,
 * since such servers report neither. The context window is null while its
 * field is blank.
 */
export type OpenAICompatibleModelDraft = {
  id: string;
  toolCalling: OpenAICompatibleToolCalling;
  replyStart: OpenAICompatibleReplyStart;
  contextWindowTokens: number | null;
};

/**
 * An OpenAI-compatible server row. Its key is optional: an empty key field
 * saves the server without one, and, when a key is stored and the admin
 * chose to replace it, removes the stored key.
 */
export type OpenAICompatibleProviderDraft = ProviderCredentialFields & {
  provider: "openai_compatible";
  endpoint: string;
  /** The address the saved key is for. */
  savedEndpoint?: string | undefined;
  models: readonly OpenAICompatibleModelDraft[];
  savedModels: OpenAICompatibleModelsStatus;
};

export type ProviderCredentialDraft =
  | CatalogProviderDraft
  | AzureFoundryProviderDraft
  | OpenAICompatibleProviderDraft;

/**
 * What a configured provider offers to pick from: the catalog's models, an
 * Azure resource's listed deployments, or an OpenAI-compatible server's
 * listed models. Every draft is one.
 */
export type ProviderModelSource =
  | Pick<CatalogProviderDraft, "provider">
  | Pick<AzureFoundryProviderDraft, "provider" | "deployments">
  | Pick<OpenAICompatibleProviderDraft, "provider" | "models">;

// The API enforces the same limits from the same catalog constants; checking
// them here lets the row say what is wrong before a save round trip.
const AZURE_DEPLOYMENT_NAME_PATTERN = new RegExp(
  AZURE_FOUNDRY_DEPLOYMENT_NAME_PATTERN,
  "u",
);
export const AZURE_MAX_DEPLOYMENTS = AZURE_FOUNDRY_MAX_DEPLOYMENTS;

/** Why a typed deployment name cannot be added, or null when it can. */
export type AzureDeploymentNameIssue = "invalid" | "duplicate" | "limit";

export const azureDeploymentNameIssue = ({
  name,
  deployments,
}: {
  name: string;
  deployments: readonly AzureDeploymentDraft[];
}): AzureDeploymentNameIssue | null => {
  if (deployments.length >= AZURE_MAX_DEPLOYMENTS) {
    return "limit";
  }
  if (!AZURE_DEPLOYMENT_NAME_PATTERN.test(name)) {
    return "invalid";
  }
  return deployments.some((deployment) => deployment.name === name)
    ? "duplicate"
    : null;
};

const isAzureDraftComplete = (draft: AzureFoundryProviderDraft): boolean =>
  draft.endpoint.trim().length > 0 &&
  draft.deployments.length > 0 &&
  draft.deployments.length <= AZURE_MAX_DEPLOYMENTS &&
  new Set(draft.deployments.map(({ name }) => name)).size ===
    draft.deployments.length &&
  draft.deployments.every(({ name }) =>
    AZURE_DEPLOYMENT_NAME_PATTERN.test(name),
  );

/** A deployment's identity as saved: a family change is a change. */
const deploymentKey = ({ name, family }: AzureDeploymentDraft): string =>
  `${family}:${name}`;

const OPENAI_COMPATIBLE_ID_PATTERN = new RegExp(
  OPENAI_COMPATIBLE_MODEL_ID_PATTERN,
  "u",
);
export const OPENAI_COMPATIBLE_MODEL_LIMIT = OPENAI_COMPATIBLE_MAX_MODELS;

/** Why a typed model id cannot be added, or null when it can. */
export type OpenAICompatibleModelIdIssue = "invalid" | "duplicate" | "limit";

export const openAICompatibleModelIdIssue = ({
  id,
  models,
}: {
  id: string;
  models: readonly OpenAICompatibleModelDraft[];
}): OpenAICompatibleModelIdIssue | null => {
  if (models.length >= OPENAI_COMPATIBLE_MAX_MODELS) {
    return "limit";
  }
  if (!OPENAI_COMPATIBLE_ID_PATTERN.test(id)) {
    return "invalid";
  }
  return models.some((model) => model.id === id) ? "duplicate" : null;
};

/** Why a listed model's context window cannot be saved, or null. */
export type ContextWindowIssue = "missing" | "out-of-range";

export const contextWindowIssue = (
  tokens: number | null,
): ContextWindowIssue | null => {
  if (tokens === null) {
    return "missing";
  }
  return Number.isInteger(tokens) &&
    tokens >= OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.min &&
    tokens <= OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.max
    ? null
    : "out-of-range";
};

export const isOpenAICompatibleDraftComplete = (
  draft: OpenAICompatibleProviderDraft,
): boolean =>
  !needsKeyRetyped(draft) &&
  draft.endpoint.trim().length > 0 &&
  draft.models.length > 0 &&
  draft.models.length <= OPENAI_COMPATIBLE_MAX_MODELS &&
  new Set(draft.models.map(({ id }) => id)).size === draft.models.length &&
  draft.models.every(
    ({ id, contextWindowTokens }) =>
      OPENAI_COMPATIBLE_ID_PATTERN.test(id) &&
      contextWindowIssue(contextWindowTokens) === null,
  );

/** A model's identity as saved: any declared change is a change. */
const openAICompatibleModelKey = ({
  id,
  toolCalling,
  replyStart,
  contextWindowTokens,
}: OpenAICompatibleModelDraft): string =>
  `${id}:${toolCalling}:${replyStart}:${String(contextWindowTokens)}`;

/**
 * What a save does with a row's key. `awaited` and `missing` cannot be saved:
 * the first waits for the key of the address the row shows, or for the word
 * that it takes none; the second for a key its provider cannot do without.
 */
type ProviderKeyIntent =
  | { type: "keep" }
  | { type: "store"; apiKey: string }
  | { type: "none" }
  | { type: "awaited" }
  | { type: "missing" };

const providerKeyIntent = (
  draft: ProviderCredentialDraft,
): ProviderKeyIntent => {
  const apiKey = draft.apiKey.trim();
  if (apiKey.length > 0) {
    return { type: "store", apiKey };
  }
  if (draft.keyEntry === "retype") {
    return { type: "awaited" };
  }
  if (draft.apiKeyMasked !== undefined && !draft.replacingKey) {
    return { type: showsSavedAddress(draft) ? "keep" : "awaited" };
  }
  return { type: draft.provider === "openai_compatible" ? "none" : "missing" };
};

const hasKey = (draft: ProviderCredentialDraft): boolean => {
  const { type } = providerKeyIntent(draft);
  return type === "keep" || type === "store";
};

/** Whether a save of the row removes the saved key it shows. */
export const removesStoredKey = (draft: ProviderCredentialDraft): boolean =>
  draft.apiKeyMasked !== undefined && providerKeyIntent(draft).type === "none";

/** Whether a row waits for the key of the address it shows. */
export const needsKeyRetyped = (draft: ProviderCredentialDraft): boolean =>
  providerKeyIntent(draft).type === "awaited";

/** Whether a row shows a field for a key instead of its saved one. */
export const asksForKey = (draft: ProviderCredentialDraft): boolean =>
  providerKeyIntent(draft).type !== "keep";

/** The row without a key, for a server that takes none. */
export const withoutKey = (
  draft: OpenAICompatibleProviderDraft,
): OpenAICompatibleProviderDraft => ({
  ...draft,
  apiKey: "",
  replacingKey: true,
  keyEntry: undefined,
});

/**
 * Whether a row that asks for a key can go back to its saved one: only where
 * it shows the address the saved key is for.
 */
export const canKeepSavedKey = (draft: ProviderCredentialDraft): boolean =>
  draft.replacingKey &&
  draft.apiKeyMasked !== undefined &&
  showsSavedAddress(draft);

/** The row on its saved key again. */
export const withSavedKey = <Draft extends ProviderCredentialDraft>(
  draft: Draft,
): Draft => ({
  ...draft,
  apiKey: "",
  replacingKey: false,
  keyEntry: undefined,
});

/**
 * Whether a row holds what its check needs: a key, typed or saved, or for an
 * OpenAI-compatible server, which may take no key, its address and models.
 */
export const isProviderDraftReadyToCheck = (
  draft: ProviderCredentialDraft,
): boolean =>
  draft.provider === "openai_compatible"
    ? isOpenAICompatibleDraftComplete(draft)
    : hasKey(draft);

/**
 * Whether a draft stands for a provider the organization has saved. An
 * OpenAI-compatible server may be saved without a key, so its saved models
 * tell; every other saved provider has a key.
 */
export const isStoredProviderDraft = (
  draft: ProviderCredentialDraft,
): boolean =>
  draft.provider === "openai_compatible"
    ? draft.savedModels !== "unsaved"
    : draft.apiKeyMasked !== undefined;

const ENDPOINT_OF_PROVIDER = {
  azure_foundry: azureFoundryEndpoint,
  openai_compatible: openAICompatibleEndpoint,
} as const;

type AddressedDraft = Extract<ProviderCredentialDraft, { endpoint: string }>;

/** An address as the server stores it, or as typed while it is none. */
const normalizedAddress = (
  provider: AddressedDraft["provider"],
  endpoint: string,
): string => {
  const typed = endpoint.trim();
  const url = URL.parse(typed);
  const normalized = url === null ? null : ENDPOINT_OF_PROVIDER[provider](url);
  return normalized?.ok === true ? normalized.baseURL : typed;
};

const addressOf = (draft: ProviderCredentialDraft): string =>
  "endpoint" in draft ? normalizedAddress(draft.provider, draft.endpoint) : "";

const showsSavedAddress = (draft: ProviderCredentialDraft): boolean =>
  !("endpoint" in draft) ||
  (draft.savedEndpoint !== undefined &&
    addressOf(draft) ===
      normalizedAddress(draft.provider, draft.savedEndpoint));

type ProviderCredentialChangesOptions = {
  draft: ProviderCredentialDraft;
  stored: ProviderCredentialDraft | undefined;
};

export const hasUsableOpenAIKey = (
  providers: readonly ProviderCredentialDraft[],
): boolean =>
  providers.some((draft) => draft.provider === "openai" && hasKey(draft));

const normalizeWorkspaceId = (value: string | undefined) =>
  value?.trim() || undefined;

const haveProviderSettingsChanged = ({
  draft,
  stored,
}: ProviderCredentialChangesOptions): boolean => {
  if (draft.provider === "azure_foundry") {
    const saved = stored?.provider === "azure_foundry" ? stored : undefined;
    return (
      saved === undefined ||
      addressOf(draft) !== addressOf(saved) ||
      draft.deployments.map(deploymentKey).join("\n") !==
        saved.deployments.map(deploymentKey).join("\n")
    );
  }
  if (draft.provider === "openai_compatible") {
    const saved = stored?.provider === "openai_compatible" ? stored : undefined;
    return (
      saved === undefined ||
      (providerKeyIntent(draft).type === "none" &&
        saved.apiKeyMasked !== undefined) ||
      addressOf(draft) !== addressOf(saved) ||
      draft.models.map(openAICompatibleModelKey).join("\n") !==
        saved.models.map(openAICompatibleModelKey).join("\n")
    );
  }
  const saved =
    stored?.provider === "anthropic" ? stored.anthropicWorkspaceId : undefined;
  return (
    normalizeWorkspaceId(draft.anthropicWorkspaceId) !==
    normalizeWorkspaceId(saved)
  );
};

export const hasProviderCredentialChanges = (
  options: ProviderCredentialChangesOptions,
) => options.draft.apiKey.length > 0 || haveProviderSettingsChanged(options);

export type ModelSelection = {
  provider: ProviderValue;
  modelId: string;
};

export type RoleModelSelections = Record<RoleValue, ModelSelection | null>;
export type RoleModelOverrides = Partial<
  Record<RoleValue, ModelSelection | null>
>;

const isSameSelection = (
  selection: ModelSelection | null | undefined,
  saved: ModelSelection | null | undefined,
): boolean => {
  if (
    selection === undefined ||
    selection === null ||
    saved === undefined ||
    saved === null
  ) {
    return selection === saved;
  }
  return (
    selection.provider === saved.provider && selection.modelId === saved.modelId
  );
};

type RoleModelsComparisonOptions = {
  current: RoleModelOverrides;
  baseline: RoleModelOverrides;
};

export const haveSameRoleModelSelections = ({
  current,
  baseline,
}: RoleModelsComparisonOptions): boolean =>
  ROLE_KEYS.every((role) => isSameSelection(current[role], baseline[role]));

export type ModelOption = ModelSelection & {
  value: string;
};

type StoredAzureDeployments =
  | {
      status: "validated";
      deployments: readonly {
        name: string;
        family: AzureFoundryModelFamily;
        catalogModelId?: string | undefined;
      }[];
    }
  | { status: "needs-validation" };

type StoredOpenAICompatibleModels = {
  status: "validated" | "needs-validation";
  models: readonly {
    id: string;
    toolCalling: OpenAICompatibleToolCalling;
    replyStart: OpenAICompatibleReplyStart;
    contextWindowTokens: number;
  }[];
};

export type StoredProviderConfig = {
  anthropicWorkspaceId?: string | undefined;
  provider: string;
  apiKeyMasked?: string | undefined;
  apiKeyId?: string | undefined;
  endpoint?: string | undefined;
  deployments?: StoredAzureDeployments | undefined;
  openAICompatibleModels?: StoredOpenAICompatibleModels | undefined;
  region?: string | undefined;
};

export type StoredOverrideModels =
  | Partial<
      Record<
        RoleValue,
        | { provider?: string | undefined; modelId?: string | undefined }
        | null
        | undefined
      >
    >
  | null
  | undefined;

export type SerializedProviderConfig =
  | {
      provider: CatalogProviderValue;
      apiKey?: string;
      anthropicWorkspaceId?: string;
      region: RegionValue;
    }
  | {
      provider: "azure_foundry";
      apiKey?: string;
      endpoint?: string;
      deployments?: { name: string; family: AzureFoundryModelFamily }[];
      region: RegionValue;
    }
  | {
      provider: "openai_compatible";
      /** Absent keeps the stored key, null removes it. */
      apiKey?: string | null;
      endpoint?: string;
      models?: {
        id: string;
        toolCalling: OpenAICompatibleToolCalling;
        replyStart: OpenAICompatibleReplyStart;
        contextWindowTokens: number;
      }[];
    };

// Catalog data is the single source of truth in @stll/ai-catalog,
// shared with the API runtime. The `satisfies` guards also cross-check
// that the package's provider/role sets still match the UI's
// CatalogProviderValue/RoleValue — a divergence fails typecheck here.
const DEFAULT_MODELS_BY_PROVIDER = BYOK_DEFAULT_MODELS satisfies Record<
  CatalogProviderValue,
  Record<
    RoleValue,
    | { kind: "default"; modelId: string; rationaleKey: TranslationKey }
    | { kind: "unsupported" }
  >
>;

const MODEL_OPTIONS_BY_PROVIDER = BYOK_MODEL_OPTIONS satisfies Record<
  CatalogProviderValue,
  readonly string[]
>;

/**
 * Whether an OpenAI-compatible model serves a role, from what the admin
 * declared for it (`deploymentServesRole`). No role depends on the context
 * window, so a model whose window field is still blank is read at the
 * smallest window allowed, and a role keeps its pick while it is retyped.
 */
const openAICompatibleModelServesRole = (
  { toolCalling, replyStart, contextWindowTokens }: OpenAICompatibleModelDraft,
  role: RoleValue,
): boolean =>
  deploymentServesRole(
    {
      provider: "openai_compatible",
      toolCalling,
      replyStart,
      contextWindowTokens:
        contextWindowTokens ?? OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.min,
    },
    role,
  );

/**
 * Whether a provider can serve a role at all. Every Azure family serves
 * every role; which of an Azure row's deployments do is each one's family's
 * declaration (`getModelOptionsForRole`). An OpenAI-compatible server serves
 * a role when a model declared any way the admin can declare it does.
 */
export const isProviderRoleSupported = (
  provider: ProviderValue,
  role: RoleValue,
): boolean => {
  if (provider === "azure_foundry") {
    return true;
  }
  if (provider === "openai_compatible") {
    return OPENAI_COMPATIBLE_TOOL_CALLING.some((toolCalling) =>
      OPENAI_COMPATIBLE_REPLY_STARTS.some((replyStart) =>
        openAICompatibleModelServesRole(
          { id: "", toolCalling, replyStart, contextWindowTokens: null },
          role,
        ),
      ),
    );
  }
  return isBYOKProviderRoleSupported({ provider, role });
};

/**
 * A provider's default for a role: the catalog's model, `unsupported`, or
 * `deployment` for a deployment provider, whose admin picks one of the
 * models listed on its row.
 */
export const providerRoleDefault = (
  provider: ProviderValue,
  role: RoleValue,
) => {
  if (!isTanStackDeploymentAIProvider(provider)) {
    return DEFAULT_MODELS_BY_PROVIDER[provider][role];
  }
  return { kind: "deployment" } as const;
};

type DeploymentModelSource = Exclude<
  ProviderModelSource,
  Pick<CatalogProviderDraft, "provider">
>;

/** The model ids of a deployment provider's row that can serve a role. */
const deploymentModelsServingRole = (
  source: DeploymentModelSource,
  role: RoleValue,
): readonly string[] => {
  switch (source.provider) {
    case "azure_foundry":
      return source.deployments
        .filter((deployment) =>
          deploymentServesRole(
            {
              provider: "azure_foundry",
              family: deployment.family,
              catalogModelId: deployment.catalogModelId,
            },
            role,
          ),
        )
        .map(({ name }) => name);
    case "openai_compatible":
      return source.models
        .filter((model) => openAICompatibleModelServesRole(model, role))
        .map(({ id }) => id);
    default:
      source satisfies never;
      return panic("Unhandled deployment provider");
  }
};

/** Every model id listed on a deployment provider's row. */
const deploymentModelIds = (
  source: DeploymentModelSource,
): readonly string[] => {
  switch (source.provider) {
    case "azure_foundry":
      return source.deployments.map(({ name }) => name);
    case "openai_compatible":
      return source.models.map(({ id }) => id);
    default:
      source satisfies never;
      return panic("Unhandled deployment provider");
  }
};

const isDeploymentModelSource = (
  source: ProviderModelSource,
): source is DeploymentModelSource =>
  source.provider === "azure_foundry" ||
  source.provider === "openai_compatible";

/**
 * Whether a configured provider has a model for a role: a catalog provider
 * whose catalog serves it, or a deployment provider's row with a listed
 * model that does.
 */
export const isSourceRoleSupported = (
  source: ProviderModelSource,
  role: RoleValue,
): boolean =>
  isDeploymentModelSource(source)
    ? deploymentModelsServingRole(source, role).length > 0
    : isProviderRoleSupported(source.provider, role);

export const getModelOptionsForRole = ({
  source,
  role,
}: {
  source: ProviderModelSource;
  role: RoleValue;
}): readonly string[] => {
  if (!isProviderRoleSupported(source.provider, role)) {
    return [];
  }
  if (isDeploymentModelSource(source)) {
    return deploymentModelsServingRole(source, role);
  }
  const { provider } = source;
  return MODEL_OPTIONS_BY_PROVIDER[provider].filter((modelId) =>
    isBYOKModelRoleSupported({ provider, modelId, role }),
  );
};

export const isProviderValue = (value: string | null): value is ProviderValue =>
  value !== null &&
  ORGANIZATION_PROVIDER_KEYS.some((provider) => provider === value);

export function createProviderCredentialDraft(
  provider?: CatalogProviderValue,
): CatalogProviderDraft;
export function createProviderCredentialDraft(
  provider: "azure_foundry",
): AzureFoundryProviderDraft;
export function createProviderCredentialDraft(
  provider: "openai_compatible",
): OpenAICompatibleProviderDraft;
export function createProviderCredentialDraft(
  provider: ProviderValue,
): ProviderCredentialDraft;
export function createProviderCredentialDraft(
  provider: ProviderValue = "google",
): ProviderCredentialDraft {
  const credentials = {
    apiKey: "",
    region: "global",
    replacingKey: true,
  } as const;
  if (provider === "azure_foundry") {
    return {
      provider,
      ...credentials,
      endpoint: "",
      deployments: [],
      savedDeployments: "unsaved",
    };
  }
  if (provider === "openai_compatible") {
    return {
      provider,
      ...credentials,
      endpoint: "",
      models: [],
      savedModels: "unsaved",
    };
  }
  return { provider, ...credentials };
}

const storedRegion = (region: string | undefined): RegionValue =>
  region === "eu" || region === "ch" ? region : "global";

const draftFromStoredProvider = (
  providerConfig: StoredProviderConfig,
): ProviderCredentialDraft | null => {
  const { provider } = providerConfig;
  if (!isProviderValue(provider)) {
    return null;
  }
  if (provider === "azure_foundry") {
    const stored = providerConfig.deployments;
    return {
      provider,
      apiKey: "",
      apiKeyMasked: providerConfig.apiKeyMasked,
      apiKeyId: providerConfig.apiKeyId,
      endpoint: providerConfig.endpoint ?? "",
      savedEndpoint: providerConfig.endpoint ?? "",
      deployments:
        stored?.status === "validated"
          ? stored.deployments.map(({ name, family, catalogModelId }) => ({
              name,
              family,
              catalogModelId,
            }))
          : [],
      savedDeployments: stored?.status ?? "needs-validation",
      region: "global",
      replacingKey: false,
    };
  }
  if (provider === "openai_compatible") {
    const stored = providerConfig.openAICompatibleModels;
    return {
      provider,
      apiKey: "",
      apiKeyMasked: providerConfig.apiKeyMasked,
      apiKeyId: providerConfig.apiKeyId,
      endpoint: providerConfig.endpoint ?? "",
      savedEndpoint: providerConfig.endpoint ?? "",
      models: stored
        ? stored.models.map(
            ({ id, toolCalling, replyStart, contextWindowTokens }) => ({
              id,
              toolCalling,
              replyStart,
              contextWindowTokens,
            }),
          )
        : [],
      savedModels: stored?.status ?? "needs-validation",
      region: "global",
      replacingKey: false,
    };
  }
  return {
    provider,
    apiKey: "",
    apiKeyMasked: providerConfig.apiKeyMasked,
    apiKeyId: providerConfig.apiKeyId,
    anthropicWorkspaceId: providerConfig.anthropicWorkspaceId,
    region: storedRegion(providerConfig.region),
    replacingKey: false,
  };
};

export const providerDraftsFromStoredProviders = (
  providers: readonly StoredProviderConfig[] | undefined,
): ProviderCredentialDraft[] => {
  if (providers === undefined) {
    return [createProviderCredentialDraft()];
  }
  const drafts: ProviderCredentialDraft[] = [];
  for (const providerConfig of providers) {
    const draft = draftFromStoredProvider(providerConfig);
    if (draft !== null) {
      drafts.push(draft);
    }
  }
  return drafts.length > 0 ? drafts : [createProviderCredentialDraft()];
};

export const projectDefaultRoleModels = (
  defaultModels: OrganizationAIConfig["defaultModels"],
): RoleModelSelections => {
  const project = (
    selection: OrganizationAIConfig["defaultModels"][RoleValue],
  ): ModelSelection | null => {
    if (selection === null) {
      return null;
    }
    if (!isProviderValue(selection.provider)) {
      // The API also accepts custom providers that this settings picker does not offer.
      return null;
    }
    return { provider: selection.provider, modelId: selection.modelId };
  };
  return {
    chat: project(defaultModels.chat),
    fast: project(defaultModels.fast),
    reasoning: project(defaultModels.reasoning),
    pdf: project(defaultModels.pdf),
    browse: project(defaultModels.browse),
  };
};

export const projectProviderDefaultRoleModels = (
  providerDefaults: OrganizationAIConfig["providerDefaultModels"],
) =>
  providerDefaults.flatMap(({ provider, defaultModels }) =>
    isProviderValue(provider)
      ? [{ provider, defaultModels: projectDefaultRoleModels(defaultModels) }]
      : [],
  );

export type ProviderDefaultRoleModels = ReturnType<
  typeof projectProviderDefaultRoleModels
>;

type OfferedSelectionOptions = {
  selection: ModelSelection;
  role: RoleValue;
  providers: readonly ProviderModelSource[];
};

/**
 * Whether a configured provider offers this model for the role: a catalog
 * provider serves its role, an Azure row only its listed deployments.
 */
const isSelectionOffered = ({
  selection,
  role,
  providers,
}: OfferedSelectionOptions): boolean => {
  const source = providers.find(
    ({ provider }) => provider === selection.provider,
  );
  if (source === undefined || !isProviderRoleSupported(source.provider, role)) {
    return false;
  }
  return (
    !isDeploymentModelSource(source) ||
    deploymentModelsServingRole(source, role).includes(selection.modelId)
  );
};

type StoredSelection = NonNullable<
  NonNullable<StoredOverrideModels>[RoleValue]
>;

const offeredStoredSelection = ({
  selection,
  role,
  providers,
}: {
  selection: StoredSelection | undefined;
  role: RoleValue;
  providers: readonly ProviderModelSource[];
}): ModelSelection | null => {
  if (
    !selection?.provider ||
    !selection.modelId ||
    !isProviderValue(selection.provider)
  ) {
    return null;
  }
  // A retired model shows as its successor, the model the role runs on.
  const candidate = {
    provider: selection.provider,
    modelId: resolveCurrentBYOKModelId({
      provider: selection.provider,
      modelId: selection.modelId,
    }),
  };
  return isSelectionOffered({ selection: candidate, role, providers })
    ? candidate
    : null;
};

export const roleModelsFromOverrideModels = ({
  overrideModels,
  providers,
  defaultModels,
}: {
  overrideModels: StoredOverrideModels;
  providers: readonly ProviderModelSource[];
  defaultModels: RoleModelSelections;
}): RoleModelSelections => {
  if (!overrideModels) {
    return { ...defaultModels };
  }

  const entries: [RoleValue, ModelSelection | null][] = [];

  for (const role of ROLE_KEYS) {
    const selection = overrideModels[role];
    if (selection === null) {
      entries.push([role, null]);
      continue;
    }
    const offered = offeredStoredSelection({ selection, role, providers });
    if (offered !== null) {
      entries.push([role, offered]);
    }
  }

  const resolved: RoleModelSelections = {
    ...defaultModels,
    ...Object.fromEntries(entries),
  };
  // A role the admin never picked (a config saved before it existed) runs on
  // the role it inherits, as the server resolves it, so show that model.
  const inheritedEntries = ROLE_KEYS.flatMap((role) => {
    const inherited = inheritedOverrideGroup(role);
    return inherited !== null && overrideModels[role] === undefined
      ? [[role, resolved[inherited]] as const]
      : [];
  });
  return { ...resolved, ...Object.fromEntries(inheritedEntries) };
};

export const roleOverridesFromStoredModels = ({
  overrideModels,
  providers,
}: {
  overrideModels: StoredOverrideModels;
  providers: readonly ProviderModelSource[];
}): RoleModelOverrides => {
  const entries: [RoleValue, ModelSelection][] = [];
  for (const role of ROLE_KEYS) {
    const offered = offeredStoredSelection({
      selection: overrideModels?.[role] ?? undefined,
      role,
      providers,
    });
    if (offered !== null) {
      entries.push([role, offered]);
    }
  }
  return Object.fromEntries(entries);
};

/**
 * Roles the admin must pick a model for: no configured provider has a
 * catalog default for them, yet one serves them. That is an organization
 * whose only providers are Azure deployments, for every role that owns its
 * task (browse follows fast). An optional role (PDF) may stay unassigned,
 * as the API allows: its flows then report that no model serves them.
 */
export const rolesRequiringPick = (
  providers: readonly ProviderModelSource[],
): RoleValue[] =>
  ROLE_KEYS.filter(
    (role) =>
      inheritedOverrideGroup(role) === null &&
      !isOptionalModelOverrideGroup(role) &&
      providers.some(({ provider }) =>
        isProviderRoleSupported(provider, role),
      ) &&
      !providers.some(
        ({ provider }) =>
          providerRoleDefault(provider, role).kind === "default",
      ),
  );

/** Required roles (see `rolesRequiringPick`) the overrides leave unpicked. */
export const missingRequiredRolePicks = ({
  providers,
  overrides,
}: {
  providers: readonly ProviderModelSource[];
  overrides: RoleModelOverrides;
}): RoleValue[] =>
  rolesRequiringPick(providers).filter(
    (role) => (overrides[role] ?? null) === null,
  );

export const serializeRoleOverrides = ({
  providers,
  overrides,
}: {
  providers: readonly ProviderModelSource[];
  overrides: RoleModelOverrides;
}) => {
  const entries: [RoleValue, ModelSelection][] = [];
  for (const role of ROLE_KEYS) {
    if (!Object.hasOwn(overrides, role)) {
      continue;
    }
    const selection = overrides[role];
    if (
      !selection ||
      !isKnownModelSelectionForRole({ selection, role, providers })
    ) {
      return { kind: "invalid" } as const;
    }
    entries.push([role, normalizeModelSelection(selection)]);
  }
  if (missingRequiredRolePicks({ providers, overrides }).length > 0) {
    return { kind: "invalid" } as const;
  }
  return {
    kind: "valid",
    overrides: entries.length === 0 ? null : Object.fromEntries(entries),
  } as const;
};

export const retainRoleOverridesForProviders = ({
  providers,
  overrides,
}: {
  providers: readonly ProviderModelSource[];
  overrides: RoleModelOverrides;
}): RoleModelOverrides => {
  const entries: [RoleValue, ModelSelection | null][] = [];
  for (const role of ROLE_KEYS) {
    const selection = overrides[role];
    if (
      selection !== undefined &&
      isOverrideOffered({ selection, role, providers })
    ) {
      entries.push([role, selection]);
    }
  }
  return Object.fromEntries(entries);
};

type OverrideOfferedOptions = {
  selection: ModelSelection | null;
  role: RoleValue;
  providers: readonly ProviderModelSource[];
};

/** Whether the providers allow a role's pick, or its missing pick (null). */
const isOverrideOffered = ({
  selection,
  role,
  providers,
}: OverrideOfferedOptions): boolean =>
  selection === null
    ? providers.some((source) => isSourceRoleSupported(source, role))
    : isSelectionOffered({ selection, role, providers });

type AIConfigDrafts = {
  providers: readonly ProviderCredentialDraft[];
  roleModels: RoleModelOverrides;
};

type RebaseAIConfigDraftsOptions = {
  /** What the drafts started from. */
  base: AIConfigDrafts;
  current: AIConfigDrafts;
  /** What is stored now. */
  stored: AIConfigDrafts;
};

type ProviderRowVersions<Edit extends ProviderCredentialDraft> = {
  /** The row the edit started from. */
  base: ProviderCredentialDraft;
  edit: Edit;
  stored: ProviderCredentialDraft;
};

type SavedKey = Pick<ProviderCredentialFields, "apiKeyMasked" | "apiKeyId">;

/**
 * Whether a row's saved key is known to be the one it had. Two keys without an
 * id are not: a mask alone cannot tell them apart.
 */
const hasSameSavedKey = (row: SavedKey, before: SavedKey): boolean =>
  row.apiKeyMasked !== undefined &&
  before.apiKeyMasked !== undefined &&
  row.apiKeyId !== undefined &&
  row.apiKeyId === before.apiKeyId;

/** Whether what is stored now is all as the member saw it, its key included. */
const isStoredAsSeen = <Stored extends SavedKey>(
  stored: Stored,
  before: Stored,
): boolean =>
  JSON.stringify(stored) === JSON.stringify(before) &&
  (stored.apiKeyMasked === undefined || hasSameSavedKey(stored, before));

/**
 * The row's key over the one stored now. A key belongs to the address it was
 * entered for: one typed here is asked for again when another admin moved the
 * address under it, as a stored one is wherever the row shows another address
 * (`needsKeyRetyped`). Giving up a stored key reaches only the key the member
 * saw.
 */
const mergeKey = ({
  base,
  edit,
  stored,
}: ProviderRowVersions<ProviderCredentialDraft>): Pick<
  ProviderCredentialFields,
  "apiKey" | "replacingKey" | "keyEntry"
> => {
  const address =
    addressOf(edit) === addressOf(base) ? addressOf(stored) : addressOf(edit);
  const sameKey = hasSameSavedKey(stored, base);
  const keyTyped = edit.apiKey.trim().length > 0;
  const retype = keyTyped
    ? address !== addressOf(edit)
    : edit.keyEntry === "retype";
  if (retype) {
    return { apiKey: "", replacingKey: true, keyEntry: "retype" };
  }
  return {
    apiKey: keyTyped ? edit.apiKey : "",
    replacingKey: keyTyped || (sameKey && edit.replacingKey),
    keyEntry: undefined,
  };
};

/** One provider edited here and changed in store: field by field, the
 *  member's change where they made one, what is stored now elsewhere. */
const mergeProviderRow = ({
  base,
  edit,
  stored,
}: ProviderRowVersions<ProviderCredentialDraft>): ProviderCredentialDraft => {
  const key = mergeKey({ base, edit, stored });
  const endpoint = <Row extends AddressedDraft>(
    before: Row,
    after: Row,
    now: Row,
  ) => (addressOf(after) === addressOf(before) ? now.endpoint : after.endpoint);
  switch (edit.provider) {
    case "azure_foundry": {
      if (
        base.provider !== edit.provider ||
        stored.provider !== edit.provider
      ) {
        return panic("Provider rows of different providers cannot be merged");
      }
      return {
        ...stored,
        ...key,
        endpoint: endpoint(base, edit, stored),
        deployments:
          edit.deployments.map(deploymentKey).join("\n") ===
          base.deployments.map(deploymentKey).join("\n")
            ? stored.deployments
            : edit.deployments,
      };
    }
    case "openai_compatible": {
      if (
        base.provider !== edit.provider ||
        stored.provider !== edit.provider
      ) {
        return panic("Provider rows of different providers cannot be merged");
      }
      return {
        ...stored,
        ...key,
        endpoint: endpoint(base, edit, stored),
        models:
          edit.models.map(openAICompatibleModelKey).join("\n") ===
          base.models.map(openAICompatibleModelKey).join("\n")
            ? stored.models
            : edit.models,
      };
    }
    case "anthropic":
    case "bedrock":
    case "google":
    case "mistral":
    case "openai":
    case "openrouter": {
      if ("endpoint" in base || "endpoint" in stored) {
        return panic("Provider rows of different providers cannot be merged");
      }
      return {
        ...stored,
        ...key,
        region: edit.region === base.region ? stored.region : edit.region,
        anthropicWorkspaceId:
          normalizeWorkspaceId(edit.anthropicWorkspaceId) ===
          normalizeWorkspaceId(base.anthropicWorkspaceId)
            ? stored.anthropicWorkspaceId
            : edit.anthropicWorkspaceId,
      };
    }
    default:
      edit satisfies never;
      return panic("Unhandled provider row");
  }
};

/** An edited row whose provider someone else removed: added anew on a save. */
const asUnsavedRow = (
  edit: ProviderCredentialDraft,
): ProviderCredentialDraft => {
  const key = {
    apiKeyMasked: undefined,
    apiKeyId: undefined,
    replacingKey: true,
    keyEntry: undefined,
  };
  switch (edit.provider) {
    case "azure_foundry":
      return {
        ...edit,
        ...key,
        savedEndpoint: undefined,
        savedDeployments: "unsaved",
      };
    case "openai_compatible":
      return {
        ...edit,
        ...key,
        savedEndpoint: undefined,
        savedModels: "unsaved",
      };
    case "anthropic":
    case "bedrock":
    case "google":
    case "mistral":
    case "openai":
    case "openrouter":
      return { ...edit, ...key };
    default:
      edit satisfies never;
      return panic("Unhandled provider row");
  }
};

/**
 * The member's edits over a configuration that changed since they began:
 * everything stored now, with the fields, removals and models they changed
 * themselves in place of it. A provider they removed comes back when someone
 * else changed it meanwhile.
 */
export const rebaseAIConfigDrafts = ({
  base,
  current,
  stored,
}: RebaseAIConfigDraftsOptions): {
  providers: ProviderCredentialDraft[];
  roleModels: RoleModelOverrides;
} => {
  const rowOf = (
    { providers: rows }: AIConfigDrafts,
    provider: ProviderValue,
  ) => rows.find((row) => row.provider === provider);
  const baseRowOf = (provider: ProviderValue) =>
    rowOf(base, provider) ?? createProviderCredentialDraft(provider);
  const providers: ProviderCredentialDraft[] = [];
  for (const row of stored.providers) {
    const edit = rowOf(current, row.provider);
    if (edit !== undefined) {
      providers.push(
        mergeProviderRow({
          base: baseRowOf(row.provider),
          edit,
          stored: row,
        }),
      );
      continue;
    }
    const before = rowOf(base, row.provider);
    const removed = before !== undefined && isStoredAsSeen(row, before);
    if (!removed) {
      providers.push(row);
    }
  }
  for (const edit of current.providers) {
    const before = baseRowOf(edit.provider);
    if (
      rowOf(stored, edit.provider) === undefined &&
      (edit.region !== before.region ||
        hasProviderCredentialChanges({ draft: edit, stored: before }))
    ) {
      providers.push(asUnsavedRow(edit));
    }
  }
  return {
    providers,
    roleModels: retainRoleOverridesForProviders({
      providers,
      overrides: Object.fromEntries(
        ROLE_KEYS.map((role) => [
          role,
          rebaseRoleModel({ role, base, current, stored, providers }),
        ]),
      ),
    }),
  };
};

type RebaseRoleModelOptions = RebaseAIConfigDraftsOptions & {
  role: RoleValue;
  /** The merged providers, which say what a role can run on. */
  providers: readonly ProviderCredentialDraft[];
};

/**
 * One role's model: the member's own pick while a provider still offers it,
 * else what is stored now. A role left without a pick follows what is stored
 * too, unless the member reset it and nobody changed it since: a pick that
 * went with a removed provider is no reset.
 */
const rebaseRoleModel = ({
  role,
  base: { roleModels: before },
  current,
  stored: { roleModels: now },
  providers,
}: RebaseRoleModelOptions): ModelSelection | null | undefined => {
  const pick = current.roleModels[role];
  if (isSameSelection(pick, before[role])) {
    return now[role];
  }
  if (pick !== undefined) {
    return isOverrideOffered({ selection: pick, role, providers })
      ? pick
      : now[role];
  }
  const dropped = before[role];
  const wasReset =
    dropped !== undefined &&
    isOverrideOffered({
      selection: dropped,
      role,
      providers: current.providers,
    });
  return wasReset && isSameSelection(now[role], dropped)
    ? undefined
    : now[role];
};

export const encodeModelSelection = ({
  provider,
  modelId,
}: ModelSelection): string => `${provider}::${modelId}`;

export const decodeModelSelection = (value: string): ModelSelection | null => {
  const [providerRaw, ...modelParts] = value.split("::");
  const modelId = modelParts.join("::");

  if (!providerRaw || !isProviderValue(providerRaw) || !modelId) {
    return null;
  }

  return { provider: providerRaw, modelId };
};

const modelIdsOffered = (
  source: ProviderModelSource,
  role: RoleValue | undefined,
): readonly string[] => {
  if (role !== undefined) {
    return getModelOptionsForRole({ source, role });
  }
  return isDeploymentModelSource(source)
    ? deploymentModelIds(source)
    : MODEL_OPTIONS_BY_PROVIDER[source.provider];
};

export const getAvailableModelOptions = (
  providers: readonly ProviderModelSource[],
  role?: RoleValue,
): ModelOption[] => {
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  for (const source of providers) {
    for (const modelId of modelIdsOffered(source, role)) {
      const option = {
        provider: source.provider,
        modelId,
      };
      const value = encodeModelSelection(option);
      if (seen.has(value)) {
        continue;
      }
      seen.add(value);
      options.push({ ...option, value });
    }
  }

  return options;
};

export const getRolePickerRows = ({
  providers,
  roleModels,
}: {
  providers: readonly ProviderModelSource[];
  roleModels: RoleModelSelections;
}) =>
  ROLE_KEYS.map((role) => ({
    modelOptions: getAvailableModelOptions(providers, role),
    role,
    selection: roleModels[role],
    value: roleModels[role] ? encodeModelSelection(roleModels[role]) : "",
  }));

/** Whether the selection names a model in stella's catalog. */
export const isKnownModelSelection = (
  selection: ModelSelection | null,
): boolean => {
  if (!selection || isTanStackDeploymentAIProvider(selection.provider)) {
    return false;
  }
  const knownModels: readonly string[] =
    MODEL_OPTIONS_BY_PROVIDER[selection.provider];
  return knownModels.includes(selection.modelId);
};

export const isKnownModelSelectionForRole = ({
  selection,
  role,
  providers,
}: {
  selection: ModelSelection | null;
  role: RoleValue;
  providers: readonly ProviderModelSource[];
}): boolean => {
  if (!selection) {
    return false;
  }
  const source = providers.find(
    ({ provider }) => provider === selection.provider,
  );
  return (
    source !== undefined &&
    getModelOptionsForRole({ source, role }).includes(selection.modelId)
  );
};

export const serializeOverrideModels = ({
  providers,
  roleModels,
}: {
  providers: readonly ProviderModelSource[];
  roleModels: RoleModelSelections;
}): Record<RoleValue, ModelSelection> | null => {
  if (providers.length === 0) {
    return null;
  }

  const chat = roleModels.chat;
  const fast = roleModels.fast;
  const reasoning = roleModels.reasoning;
  const pdf = roleModels.pdf;
  const browse = roleModels.browse;

  if (!(chat && fast && reasoning && pdf && browse)) {
    return null;
  }

  const selections = { chat, fast, reasoning, pdf, browse } satisfies Record<
    RoleValue,
    ModelSelection
  >;
  for (const role of ROLE_KEYS) {
    if (
      !isKnownModelSelectionForRole({
        selection: selections[role],
        role,
        providers,
      })
    ) {
      return null;
    }
  }

  return {
    chat: normalizeModelSelection(chat),
    fast: normalizeModelSelection(fast),
    reasoning: normalizeModelSelection(reasoning),
    pdf: normalizeModelSelection(pdf),
    browse: normalizeModelSelection(browse),
  };
};

/**
 * The providers a row's picker offers: those in `offered` (the settings page
 * offers every provider, the compact editors only the catalog's) that no
 * other row uses, plus the row's own provider.
 */
export const getAvailableProviderKeys = ({
  currentProvider,
  offered,
  providers,
}: {
  currentProvider?: ProviderValue | undefined;
  offered: readonly ProviderValue[];
  providers: readonly ProviderCredentialDraft[];
}): ProviderValue[] => {
  const usedProviders = new Set<ProviderValue>();
  for (const providerDraft of providers) {
    if (providerDraft.provider !== currentProvider) {
      usedProviders.add(providerDraft.provider);
    }
  }

  return ORGANIZATION_PROVIDER_KEYS.filter(
    (provider) =>
      (provider === currentProvider || offered.includes(provider)) &&
      !usedProviders.has(provider),
  );
};

export const getProviderValues = (
  providers: readonly ProviderCredentialDraft[],
): ProviderValue[] => providers.map((providerDraft) => providerDraft.provider);

/** The key a save sends: absent keeps the stored one. */
const serializeKey = (draft: ProviderCredentialDraft): { apiKey?: string } => {
  const intent = providerKeyIntent(draft);
  switch (intent.type) {
    case "keep":
      return {};
    case "store":
      return { apiKey: intent.apiKey };
    case "none":
    case "awaited":
    case "missing":
      // Saving is offered only once every row's key is settled
      // (`hasUsableProviderDrafts`).
      return panic("A provider was serialized without its key");
    default:
      intent satisfies never;
      return panic("Unhandled provider key intent");
  }
};

export const serializeOpenAICompatibleModel = ({
  id,
  toolCalling,
  replyStart,
  contextWindowTokens,
}: OpenAICompatibleModelDraft) => {
  if (contextWindowTokens === null) {
    // Saving is offered only once every listed model is complete
    // (`hasUsableProviderDrafts`).
    return panic("OpenAI-compatible model serialized without a context window");
  }
  return { id, toolCalling, replyStart, contextWindowTokens };
};

const serializeProviderDraft = (
  providerDraft: ProviderCredentialDraft,
): SerializedProviderConfig => {
  if (providerDraft.provider === "openai_compatible") {
    const endpoint = providerDraft.endpoint.trim();
    return {
      provider: providerDraft.provider,
      ...(providerKeyIntent(providerDraft).type === "none"
        ? { apiKey: null }
        : serializeKey(providerDraft)),
      ...(endpoint ? { endpoint } : {}),
      ...(providerDraft.models.length > 0
        ? { models: providerDraft.models.map(serializeOpenAICompatibleModel) }
        : {}),
    };
  }
  if (providerDraft.provider === "azure_foundry") {
    const endpoint = providerDraft.endpoint.trim();
    return {
      provider: providerDraft.provider,
      ...serializeKey(providerDraft),
      ...(endpoint ? { endpoint } : {}),
      ...(providerDraft.deployments.length > 0
        ? {
            deployments: providerDraft.deployments.map(({ name, family }) => ({
              name,
              family,
            })),
          }
        : {}),
      region: providerDraft.region,
    };
  }
  return {
    provider: providerDraft.provider,
    ...serializeKey(providerDraft),
    ...(providerDraft.provider === "anthropic" &&
    providerDraft.anthropicWorkspaceId !== undefined
      ? { anthropicWorkspaceId: providerDraft.anthropicWorkspaceId.trim() }
      : {}),
    region: providerDraft.region,
  };
};

export const serializeProviderDrafts = (
  providers: readonly ProviderCredentialDraft[],
): SerializedProviderConfig[] => providers.map(serializeProviderDraft);

export const getNextAvailableProvider = ({
  offered,
  providers,
}: {
  offered: readonly ProviderValue[];
  providers: readonly ProviderCredentialDraft[];
}): ProviderValue | null =>
  offered.find(
    (provider) =>
      !providers.some((providerDraft) => providerDraft.provider === provider),
  ) ?? null;

export const hasUsableProviderDrafts = (
  providers: readonly ProviderCredentialDraft[],
): boolean => {
  if (providers.length === 0) {
    return false;
  }

  const seenProviders = new Set<ProviderValue>();

  for (const providerDraft of providers) {
    if (seenProviders.has(providerDraft.provider)) {
      return false;
    }
    seenProviders.add(providerDraft.provider);

    if (providerDraft.provider === "openai_compatible") {
      // The server may take no key, so only its address and models decide.
      if (!isOpenAICompatibleDraftComplete(providerDraft)) {
        return false;
      }
      continue;
    }
    if (!hasKey(providerDraft)) {
      return false;
    }
    if (
      providerDraft.provider === "azure_foundry" &&
      !isAzureDraftComplete(providerDraft)
    ) {
      return false;
    }
  }

  return true;
};

const normalizeModelSelection = ({
  provider,
  modelId,
}: ModelSelection): ModelSelection => ({
  provider,
  modelId,
});

/**
 * The decision model: a non-generative model that answers typed questions
 * (a choice from N, yes/no, a score) with probabilities. It sits beside the
 * generative roles with its own provider and optional separate key, and merges on its own terms:
 * an absent field keeps what is stored, `null` clears it, an object replaces it.
 */

type ConfiguredAIConfig = Extract<OrganizationAIConfig, { configured: true }>;

/** The stored decision model, as `GET /ai-config` reports it. */
export type StoredDecisionModel = NonNullable<ConfiguredAIConfig["decision"]>;

export const DECISION_PROVIDER_KEYS = DECISION_MODEL_PROVIDERS;
export type DecisionProviderValue = (typeof DECISION_PROVIDER_KEYS)[number];
true satisfies Exclude<
  StoredDecisionModel["provider"],
  DecisionProviderValue
> extends never
  ? true
  : never;

type DecisionSelection =
  | { provider: "typesafe"; apiKey: string; modelId: string }
  | {
      provider: "openai";
      apiKey: string;
      modelId: string;
      region: "eu" | "global";
      keyMode: "reuse" | "override";
      /**
       * `retype`: two admins changed the separate key and the region apart
       * from each other, so the region shown needs its key typed.
       */
      keyEntry?: "retype" | undefined;
    };

type DecisionModelEdit = { kind: "set" } & DecisionSelection;

export type DecisionModelState =
  { kind: "untouched" } | { kind: "cleared" } | DecisionModelEdit;

type SerializedDecisionModel =
  | {
      provider: "typesafe";
      apiKey?: string;
      modelId: string;
    }
  | {
      provider: "openai";
      apiKey?: string | null;
      modelId: string;
      region: "eu" | "global";
    }
  | null
  | undefined;

export const serializeDecisionModel = (
  state: DecisionModelState,
): SerializedDecisionModel => {
  switch (state.kind) {
    case "untouched":
      return undefined;
    case "cleared":
      return null;
    case "set": {
      const apiKey = state.apiKey.trim();
      const replacementKey = apiKey ? { apiKey } : {};
      switch (state.provider) {
        case "typesafe":
          return {
            provider: state.provider,
            ...replacementKey,
            modelId: state.modelId.trim(),
          };
        case "openai":
          return {
            provider: state.provider,
            ...(state.keyMode === "reuse" ? { apiKey: null } : replacementKey),
            region: state.region,
            modelId: state.modelId.trim(),
          };
        default:
          state satisfies never;
          return panic("Unhandled decision model provider");
      }
    }
    default:
      state satisfies never;
      return panic("Unhandled decision model state");
  }
};

type DecisionModelDraft = DecisionSelection & {
  apiKeyMasked?: string | undefined;
};
type DecisionModelViewOptions = {
  state: DecisionModelState;
  stored: StoredDecisionModel | null | undefined;
  hasOpenAIKey?: boolean;
};

export const decisionModelDraft = ({
  state,
  stored,
}: DecisionModelViewOptions): DecisionModelDraft | null => {
  switch (state.kind) {
    case "untouched":
      if (!stored) {
        return null;
      }
      return stored.provider === "openai"
        ? {
            provider: "openai",
            apiKey: "",
            apiKeyMasked: stored.apiKeyMasked,
            modelId: stored.modelId,
            region: stored.region,
            keyMode: stored.apiKeyMasked ? "override" : "reuse",
          }
        : {
            provider: "typesafe",
            apiKey: "",
            apiKeyMasked: stored.apiKeyMasked,
            modelId: stored.modelId,
          };
    case "cleared":
      return null;
    case "set": {
      const masked =
        stored?.provider === state.provider &&
        !(state.provider === "openai" && state.keyMode === "reuse")
          ? { apiKeyMasked: stored.apiKeyMasked }
          : {};
      return state.provider === "openai"
        ? {
            provider: state.provider,
            apiKey: state.apiKey,
            modelId: state.modelId,
            region: state.region,
            keyMode: state.keyMode,
            keyEntry: state.keyEntry,
            ...masked,
          }
        : {
            provider: state.provider,
            apiKey: state.apiKey,
            modelId: state.modelId,
            ...masked,
          };
    }
    default:
      state satisfies never;
      return panic("Unhandled decision model state");
  }
};

export const createDecisionModelState = (
  provider: DecisionProviderValue = "typesafe",
  hasOpenAIKey = true,
): DecisionModelEdit =>
  provider === "openai"
    ? {
        kind: "set",
        provider,
        apiKey: "",
        modelId: DECISION_MODEL_CATALOG.openai.defaultModelId,
        region: "eu",
        keyMode: hasOpenAIKey ? "reuse" : "override",
      }
    : {
        kind: "set",
        provider,
        apiKey: "",
        modelId: DECISION_MODEL_CATALOG.typesafe.defaultModelId,
      };

export const hasUsableDecisionModel = ({
  state,
  stored,
  hasOpenAIKey = false,
}: DecisionModelViewOptions): boolean => {
  if (
    state.kind === "untouched" &&
    stored?.provider === "openai" &&
    stored.apiKeyMasked === undefined
  ) {
    return hasOpenAIKey;
  }
  if (state.kind !== "set") {
    return true;
  }
  if (!state.modelId.trim()) {
    return false;
  }
  if (state.provider === "openai" && state.keyMode === "reuse") {
    return hasOpenAIKey;
  }
  if (needsDecisionKeyRetyped(state)) {
    return false;
  }
  return (
    state.apiKey.trim().length > 0 ||
    (stored?.provider === state.provider && stored.apiKeyMasked !== undefined)
  );
};

/** Whether the decision model waits for the key of the region it shows. */
export const needsDecisionKeyRetyped = (
  selection: DecisionSelection,
): boolean =>
  selection.provider === "openai" &&
  selection.keyMode === "override" &&
  selection.keyEntry === "retype" &&
  selection.apiKey.trim().length === 0;

/** Whether a decision model that asks for its key can go back to the saved
 *  one: the region shown is the one that key is for. */
export const canKeepSavedDecisionKey = ({
  state,
  stored,
}: Pick<DecisionModelViewOptions, "state" | "stored">): boolean =>
  state.kind === "set" &&
  needsDecisionKeyRetyped(state) &&
  stored?.provider === "openai" &&
  stored.apiKeyMasked !== undefined &&
  state.provider === "openai" &&
  state.region === stored.region;

/** Whether the decision model stored now is the one the member saw. */
export const isDecisionModelAsSeen = (
  stored: StoredDecisionModel,
  before: StoredDecisionModel | null,
): boolean => before !== null && isStoredAsSeen(stored, before);

type RebaseDecisionModelOptions = {
  /** The decision model the edit started from. */
  base: StoredDecisionModel | null;
  state: DecisionModelState;
  /** The decision model stored now. */
  stored: StoredDecisionModel | null;
};

/**
 * The member's edit of the decision model over the one stored now, field by
 * field. A provider the member chose stands whole; an edit of a provider
 * another admin replaced, or a removal of a model they changed, gives way to
 * what is stored now.
 */
export const rebaseDecisionModel = ({
  base,
  state,
  stored,
}: RebaseDecisionModelOptions): DecisionModelState => {
  switch (state.kind) {
    case "untouched":
      return state;
    case "cleared":
      return stored !== null && isDecisionModelAsSeen(stored, base)
        ? state
        : { kind: "untouched" };
    case "set":
      break;
    default:
      state satisfies never;
      return panic("Unhandled decision model state");
  }
  if (stored === null) {
    return state;
  }
  if (stored.provider !== state.provider) {
    return base?.provider === state.provider ? { kind: "untouched" } : state;
  }
  const modelId = (before: string) =>
    state.modelId === before ? stored.modelId : state.modelId;
  if (state.provider === "typesafe" || stored.provider === "typesafe") {
    return {
      kind: "set",
      provider: "typesafe",
      apiKey: state.apiKey,
      modelId: modelId(
        base?.provider === "typesafe"
          ? base.modelId
          : DECISION_MODEL_CATALOG.typesafe.defaultModelId,
      ),
    };
  }
  return rebaseOpenAIDecisionModel({
    before:
      base?.provider === "openai"
        ? base
        : {
            modelId: DECISION_MODEL_CATALOG.openai.defaultModelId,
            region: "eu",
          },
    edit: state,
    modelId,
    stored,
  });
};

type OpenAIDecisionModel = Extract<StoredDecisionModel, { provider: "openai" }>;

type RebaseOpenAIDecisionModelOptions = {
  before: Omit<OpenAIDecisionModel, "provider">;
  edit: Extract<DecisionModelEdit, { provider: "openai" }>;
  modelId: (before: string) => string;
  stored: OpenAIDecisionModel;
};

/** A separate key belongs to the region it was entered for, as a provider's
 *  key does to its address. */
const rebaseOpenAIDecisionModel = ({
  before,
  edit,
  modelId,
  stored,
}: RebaseOpenAIDecisionModelOptions): DecisionModelEdit => {
  const merged = {
    kind: "set",
    provider: "openai",
    modelId: modelId(before.modelId),
    region: edit.region === before.region ? stored.region : edit.region,
  } as const;
  const keyTyped = edit.apiKey.trim().length > 0;
  const sameKey = hasSameSavedKey(stored, before);
  const hadOwnKey = before.apiKeyMasked !== undefined;
  const hasOwnKey = stored.apiKeyMasked !== undefined;
  // Turning to the shared key gives up only the separate key the member saw.
  const reuses =
    edit.keyMode === "reuse"
      ? !hasOwnKey || sameKey
      : hadOwnKey && !hasOwnKey && !keyTyped && edit.keyEntry !== "retype";
  if (reuses) {
    return { ...merged, apiKey: "", keyMode: "reuse" };
  }
  const retype = keyTyped
    ? merged.region !== edit.region
    : edit.keyEntry === "retype" ||
      (hasOwnKey && !sameKey && merged.region !== stored.region);
  return {
    ...merged,
    apiKey: keyTyped && !retype ? edit.apiKey : "",
    keyMode: "override",
    ...(retype ? { keyEntry: "retype" } : {}),
  };
};
