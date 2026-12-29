import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  inheritedOverrideGroup,
  isOptionalModelOverrideGroup,
  MODEL_OVERRIDE_GROUP_TASK,
  MODEL_OVERRIDE_GROUPS,
  ORGANIZATION_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type {
  ModelOverrideGroup,
  OrganizationAIProvider,
} from "@stll/ai-catalog";
import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import { Temporal } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db";
import { organizationSettings } from "@/api/db/schema";
import {
  aiConfigRevision,
  aiConfigRevisionSchema,
  lockAIConfig,
  storeAIConfig,
} from "@/api/handlers/organization-settings/ai-config-revision";
import {
  isFirstMessageProvider,
  sendFirstMessage,
} from "@/api/handlers/organization-settings/ai-provider-first-message";
import {
  type DataRegion,
  type DecisionModelProvider,
  type OrgAIConfig,
  type OrgAIModelSelection,
  type OrgAIProviderConfig,
  resolveOrgAIModelForOverrideGroup,
  supportsRegion,
} from "@/api/lib/ai-config";
import { decryptAIConfig, encryptAIConfig } from "@/api/lib/ai-config-crypto";
import {
  decisionModelResponse,
  providerKeyResponse,
  providerResponseExtras,
  providerResponseRegion,
  storedAIConfigUnreadableError,
} from "@/api/lib/ai-config-response";
import {
  probeProvider,
  PROVIDER_PROBE_UNAVAILABLE,
} from "@/api/lib/ai-provider-probe";
import type { ProviderProbeResult } from "@/api/lib/ai-provider-probe";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  azureFoundryConfigState,
  azureFoundryDeploymentsInputSchema,
  normalizeAzureFoundryBaseURL,
} from "@/api/lib/azure-foundry";
import type {
  AzureFoundryDeployment,
  AzureFoundryDeploymentInput,
} from "@/api/lib/azure-foundry";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { OPTIONAL_ANTHROPIC_WORKSPACE_ID_PATTERN } from "@/api/lib/chat/anthropic-config";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  normalizeOpenAICompatibleBaseURL,
  openAICompatibleModelsSchema,
} from "@/api/lib/openai-compatible/config";
import type { OpenAICompatibleModel } from "@/api/lib/openai-compatible/config";
import { openAICompatibleNetworkPolicy } from "@/api/lib/openai-compatible/transport";
import {
  consumeValidateProviderRateLimit,
  tooManyProviderChecks,
} from "@/api/lib/rate-limit/validate-provider-rate-limit";
import { isAllowedOrgModelForTask } from "@/api/lib/tanstack-ai-models";
import { probeDecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import { resolveDecisionConfig } from "./ai-config-decision";
import { resolveAIConfigDefaults } from "./ai-config-defaults";
import { keyToStore } from "./ai-config-key";

const BYOK_PROVIDER_VALUES = ORGANIZATION_AI_PROVIDERS;
type BYOKProvider = OrganizationAIProvider;

const providerBody = v.object({
  provider: v.picklist(BYOK_PROVIDER_VALUES),
  // Absent keeps the stored key. Null removes it, for an OpenAI-compatible
  // server that takes none.
  apiKey: v.optional(
    v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
  ),
  anthropicWorkspaceId: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(256),
      v.regex(new RegExp(OPTIONAL_ANTHROPIC_WORKSPACE_ID_PATTERN, "u")),
    ),
  ),
  region: v.optional(v.picklist(["global", "eu", "ch"])),
  // Azure AI Foundry and OpenAI-compatible servers only. Absent keeps the
  // stored value.
  endpoint: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(2048))),
  deployments: v.optional(azureFoundryDeploymentsInputSchema),
  // OpenAI-compatible servers only. Absent keeps the stored models.
  models: v.optional(openAICompatibleModelsSchema),
});

const modelSelectionBody = v.object({
  provider: v.picklist(BYOK_PROVIDER_VALUES),
  modelId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
});

// Absent keeps the stored decision model, null clears it, an object sets it.
const decisionBodyByProvider = {
  typesafe: v.object({
    provider: v.literal("typesafe"),
    apiKey: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
    modelId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  }),
  openai: v.object({
    provider: v.literal("openai"),
    apiKey: v.optional(
      v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
    ),
    region: v.optional(v.picklist(["eu", "global"])),
    modelId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  }),
} satisfies Record<DecisionModelProvider, unknown>;
const decisionBody = v.union([
  decisionBodyByProvider.typesafe,
  decisionBodyByProvider.openai,
]);

// One entry per role, checked against the role list: an object schema drops
// keys it does not list, so a role missing here was discarded on save.
const overrideModelsBodyEntries = {
  fast: v.optional(modelSelectionBody),
  chat: v.optional(modelSelectionBody),
  reasoning: v.optional(modelSelectionBody),
  pdf: v.optional(modelSelectionBody),
  browse: v.optional(modelSelectionBody),
} satisfies Record<
  ModelOverrideGroup,
  v.OptionalSchema<typeof modelSelectionBody, undefined>
