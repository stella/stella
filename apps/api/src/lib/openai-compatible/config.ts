import { Result } from "better-result";
import * as v from "valibot";

import {
  OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS,
  OPENAI_COMPATIBLE_MAX_MODELS,
  OPENAI_COMPATIBLE_MODEL_ID_PATTERN,
} from "@stll/ai-catalog";
import {
  OPENAI_COMPATIBLE_REPLY_STARTS,
  OPENAI_COMPATIBLE_TOOL_CALLING,
} from "@stll/ai-catalog/deployment-capabilities";
import type {
  OpenAICompatibleDeploymentModel,
  OpenAICompatibleReplyStart,
  OpenAICompatibleToolCalling,
} from "@stll/ai-catalog/deployment-capabilities";

import {
  isOperatorPrivateOrigin,
  parseSafeOutboundUrl,
} from "@/api/lib/safe-outbound-fetch";
import type { OutboundNetworkPolicy } from "@/api/lib/safe-outbound-fetch";

/**
 * One model an organization runs on its OpenAI-compatible server: the id the
 * server serves it under (the request's `model`) and what the admin declared
 * about it, since such servers report neither.
 */
export type OpenAICompatibleModel = {
  id: string;
  toolCalling: OpenAICompatibleToolCalling;
  replyStart: OpenAICompatibleReplyStart;
  contextWindowTokens: number;
};

const modelInputSchema = v.strictObject({
  id: v.pipe(
    v.string(),
    v.maxLength(256),
    v.regex(new RegExp(OPENAI_COMPATIBLE_MODEL_ID_PATTERN, "u")),
  ),
  toolCalling: v.picklist(OPENAI_COMPATIBLE_TOOL_CALLING),
  replyStart: v.picklist(OPENAI_COMPATIBLE_REPLY_STARTS),
  contextWindowTokens: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.min),
    v.maxValue(OPENAI_COMPATIBLE_CONTEXT_WINDOW_TOKENS.max),
  ),
});

/**
 * The models an admin lists in settings, and the stored form: the same
 * shape, so a stored config is read with the rules it was saved under.
 */
export const openAICompatibleModelsSchema = v.pipe(
  v.array(modelInputSchema),
  v.minLength(1),
  v.maxLength(OPENAI_COMPATIBLE_MAX_MODELS),
  v.check(
    (models) => new Set(models.map(({ id }) => id)).size === models.length,
    "Each model can be listed once",
  ),
);

export type OpenAICompatibleBaseURLResult =
  { ok: true; baseURL: string } | { ok: false; error: string };

/**
 * The stored form of a server's base URL, `<origin><path>` without a
 * trailing slash: the `/v1` root the API's `/models` and `/chat/completions`
 * hang off. A public server must use HTTPS on a public host; an origin the
 * operator listed may use HTTP and a private host. Where it resolves is
 * checked on every request (`safe-outbound-fetch.ts`).
 */
export const normalizeOpenAICompatibleBaseURL = (
  rawEndpoint: string,
  network: OutboundNetworkPolicy,
): OpenAICompatibleBaseURLResult => {
  const trimmed = rawEndpoint.trim();
  const candidate = URL.parse(trimmed);
  const parsed =
    candidate !== null && isOperatorPrivateOrigin(candidate, network)
      ? Result.ok(candidate)
      : parseSafeOutboundUrl(trimmed);
  if (Result.isError(parsed)) {
    return {
      ok: false,
      error: parsed.error.message.replace(/^URL\b/u, "Endpoint"),
    };
  }
  const url = parsed.value;
  if (url.username !== "" || url.password !== "") {
    return { ok: false, error: "Endpoint must not contain credentials" };
  }
  if (url.search !== "" || url.hash !== "") {
    return {
      ok: false,
      error: "Endpoint must not include query parameters or fragments",
    };
  }
  return {
    ok: true,
    baseURL: `${url.origin}${trimTrailingSlashes(url.pathname)}`,
  };
};

/**
 * Whether an organization's OpenAI-compatible config can run, and where. A
 * stored base URL is normalized again under the current network policy, so
 * a private origin the operator has since unlisted is refused before any
 * request instead of being sent to.
 */
export type OpenAICompatibleConfigState =
  | {
      status: "validated";
      baseURL: string;
      models: readonly OpenAICompatibleModel[];
    }
  | { status: "needs-validation"; reason: "endpoint-not-allowed" };

export const openAICompatibleConfigState = (
  config: { baseURL: string; models: readonly OpenAICompatibleModel[] },
  network: OutboundNetworkPolicy,
): OpenAICompatibleConfigState => {
  const normalized = normalizeOpenAICompatibleBaseURL(config.baseURL, network);
  return normalized.ok
    ? {
        status: "validated",
        baseURL: normalized.baseURL,
        models: config.models,
      }
    : { status: "needs-validation", reason: "endpoint-not-allowed" };
};

/** A model as its capabilities are read: the admin's declaration. */
export const openAICompatibleDeploymentModel = ({
  toolCalling,
  replyStart,
  contextWindowTokens,
}: OpenAICompatibleModel): OpenAICompatibleDeploymentModel => ({
  provider: "openai_compatible",
  toolCalling,
  replyStart,
  contextWindowTokens,
});

/** The listed model `id` names, if the organization runs one. */
export const findOpenAICompatibleModel = (
  state: OpenAICompatibleConfigState,
  id: string,
): OpenAICompatibleModel | undefined =>
  state.status === "validated"
    ? state.models.find((model) => model.id === id)
    : undefined;

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
};
