import {
  isOpenAICompatibleDraftComplete,
  serializeOpenAICompatibleModel,
} from "@/components/ai-config-role-models.logic";
import type { ProviderCredentialDraft } from "@/components/ai-config-role-models.logic";
import type { ProviderRefusal } from "@/components/ai-provider-refusal.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";

/** Whose AI account answers: each person's own subscription, through the
 *  desktop app, or one API key for the whole team. */
export type AIChoice = "key" | "subscription";

/** What the provider said about the key as it stands. */
export type KeyCheck =
  | { status: "idle"; savedKey?: never }
  | {
      status: "checking" | "valid";
      // Fingerprint of the key this check covers. Any edit resets the check
      // to "idle", which cannot retain a stale fingerprint.
      savedKey: string;
    }
  | {
      status: "invalid";
      savedKey: string;
      refusal: ProviderRefusal;
    }
  | {
      /** The check itself was refused, which says nothing about the key: the
       *  person may ask again. */
      status: "unchecked";
      savedKey: string;
      /** Null where a notice of its own already says it. */
      message: string | null;
    };

/** Whether anything was typed that is worth keeping, or worth a check. */
export const isProviderDraftStarted = (
  draft: ProviderCredentialDraft,
): boolean =>
  draft.apiKey.trim() !== "" ||
  (draft.provider === "openai_compatible" &&
    (draft.endpoint.trim() !== "" || draft.models.length > 0));

/**
 * What a check covers, so an edit to any of it asks for a new one: the whole
 * key, and for an OpenAI-compatible server also its address and models. Null
 * while there is not enough to check. It holds the key, so it stays where the
 * draft is, in memory.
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
      apiKey || null,
    ]);
  }
  return apiKey || null;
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