>;

const updateAIConfigBody = v.object({
  /** The `revision` of the configuration the save was made from. */
  revision: aiConfigRevisionSchema,
  providers: v.pipe(v.array(providerBody), v.minLength(1), v.maxLength(32)),
  overrideModels: v.optional(v.nullable(v.object(overrideModelsBodyEntries))),
  decision: v.optional(v.nullable(decisionBody)),
});

export const updateAIConfigConfig = {
  effect: "write",
  contract: "replace",
  precondition: { type: "revision", fields: ["revision"] },
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["organizationSettings"],
  },
  mcp: { type: "internal", reason: "provider_secret" },
  body: updateAIConfigBody,
} satisfies HandlerConfig;

const AI_CONFIG_ERROR_CODE = {
  decisionInvalid: "ai_config_decision_invalid",
  decisionValidationFailed: "ai_config_decision_validation_failed",
  modelInvalid: "ai_config_model_invalid",
  providerInvalid: "ai_config_provider_invalid",
  providerValidationFailed: "ai_config_provider_validation_failed",
} as const;

/**
 * Update the org's AI config (BYOK).
 *
 * Validates the API key with a lightweight test call,
 * encrypts the config, and stores it.
 */
const updateAIConfig = createSafeRootHandler(
  updateAIConfigConfig,
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    let existingConfig: OrgAIConfig | undefined;
    const row = yield* Result.await(
      readStoredAIConfig(safeDb, session.activeOrganizationId),
    );

    const ciphertext = row?.aiConfigEncrypted;
    const iv = row?.aiConfigIv;
    if (ciphertext || iv) {
      const decryptResult = await decryptAIConfig(
        session.activeOrganizationId,
        ciphertext,
        iv,
      );

      if (decryptResult.isErr()) {
        // The stored config is the merge base for a partial update, so an
        // unreadable one cannot be treated as "no providers configured".
        return Result.err(storedAIConfigUnreadableError());
      }
      existingConfig = decryptResult.value;
    }

    // The stored configuration fills in what the request leaves out, so a
    // stale save is refused before it is merged or its keys are tried.
    const stale = enforceWritePrecondition({
      type: "revision",
      field: "revision",
      expectedRevision: body.revision,
      storedRevision: aiConfigRevision(iv),
      resource: "AI configuration",
    });
    if (stale) {
      return Result.err(stale);
    }

    const providerResult = resolveProviderConfigs(
      body.providers,
      existingConfig,
    );
    if (!providerResult.valid) {
      return Result.err(
        new HandlerError({
          code: AI_CONFIG_ERROR_CODE.providerInvalid,
          status: 400,
          message: providerResult.error,
        }),
      );
    }

    const modelResult = normalizeOverrideModels(
      body.overrideModels,
      providerResult.providers,
      existingConfig?.overrideModels ?? null,
    );
    if (!modelResult.valid) {
      return Result.err(
        new HandlerError({
          code: AI_CONFIG_ERROR_CODE.modelInvalid,
          status: 400,
          message: modelResult.error,
        }),
      );
    }

    const decisionResult = resolveDecisionConfig({
      input: body.decision,
      existing: existingConfig?.decision,
      providers: providerResult.providers,
      existingProviders: existingConfig ? existingConfig.providers : [],
    });
    if (!decisionResult.valid) {
      return Result.err(
        new HandlerError({
          code: AI_CONFIG_ERROR_CODE.decisionInvalid,
          status: 400,
          message: decisionResult.error,
        }),
      );
    }

    const newKeyProviders = changedProviderKeys(
      providerResult.providers,
      existingConfig,
    );

    const providersToValidate = providerResult.providers.filter(
      (providerConfig) =>
        shouldValidateProviderConfig({
          existingConfig,
          newKeyProviders,
          providerConfig,
        }),
    );

    // Only a save that asks a provider counts, so other edits never meet it.
    if (providersToValidate.length > 0 || decisionResult.needsProbe) {
      const withinBudget = await consumeValidateProviderRateLimit({
        userId: user.id,
      });
      if (!withinBudget) {
        return Result.err(tooManyProviderChecks());
      }
    }

    const { refusedKeys, validationResults } = await checkProviderKeys({
      newKeyProviders,
      providers: providersToValidate,
    });
    if (refusedKeys) {
      return Result.err(refusedKeys);
    }

    const decision = decisionResult.decision;
    if (decision !== null && decisionResult.needsProbe) {
      const probe = await probeDecisionModel({
        config: decisionResult.probeConfig,
        timeoutMs: SETTINGS_PROBE_TIMEOUT_MS,
      });
      if (!probe.valid) {
        return Result.err(
          new HandlerError({
            code: AI_CONFIG_ERROR_CODE.decisionValidationFailed,
            status: 400,
            message: probe.error,
          }),
        );
      }
    }

    const orgConfig: OrgAIConfig = {
      providers: providerResult.providers.map((providerConfig) => {
        const validated = providersToValidate.indexOf(providerConfig);
        return withValidatedDeployments({
          providerConfig,
          result: validated === -1 ? undefined : validationResults[validated],
        });
      }),
      overrideModels: modelResult.overrideModels,
      decision,
    };

    const encryptedConfig = await encryptAIConfig(
      session.activeOrganizationId,
      orgConfig,
    );

    if (body.revision === ABSENT_AI_CONFIG_REVISION) {
      yield* Result.await(
        ensureSettingsRow({
          safeDb,
          organizationId: session.activeOrganizationId,
          recordAuditEvent,
        }),
      );
    }
    const saved = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockAIConfig(tx, {
          organizationId: session.activeOrganizationId,
        });
        if (Result.isError(locked)) {
          return locked;
        }
        const stored = locked.value;
        const conflict = enforceWritePrecondition({
          type: "revision",
          field: "revision",
          expectedRevision: body.revision,
          storedRevision: stored.revision,
          resource: "AI configuration",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        return Result.ok(
          await storeAIConfig(tx, {
            locked: stored,
            revision: body.revision,
            next: encryptedConfig,
            audit: {
              recordAuditEvent,
              metadata: {
                field: "aiConfig",
                providers: orgConfig.providers.map(({ provider }) => provider),
                decision: orgConfig.decision?.provider ?? null,
              },
            },
          }),
        );
      }),
    );
    const stored = yield* saved;

    return Result.ok({
      revision: stored.revision,
      providers: orgConfig.providers.map((providerConfig) => ({
        provider: providerConfig.provider,
        ...providerKeyResponse(providerConfig),
        region: providerResponseRegion(providerConfig),
        ...providerResponseExtras(providerConfig),
      })),
      ...resolveAIConfigDefaults(
        orgConfig.providers.map(({ provider }) => provider),
      ),
      overrideModels: orgConfig.overrideModels,
      decision: decisionModelResponse(orgConfig.decision),
    });
  },
);

