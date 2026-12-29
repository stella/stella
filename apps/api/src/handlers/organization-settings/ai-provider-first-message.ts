import { panic, Result } from "better-result";

import {
  BYOK_MODEL_OPTIONS,
  getModelRate,
  getStandardModelRate,
} from "@stll/ai-catalog";

import {
  probeFetchFailure,
  providerProbeFailure,
  providerReplyError,
} from "@/api/lib/ai-provider-probe";
import type {
  ProbeFetch,
  ProviderProbeResult,
} from "@/api/lib/ai-provider-probe";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { identifyProviderSetupError } from "@/api/lib/errors/provider-error-catalogue";
import { logger } from "@/api/lib/observability/logger";
import type { SafeOutboundFetchResponse } from "@/api/lib/safe-outbound-fetch";
import { isRecord } from "@/api/lib/type-guards";

const FIRST_MESSAGE = "Reply with OK.";
/** Upper estimate of the message's input tokens, to weigh the two rates. */
const FIRST_MESSAGE_INPUT_TOKENS = 16;
/**
 * The lowest `max_output_tokens` OpenAI accepts. OpenRouter documents 1, but
 * hands the limit on to the model's own provider, which for its OpenAI models
 * is this one.
 */
const FIRST_MESSAGE_OUTPUT_TOKENS = 16;

type FirstMessageRequest = {
  url: URL;
  body: Record<string, unknown>;
};

const FIRST_MESSAGE_PROVIDERS = [
  "openai",
  "openrouter",
] as const satisfies readonly (keyof typeof BYOK_MODEL_OPTIONS)[];
type FirstMessageProvider = (typeof FIRST_MESSAGE_PROVIDERS)[number];

/**
 * The providers whose key is checked with a message, each at the address its
 * chats use. Reading the account, which the free check does, says nothing
 * about whether the account can pay for an answer.
 */
const FIRST_MESSAGE_REQUESTS = {
  openai: (model) => ({
    url: new URL("https://api.openai.com/v1/responses"),
    body: {
      model,
      input: FIRST_MESSAGE,
      max_output_tokens: FIRST_MESSAGE_OUTPUT_TOKENS,
      store: false,
    },
  }),
  openrouter: (model) => ({
    url: new URL("https://openrouter.ai/api/v1/chat/completions"),
    body: {
      model,
      messages: [{ role: "user", content: FIRST_MESSAGE }],
      max_tokens: FIRST_MESSAGE_OUTPUT_TOKENS,
      // Otherwise a failed message is sent again to the model's next provider.
      provider: { allow_fallbacks: false },
    },
  }),
} as const satisfies Record<
  FirstMessageProvider,
  (model: string) => FirstMessageRequest
>;

export const isFirstMessageProvider = (
  provider: string,
): provider is FirstMessageProvider =>
  Object.hasOwn(FIRST_MESSAGE_REQUESTS, provider);

/** The offered model that answers the message at the lowest catalogue price. */
export const firstMessageModel = (provider: FirstMessageProvider): string => {
  let cheapest: { modelId: string; cost: number } | undefined;
  for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
    const rate = getModelRate(modelId);
    if (rate === undefined) {
      continue;
    }
    const { inputPerMTok, outputPerMTok } = getStandardModelRate(rate);
    const cost =
      FIRST_MESSAGE_INPUT_TOKENS * inputPerMTok +
      FIRST_MESSAGE_OUTPUT_TOKENS * outputPerMTok;
    if (cheapest === undefined || cost < cheapest.cost) {
      cheapest = { modelId, cost };
    }
  }
  return cheapest?.modelId ?? panic(`No priced model offered for ${provider}`);
};

/**
 * OpenRouter answers 402 also while other requests of the account hold its
 * remaining budget, and names the instant a spent limit starts over (null for
 * one that never does). Both pass by themselves.
 */
const isPassingCreditHold = (
  response: SafeOutboundFetchResponse,
  error: Record<string, unknown> | undefined,
): boolean => {
  const metadata = error?.["metadata"];
  return (
    response.headers.has("retry-after") ||
    (isRecord(metadata) &&
      (metadata["limit_source"] === "openrouter_in_flight_budget" ||
        typeof metadata["resets_at"] === "string"))
  );
};

const refusesKey = (
  provider: FirstMessageProvider,
  response: SafeOutboundFetchResponse,
): boolean => {
  if (response.status === 401) {
    return true;
  }
  // OpenRouter can report an error in the body of a 200.
  const error = providerReplyError(response);
  if (identifyProviderSetupError({ provider, error }) === undefined) {
    return false;
  }
  return provider !== "openrouter" || !isPassingCreditHold(response, error);
};

type SendFirstMessageOptions = {
  provider: FirstMessageProvider;
  apiKey: string;
  permit: ThirdPartyOutboundPermit;
  timeoutMs: number;
  fetchBytes?: ProbeFetch;
};

/**
 * One smallest possible message with a key that passed the free check, sent
 * once. Only a clear refusal fails it: the key rejected, or no credit or
 * billing behind it. An answer cut off by the limit is an answer; a timeout, a
 * rate limit, an outage or a model the key may not use leaves the free check's
 * result standing.
 */
export const sendFirstMessage = async ({
  provider,
  apiKey,
  permit,
  timeoutMs,
  fetchBytes = safeOutboundFetchBytes,
}: SendFirstMessageOptions): Promise<ProviderProbeResult> => {
  const { url, body } = FIRST_MESSAGE_REQUESTS[provider](
    firstMessageModel(provider),
  );
  const response = await fetchBytes({
    permit,
    url,
    body: JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    method: "POST",
    transfer: { type: "bounded-metadata", totalTimeoutMs: timeoutMs },
  });
  if (Result.isError(response)) {
    // Logs the failure; the free check already vouched for the key.
    probeFetchFailure(provider, response.error);
    return { valid: true };
  }
  if (refusesKey(provider, response.value)) {
    return providerProbeFailure({
      secrets: [apiKey],
      provider,
      response: response.value,
    });
  }
  if (!response.value.ok) {
    logger.warn("ai_config.first_message_unanswered", {
      provider,
      "provider.status_code": response.value.status,
    });
  }
  return { valid: true };
};
