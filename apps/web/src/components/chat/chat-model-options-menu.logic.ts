import {
  getModelDisplayMetadata,
  getModelReleaseDate,
  isTanStackDeploymentAIProvider,
  RECOMMENDED_CHAT_MODELS,
} from "@stll/ai-catalog";
import type { ModelDisplayMetadata, ReasoningEffort } from "@stll/ai-catalog";
import { classifyBenchmarkModelOptions } from "@stll/ai-catalog/benchmark-frontier";
import type { ModelBenchmarkTradeoff } from "@stll/ai-catalog/benchmark-frontier";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import type { Temporal } from "@stll/time";

import { decodeModelSelection } from "@/components/ai-config-role-models.logic";
import type { ChatModelBenchmarkOption } from "@/features/chat/queries";
import type { TranslationKey } from "@/i18n/types";

/**
 * Each reasoning effort's name, for stella's models and for a coding agent's
 * on the member's computer alike. Indexing it with the runner contract's
 * effort binds that list to this one at compile time.
 */
export const EFFORT_LABEL_KEY = {
  none: "chat.modelSelector.effortValues.none",
  minimal: "chat.modelSelector.effortValues.minimal",
  low: "chat.modelSelector.effortValues.low",
  medium: "chat.modelSelector.effortValues.medium",
  high: "chat.modelSelector.effortValues.high",
  xhigh: "chat.modelSelector.effortValues.xhigh",
  max: "chat.modelSelector.effortValues.max",
} as const satisfies Record<ReasoningEffort, TranslationKey>;

/** The fields of a selectable chat model the picker split needs. */
export type ModelPickerOption = {
  displayName: string;
  /** Brand of the model's maker; differs from `provider` for aggregators. */
  iconProvider: string;
  provider: string;
  value: string;
};

/** The cost and quality data the API sends for one offered route. */
export type ModelPickerBenchmark = Pick<
  ChatModelBenchmarkOption,
  | "availability"
  | "costPerTypicalCallUsd"
  | "iconProvider"
  | "measurements"
  | "provider"
  | "value"
>;

/**
 * Why a row sits in the Recommended section.
 * - `current`: on the catalogue's curated Recommended list.
 * - `new`: the same, and released within the last `NEW_MODEL_DAYS` days.
 * - `selected`: not recommended, kept visible because it is the current pick.
 * - `null`: listed only under All models.
 */
export type ModelRecommendation = "current" | "new" | "selected" | null;

/** The catalogue's say on a model: whether it is curated, its successor. */
export type ModelLineage = {
  recommended: boolean;
  /** ISO day of the release; `null` when the provider published none. */
  releasedOn: string | null;
  supersededBy?: string;
};

/** How long after its release a recommended model is marked as new. */
const NEW_MODEL_DAYS = 60;

// Any route to a curated model qualifies, so match on the product shown.
const isRecommendedProduct = ({
  displayName,
  iconProvider,
}: ModelDisplayMetadata): boolean =>
  RECOMMENDED_CHAT_MODELS.some((modelId) => {
    const curated = getModelDisplayMetadata(modelId);
    return (
      curated?.displayName === displayName &&
      curated.iconProvider === iconProvider
    );
  });

/**
 * Picker values are encoded selections ("provider::modelId"). A deployment
 * (Azure) is named by the organization, so the catalogue says nothing about
 * it, even when its name matches a catalogue model id.
 */
const catalogueLineage = (value: string): ModelLineage | undefined => {
  const selection = decodeModelSelection(value);
  if (
    selection === null ||
    isTanStackDeploymentAIProvider(selection.provider)
  ) {
    return undefined;
  }
  const metadata = getModelDisplayMetadata(selection.modelId);
  if (metadata === null) {
    return undefined;
  }
  return {
    recommended: isRecommendedProduct(metadata),
    releasedOn: getModelReleaseDate(selection.modelId),
    ...(metadata.supersededBy === undefined
      ? {}
      : { supersededBy: metadata.supersededBy }),
  };
};

export type ModelPickerEntry<TOption extends ModelPickerOption> = {
  option: TOption;
  recommendation: ModelRecommendation;
  /** Trade-off among the selectable models; `null` without benchmark data. */
  tradeoff: ModelBenchmarkTradeoff | null;
};

/**
 * `all`: one flat list, used while searching and whenever a split would not
 * shorten the list. `split`: Recommended rows, then everything else behind
 * one "All models" expander.
 */
export type ModelPickerView<TOption extends ModelPickerOption> =
  | { type: "all"; entries: ModelPickerEntry<TOption>[] }
  | {
      type: "split";
      recommended: ModelPickerEntry<TOption>[];
      others: ModelPickerEntry<TOption>[];
    };