type ValidationResult = ProviderProbeResult;

const readStoredAIConfig = async (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) =>
  await safeDb((tx) =>
    tx.query.organizationSettings.findFirst({
      where: { organizationId: { eq: organizationId } },
      columns: { aiConfigEncrypted: true, aiConfigIv: true },
    }),
  );

type EnsureSettingsRowOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
};

/**
 * An organization may have no settings row to lock yet. Concurrent first
 * saves insert one row between them; all then meet at its lock.
 */
const ensureSettingsRow = async ({
  safeDb,
  organizationId,
  recordAuditEvent,
}: EnsureSettingsRowOptions) =>
  await safeDb(async (tx) => {
    const [created] = await tx
      .insert(organizationSettings)
      .values({
        id: createSafeId<"organizationSettings">(),
        organizationId,
      })
      .onConflictDoNothing({ target: organizationSettings.organizationId })
      .returning({ organizationId: organizationSettings.organizationId });
    if (created) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: created.organizationId,
      });
    }
  });

/** An unreachable provider is answered before any refusal is listed. */
const providerSetupCode = (
  code: Extract<ValidationResult, { valid: false }>["code"],
): ProviderDiagnostic["code"] =>
  code === undefined || code === PROVIDER_PROBE_UNAVAILABLE.code ? null : code;

type ProviderKeyRefusalOptions = {
  providers: readonly OrgAIProviderConfig[];
  /** One result per provider, in the same order. */
  results: readonly ValidationResult[];
};

/** Why the tried keys cannot be stored, or null when every one works. */
const providerKeyRefusal = ({
  providers,
  results,
}: ProviderKeyRefusalOptions): HandlerError | null => {
  if (
    results.some(
      (result) =>
        !result.valid && result.code === PROVIDER_PROBE_UNAVAILABLE.code,
    )
  ) {
    return new HandlerError(PROVIDER_PROBE_UNAVAILABLE);
  }

  const failures = results.flatMap((result, index) => {
    if (result.valid) {
      return [];
    }
    const providerConfig =
      providers[index] ?? panic("validation result index out of range");
    return [
      {
        provider: providerConfig.provider,
        code: providerSetupCode(result.code),
        message: result.error,
      },
    ];
  });
  if (failures.length === 0) {
    return null;
  }

  const firstErrorCode = failures.at(0)?.code;
  const setupErrorCode = failures.every(({ code }) => code === firstErrorCode)
    ? firstErrorCode
    : undefined;
  return new HandlerError({
    code: setupErrorCode ?? AI_CONFIG_ERROR_CODE.providerValidationFailed,
    status: 400,
    message: failures
      .map(({ message, provider }) => `${provider}: ${message}`)
      .join("; "),
    providerRefusals: failures,
  });
};

