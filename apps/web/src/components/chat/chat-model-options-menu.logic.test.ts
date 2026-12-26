import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  BYOK_MODEL_OPTIONS,
  getModelDisplayMetadata,
  getModelReleaseDate,
  RECOMMENDED_CHAT_MODELS,
} from "@stll/ai-catalog";
import type { BYOKProvider } from "@stll/ai-catalog";
import { assertProperty } from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import { getModelPickerView } from "@/components/chat/chat-model-options-menu.logic";
import type {
  ModelPickerBenchmark,
  ModelPickerEntry,
  ModelPickerOption,
  ModelPickerView,
} from "@/components/chat/chat-model-options-menu.logic";

type Model = {
  cost?: number;
  curated?: boolean;
  supersededBy?: string;
  maker: BYOKProvider;
  name: string;
  provider?: BYOKProvider;
  rating?: number | undefined;
  releasedOn?: string | undefined;
  unconfigured?: boolean;
};

const TODAY = Temporal.PlainDate.from("2026-12-22");
const PROPERTY_TEXT_PARTS_MAX = 24;
const PROPERTY_MODEL_OPTIONS_MAX = 20;

const valueOf = ({ maker, name, provider }: Model): string =>
  `${provider ?? maker}::${name}`;

const optionOf = (model: Model): ModelPickerOption => ({
  displayName: model.name,
  iconProvider: model.maker,
  provider: model.provider ?? model.maker,
  value: valueOf(model),
});

const benchmarkOf = (model: Model): ModelPickerBenchmark => ({
  availability: model.unconfigured ? "provider_unconfigured" : "available",
  costPerTypicalCallUsd: model.cost ?? null,
  iconProvider: model.maker,
  measurements:
    model.rating === undefined
      ? []
      : [
          {
            classification: "frontier",
            premium: false,
            rating: model.rating,
            ratingLower: model.rating - 2,
            ratingUpper: model.rating + 2,
            reasoningEffort: "high",
            sourceModelId: `${model.name}-high`,
          },
        ],
  provider: model.provider ?? model.maker,
  value: valueOf(model),
});

const view = (
  models: readonly Model[],
  {
    query = "",
    selected = null,
  }: { query?: string; selected?: string | null } = {},
): ModelPickerView<ModelPickerOption> =>
  getModelPickerView({
    benchmarks: models.map(benchmarkOf),
    lineageOf: (value) => {
      const model = models.find((candidate) => valueOf(candidate) === value);
      return model === undefined
        ? undefined
        : {
            recommended: model.curated === true,
            releasedOn: model.releasedOn ?? null,
            ...(model.supersededBy === undefined
              ? {}
              : { supersededBy: model.supersededBy }),
          };
    },
    options: models.filter(({ unconfigured }) => !unconfigured).map(optionOf),
    query,
    selectedValue: selected,
    today: TODAY,
  });

const names = (entries: readonly ModelPickerEntry<ModelPickerOption>[]) =>
  entries.map(({ option, recommendation }) =>
    recommendation === null || recommendation === "current"
      ? option.value
      : `${option.value} (${recommendation})`,
  );

const luna: Model = {
  cost: 0.003,
  maker: "openai",
  name: "Luna",
  rating: 1440,
  curated: true,
};
const sol: Model = {
  cost: 0.06,
  maker: "openai",
  name: "Sol",
  rating: 1480,
  curated: true,
};
const astra: Model = {
  cost: 0.3,
  maker: "openai",
  name: "Astra",
  rating: 1470,
};
// Cheaper than its successor and on the cost and quality frontier.
const oldLuna: Model = {
  cost: 0.001,
  maker: "openai",
  name: "Old Luna",
  rating: 1430,
  curated: true,
  supersededBy: "openai::Luna",
};
const flash: Model = {
  cost: 0.02,
  maker: "google",
  name: "Flash",
  rating: 1490,
  curated: true,
};

