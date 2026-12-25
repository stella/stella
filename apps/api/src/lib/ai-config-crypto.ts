/**
 * Encryption helpers for organization AI configuration.
 *
 * Wraps the existing per-org AES-256-GCM encryption from
 * content-encryption.ts. The OrgAIConfig is serialized to
 * JSON, encrypted, and stored as two bytea columns
 * (ciphertext + IV) in organizationSettings.
 */

import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import {
  ORGANIZATION_AI_PROVIDERS,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type { ModelOverrideGroup } from "@stll/ai-catalog";
import { AZURE_FOUNDRY_MODEL_FAMILIES } from "@stll/ai-catalog/deployment-capabilities";
import { declareFingerprintFields } from "@stll/errors";

import { normalizeOrgAIConfig, type OrgAIConfig } from "@/api/lib/ai-config";
import type { AzureFoundryDeployment } from "@/api/lib/azure-foundry";
import type { SafeId } from "@/api/lib/branded-types";
import { providerSettingsCipher } from "@/api/lib/content-encryption";
import type { EncryptedContent } from "@/api/lib/content-encryption";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import { openAICompatibleModelsSchema } from "@/api/lib/openai-compatible/config";

let settingsCipher: ReturnType<typeof providerSettingsCipher> | undefined;
const getSettingsCipher = () => (settingsCipher ??= providerSettingsCipher());

const decryptSettings = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer,
  iv: Buffer,
) => await getSettingsCipher().decrypt(organizationId, ciphertext, iv);

export type OrgAIConfigReadFailure =
  | "missing-key"
  | "decryption-failed"
  | "incomplete-envelope"
  | "invalid-json"
  | "invalid-schema";