/**
 * A provider config as stored after its validation: an Azure config records
 * each deployment as the probe returned it, with the model Azure reported
 * serving it. A config that was not validated on this save is kept as is.
 */
const withValidatedDeployments = ({
  providerConfig,
  result,
}: {
  providerConfig: OrgAIProviderConfig;
  result: ValidationResult | undefined;
}): OrgAIProviderConfig =>
  providerConfig.provider === "azure_foundry" &&
  result?.valid === true &&
  result.azureDeployments !== undefined
    ? { ...providerConfig, deployments: [...result.azureDeployments] }
    : providerConfig;

/**
 * The first role that owns its task and resolves to no model. A deployment
 * provider has no catalog default, so an organization configured with only
 * those picks a deployment for every such role; an optional role (PDF) stays
 * unassigned when no configured provider serves it.
 */
const firstUnassignedRole = (
  providers: readonly OrgAIProviderConfig[],
  overrideModels: OrgAIConfig["overrideModels"],
): ModelOverrideGroup | undefined =>
  MODEL_OVERRIDE_GROUPS.find(
    (role) =>
      inheritedOverrideGroup(role) === null &&
      !isOptionalModelOverrideGroup(role) &&
      resolveOrgAIModelForOverrideGroup(
        { providers: [...providers], overrideModels, decision: null },
        role,
      ) === null,
  );

type ProviderConfigInput = {
  provider: BYOKProvider;
  apiKey?: string | null | undefined;
  anthropicWorkspaceId?: string | undefined;
  region?: DataRegion | undefined;
  endpoint?: string | undefined;
  deployments?: readonly AzureFoundryDeploymentInput[] | undefined;
  models?: readonly OpenAICompatibleModel[] | undefined;
};

const apiKeyRequired = (provider: BYOKProvider): string =>
  `API key is required for ${provider}`;

/** The stored address as it normalizes today, or null when it no longer does:
 *  no key may be kept for it then. */
const acceptedAddress = (
  normalized: { ok: true; baseURL: string } | { ok: false },
): string | null => (normalized.ok ? normalized.baseURL : null);

type OpenAICompatibleProviderConfig = Extract<
  OrgAIProviderConfig,
  { provider: "openai_compatible" }
>;

/**
 * An OpenAI-compatible server's config from a save: its endpoint and models,
 * each kept from the stored config when the save leaves it out, and its key
 * (the entered one, the stored one, removed with null, or none).
 */
const resolveOpenAICompatibleConfig = ({
  existingProvider,
  providerInput,
}: {
  existingProvider: OrgAIProviderConfig | undefined;
  providerInput: ProviderConfigInput;
}):
  | { valid: true; config: OpenAICompatibleProviderConfig }
  | { valid: false; error: string } => {
  if (
    providerInput.anthropicWorkspaceId !== undefined ||
    providerInput.deployments !== undefined ||
    (providerInput.region !== undefined && providerInput.region !== "global")
  ) {
    return {
      valid: false,
      error:
        "An OpenAI-compatible server takes an endpoint, models and an optional key",
    };
  }
  const existing =
    existingProvider?.provider === "openai_compatible"
      ? existingProvider
      : undefined;
  const endpoint = providerInput.endpoint?.trim() || existing?.baseURL;
  if (!endpoint) {
    return {
      valid: false,
      error: "Endpoint is required for openai_compatible",
    };
  }
  const normalized = normalizeOpenAICompatibleBaseURL(
    endpoint,
    openAICompatibleNetworkPolicy(),
  );
  if (!normalized.ok) {
    return { valid: false, error: normalized.error };
  }
  const kept = keyToStore({
    entered: providerInput.apiKey,
    scope: {
      provider: "openai_compatible",
      address: normalized.baseURL,
    },
    stored: existing && {
      apiKey: existing.apiKey,
      apiKeyId: existing.apiKeyId,
      scope: {
        provider: existing.provider,
        address: acceptedAddress(
          normalizeOpenAICompatibleBaseURL(
            existing.baseURL,
            openAICompatibleNetworkPolicy(),
          ),
        ),
      },
    },
  });
  if (kept.type === "entry-required") {
    return { valid: false, error: apiKeyRequired(providerInput.provider) };
  }
  const models = providerInput.models ?? existing?.models;
  if (models === undefined) {
    return {
      valid: false,
      error: "Add at least one model for openai_compatible",
    };
  }
  return {
    valid: true,
    config: {
      provider: "openai_compatible",
      ...kept.key,
      baseURL: normalized.baseURL,
      models: [...models],
    },
  };
};

