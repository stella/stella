import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  findUnreviewedModels,
  MODEL_DISCOVERY_EPOCH,
  type UpstreamDiscoveryModel,
} from "./model-catalog-discovery";

const EMPTY_OFFERED = {
  anthropic: [],
  google: [],
  mistral: [],
  openai: [],
} as const;

const REVIEWED_REASON =
  "2026-07-23: duplicate alias; property-test disposition";

const provider = fc.constantFrom("anthropic", "google", "mistral", "openai");

const modelId = fc
  .string({ minLength: 1 })
  .filter((value) => !value.includes(":"));

const relevantModel = fc
  .tuple(provider, modelId)
  .map(([modelProvider, id]): UpstreamDiscoveryModel => ({
    provider: modelProvider,
    modelId: id,
    releaseDate: MODEL_DISCOVERY_EPOCH,
    status: null,
    toolCall: true,
    structuredOutput: true,
    outputModalities: ["text"],
  }));

type IneligibleField =
  | "outputModalities"
  | "releaseDate"
  | "status"
  | "structuredOutput"
  | "toolCall";

const makeIneligible = (
  model: UpstreamDiscoveryModel,
  field: IneligibleField,
): UpstreamDiscoveryModel => {
  if (field === "outputModalities") {
    return { ...model, outputModalities: ["text", "audio"] };
  }
  if (field === "releaseDate") {
    return { ...model, releaseDate: "2026-05-31" };
  }
  if (field === "status") {
    return { ...model, status: "deprecated" };
  }
  return { ...model, [field]: false };
};

describe("model catalog discovery invariants", () => {
  test("every relevant unclassified upstream launch fails discovery", async () => {
    await assertProperty(
      "every relevant unclassified upstream launch fails discovery",
      fc.property(relevantModel, (model) => {
        expect(
          findUnreviewedModels({
            upstream: [model],
            offered: EMPTY_OFFERED,
            reviewedExclusions: {},
          }),
        ).toEqual([model]);
      }),
      {},
    );
  });

  test("offering or explicitly reviewing a launch is the only way to clear it", async () => {
    await assertProperty(
      "offering or explicitly reviewing a launch is the only way to clear it",
      fc.property(relevantModel, fc.boolean(), (model, offerModel) => {
        const key = `${model.provider}:${model.modelId}`;
        const offered = {
          ...EMPTY_OFFERED,
          [model.provider]: offerModel ? [model.modelId] : [],
        };
        const reviewedExclusions = offerModel
          ? {}
          : ({ [key]: REVIEWED_REASON } as const);

        expect(
          findUnreviewedModels({
            upstream: [model],
            offered,
            reviewedExclusions,
          }),
        ).toEqual([]);
      }),
      {},
    );
  });

  test("missing release dates cannot bypass discovery", async () => {
    await assertProperty(
      "missing release dates cannot bypass discovery",
      fc.property(relevantModel, (model) => {
        const undatedModel = { ...model, releaseDate: null };

        expect(
          findUnreviewedModels({
            upstream: [undatedModel],
            offered: EMPTY_OFFERED,
            reviewedExclusions: {},
          }),
        ).toEqual([undatedModel]);
      }),
      {},
    );
  });

  test("month-only dates in the discovery epoch cannot bypass discovery", async () => {
    await assertProperty(
      "month-only dates in the discovery epoch cannot bypass discovery",
      fc.property(relevantModel, (model) => {
        const monthPrecisionModel = { ...model, releaseDate: "2026-06" };

        expect(
          findUnreviewedModels({
            upstream: [monthPrecisionModel],
            offered: EMPTY_OFFERED,
            reviewedExclusions: {},
          }),
        ).toEqual([monthPrecisionModel]);
      }),
      {},
    );
  });

  test("specialized and unsupported model classes do not create noise", async () => {
    await assertProperty(
      "specialized and unsupported model classes do not create noise",
      fc.property(
        relevantModel,
        fc.constantFrom(
          "toolCall",
          "structuredOutput",
          "outputModalities",
          "releaseDate",
          "status",
        ),
        (model, field) => {
          const ineligible = makeIneligible(model, field);
          expect(
            findUnreviewedModels({
              upstream: [ineligible],
              offered: EMPTY_OFFERED,
              reviewedExclusions: {},
            }),
          ).toEqual([]);
        },
      ),
      {},
    );
  });

  test("default reviewed exclusions cover unversioned Google aliases", () => {
    const googleFlashLiteAlias = {
      provider: "google",
      modelId: "gemini-flash-lite-latest",
      releaseDate: "2026-07-21",
      status: null,
      toolCall: true,
      structuredOutput: true,
      outputModalities: ["text"],
    } satisfies UpstreamDiscoveryModel;
    const googleAliases = [
      {
        provider: "google",
        modelId: "gemini-flash-latest",
        releaseDate: "2026-08-13",
        status: null,
        toolCall: true,
        structuredOutput: true,
        outputModalities: ["text"],
      },
      googleFlashLiteAlias,
    ] satisfies UpstreamDiscoveryModel[];

    expect(
      findUnreviewedModels({
        upstream: googleAliases,
        offered: EMPTY_OFFERED,
      }),
    ).toEqual([]);

    expect(
      findUnreviewedModels({
        upstream: googleAliases,
        offered: EMPTY_OFFERED,
        reviewedExclusions: {
          "google:gemini-flash-latest":
            "2026-08-22: floating alias; property-test disposition",
        },
      }),
    ).toEqual([googleFlashLiteAlias]);
  });

  test("keeps the canonical OpenAI Sol model represented by its alias", () => {
    const solModel = {
      provider: "openai",
      modelId: "gpt-5.6-sol",
      releaseDate: "2026-07-21",
      status: null,
      toolCall: true,
      structuredOutput: true,
      outputModalities: ["text"],
    } satisfies UpstreamDiscoveryModel;
    const terraAndLunaModels = [
      {
        provider: "openai",
        modelId: "gpt-5.6-luna",
        releaseDate: "2026-07-21",
        status: null,
        toolCall: true,
        structuredOutput: true,
        outputModalities: ["text"],
      },
      {
        provider: "openai",
        modelId: "gpt-5.6-terra",
        releaseDate: "2026-07-21",
        status: null,
        toolCall: true,
        structuredOutput: true,
        outputModalities: ["text"],
      },
    ] satisfies UpstreamDiscoveryModel[];
    const openAiGpt56Family = [solModel, ...terraAndLunaModels];

    expect(
      findUnreviewedModels({
        upstream: openAiGpt56Family,
        offered: EMPTY_OFFERED,
      }),
    ).toEqual(terraAndLunaModels);
    expect(
      findUnreviewedModels({
        upstream: [solModel],
        offered: EMPTY_OFFERED,
        reviewedExclusions: {},
      }),
    ).toEqual([solModel]);
  });
});