describe("model picker split", () => {
  test("recommends the curated models and keeps the rest behind All models", () => {
    const result = view([luna, sol, astra, flash]);
    if (result.type !== "split") {
      throw new Error("expected a split view");
    }
    expect(names(result.recommended)).toEqual([
      "openai::Luna",
      "openai::Sol",
      "google::Flash",
    ]);
    expect(names(result.others)).toEqual(["openai::Astra"]);
  });

  test("never recommends a superseded model, even a cheap frontier one", () => {
    const result = view([oldLuna, luna, sol, astra]);
    expect(result.type === "split" && names(result.recommended)).toEqual([
      "openai::Luna",
      "openai::Sol",
    ]);
    expect(result.type === "split" && names(result.others)).toEqual([
      "openai::Old Luna",
      "openai::Astra",
    ]);
  });

  test("a superseded model leaves the trade-off frontier", () => {
    const result = view([oldLuna, luna, sol]);
    const tradeoffOf = (value: string) =>
      (result.type === "split"
        ? [...result.recommended, ...result.others]
        : result.entries
      ).find(({ option }) => option.value === value)?.tradeoff;
    expect(tradeoffOf("openai::Old Luna")).toBeNull();
    expect(tradeoffOf("openai::Luna")?.type).toBe("pareto");
  });

  test("recommends a highly rated current flagship that an older model out-rates", () => {
    const olderOpus: Model = {
      cost: 0.1,
      maker: "anthropic",
      name: "Opus Old",
      rating: 1506,
      supersededBy: "anthropic::Opus",
    };
    const opus: Model = {
      cost: 0.1,
      maker: "anthropic",
      name: "Opus",
      rating: 1504,
      curated: true,
    };
    const result = view([olderOpus, opus, luna]);
    expect(result.type === "split" && names(result.recommended)).toEqual([
      "anthropic::Opus",
      "openai::Luna",
    ]);
  });

  test("keeps an unrecommended selection visible in Recommended", () => {
    const result = view([luna, sol, astra, oldLuna], {
      selected: "openai::Astra",
    });
    expect(result.type === "split" && names(result.recommended)).toEqual([
      "openai::Luna",
      "openai::Sol",
      "openai::Astra (selected)",
    ]);
    expect(result.type === "split" && names(result.others)).toEqual([
      "openai::Old Luna",
    ]);
  });

  test("recommends a model once, on its maker's own route", () => {
    const viaAggregator: Model = { ...flash, provider: "openrouter" };
    const result = view([viaAggregator, flash, astra]);
    expect(result.type === "split" && names(result.recommended)).toEqual([
      "google::Flash",
    ]);
    expect(result.type === "split" && names(result.others)).toEqual([
      "openrouter::Flash",
      "openai::Astra",
    ]);
  });

  test("recommends an aggregator route when the maker's own is not selectable", () => {
    const result = view([{ ...flash, provider: "openrouter" }, astra]);
    expect(result.type === "split" && names(result.recommended)).toEqual([
      "openrouter::Flash",
    ]);
  });

  test("marks a recommended model as new for 60 days after its release", () => {
    const released = (name: string, releasedOn?: string): Model => ({
      cost: 0.01,
      curated: true,
      maker: "openai",
      name,
      // A rating or its absence says nothing about age.
      rating: name === "Today" ? 1500 : undefined,
      releasedOn,
    });
    const result = view([
      released("Tomorrow", "2026-12-23"),
      released("Today", "2026-12-22"),
      released("Day 60", "2026-10-23"),
      released("Day 61", "2026-10-22"),
      released("Undated"),
      { cost: 0.01, maker: "openai", name: "Other", releasedOn: "2026-12-22" },
    ]);
    expect(result.type === "split" && names(result.recommended)).toEqual([
      "openai::Tomorrow",
      "openai::Today (new)",
      "openai::Day 60 (new)",
      "openai::Day 61",
      "openai::Undated",
    ]);
  });

  test("searches every model, recommended or not", () => {
    const result = view([luna, sol, astra], { query: " astr " });
    expect(result.type).toBe("all");
    expect(result.type === "all" && names(result.entries)).toEqual([
      "openai::Astra",
    ]);
  });

  test("trims the query, folds case and accents, and matches display names rather than providers", () => {
    const cafe: Model = { maker: "openai", name: "Café" };
    const cafeWithoutAccent: Model = { maker: "google", name: "Cafe" };

    expect(view([cafe, cafeWithoutAccent], { query: "  CAFE " })).toMatchObject(
      {
        type: "all",
        entries: [
          { option: { value: "openai::Café" } },
          { option: { value: "google::Cafe" } },
        ],
      },
    );
    expect(view([luna, sol], { query: "openai" })).toMatchObject({
      type: "all",
      entries: [],
    });
  });

  test("keeps every display-name match in catalogue order", () => {
    const models = Array.from({ length: 60 }, (_, index) => ({
      maker: "openai" as const,
      name: `Model ${index}`,
    }));
    const result = view(models, { query: "model" });

    expect(result.type).toBe("all");
    expect(
      result.type === "all" && result.entries.map(({ option }) => option.value),
    ).toEqual(models.map(valueOf));
  });

  test("matches malformed display-name UTF-16 through the replacement character", () => {
    const malformed: Model = { maker: "openai", name: "A\ud800stra" };
    const result = view([malformed], { query: "\uFFFD" });

    expect(result.type === "all" && names(result.entries)).toEqual([
      "openai::A\ud800stra",
    ]);
  });

  test("stays flat without a recommendation", () => {
    const unrated: Model[] = [
      { maker: "mistral", name: "Large" },
      { maker: "mistral", name: "Small" },
    ];
    expect(view(unrated, { selected: "mistral::Small" }).type).toBe("all");
  });

  test("stays flat when every model is recommended", () => {
    expect(view([luna, sol]).type).toBe("all");
  });
});