/**
 * Whether a resolved OpenAI-compatible config differs from the stored one in
 * anything its validation checks: the endpoint, the key, or the served ids.
 */
const openAICompatibleConfigChanged = (
  config: OpenAICompatibleProviderConfig,
  existing: OrgAIProviderConfig | undefined,
): boolean =>
  existing?.provider !== "openai_compatible" ||
  config.baseURL !== existing.baseURL ||
  config.apiKey !== existing.apiKey ||
  config.models.map(({ id }) => id).join("\n") !==
    existing.models.map(({ id }) => id).join("\n");

type AzureFoundryProviderConfig = Extract<
  OrgAIProviderConfig,
  { provider: "azure_foundry" }
>;

type ResolveAzureFoundryConfigOptions = {
  existingProvider: OrgAIProviderConfig | undefined;
  providerInput: ProviderConfigInput;
};

const resolveAzureFoundryConfig = ({
  existingProvider,
  providerInput,
}: ResolveAzureFoundryConfigOptions):
  | { valid: true; config: AzureFoundryProviderConfig }
  | { valid: false; error: string } => {
  const existing =
    existingProvider?.provider === "azure_foundry"
      ? existingProvider
      : undefined;
  const endpoint = providerInput.endpoint?.trim() || existing?.baseURL;
  if (!endpoint) {
    return { valid: false, error: "Endpoint is required for azure_foundry" };
  }
  const normalized = normalizeAzureFoundryBaseURL(endpoint);
  if (!normalized.ok) {
    return { valid: false, error: normalized.error };
  }
  const kept = keyToStore({
    // Azure is never stored without a key, so null keeps the stored one.
    entered: providerInput.apiKey ?? undefined,
    scope: {
      provider: "azure_foundry",
      address: normalized.baseURL,
    },
    stored: existing && {
      apiKey: existing.apiKey,
      apiKeyId: existing.apiKeyId,
      scope: {
        provider: existing.provider,
        address: acceptedAddress(
          normalizeAzureFoundryBaseURL(existing.baseURL),
        ),
      },
    },
  });
  if (kept.type === "entry-required" || kept.key === null) {
    return { valid: false, error: apiKeyRequired(providerInput.provider) };
  }
  const stored = validatedDeployments(existing);
  const deployments =
    providerInput.deployments === undefined
      ? stored
      : providerInput.deployments.map((input) =>
          keptDeployment({ input, stored }),
        );
  if (deployments === undefined) {
    return {
      valid: false,
      error: "Add at least one deployment for azure_foundry",
    };
  }
  if (
    new Set(deployments.map(({ name }) => name)).size !== deployments.length
  ) {
    return {
      valid: false,
      error: "Each azure_foundry deployment can be listed once",
    };
  }
  return {
    valid: true,
    config: {
      provider: "azure_foundry",
      ...kept.key,
      baseURL: normalized.baseURL,
      deployments,
    },
  };
};

/**
 * The stored deployments a save may keep without listing them again. A
 * config whose stored endpoint fails the host rule keeps them: changing the
 * endpoint validates them anew.
 */
const validatedDeployments = (
  existing: AzureFoundryProviderConfig | undefined,
): AzureFoundryDeployment[] | undefined => {
  if (existing === undefined) {
    return undefined;
  }
  const { deployments } = existing;
  return deployments === undefined || deployments.length === 0
    ? undefined
    : deployments;
};

/**
 * A listed deployment as stored: an unchanged one keeps the model its last
 * validation recorded, until a save validates it again and records anew.
 */
const keptDeployment = ({
  input,
  stored,
}: {
  input: AzureFoundryDeploymentInput;
  stored: readonly AzureFoundryDeployment[] | undefined;
}): AzureFoundryDeployment =>
  stored?.find(
    ({ name, family }) => name === input.name && family === input.family,
  ) ?? { name: input.name, family: input.family };

const deploymentKey = ({ name, family }: AzureFoundryDeployment): string =>
  `${family}:${name}`;

/** Whether a resolved Azure config differs from what was last validated. */
const azureFoundryConfigChanged = (
  config: AzureFoundryProviderConfig,
  existing: OrgAIProviderConfig | undefined,
): boolean => {
  if (existing?.provider !== "azure_foundry") {
    return true;
  }
  const state = azureFoundryConfigState(existing);
  return (
    state.status === "needs-validation" ||
    config.baseURL !== existing.baseURL ||
    config.deployments?.map(deploymentKey).join("\n") !==
      state.deployments.map(deploymentKey).join("\n")
  );
};

/** Whether the save stores an entered key: a kept one keeps its id. */
const hasNewKey = (
  resolved: { apiKeyId?: string | undefined },
  existing: OrgAIProviderConfig | undefined,
): boolean =>
  resolved.apiKeyId !== undefined && resolved.apiKeyId !== existing?.apiKeyId;

