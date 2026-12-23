/**
 * Hand-reviewed mapping from every offered model to the exact Text Arena
 * (LMArena) leaderboard rows that measured it.
 *
 * Map only exact model identity. A source id is the leaderboard's
 * `model_name` verbatim: a display name with an optional parenthesised
 * effort, so `Claude Opus 5 (High)` is Claude Opus 5 at `high`, and a name
 * without an effort was measured at the provider's default effort
 * (`reasoningEffort: null`). A parenthesised date or thinking budget is part
 * of the identity (`Claude Sonnet 4.5 (20250929)`). An empty array is an
 * explicit "no measured variant", never a gap to fill with a sibling, a
 * preview, or a floating alias.
 *
 * `benchmarks.gen.ts` holds the ratings for every source id referenced here;
 * regenerate it with `bun --filter @stll/ai-catalog gen:benchmarks`.
 */
import type {
  MODEL_DEFAULT_REASONING_EFFORTS,
  MODEL_REASONING_EFFORTS,
} from "./capabilities.gen";
import type { OfferedBYOKModelId } from "./index";

export const MODEL_BENCHMARK_NAME = "Text Arena";
export const MODEL_BENCHMARK_LICENCE = "CC BY 4.0";
export const MODEL_BENCHMARK_DATASET = "lmarena-ai/leaderboard-dataset";
export const MODEL_BENCHMARK_SOURCE_URL = `https://huggingface.co/datasets/${MODEL_BENCHMARK_DATASET}`;
/** Style-controlled ratings discount formatting and length preferences. */
export const MODEL_BENCHMARK_CONFIG = "text_style_control";
export const MODEL_BENCHMARK_SPLIT = "latest";
export const MODEL_BENCHMARK_CATEGORY = "overall";

type ModelEfforts<TModelId extends OfferedBYOKModelId> =
  (typeof MODEL_REASONING_EFFORTS)[TModelId] extends readonly (infer TEffort)[]
    ? TEffort
    : never;

/**
 * A row without an effort was measured at the provider's own default. A
 * route that publishes a concrete named default (OpenRouter) sends that named
 * effort for "default", which is not what the row measured, so such routes
 * cannot map a `null` effort.
 */
type ProviderDefaultEffort<TModelId extends OfferedBYOKModelId> =
  (typeof MODEL_DEFAULT_REASONING_EFFORTS)[TModelId] extends null
    ? null
    : never;

type ModelBenchmarkSource<TModelId extends OfferedBYOKModelId> = {
  sourceModelId: string;
  reasoningEffort: ModelEfforts<TModelId> | ProviderDefaultEffort<TModelId>;
};

type ModelBenchmarkSourceMap = {
  readonly [
    TModelId in OfferedBYOKModelId
  ]: readonly ModelBenchmarkSource<TModelId>[];
};

