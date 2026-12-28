import { BYOK_MODEL_OPTIONS } from "@stll/ai-catalog";
import type {
  DecisionModelProvider,
  OrganizationAIProvider,
} from "@stll/ai-catalog";

/** Who served a metered model call: a text or decision provider, or the one
 *  transcription provider reached without a gateway. */
export type UsageModelProvider =
  OrganizationAIProvider | DecisionModelProvider | "elevenlabs" | "desktop";

/** The provider named no such count. Stored as null, and never as 0. */
export const TOKENS_NOT_REPORTED = "not_reported";

type ReportedTokenCount = number | typeof TOKENS_NOT_REPORTED;

/** A call's token counts as its provider reported them. */
type UsageTokenCounts = {
  /** The whole input, cache reads and writes included. */
  input: ReportedTokenCount;
  /** The whole output, reasoning included. */
  output: ReportedTokenCount;
  cacheRead: ReportedTokenCount;
  cacheWrite: ReportedTokenCount;
  reasoning: ReportedTokenCount;
};

export const NO_TOKENS_REPORTED = {
  input: TOKENS_NOT_REPORTED,
  output: TOKENS_NOT_REPORTED,
  cacheRead: TOKENS_NOT_REPORTED,
  cacheWrite: TOKENS_NOT_REPORTED,
  reasoning: TOKENS_NOT_REPORTED,
} as const satisfies UsageTokenCounts;

/** Which model served a metered call, and what it reported using. */
export type UsageModelCall = {
  provider: UsageModelProvider;
  requestedModelId: string;
  /** The model the provider says answered; undefined when it named none. */
  answeredModelId: string | undefined;
  tokens: UsageTokenCounts;
};

// The counts are `integer` columns.
const MAX_STORED_TOKENS = 2 ** 31 - 1;

/** A provider's count as reported, or `not_reported` for a missing or
 *  malformed one: a guess would read as a measurement. */
export const reportedTokenCount = (value: unknown): ReportedTokenCount =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_STORED_TOKENS
    ? value
    : TOKENS_NOT_REPORTED;

/**
 * The counts of one call from its adapter's usage. Adapters write 0 for an
 * input or output count the provider left out, and nothing they return tells
 * the two apart, so a zero there is not reported. They leave out the other
 * counts instead, so a zero of those is the provider's.
 */
export const adapterTokenCounts = (
  counts: Partial<Record<keyof UsageTokenCounts, unknown>>,
): UsageTokenCounts => ({
  input:
    counts.input === 0 ? TOKENS_NOT_REPORTED : reportedTokenCount(counts.input),
  output:
    counts.output === 0
      ? TOKENS_NOT_REPORTED
      : reportedTokenCount(counts.output),
  cacheRead: reportedTokenCount(counts.cacheRead),
  cacheWrite: reportedTokenCount(counts.cacheWrite),
  reasoning: reportedTokenCount(counts.reasoning),
});

// A model id as providers name models. The answering id comes from the
// provider's response, so anything else is not kept.
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/u;

/**
 * The answering model's id, where it is one to keep. An organization's own
 * server answers with whatever it was written to, so its calls keep only the
 * id the organization configured.
 */
const keptAnsweredModelId = ({
  answeredModelId,
  provider,
}: Pick<UsageModelCall, "answeredModelId" | "provider">) =>
  provider !== "openai_compatible" &&
  answeredModelId !== undefined &&
  MODEL_ID_PATTERN.test(answeredModelId)
    ? answeredModelId
    : undefined;

const storedTokenCount = (count: ReportedTokenCount): number | null =>
  count === TOKENS_NOT_REPORTED ? null : count;

// A desktop reports its own model names. Retain only catalog identifiers
// and the fixed aliases offered by the harnesses, even on a reroute.
const desktopModels = new Set<string>([
  ...Object.values(BYOK_MODEL_OPTIONS).flat(),
  "sonnet",
  "opus",
  "haiku",
]);
const desktopModel = (id: string | undefined) =>
  id !== undefined && desktopModels.has(id) ? id : null;

/** The `usage_events` columns of a model call. */
export const usageModelCallColumns = ({
  provider,
  requestedModelId,
  answeredModelId,
  tokens,
}: UsageModelCall) => {
  const requested =
    provider === "desktop" ? desktopModel(requestedModelId) : requestedModelId;
  const modelId =
    provider === "desktop"
      ? desktopModel(answeredModelId ?? requestedModelId)
      : (keptAnsweredModelId({ answeredModelId, provider }) ?? requested);
  return {
    modelProvider: provider,
    modelId,
    requestedModelId: modelId === requested ? null : requested,
    inputTokens: storedTokenCount(tokens.input),
    outputTokens: storedTokenCount(tokens.output),
    cacheReadTokens: storedTokenCount(tokens.cacheRead),
    cacheWriteTokens: storedTokenCount(tokens.cacheWrite),
    reasoningTokens: storedTokenCount(tokens.reasoning),
  };
};