/** The providers whose key, or the workspace it is used in, is new. */
const changedProviderKeys = (
  providers: readonly TanStackBYOKProviderConfig[],
  existingConfig: OrgAIConfig | undefined,
) => {
  const newKeyProviders = new Set<BYOKProvider>();
  for (const provider of providers) {
    const existing = existingConfig?.providers.find(
      (candidate) => candidate.provider === provider.provider,
    );
    const workspaceIdChanged =
      provider.provider === "anthropic" &&
      provider.anthropicWorkspaceId !==
        (existing?.provider === "anthropic"
          ? existing.anthropicWorkspaceId
          : undefined);
    if (hasNewKey(provider, existing) || workspaceIdChanged) {
      newKeyProviders.add(provider.provider);
    }
  }
  return newKeyProviders;
};

type TanStackBYOKProviderConfig = OrgAIProviderConfig & {
  provider: BYOKProvider;
};

type ProviderConfigResult =
  | {
      valid: true;
      providers: TanStackBYOKProviderConfig[];
    }
  | { valid: false; error: string };

type ResolveProviderConfigArgs = {
  providerInput: ProviderConfigInput;
  existingProvider: OrgAIConfig["providers"][number] | undefined;
};

/** One provider's config to store: the submitted fields over the stored ones. */
const resolveProviderConfig = ({
  providerInput,
  existingProvider,
}: ResolveProviderConfigArgs):
  | { valid: true; config: TanStackBYOKProviderConfig }
  | { valid: false; error: string } => {
  if (providerInput.provider === "openai_compatible") {
    return resolveOpenAICompatibleConfig({ existingProvider, providerInput });
  }
  if (providerInput.models !== undefined) {
    return {
      valid: false,
      error: "Models are listed only for an OpenAI-compatible server",
    };
  }
  const existingRegion =
    existingProvider?.provider === providerInput.provider &&
    existingProvider.provider !== "azure_foundry"
      ? existingProvider.region
      : undefined;

  const region = providerInput.region ?? existingRegion ?? "global";
  if (region !== "global" && !supportsRegion(providerInput.provider)) {
    return {
      valid: false,
      error: `The selected endpoint setting is not supported by ${providerInput.provider}. Use global.`,
    };
  }

  if (providerInput.provider === "azure_foundry") {
    if (providerInput.anthropicWorkspaceId !== undefined) {
      return {
        valid: false,
        error: "Workspace ID is supported only for Anthropic",
      };
    }
    const resolved = resolveAzureFoundryConfig({
      existingProvider,
      providerInput,
    });
    if (!resolved.valid) {
      return resolved;
    }
    return { valid: true, config: resolved.config };
  }
  if (
    providerInput.endpoint !== undefined ||
    providerInput.deployments !== undefined
  ) {
    return {
      valid: false,
      error: "Endpoint and deployments are supported only for Azure AI Foundry",
    };
  }

  const kept = keyToStore({
    // Only an OpenAI-compatible server is stored without a key.
    entered: providerInput.apiKey ?? undefined,
    scope: { provider: providerInput.provider, address: null },
    stored: existingProvider && {
      apiKey: existingProvider.apiKey,
      apiKeyId: existingProvider.apiKeyId,
      scope: { provider: existingProvider.provider, address: null },
    },
  });
  if (kept.type === "entry-required" || kept.key === null) {
    return { valid: false, error: apiKeyRequired(providerInput.provider) };
  }
  const { key } = kept;

  if (providerInput.provider === "anthropic") {
    const existingAnthropicWorkspaceId =
      existingProvider?.provider === "anthropic"
        ? existingProvider.anthropicWorkspaceId
        : undefined;
    let anthropicWorkspaceId = hasNewKey(key, existingProvider)
      ? undefined
      : existingAnthropicWorkspaceId;
    if (providerInput.anthropicWorkspaceId !== undefined) {
      anthropicWorkspaceId =
        providerInput.anthropicWorkspaceId.trim() || undefined;
    }
    return {
      valid: true,
      config: {
        provider: "anthropic",
        ...key,
        region,
        anthropicWorkspaceId,
      },
    };
  }
  if (providerInput.anthropicWorkspaceId !== undefined) {
    return {
      valid: false,
      error: "Workspace ID is supported only for Anthropic",
    };
  }
  return {
    valid: true,
    config: {
      provider: providerInput.provider,
      ...key,
      region,
    },
  };
};