/** A content-free description of an unreadable decrypted configuration. */
export class OrgAIConfigReadError extends TaggedError("OrgAIConfigReadError")<{
  message: string;
  reason: OrgAIConfigReadFailure;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export const unreadableOrgAIConfig = (
  organizationId: SafeId<"organization">,
  reason: OrgAIConfigReadFailure,
): OrgAIConfigReadError => {
  // This is deliberately independent from exception capture. The failure is
  // anticipated (and capture policy suppresses it), but operators still need
  // to distinguish a missing key from corrupt stored bytes.
  logger.warn("organization_ai_config.read_failed", {
    action: "decrypt",
    organizationId,
    reason,
    source: "organization_ai_config",
  });
  return new OrgAIConfigReadError({
    message: "Decrypted organization AI configuration is unreadable",
    reason,
  });
};

const standardProviderSchema = v.picklist(
  TANSTACK_AI_PROVIDERS.filter((provider) => provider !== "anthropic"),
);

const modelSelectionProviderValues = [
  ...ORGANIZATION_AI_PROVIDERS,
  "huggingface",
] as const;

const modelSelectionSchema = v.strictObject({
  provider: v.picklist(modelSelectionProviderValues),
  modelId: v.pipe(v.string(), v.minLength(1)),
});

/**
 * A stored Azure AI Foundry deployment. Configs saved before deployments had
 * a model family stored bare names, read here, once, as `openai`: that path
 * served only the Responses API, so every name it validated is an OpenAI
 * deployment. Every save writes the object form.
 */
const AZURE_FOUNDRY_LEGACY_DEPLOYMENT_FAMILY = "openai";

const storedAzureDeploymentSchema = v.union([
  v.pipe(
    v.string(),
    v.minLength(1),
    v.transform((name): AzureFoundryDeployment => ({
      name,
      family: AZURE_FOUNDRY_LEGACY_DEPLOYMENT_FAMILY,
    })),
  ),
  v.strictObject({
    name: v.pipe(v.string(), v.minLength(1)),
    family: v.picklist(AZURE_FOUNDRY_MODEL_FAMILIES),
    servedModel: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
]);

/** Absent on a key stored before keys had an id. */
const storedKeyId = v.optional(v.pipe(v.string(), v.minLength(1)));

const providerSchema = v.variant("provider", [
  v.strictObject({
    provider: v.literal("anthropic"),
    apiKey: v.pipe(v.string(), v.minLength(1)),
    apiKeyId: storedKeyId,
    anthropicWorkspaceId: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    ),
    region: v.optional(v.picklist(["eu", "global", "ch"])),
  }),
  v.strictObject({
    provider: standardProviderSchema,
    apiKey: v.pipe(v.string(), v.minLength(1)),
    apiKeyId: storedKeyId,
    region: v.optional(v.picklist(["eu", "global", "ch"])),
  }),
  v.strictObject({
    provider: v.literal("azure_foundry"),
    apiKey: v.pipe(v.string(), v.minLength(1)),
    apiKeyId: storedKeyId,
    baseURL: v.pipe(v.string(), v.url()),
    // Stored by configs from before every request sent `v1`; read and
    // dropped (`normalizeOrgAIConfig`), never written again.
    apiVersion: v.optional(v.pipe(v.string(), v.minLength(1))),
    // Absent on configs saved before deployments were validated on save.
    deployments: v.optional(
      v.pipe(v.array(storedAzureDeploymentSchema), v.minLength(1)),
    ),
  }),
  v.strictObject({
    provider: v.literal("openai_compatible"),
    apiKey: v.optional(v.pipe(v.string(), v.minLength(1))),
    apiKeyId: storedKeyId,
    baseURL: v.pipe(v.string(), v.url()),
    models: openAICompatibleModelsSchema,
  }),
  v.strictObject({
    provider: v.literal("huggingface"),
    apiKey: v.pipe(v.string(), v.minLength(1)),
    apiKeyId: storedKeyId,
    baseURL: v.pipe(v.string(), v.url()),
  }),
]);

const decisionModelSchema = v.variant("provider", [
  v.strictObject({
    provider: v.literal("typesafe"),
    apiKey: v.pipe(v.string(), v.minLength(1)),
    apiKeyId: storedKeyId,
    modelId: v.pipe(v.string(), v.minLength(1)),
  }),
  v.strictObject({
    provider: v.literal("openai"),
    apiKey: v.optional(v.pipe(v.string(), v.minLength(1))),
    apiKeyId: storedKeyId,
    region: v.picklist(["eu", "global"]),
    modelId: v.pipe(v.string(), v.minLength(1)),
  }),
]);

// One entry per role, checked against the role list: the stored blob is read
// strictly, so a role saved but missing here made the whole config unreadable.
const overrideModelsSchemaEntries = {
  fast: v.optional(modelSelectionSchema),
  chat: v.optional(modelSelectionSchema),
  reasoning: v.optional(modelSelectionSchema),
  pdf: v.optional(modelSelectionSchema),
  browse: v.optional(modelSelectionSchema),
} satisfies Record<
  ModelOverrideGroup,
  v.OptionalSchema<typeof modelSelectionSchema, undefined>
>;

/** Validate the decrypted JSON matches OrgAIConfig shape. */
const orgAIConfigSchema = v.strictObject({
  providers: v.pipe(v.array(providerSchema), v.minLength(1)),
  overrideModels: v.nullable(v.strictObject(overrideModelsSchemaEntries)),
  // A blob written before the decision model existed has no key for it and
  // reads as "none", the same state clearing the setting writes.
  decision: v.optional(v.nullable(decisionModelSchema), null),
});
const parseOrgAIConfig = v.safeParser(orgAIConfigSchema);

export const isOrgAIConfig = (value: unknown): value is OrgAIConfig =>
  parseOrgAIConfig(value).success;

/**
 * Encrypt an OrgAIConfig for storage.
 *
 * Returns ciphertext + IV to be stored in the
 * aiConfigEncrypted / aiConfigIv columns.
 */
export const encryptAIConfig = async (
  organizationId: SafeId<"organization">,
  config: OrgAIConfig,
): Promise<EncryptedContent> =>
  await getSettingsCipher().encrypt(organizationId, JSON.stringify(config));

/**
 * Decrypt an OrgAIConfig from storage.
 *
 * Validates the decrypted JSON against the expected schema
 * to guard against corruption or tampering.
 */
export const decryptAIConfig = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer | null | undefined,
  iv: Buffer | null | undefined,
  decrypt: typeof decryptSettings = decryptSettings,
): Promise<Result<OrgAIConfig, OrgAIConfigReadError>> => {
  if (!ciphertext || !iv) {
    return Result.err(
      unreadableOrgAIConfig(organizationId, "incomplete-envelope"),
    );
  }

  const decrypted = await Result.tryPromise({
    try: async () => await decrypt(organizationId, ciphertext, iv),
    catch: (error: unknown) =>
      error instanceof ConfigurationError
        ? unreadableOrgAIConfig(organizationId, "missing-key")
        : unreadableOrgAIConfig(organizationId, "decryption-failed"),
  });
  if (decrypted.isErr()) {
    return Result.err(decrypted.error);
  }
  if (decrypted.value.isErr()) {
    return Result.err(
      unreadableOrgAIConfig(organizationId, decrypted.value.error),
    );
  }
  const json = decrypted.value.value;
  const decoded = Result.try({
    try: (): unknown => JSON.parse(json),
    catch: () => unreadableOrgAIConfig(organizationId, "invalid-json"),
  });
  if (Result.isError(decoded)) {
    return Result.err(decoded.error);
  }
  const parsed = v.safeParse(orgAIConfigSchema, decoded.value);
  if (!parsed.success) {
    return Result.err(unreadableOrgAIConfig(organizationId, "invalid-schema"));
  }
  return Result.ok(normalizeOrgAIConfig(parsed.output));
};

/** Whether the stored configuration can be read, without handing it out. */
export const isStoredAIConfigReadable = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer | null,
  iv: Buffer | null,
): Promise<boolean> =>
  (await decryptAIConfig(organizationId, ciphertext, iv)).isOk();

/**
 * Reveal only a recognized provider prefix and the final four characters.
 * The length threshold applies to the secret after the prefix, so a short
 * secret behind a long prefix is never shown in full.
 */
export const maskApiKey = (key: string): string => {
  const prefix =
    /^(sk-ant-(?:api\d+|usr)-|sk-or-v1-|sk-proj-|sk-svcacct-|sk-|AIza|ABSK|hf_)/u
      .exec(key)
      ?.at(0) ?? "";
  if (key.length - prefix.length < 16) {
    return "****";
  }
  return `${prefix}****${key.slice(-4)}`;
};
