import { describe, expect, test } from "bun:test";

import type { FirstPartyModelProvider } from "@stll/ai-catalog";

import {
  findNewerGenerationModels,
  type GenerationExclusion,
} from "./model-catalog-discovery";
import {
  checkSnapshotGenerations,
  formatFailure,
  PLANTED_FAILURE,
  SELF_TEST_OFFERED,
} from "./model-catalog-generation-check";

const emptyProviderMap = (): Record<FirstPartyModelProvider, string[]> => ({
  anthropic: [],
  google: [],
  mistral: [],
  openai: [],
});

const haikuGuard = (
  upstreamModelId: string,
  exclusion?: GenerationExclusion,
) => {
  const upstreamIds = emptyProviderMap();
  upstreamIds.anthropic.push(upstreamModelId);
  const offered = emptyProviderMap();
  offered.anthropic.push("claude-haiku-5-5");
  return findNewerGenerationModels({
    upstreamIds,
    offered,
    exclusions: new Map(
      exclusion === undefined
        ? []
        : [[`anthropic:${upstreamModelId}` as const, exclusion] as const],
    ),
    asOf: "2026-10-10",
  });
};

describe("model catalog newer-generation guard", () => {
  test("planted newer generation fails", () => {
    expect(haikuGuard("claude-haiku-5-6")).toEqual([
      {
        type: "newer-generation",
        provider: "anthropic",
        modelId: "claude-haiku-5-6",
      },
    ]);
  });

  test("older generations pass", () => {
    expect(haikuGuard("claude-haiku-5-4")).toEqual([]);
  });

  test("mini and nano tiers compare within their own family", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.openai.push("gpt-5.5-mini", "gpt-5-nano", "gpt-5.5");
    const offered = emptyProviderMap();
    offered.openai.push("gpt-5.4-mini", "gpt-5.4-nano", "gpt-6.1");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "openai",
        modelId: "gpt-5.5-mini",
      },
    ]);
  });

  test("a newer Flash Lite preview is a family member", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-4-flash-lite-preview");
    const offered = emptyProviderMap();
    offered.google.push("gemini-3.8-flash-lite");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-4-flash-lite-preview",
      },
    ]);
  });

  test("a newer Argon is a family member", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-4.1-argon", "gemini-4-flash");
    const offered = emptyProviderMap();
    offered.google.push("gemini-4-argon", "gemini-3.8-flash");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-4-flash",
      },
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-4.1-argon",
      },
    ]);
  });

  test("Carbon is a Gemini tier of its own", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-4-carbon", "gemini-4.1-carbon");
    const offered = emptyProviderMap();
    offered.google.push("gemini-4-argon", "gemini-4-carbon");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-11-11" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-4.1-carbon",
      },
    ]);
  });

  test("Hydrogen is a Gemini tier of its own", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-4-hydrogen", "gemini-4.1-hydrogen");
    const offered = emptyProviderMap();
    offered.google.push("gemini-4-carbon", "gemini-4-hydrogen");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-11-14" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-4.1-hydrogen",
      },
    ]);
  });

  test("Neon is a Gemini tier of its own", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-4-neon", "gemini-4.1-neon");
    const offered = emptyProviderMap();
    offered.google.push("gemini-4-hydrogen", "gemini-4-neon");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-11-19" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-4.1-neon",
      },
    ]);
  });

  test("unnumbered Helium precedes numbered releases", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-helium", "gemini-1-helium");
    const offered = emptyProviderMap();
    offered.google.push("gemini-4-neon", "gemini-helium");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-12-19" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "google",
        modelId: "gemini-1-helium",
      },
    ]);
  });

  test("a date suffix is not a minor version", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.anthropic.push("claude-haiku-5-6");
    const offered = emptyProviderMap();
    offered.anthropic.push("claude-haiku-5-20261001");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "anthropic",
        modelId: "claude-haiku-5-6",
      },
    ]);
  });

  test("floating aliases pass as an explicit non-family class", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.google.push("gemini-flash-latest");
    const offered = emptyProviderMap();
    offered.google.push("gemini-3.8-flash");

    expect(
      findNewerGenerationModels({
        upstreamIds,
        offered,
        asOf: "2026-10-10",
      }),
    ).toEqual([]);
  });

  test("a Mistral-hosted DeepSeek model passes as a known non-family id", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.mistral.push("deepseek-v4-1-flash-1017");

    expect(
      findNewerGenerationModels({
        upstreamIds,
        offered: emptyProviderMap(),
        asOf: "2026-10-10",
      }),
    ).toEqual([]);
  });

  test("an OpenAI healthcare-tuned variant passes as a known non-family id", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.openai.push("gpt-6-astra-healthcare", "gpt-6-astra-finance");
    const offered = emptyProviderMap();
    offered.openai.push("gpt-6-astra");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-12-05" }),
    ).toEqual([
      {
        type: "unparseable",
        provider: "openai",
        modelId: "gpt-6-astra-finance",
      },
    ]);
  });

  test("a Mistral point release of an offered generation passes", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.mistral.push("mistral-large-4-0-8");
    const offered = emptyProviderMap();
    offered.mistral.push("mistral-large-4");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([]);
  });

  test("a Mistral point release of a newer generation is reported", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.mistral.push("mistral-large-4-1-0");
    const offered = emptyProviderMap();
    offered.mistral.push("mistral-large-4");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "mistral",
        modelId: "mistral-large-4-1-0",
      },
    ]);
  });

  test("a newer generation-first Mistral tier is reported", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.mistral.push("mistral-5-flash", "mistral-6-flash");
    const offered = emptyProviderMap();
    offered.mistral.push("mistral-5-flash");

    expect(
      findNewerGenerationModels({ upstreamIds, offered, asOf: "2026-10-10" }),
    ).toEqual([
      {
        type: "newer-generation",
        provider: "mistral",
        modelId: "mistral-6-flash",
      },
    ]);
  });

  test("an unknown Mistral family shape fails closed", () => {
    const upstreamIds = emptyProviderMap();
    upstreamIds.mistral.push("mistral-ultra-3");

    expect(
      findNewerGenerationModels({
        upstreamIds,
        offered: emptyProviderMap(),
        asOf: "2026-10-10",
      }),
    ).toEqual([
      {
        type: "unparseable",
        provider: "mistral",
        modelId: "mistral-ultra-3",
      },
    ]);
  });

  test("a dated, reasoned exclusion passes until expiry", () => {
    expect(
      haikuGuard("claude-haiku-5-6", {
        reviewedOn: "2026-10-01",
        expiresOn: "2026-10-31",
        reason: "Awaiting provider adapter support",
      }),
    ).toEqual([]);
  });

  test("an expired exclusion fails", () => {
    expect(
      haikuGuard("claude-haiku-5-6", {
        reviewedOn: "2026-09-01",
        expiresOn: "2026-09-30",
        reason: "Awaiting provider adapter support",
      }),
    ).toEqual([
      {
        type: "invalid-exclusion",
        provider: "anthropic",
        modelId: "claude-haiku-5-6",
      },
    ]);
  });

  test("an unparseable known-provider id fails closed", () => {
    expect(haikuGuard("claude-haiku-next")).toEqual([
      {
        type: "unparseable",
        provider: "anthropic",
        modelId: "claude-haiku-next",
      },
    ]);
  });
});

