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
  MODEL_OVERRIDE_GROUPS,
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
  azureFoundryDeploymentServesRole,
} from "@stll/ai-catalog/deployment-capabilities";
import type { AzureFoundryModelFamily } from "@stll/ai-catalog/deployment-capabilities";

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
 * Every provider an organization can add. Azure AI Foundry runs the
 * organization's own deployments, so it has no catalog models: its model ids
 * are the deployment names listed on its row.
 */
export const ORGANIZATION_PROVIDER_KEYS = [
  ...PROVIDER_KEYS,
  ...TANSTACK_DEPLOYMENT_AI_PROVIDERS,
] as const;

export const PROVIDER_LABELS = {
  ...CATALOG_PROVIDER_LABELS,
  azure_foundry: "Azure AI Foundry",
} as const satisfies Record<OrganizationAIProvider, string>;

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
// Azure's row and draft are the only deployment-provider UI: a second
// deployment provider needs its own fields before it can be offered.
true satisfies Exclude<
  TanStackDeploymentAIProvider,
  "azure_foundry"
> extends never
  ? true
  : never;

type RegionValue = Extract<
  OrganizationAIConfig,
  { configured: true }
>["providers"][number]["region"];
export type RoleValue = (typeof ROLE_KEYS)[number];

export type ProviderValidationStatus = "checking" | "valid" | "invalid";

export type ProviderPreview = {
  provider: ProviderValue;
  status: ProviderValidationStatus;
};

type ProviderCredentialFields = {
  apiKey: string;
  apiKeyMasked?: string | undefined;
  region: RegionValue;
  replacingKey: boolean;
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
  deployments: readonly AzureDeploymentDraft[];
  savedDeployments: AzureDeploymentsStatus;
};

export type ProviderCredentialDraft =
  CatalogProviderDraft | AzureFoundryProviderDraft;

/**
 * What a configured provider offers to pick from: the catalog's models, or
 * an Azure resource's listed deployments. Every draft is one.
 */
export type ProviderModelSource =
  | Pick<CatalogProviderDraft, "provider">
  | Pick<AzureFoundryProviderDraft, "provider" | "deployments">;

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

type ProviderCredentialChangesOptions = {
  draft: ProviderCredentialDraft;
  stored: ProviderCredentialDraft | undefined;
};

