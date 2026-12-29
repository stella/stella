import type { SafeErrorBody } from "@stll/api-contract/handler-refusal";

const PROVIDER_WORDS = "Google rejected the key (HTTP 400): API key not valid.";

/** How the API answers a save whose Google key the provider turned down. */
export const REFUSED_GOOGLE_KEY = {
  code: "ai_config_provider_validation_failed",
  message: `google: ${PROVIDER_WORDS}`,
  providerRefusals: [{ provider: "google", code: null, message: PROVIDER_WORDS }],
} satisfies SafeErrorBody;

/** What every place that takes a key says of that refusal, in the reader's
 *  catalogue text for a refused key. */
export const refusedGoogleKeyText = (providerKeyInvalid: string) =>
  `${providerKeyInvalid.replace("{provider}", () => "Google")}${PROVIDER_WORDS}`;