const resolveProviderConfigs = (
  providers: readonly ProviderConfigInput[],
  existingConfig: OrgAIConfig | undefined,
): ProviderConfigResult => {
  const resolvedProviders: TanStackBYOKProviderConfig[] = [];
  const seenProviders = new Set<BYOKProvider>();
  const existingProvidersByProvider = new Map<
    OrgAIConfig["providers"][number]["provider"],
    OrgAIConfig["providers"][number]
  >();
  // Conditional, not `?? []`: an org without prior AI config is a real
  // boundary state, and the empty map expresses it without a fallback array.
  if (existingConfig) {
    for (const candidate of existingConfig.providers) {
      existingProvidersByProvider.set(candidate.provider, candidate);
    }
  }

  for (const providerInput of providers) {
    if (seenProviders.has(providerInput.provider)) {
      return {
        valid: false,
        error: `Provider ${providerInput.provider} is configured more than once`,
      };
    }
    seenProviders.add(providerInput.provider);

    const resolved = resolveProviderConfig({
      providerInput,
      existingProvider: existingProvidersByProvider.get(providerInput.provider),
    });
    if (!resolved.valid) {
      return resolved;
    }
    resolvedProviders.push(resolved.config);
  }

  return { valid: true, providers: resolvedProviders };
};

type OverrideModelSelectionInput = {
  provider: BYOKProvider;
  modelId: string;
};

type OverrideModelsInput = Partial<
  Record<ModelOverrideGroup, OverrideModelSelectionInput | undefined>
>;

type OverrideModelsResult =
  | { valid: true; overrideModels: OrgAIConfig["overrideModels"] }
  | { valid: false; error: string };

const normalizeRoleSelection = (
  role: ModelOverrideGroup,
  selection: OverrideModelSelectionInput,
  providers: readonly TanStackBYOKProviderConfig[],
):
  | { valid: true; selection: OrgAIModelSelection }
  | { valid: false; error: string } => {
  const modelId = selection.modelId.trim();

  if (!modelId) {
    return { valid: false, error: `Model selection is required for ${role}` };
  }

  const providerConfig = providers.find(
    ({ provider }) => provider === selection.provider,
  );
  if (providerConfig === undefined) {
    return {
      valid: false,
      error: `Model selection for ${role} uses an unconfigured provider`,
    };
  }

  if (
    !isAllowedOrgModelForTask({
      providerConfig,
      modelId,
      task: MODEL_OVERRIDE_GROUP_TASK[role],
    })
  ) {
    return {
      valid: false,
      error:
        `Model "${modelId}" is not offered for ` +
        `${selection.provider} on the ${role} role`,
    };
  }

  return {
    valid: true,
    selection: { provider: selection.provider, modelId },
  };
};

/**
 * The role picks a save stores, each checked against its provider, and
 * refused while a task-owning role resolves to no model at all.
 */
const normalizeOverrideModels = (
  overrideModels: OverrideModelsInput | null | undefined,
  providers: readonly TanStackBYOKProviderConfig[],
  existing: OrgAIConfig["overrideModels"],
): OverrideModelsResult => {
  const result = selectOverrideModels(overrideModels, providers, existing);
  if (!result.valid) {
    return result;
  }
  const unassignedRole = firstUnassignedRole(providers, result.overrideModels);
  return unassignedRole === undefined
    ? result
    : {
        valid: false,
        error: `Choose a deployment for the ${unassignedRole} role`,
      };
};

const selectOverrideModels = (
  overrideModels: OverrideModelsInput | null | undefined,
  providers: readonly TanStackBYOKProviderConfig[],
  existing: OrgAIConfig["overrideModels"],
): OverrideModelsResult => {
  const configuredProviders = new Set(
    providers.map(({ provider }) => provider),
  );
  const selections = overrideModels === undefined ? existing : overrideModels;
  if (selections === null) {
    return { valid: true, overrideModels: null };
  }
  const selectionsByRole: [ModelOverrideGroup, OrgAIModelSelection][] = [];
  for (const role of MODEL_OVERRIDE_GROUPS) {
    const selection = selections[role];
    if (selection === undefined) {
      continue;
    }
    const provider = ORGANIZATION_AI_PROVIDERS.find(
      (candidate) => candidate === selection.provider,
    );
    if (provider === undefined || !configuredProviders.has(provider)) {
      if (overrideModels === undefined) {
        continue;
      }
      return {
        valid: false,
        error: `Model selection for ${role} uses an unconfigured provider`,
      };
    }
    const result = normalizeRoleSelection(
      role,
      { provider, modelId: selection.modelId },
      providers,
    );
    if (!result.valid) {
      return result;
    }
    selectionsByRole.push([role, result.selection]);
  }
  return {
    valid: true,
    overrideModels:
      selectionsByRole.length === 0
        ? null
        : Object.fromEntries(selectionsByRole),
  };
};

type ShouldValidateProviderConfigOptions = {
  existingConfig: OrgAIConfig | undefined;
  newKeyProviders: ReadonlySet<BYOKProvider>;
  providerConfig: TanStackBYOKProviderConfig;
};