/**
 * Trade-offs among the routes this organization can actually send to. The API
 * classifies over the whole catalog (unconfigured providers included); a
 * model that only an unconfigured provider beats is still the best choice
 * here, so the picker re-derives the frontier over its own routes.
 */
const classifySelectableModels = (
  options: readonly ModelPickerOption[],
  benchmarks: readonly ModelPickerBenchmark[],
  lineageOf: (value: string) => ModelLineage | undefined = catalogueLineage,
): ReadonlyMap<string, ModelBenchmarkTradeoff> => {
  const selectable = new Set(options.map(({ value }) => value));
  // A superseded model is never the trade-off to make, so it neither sits on
  // the frontier nor pushes a current model off it.
  return new Map(
    classifyBenchmarkModelOptions(
      benchmarks.filter(({ availability, value }) => {
        if (availability !== "available" || !selectable.has(value)) {
          return false;
        }
        // A model the catalogue has no lineage for is not superseded.
        const lineage = lineageOf(value);
        if (lineage === undefined) {
          return true;
        }
        return lineage.supersededBy === undefined;
      }),
    ).map(({ tradeoff, value }) => [value, tradeoff] as const),
  );
};

type Recommendation = Exclude<ModelRecommendation, "selected">;

/**
 * Recommended = the catalogue's curated list. Benchmarks do not pick it: a
 * Pareto frontier has no notion of generation, so it favours whichever
 * superseded model is cheap or out-rates its successor within noise. A
 * superseded model is never recommended, even if listed.
 *
 * The same model reached through several routes (its maker's API and an
 * aggregator) is recommended once: on the maker's own route when offered,
 * otherwise on the first route in catalogue order.
 */
const getModelRecommendations = ({
  lineageOf,
  options,
  today,
}: {
  lineageOf: (value: string) => ModelLineage | undefined;
  options: readonly ModelPickerOption[];
  today: Temporal.PlainDate;
}): ReadonlyMap<string, Recommendation> => {
  // ISO days sort as text.
  const newSince = today.subtract({ days: NEW_MODEL_DAYS }).toString();
  const newUntil = today.toString();
  const preferred = new Map<
    string,
    { option: ModelPickerOption; recommendation: Recommendation }
  >();
  for (const option of options) {
    const lineage = lineageOf(option.value);
    if (lineage?.recommended !== true || lineage.supersededBy !== undefined) {
      continue;
    }
    const recommendation: Recommendation =
      lineage.releasedOn !== null &&
      lineage.releasedOn >= newSince &&
      lineage.releasedOn <= newUntil
        ? "new"
        : "current";
    const key = `${option.iconProvider}::${option.displayName}`;
    const existing = preferred.get(key);
    if (
      existing === undefined ||
      (existing.option.provider !== existing.option.iconProvider &&
        option.provider === option.iconProvider)
    ) {
      preferred.set(key, { option, recommendation });
    }
  }
  return new Map(
    [...preferred.values()].map(
      ({ option, recommendation }) => [option.value, recommendation] as const,
    ),
  );
};

/**
 * Splits the picker into Recommended and everything else. Search always
 * covers every model. The current selection stays in Recommended even when
 * the catalogue does not recommend it. Without any recommendation (no benchmark data) or
 * without anything left over, the list stays flat.
 */
export const getModelPickerView = <TOption extends ModelPickerOption>({
  benchmarks,
  lineageOf = catalogueLineage,
  options,
  query,
  selectedValue,
  today,
}: {
  benchmarks: readonly ModelPickerBenchmark[];
  lineageOf?: (value: string) => ModelLineage | undefined;
  options: readonly TOption[];
  query: string;
  selectedValue: string | null;
  today: Temporal.PlainDate;
}): ModelPickerView<TOption> => {
  const tradeoffs = classifySelectableModels(options, benchmarks, lineageOf);
  const recommendations = getModelRecommendations({
    lineageOf,
    options,
    today,
  });
  const entries = options.map((option): ModelPickerEntry<TOption> => ({
    option,
    recommendation:
      recommendations.get(option.value) ??
      (option.value === selectedValue ? "selected" : null),
    tradeoff: tradeoffs.get(option.value) ?? null,
  }));

  if (query.trim().length > 0) {
    return {
      type: "all",
      entries: filterBySearchQuery({
        items: entries,
        query,
        fields: ({ option }) => [option.displayName],
      }),
    };
  }

  const recommended = entries.filter(
    ({ recommendation }) => recommendation !== null,
  );
  const others = entries.filter(
    ({ recommendation }) => recommendation === null,
  );
  const hasRecommendation = recommended.some(
    ({ recommendation }) => recommendation !== "selected",
  );
  if (!hasRecommendation || others.length === 0) {
    return { type: "all", entries };
  }
  return { type: "split", recommended, others };
};