describe("snapshot generation check", () => {
  // The newest release in this snapshot predates every review and expiry below.
  const snapshot = {
    anthropic: {
      models: { "claude-haiku-5-6": { release_date: "2026-01-01" } },
    },
    google: { models: {} },
    mistral: { models: {} },
    openai: { models: {} },
  };
  const exclusions = new Map([
    [
      "anthropic:claude-haiku-5-6" as const,
      {
        reviewedOn: "2026-09-01",
        expiresOn: "2026-09-30",
        reason: "Awaiting provider adapter support",
      } as const,
    ],
  ]);

  test("an exclusion reviewed after the newest release is valid until it expires", () => {
    expect(
      checkSnapshotGenerations({ snapshot, today: "2026-09-15", exclusions }),
    ).toEqual([]);
  });

  test("an exclusion expires on the calendar although the snapshot is older", () => {
    expect(
      checkSnapshotGenerations({ snapshot, today: "2026-10-10", exclusions }),
    ).toEqual([
      {
        type: "invalid-exclusion",
        provider: "anthropic",
        modelId: "claude-haiku-5-6",
      },
    ]);
  });
});

describe("generation self-test", () => {
  const planted = {
    anthropic: {
      models: { "claude-haiku-5-6": { release_date: "2026-10-10" } },
    },
    google: { models: {} },
    mistral: { models: {} },
    openai: { models: {} },
  };

  test("the fixed baseline reports exactly the planted generation", () => {
    expect(
      checkSnapshotGenerations({
        snapshot: planted,
        today: "2026-10-10",
        offered: SELF_TEST_OFFERED,
      }).map(formatFailure),
    ).toEqual([PLANTED_FAILURE]);
  });

  test("offering the planted generation in the catalog does not affect the self-test", () => {
    const upgraded = {
      ...SELF_TEST_OFFERED,
      anthropic: ["claude-haiku-5-6"],
    };
    expect(
      checkSnapshotGenerations({
        snapshot: planted,
        today: "2026-10-10",
        offered: upgraded,
      }),
    ).toEqual([]);
    expect(
      checkSnapshotGenerations({
        snapshot: planted,
        today: "2026-10-10",
        offered: SELF_TEST_OFFERED,
      }).map(formatFailure),
    ).toEqual([PLANTED_FAILURE]);
  });
});
