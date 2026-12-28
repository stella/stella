import * as v from "valibot";

import {
  PROVIDER_SETUP_ERROR_CATALOGUE,
  providerDiagnosticSchema,
} from "@stll/api-contract/provider-setup";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";

import { ORGANIZATION_PROVIDER_KEYS } from "@/components/ai-config-role-models.logic";
import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import { APIError } from "@/lib/errors/api";

/** Why a provider turned down the settings it was asked about. */
export type ProviderRefusal = {
  provider: ProviderValue;
  code: ProviderDiagnostic["code"];
  /** The provider's own words, where it gave any. The API takes the
   *  credentials out of them. */
  message: string | null;
};

const providerRefusalsSchema = v.array(
  v.strictObject({
    ...providerDiagnosticSchema.entries,
    provider: v.picklist(ORGANIZATION_PROVIDER_KEYS),
  }),
);

/**
 * The providers that turned down a refused save, or none when it failed for
 * another reason. An answer this build cannot read whole counts as none, so
 * the refusal's general message stands instead of a part of the list.
 */
export const providerRefusalsFromThrown = (
  error: unknown,
): readonly ProviderRefusal[] => {
  if (!APIError.is(error)) {
    return [];
  }
  const parsed = v.safeParse(
    providerRefusalsSchema,
    error.details?.["providerRefusals"],
  );
  return parsed.success ? parsed.output : [];
};

/** The providers whose key a refusal points at. */
const providersWithRefusedKey = (
  refusals: readonly ProviderRefusal[],
): readonly ProviderValue[] =>
  refusals.flatMap(({ code, provider }) =>
    code === null || PROVIDER_SETUP_ERROR_CATALOGUE[code].field === "apiKey"
      ? [provider]
      : [],
  );

type ProviderRefusalIdOptions = {
  /** Sets the refusals of one form apart from another's on the page. */
  formId: string;
  provider: ProviderValue;
};

/** The element that says why a provider turned a form's settings down. */
export const providerRefusalId = ({
  formId,
  provider,
}: ProviderRefusalIdOptions): string => `${formId}-refusal-${provider}`;

type KeyRefusalIdOptions = ProviderRefusalIdOptions & {
  refusals: readonly ProviderRefusal[];
};

/** The refusal that describes a provider's key field, or undefined where the
 *  provider did not turn the key down. */
export const keyRefusalId = ({
  formId,
  provider,
  refusals,
}: KeyRefusalIdOptions): string | undefined =>
  providersWithRefusedKey(refusals).includes(provider)
    ? providerRefusalId({ formId, provider })
    : undefined;
