import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  defaultTranscriptionModelId,
  getTranscriptionModel,
  isTranscriptionModelId,
  TRANSCRIPTION_MODELS,
  transcriptionEndpointFor,
} from "./transcription";

// The catalog entries are distinct literal types, so Object.values needs the
// shared element type spelled out.
type RegionalAvailability =
  | {
      status: "available";
      price: { usdNumerator: number; secondsDenominator: number };
    }
  | { status: "unavailable" | "unknown" };

test("transcription lookup accepts exactly the catalog model identifiers", async () => {
  await assertProperty(
    "transcription lookup accepts exactly the catalog model identifiers",
    fc.property(
      fc.oneof(
        fc.string(),
        fc.constantFrom(...Object.keys(TRANSCRIPTION_MODELS)),
        fc.constantFrom("constructor", "__proto__", "toString", "valueOf"),
      ),
      (modelId) => {
        expect(isTranscriptionModelId(modelId)).toBe(
          Object.hasOwn(TRANSCRIPTION_MODELS, modelId),
        );
        expect(getTranscriptionModel(modelId) !== undefined).toBe(
          Object.hasOwn(TRANSCRIPTION_MODELS, modelId),
        );
      },
    ),
  );
});

test("transcription lookup preserves the evidence for every catalog model", () => {
  for (const [modelId, metadata] of Object.entries(TRANSCRIPTION_MODELS)) {
    if (!isTranscriptionModelId(modelId)) {
      throw new TypeError(
        "Catalog entries require a transcription model identifier",
      );
    }
    expect(getTranscriptionModel(modelId)).toBe(metadata);
    const expectedSource: string =
      metadata.route === "openrouter"
        ? `https://openrouter.ai/${modelId}`
        : "https://elevenlabs.io/pricing/api";
    expect<string>(metadata.source.url).toBe(expectedSource);
    expect(metadata.source.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(Number.isSafeInteger(metadata.price.usdNumerator)).toBe(true);
    expect(Number.isSafeInteger(metadata.price.secondsDenominator)).toBe(true);
    expect(metadata.price.usdNumerator).toBeGreaterThan(0);
    expect(metadata.price.secondsDenominator).toBeGreaterThan(0);
    for (const availability of Object.values<RegionalAvailability>(
      metadata.residency,
    )) {
      if (availability.status !== "available") {
        continue;
      }
      expect(Number.isSafeInteger(availability.price.usdNumerator)).toBe(true);
      expect(Number.isSafeInteger(availability.price.secondsDenominator)).toBe(
        true,
      );
      expect(availability.price.usdNumerator).toBeGreaterThan(0);
      expect(availability.price.secondsDenominator).toBeGreaterThan(0);
    }
  }
});

const PREFERRED = "elevenlabs-direct/scribe-v3";

test("the preferred transcription model is the default wherever it is served", () => {
  for (const residency of ["eu", "us"] as const) {
    expect(TRANSCRIPTION_MODELS[PREFERRED].residency[residency].status).toBe(
      "available",
    );
    expect(defaultTranscriptionModelId(residency)).toBe(PREFERRED);
  }
});

test("without the preferred model the default is offered in its region and no offered model is cheaper there", () => {
  const served = (modelId: string) => modelId !== PREFERRED;
  for (const residency of ["eu", "us"] as const) {
    const offered = Object.keys(TRANSCRIPTION_MODELS)
      .filter(isTranscriptionModelId)
      .filter(served)
      .flatMap((modelId) => {
        const regional = TRANSCRIPTION_MODELS[modelId].residency[residency];
        return regional.status === "available"
          ? [
              {
                modelId,
                usdPerSecond:
                  regional.price.usdNumerator /
                  regional.price.secondsDenominator,
              },
            ]
          : [];
      });
    const chosen = defaultTranscriptionModelId(residency, served);
    if (offered.length === 0) {
      expect(chosen).toBeUndefined();
      continue;
    }
    const chosenPrice = offered.find(
      ({ modelId }) => modelId === chosen,
    )?.usdPerSecond;
    expect(chosenPrice).toBeDefined();
    for (const { usdPerSecond } of offered) {
      expect(chosenPrice).toBeLessThanOrEqual(usdPerSecond);
    }
  }
});

test("a direct model is offered only where the deployment serves it, and never by default where it is not", () => {
  const direct = "elevenlabs-direct/scribe-v3";
  const servesOnly =
    (endpoint: "eu" | "us" | "global") =>
    (modelId: string, at: "eu" | "us" | "global") =>
      modelId !== direct || at === endpoint;
  expect(
    transcriptionEndpointFor(direct, "eu", {
      outsideRegion: true,
      served: servesOnly("eu"),
    }),
  ).toBe("eu");
  expect(
    transcriptionEndpointFor(direct, "eu", {
      outsideRegion: false,
      served: servesOnly("global"),
    }),
  ).toBeUndefined();
  expect(
    transcriptionEndpointFor(direct, "eu", {
      outsideRegion: true,
      served: servesOnly("global"),
    }),
  ).toBe("global");
  expect(
    transcriptionEndpointFor(direct, "us", {
      outsideRegion: true,
      served: () => false,
    }),
  ).toBeUndefined();
  for (const residency of ["eu", "us"] as const) {
    expect(
      defaultTranscriptionModelId(residency, (modelId) => modelId !== direct),
    ).not.toBe(direct);
    // A deployment serving only the direct model defaults to it.
    expect(
      defaultTranscriptionModelId(residency, (modelId) => modelId === direct),
    ).toBe(direct);
  }
});