export const MODEL_BENCHMARK_SOURCES = {
  "anthropic/claude-haiku-5.5": [],
  "us.anthropic.claude-haiku-5-5": [],
  "claude-haiku-5-5": [],
  "gemini-helium": [],
  "gemini-4-neon": [],
  "gemini-4-hydrogen": [],
  "gemini-4-carbon": [],
  "gemini-3.8-flash": [
    { sourceModelId: "Gemini 3.8 Flash (High)", reasoningEffort: "high" },
  ],
  "gemini-3.6-flash": [
    { sourceModelId: "Gemini 3.6 Flash (High)", reasoningEffort: "high" },
  ],
  "gemini-3.5-flash-lite": [
    { sourceModelId: "Gemini 3.5 Flash-Lite", reasoningEffort: null },
  ],
  "gemini-3.1-pro-preview": [
    { sourceModelId: "Gemini 3.1 Pro Preview", reasoningEffort: null },
  ],
  "openai/gpt-6.3-astra": [],
  "openai/gpt-6.2-astra": [],
  "openai/gpt-6.2-sol": [],
  "openai/gpt-6.1-sol": [],
  "openai/gpt-6.1-terra": [],
  "openai/gpt-6-astra": [
    { sourceModelId: "GPT-6 Astra (Max)", reasoningEffort: "max" },
  ],
  "openai/gpt-6-sol": [
    { sourceModelId: "GPT-6 Sol (Max)", reasoningEffort: "max" },
  ],
  "openai/gpt-6-luna": [
    { sourceModelId: "GPT-6 Luna (Max)", reasoningEffort: "max" },
  ],
  "openai/gpt-5.6-sol": [
    { sourceModelId: "GPT-5.6 Sol (xHigh)", reasoningEffort: "xhigh" },
  ],
  "openai/gpt-5.6-terra": [
    { sourceModelId: "GPT-5.6 Terra (xHigh)", reasoningEffort: "xhigh" },
  ],
  "openai/gpt-5.6-luna": [
    { sourceModelId: "GPT-5.6 Luna (xHigh)", reasoningEffort: "xhigh" },
  ],
  "google/gemini-helium": [],
  "google/gemini-4-neon": [],
  "google/gemini-4-hydrogen": [],
  "google/gemini-4-carbon": [],
  "google/gemini-3.8-flash": [
    { sourceModelId: "Gemini 3.8 Flash (High)", reasoningEffort: "high" },
  ],
  "google/gemini-3.6-flash": [
    { sourceModelId: "Gemini 3.6 Flash (High)", reasoningEffort: "high" },
  ],
  // A row without an effort cannot map to a route with a named default.
  "google/gemini-3.5-flash-lite": [],
  "google/gemini-3.1-pro-preview": [],
  "anthropic/claude-opus-5.6": [],
  "anthropic/claude-sonnet-5.6": [],
  "anthropic/claude-sonnet-5.5": [],
  "anthropic/claude-sonnet-5": [
    { sourceModelId: "Claude Sonnet 5 (High)", reasoningEffort: "high" },
  ],
  "anthropic/claude-opus-5": [
    { sourceModelId: "Claude Opus 5 (High)", reasoningEffort: "high" },
    { sourceModelId: "Claude Opus 5 (Max)", reasoningEffort: "max" },
  ],
  "anthropic/claude-opus-4.8": [
    { sourceModelId: "Claude Opus 4.8 (High)", reasoningEffort: "high" },
  ],
  // Only a row without an effort exists; this route has a named default.
  "anthropic/claude-sonnet-4.6": [],
  "openai/gpt-5.5": [
    { sourceModelId: "GPT-5.5 (High)", reasoningEffort: "high" },
  ],
  "openai/gpt-5.4-mini": [
    { sourceModelId: "GPT-5.4 mini (High)", reasoningEffort: "high" },
  ],
  "gpt-6.3-astra": [],
  "gpt-6.2-astra": [],
  "gpt-6.2-sol": [],
  "gpt-6.1-sol": [],
  "gpt-6.1-terra": [],
  "gpt-6-astra": [
    { sourceModelId: "GPT-6 Astra (Max)", reasoningEffort: "max" },
  ],
  "gpt-6-sol": [{ sourceModelId: "GPT-6 Sol (Max)", reasoningEffort: "max" }],
  "gpt-6-luna": [{ sourceModelId: "GPT-6 Luna (Max)", reasoningEffort: "max" }],
  // OpenAI serves GPT-5.6 Sol under the bare `gpt-5.6` alias.
  "gpt-5.6": [
    { sourceModelId: "GPT-5.6 Sol (xHigh)", reasoningEffort: "xhigh" },
  ],
  "gpt-5.6-terra": [
    { sourceModelId: "GPT-5.6 Terra (xHigh)", reasoningEffort: "xhigh" },
  ],
  "gpt-5.6-luna": [
    { sourceModelId: "GPT-5.6 Luna (xHigh)", reasoningEffort: "xhigh" },
  ],
  "gpt-5.5": [
    { sourceModelId: "GPT-5.5", reasoningEffort: null },
    { sourceModelId: "GPT-5.5 (High)", reasoningEffort: "high" },
  ],
  "gpt-5.4": [
    { sourceModelId: "GPT-5.4", reasoningEffort: null },
    { sourceModelId: "GPT-5.4 (High)", reasoningEffort: "high" },
  ],
  "gpt-5.4-mini": [
    { sourceModelId: "GPT-5.4 mini (High)", reasoningEffort: "high" },
  ],
  "gpt-5.2": [
    { sourceModelId: "GPT-5.2", reasoningEffort: null },
    { sourceModelId: "GPT-5.2 (High)", reasoningEffort: "high" },
  ],
  "claude-sonnet-5-6": [],
  "claude-sonnet-5-5": [],
  "claude-sonnet-5": [
    { sourceModelId: "Claude Sonnet 5 (High)", reasoningEffort: "high" },
  ],
  "claude-fable-5-2": [],
  "claude-fable-5-1": [
    { sourceModelId: "Claude Fable 5.1 (Max)", reasoningEffort: "max" },
  ],
  "claude-fable-5": [
    { sourceModelId: "Claude Fable 5 (High)", reasoningEffort: "high" },
  ],
  "claude-opus-5-6": [],
  "claude-opus-5-5": [
    { sourceModelId: "Claude Opus 5.5 (High)", reasoningEffort: "high" },
  ],
  "claude-opus-5": [
    { sourceModelId: "Claude Opus 5 (High)", reasoningEffort: "high" },
    { sourceModelId: "Claude Opus 5 (Max)", reasoningEffort: "max" },
  ],
  "claude-opus-4-8": [
    { sourceModelId: "Claude Opus 4.8", reasoningEffort: null },
    { sourceModelId: "Claude Opus 4.8 (High)", reasoningEffort: "high" },
  ],
  "claude-opus-4-7": [
    { sourceModelId: "Claude Opus 4.7", reasoningEffort: null },
    { sourceModelId: "Claude Opus 4.7 (High)", reasoningEffort: "high" },
  ],
  "claude-sonnet-4-6": [
    { sourceModelId: "Claude Sonnet 4.6", reasoningEffort: null },
  ],
  "claude-opus-4-6": [
    { sourceModelId: "Claude Opus 4.6", reasoningEffort: null },
    { sourceModelId: "Claude Opus 4.6 (High)", reasoningEffort: "high" },
  ],
  "claude-haiku-4-5-20251001": [
    { sourceModelId: "Claude Haiku 4.5 (20251001)", reasoningEffort: null },
  ],
  // The `(High, 32K, ...)` row is a thinking budget this route does not expose.
  "us.anthropic.claude-sonnet-4-5-20250929-v1:0": [
    { sourceModelId: "Claude Sonnet 4.5 (20250929)", reasoningEffort: null },
  ],
  "us.anthropic.claude-haiku-4-5-20251001-v1:0": [
    { sourceModelId: "Claude Haiku 4.5 (20251001)", reasoningEffort: null },
  ],
  "us.amazon.nova-pro-v1:0": [
    { sourceModelId: "Amazon Nova Pro 1.0", reasoningEffort: null },
  ],
  "us.amazon.nova-lite-v1:0": [
    { sourceModelId: "Amazon Nova Lite 1.0", reasoningEffort: null },
  ],
  "us.amazon.nova-micro-v1:0": [
    { sourceModelId: "Amazon Nova Micro 1.0", reasoningEffort: null },
  ],
  "openai.gpt-oss-120b-1:0": [
    { sourceModelId: "gpt-oss-120b", reasoningEffort: null },
  ],
  "openai.gpt-oss-20b-1:0": [
    { sourceModelId: "gpt-oss-20b", reasoningEffort: null },
  ],
  "mistral-5-flash": [],
  "mistral-5-nano": [],
  "mistralai/mistral-5-flash": [],
  "mistralai/mistral-5-nano": [],
  "mistral-large-4": [],
  // `-latest` aliases move between pinned releases; Arena ranks pinned ones.
  "mistral-large-latest": [],
  "mistral-small-latest": [],
} as const satisfies ModelBenchmarkSourceMap;

/** One snapshot row; ratings are Elo-scale with a published confidence interval. */
export type ModelBenchmarkRating = {
  rating: number;
  ratingLower: number;
  ratingUpper: number;
  rank: number;
  voteCount: number;
};

type ModelBenchmarkSourceEntry =
  (typeof MODEL_BENCHMARK_SOURCES)[OfferedBYOKModelId][number];

/** Every Arena model id the catalog references; the snapshot must cover it. */
export type ModelBenchmarkSourceModelId =
  ModelBenchmarkSourceEntry["sourceModelId"];