describe("the real catalogue", () => {
  test("an Azure deployment named like a curated model is not recommended for it", () => {
    const curatedId = RECOMMENDED_CHAT_MODELS[0];
    const curated = getModelDisplayMetadata(curatedId);
    if (curated === null) {
      throw new Error("curated model without display metadata");
    }
    const catalogue = {
      displayName: curated.displayName,
      iconProvider: curated.iconProvider,
      provider: curated.iconProvider,
      value: `${curated.iconProvider}::${curatedId}`,
    };
    const deployment = {
      displayName: curatedId,
      iconProvider: "azure_foundry",
      provider: "azure_foundry",
      value: `azure_foundry::${curatedId}`,
    };
    const result = getModelPickerView({
      benchmarks: [],
      options: [catalogue, deployment],
      query: "",
      selectedValue: null,
      // Long after every release, so age plays no part.
      today: Temporal.PlainDate.from("2100-01-01"),
    });
    expect(result).toEqual({
      type: "split",
      recommended: [
        { option: catalogue, recommendation: "current", tradeoff: null },
      ],
      others: [{ option: deployment, recommendation: null, tradeoff: null }],
    });
  });

  test("marks a curated model as new by its catalogue release day", () => {
    const modelId = "claude-opus-5-6";
    const released = Temporal.PlainDate.from(
      getModelReleaseDate(modelId) ?? panic(`${modelId} has no release day`),
    );
    const option = {
      displayName:
        getModelDisplayMetadata(modelId)?.displayName ??
        panic(`Missing metadata for ${modelId}`),
      iconProvider: "anthropic",
      provider: "anthropic",
      value: `anthropic::${modelId}`,
    };
    // A search answers with one flat list.
    const viewOn = (today: Temporal.PlainDate) =>
      getModelPickerView({
        benchmarks: [],
        options: [option],
        query: option.displayName,
        selectedValue: null,
        today,
      });
    expect(viewOn(released)).toMatchObject({
      entries: [{ recommendation: "new" }],
    });
    expect(viewOn(released.add({ days: 61 }))).toMatchObject({
      entries: [{ recommendation: "current" }],
    });
  });

  test("recommends the curated list for an organization with every direct provider", () => {
    // Every provider that serves only its own models (no aggregators).
    const options = Object.entries(BYOK_MODEL_OPTIONS).flatMap(
      ([provider, models]) => {
        const rows = models.map((modelId: string) => ({
          metadata: getModelDisplayMetadata(modelId),
          modelId,
        }));
        return rows.every(({ metadata }) => metadata?.iconProvider === provider)
          ? rows.map(({ metadata, modelId }) => ({
              displayName: metadata?.displayName ?? modelId,
              iconProvider: provider,
              provider,
              value: `${provider}::${modelId}`,
            }))
          : [];
      },
    );
    const result = getModelPickerView({
      benchmarks: [],
      options,
      query: "",
      selectedValue: null,
      today: TODAY,
    });
    expect(
      result.type === "split" &&
        result.recommended.map(({ option }) => option.displayName).toSorted(),
    ).toEqual(
      RECOMMENDED_CHAT_MODELS.map(
        (modelId) =>
          getModelDisplayMetadata(modelId)?.displayName ??
          panic(`Missing metadata for ${modelId}`),
      ).toSorted(),
    );
  });
});

test("model picker filtering keeps exactly the folded display-name matches", async () => {
  const text = fc
    .array(
      fc.constantFrom(
        "a",
        "A",
        " ",
        "\t",
        "é",
        "e\u0301",
        "Ł",
        "İ",
        "ı",
        "ß",
        "[",
        ".",
        "😀",
        "\ud800",
        "ع",
      ),
      { maxLength: PROPERTY_TEXT_PARTS_MAX },
    )
    .map((parts) => parts.join(""));

  await assertProperty(
    "model picker filtering keeps exactly the folded display-name matches",
    fc.property(
      fc.array(
        fc.record({
          displayName: text,
          iconProvider: text,
          provider: text,
          value: text,
        }),
        { maxLength: PROPERTY_MODEL_OPTIONS_MAX },
      ),
      text,
      (options, query) => {
        const result = getModelPickerView({
          benchmarks: [],
          lineageOf: () => undefined,
          options,
          query,
          selectedValue: null,
          today: TODAY,
        });
        const needle = foldSearchMatchText(query.trim().toWellFormed());
        const expected = options.filter(({ displayName }) =>
          foldSearchMatchText(displayName.toWellFormed()).includes(needle),
        );

        expect(result.type).toBe("all");
        expect(
          result.type === "all" && result.entries.map(({ option }) => option),
        ).toEqual(expected);
      },
    ),
  );
});