export const hasUsableOpenAIKey = (
  providers: readonly ProviderCredentialDraft[],
): boolean =>
  providers.some(
    (draft) =>
      draft.provider === "openai" &&
      (draft.replacingKey || !draft.apiKeyMasked
        ? !!draft.apiKey.trim()
        : true),
  );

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
      draft.endpoint.trim() !== saved.endpoint ||
      draft.deployments.map(deploymentKey).join("\n") !==
        saved.deployments.map(deploymentKey).join("\n")
    );
  }
  const saved = stored?.provider === "azure_foundry" ? undefined : stored;
  return (
    normalizeWorkspaceId(draft.anthropicWorkspaceId) !==
    normalizeWorkspaceId(saved?.anthropicWorkspaceId)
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

type RoleModelsComparisonOptions = {
  current: RoleModelOverrides;
  baseline: RoleModelOverrides;
};

export const haveSameRoleModelSelections = ({
  current,
  baseline,
}: RoleModelsComparisonOptions): boolean =>
  ROLE_KEYS.every((role) => {
    const selection = current[role];
    const saved = baseline[role];
    if (
      selection === undefined ||
      selection === null ||
      saved === undefined ||
      saved === null
    ) {
      return selection === saved;
    }
    return (
      selection.provider === saved.provider &&
      selection.modelId === saved.modelId
    );
  });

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

export type StoredProviderConfig = {
  anthropicWorkspaceId?: string | undefined;
  provider: string;
  apiKeyMasked?: string | undefined;
  endpoint?: string | undefined;
  deployments?: StoredAzureDeployments | undefined;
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
 * Whether a provider can serve a role at all. A deployment provider can serve
 * every role; which of its deployments do is each one's family's declaration
 * (`getModelOptionsForRole`).
 */
export const isProviderRoleSupported = (
  provider: ProviderValue,
  role: RoleValue,
): boolean =>
  provider === "azure_foundry" ||
  isBYOKProviderRoleSupported({ provider, role });

/**
 * A provider's default for a role: the catalog's model, `unsupported`, or
 * `deployment` for Azure, whose admin picks one of the listed deployments.
 */
export const providerRoleDefault = (
  provider: ProviderValue,
  role: RoleValue,
) => {
  if (provider !== "azure_foundry") {
    return DEFAULT_MODELS_BY_PROVIDER[provider][role];
  }
  return { kind: "deployment" } as const;
};

/** The deployments of an Azure row that can serve a role. */
const deploymentsServingRole = (
  deployments: readonly AzureDeploymentDraft[],
  role: RoleValue,
): readonly string[] =>
  deployments
    .filter((deployment) =>
      azureFoundryDeploymentServesRole(
        {
          family: deployment.family,
          catalogModelId: deployment.catalogModelId,
        },
        role,
      ),
    )
    .map(({ name }) => name);

/**
 * Whether a configured provider has a model for a role: a catalog provider
 * whose catalog serves it, or an Azure row with a deployment whose family
 * does.
 */
export const isSourceRoleSupported = (
  source: ProviderModelSource,
  role: RoleValue,
): boolean =>
  source.provider === "azure_foundry"
    ? deploymentsServingRole(source.deployments, role).length > 0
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
  if (source.provider === "azure_foundry") {
    return deploymentsServingRole(source.deployments, role);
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
  return provider === "azure_foundry"
    ? {
        provider,
        ...credentials,
        endpoint: "",
        deployments: [],
        savedDeployments: "unsaved",
      }
    : { provider, ...credentials };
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
      endpoint: providerConfig.endpoint ?? "",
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
  return {
    provider,
    apiKey: "",
    apiKeyMasked: providerConfig.apiKeyMasked,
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
    source.provider !== "azure_foundry" ||
    deploymentsServingRole(source.deployments, role).includes(selection.modelId)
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
 * task (browse follows fast). PDF may stay unassigned, as the API allows:
 * PDF flows then report that no model reads documents.
 */
export const rolesRequiringPick = (
  providers: readonly ProviderModelSource[],
): RoleValue[] =>
  ROLE_KEYS.filter(
    (role) =>
      inheritedOverrideGroup(role) === null &&
      role !== "pdf" &&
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
    if (selection === undefined) {
      continue;
    }
    if (selection === null) {
      if (providers.some((source) => isSourceRoleSupported(source, role))) {
        entries.push([role, null]);
      }
      continue;
    }
    if (isSelectionOffered({ selection, role, providers })) {
      entries.push([role, selection]);
    }
  }
  return Object.fromEntries(entries);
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
  return source.provider === "azure_foundry"
    ? source.deployments.map(({ name }) => name)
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
  if (!selection || selection.provider === "azure_foundry") {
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

const serializeProviderDraft = (
  providerDraft: ProviderCredentialDraft,
): SerializedProviderConfig => {
  const apiKey = providerDraft.apiKey.trim();
  const replacementKey = apiKey ? { apiKey } : {};
  if (providerDraft.provider === "azure_foundry") {
    const endpoint = providerDraft.endpoint.trim();
    return {
      provider: providerDraft.provider,
      ...replacementKey,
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
    ...replacementKey,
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

    if (
      (providerDraft.replacingKey || !providerDraft.apiKeyMasked) &&
      !providerDraft.apiKey.trim()
    ) {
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
    };

export type DecisionModelState =
  | { kind: "untouched" }
  | { kind: "cleared" }
  | ({ kind: "set" } & DecisionSelection);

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
): DecisionModelState =>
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
  return (
    state.apiKey.trim().length > 0 ||
    (stored?.provider === state.provider && stored.apiKeyMasked !== undefined)
  );
};