const shouldValidateProviderConfig = ({
  existingConfig,
  newKeyProviders,
  providerConfig,
}: ShouldValidateProviderConfigOptions): boolean => {
  if (newKeyProviders.has(providerConfig.provider)) {
    return true;
  }
  if (providerConfig.provider === "azure_foundry") {
    return azureFoundryConfigChanged(
      providerConfig,
      existingConfig?.providers.find(
        ({ provider }) => provider === "azure_foundry",
      ),
    );
  }
  if (providerConfig.provider === "openai_compatible") {
    return openAICompatibleConfigChanged(
      providerConfig,
      existingConfig?.providers.find(
        ({ provider }) => provider === "openai_compatible",
      ),
    );
  }
  return false;
};

// Settings save tolerates a slower upstream than onboarding's probe:
// a one-shot save shouldn't fail a healthy key because the provider
// took 6 s instead of 4 s to answer list-models. Onboarding uses the
// shorter default and soft-passes 502s at the frontend.
const SETTINGS_PROBE_TIMEOUT_MS = 20_000;

/**
 * Validate a provider API key via the shared lightweight probe
 * (provider's own auth/list-models endpoint), which is free except on Azure
 * AI Foundry. The first message is separate: `sendFirstMessages`.
 */
const validateProviderKey = async (
  providerConfig: TanStackBYOKProviderConfig,
  permit: ThirdPartyOutboundPermit,
): Promise<ValidationResult> =>
  await probeProvider(
    providerConfig.provider === "openai_compatible"
      ? {
          apiKey: providerConfig.apiKey,
          endpoint: providerConfig.baseURL,
          openAICompatibleModels: providerConfig.models,
          permit,
          provider: providerConfig.provider,
          timeoutMs: SETTINGS_PROBE_TIMEOUT_MS,
        }
      : {
          apiKey: providerConfig.apiKey,
          anthropicWorkspaceId:
            providerConfig.provider === "anthropic"
              ? providerConfig.anthropicWorkspaceId
              : undefined,
          ...(providerConfig.provider === "azure_foundry"
            ? {
                endpoint: providerConfig.baseURL,
                azureDeployments: providerConfig.deployments,
              }
            : {}),
          permit,
          provider: providerConfig.provider,
          timeoutMs: SETTINGS_PROBE_TIMEOUT_MS,
        },
  );

type CheckProviderKeysOptions = {
  newKeyProviders: ReadonlySet<BYOKProvider>;
  providers: readonly TanStackBYOKProviderConfig[];
};

/**
 * The free check of every key first, then a short message with each new key
 * whose provider supports it, sent once per save. The decision model has its
 * own check. Both steps here share the deadline of the free check, so the
 * message adds nothing to the longest wait of a save; where the free checks
 * used it up, no message is sent.
 */
const checkProviderKeys = async ({
  newKeyProviders,
  providers,
}: CheckProviderKeysOptions) => {
  const startedAt = Temporal.Now.instant().epochMilliseconds;
  const validationResults = await Promise.all(
    providers.map(
      async (providerConfig) =>
        await validateProviderKey(
          providerConfig,
          grantThirdPartyOutboundPermit(),
        ),
    ),
  );
  const refusedKeys = providerKeyRefusal({
    providers,
    results: validationResults,
  });
  const timeoutMs =
    SETTINGS_PROBE_TIMEOUT_MS -
    (Temporal.Now.instant().epochMilliseconds - startedAt);
  if (refusedKeys !== null || timeoutMs <= 0) {
    return { refusedKeys, validationResults };
  }
  return {
    refusedKeys: await sendFirstMessages({
      providers: providers.filter(({ provider }) =>
        newKeyProviders.has(provider),
      ),
      timeoutMs,
    }),
    validationResults,
  };
};

const sendFirstMessages = async ({
  providers,
  timeoutMs,
}: {
  providers: readonly TanStackBYOKProviderConfig[];
  timeoutMs: number;
}): Promise<HandlerError | null> => {
  const messaged = providers.flatMap((providerConfig) =>
    isFirstMessageProvider(providerConfig.provider) &&
    providerConfig.apiKey !== undefined
      ? [
          {
            providerConfig,
            provider: providerConfig.provider,
            apiKey: providerConfig.apiKey,
          },
        ]
      : [],
  );
  return providerKeyRefusal({
    providers: messaged.map(({ providerConfig }) => providerConfig),
    results: await Promise.all(
      messaged.map(
        async ({ apiKey, provider }) =>
          await sendFirstMessage({
            apiKey,
            permit: grantThirdPartyOutboundPermit(),
            provider,
            timeoutMs,
          }),
      ),
    ),
  });
};

export default updateAIConfig;
