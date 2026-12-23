import { isOptionalModelOverrideGroup } from "@stll/ai-catalog";

import type { ProviderRowStatus } from "@/components/ai-config-providers-editor";
import {
  isOpenAICompatibleDraftComplete,
  isProviderRoleSupported,
  isStoredProviderDraft,
  ROLE_KEYS,
  serializeOpenAICompatibleModel,
} from "@/components/ai-config-role-models.logic";
import type {
  ProviderCredentialDraft,
  ProviderValue,
  RoleValue,
} from "@/components/ai-config-role-models.logic";

/** Whose AI account answers: each person's own subscription, through the
 *  desktop app, or one API key for the whole team. */
export type AIChoice = "key" | "subscription";

type FingerprintedRowStatus = Exclude<
  ProviderRowStatus,
  "idle" | "invalid" | "saved"
>;

export type RowState =
  | { status: "idle"; savedKey?: never }
  | {
      status: FingerprintedRowStatus;
      // Fingerprint of the key this validation attempt checked. Any edit
      // resets the row to "idle", which cannot retain a stale fingerprint.
      savedKey: string;
    }
  | {
      status: "invalid";
      savedKey: string;
      /** The provider's own words, where it gave any. */
      refusal: string | null;
    };

export type RowStateMap = Record<ProviderValue, RowState>;

/**
 * The optional roles (`isOptionalModelOverrideGroup`) none of `providers`
 * serves: the organization may continue without them, and is told which
 * features stay unavailable.
 */
export const unservedOptionalRoles = (
  providers: readonly ProviderValue[],
): RoleValue[] =>
  ROLE_KEYS.filter(
    (role) =>
      isOptionalModelOverrideGroup(role) &&
      !providers.some((provider) => isProviderRoleSupported(provider, role)),
  );

/** Whether `providers` together serve every role an organization needs. */
export const servesRequiredRoles = (
  providers: readonly ProviderValue[],
): boolean =>
  ROLE_KEYS.every(
    (role) =>
      isOptionalModelOverrideGroup(role) ||
      providers.some((provider) => isProviderRoleSupported(provider, role)),
  );

/**
 * Whether a row needs no check before the step continues: its check passed
 * for what it holds now, or it is a provider the organization saved with
 * nothing new typed in. A saved server counts once its models were
 * validated; the save validates the configuration again either way.
 */
export const isProviderRowConfirmed = (
  draft: ProviderCredentialDraft,
  state: RowState,
): boolean => {
  if (
    state.status === "valid" &&
    state.savedKey === fingerprintProviderDraft(draft)
  ) {
    return true;
  }
  if (!isStoredProviderDraft(draft) || draft.apiKey.trim().length > 0) {
    return false;
  }
  return (
    draft.provider !== "openai_compatible" || draft.savedModels === "validated"
  );
};

const PROVIDER_KEY_PREVIEW_LEN = 8;

const fingerprintKey = (key: string) =>
  `${key.length}:${key.slice(-PROVIDER_KEY_PREVIEW_LEN)}`;

/**
 * What a row's check covers, so an edit to any of it asks for a new check:
 * the key, and for an OpenAI-compatible server also its address and models.
 * Null while the row is not ready to check.
 */
export const fingerprintProviderDraft = (
  draft: ProviderCredentialDraft,
): string | null => {
  const apiKey = draft.apiKey.trim();
  if (draft.provider === "openai_compatible") {
    if (!isOpenAICompatibleDraftComplete(draft)) {
      return null;
    }
    return JSON.stringify([
      draft.endpoint.trim(),
      draft.models.map(serializeOpenAICompatibleModel),
      apiKey ? fingerprintKey(apiKey) : null,
    ]);
  }
  return apiKey ? fingerprintKey(apiKey) : null;
};

type ProviderValidationBody =
  | {
      provider: Exclude<ProviderValue, "openai_compatible">;
      apiKey: string;
      region?: ProviderCredentialDraft["region"];
    }
  | {
      provider: "openai_compatible";
      apiKey?: string;
      endpoint: string;
      models: ReturnType<typeof serializeOpenAICompatibleModel>[];
    };

/**
 * The preflight check's body for a row ready to check
 * (`fingerprintProviderDraft` is not null), or null for one that is not.
 */
export const providerValidationBody = (
  draft: ProviderCredentialDraft,
): ProviderValidationBody | null => {
  if (fingerprintProviderDraft(draft) === null) {
    return null;
  }
  const apiKey = draft.apiKey.trim();
  if (draft.provider === "openai_compatible") {
    return {
      provider: draft.provider,
      ...(apiKey ? { apiKey } : {}),
      endpoint: draft.endpoint.trim(),
      models: draft.models.map(serializeOpenAICompatibleModel),
    };
  }
  return {
    provider: draft.provider,
    apiKey,
    ...(draft.provider === "google" ? { region: draft.region } : {}),
  };
};
