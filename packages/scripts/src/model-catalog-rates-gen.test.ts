import { describe, expect, test } from "bun:test";

import { MODEL_RATES } from "@stll/ai-catalog";

import type { GeneratedModelRateRow } from "./model-catalog-rates-gen";
import {
  applyModelRateCorrections,
  findDroppedRatedModelIds,
  findUnusedModelRateCorrections,
  listModelRateTargetIds,
  modelRateFromModelsDev,
  renderModelRatesModule,
} from "./model-catalog-rates-gen";

const model = (cost: Record<string, unknown>): unknown => ({ cost });

describe("models.dev rate conversion", () => {
  test("converts decimal USD prices exactly, including sub-cent rates", () => {
    expect(
      modelRateFromModelsDev(
        model({ input: 0.00875, output: 0.03125 }),
        "openai:gpt-test",
      ),
    ).toEqual({
      kind: "flat",
      inputPerMTok: 875,
      outputPerMTok: 3125,
    });
  });

  test("retains exact cache-read pricing", () => {
    expect(
      modelRateFromModelsDev(
        model({
          input: 0.25,
          output: 1,
          cache_read: 0.0125,
          cache_write: 0.3125,
        }),
        "anthropic:claude-test",
      ),
    ).toEqual({
      kind: "flat",
      inputPerMTok: 25_000,
      outputPerMTok: 100_000,
      cachedInputPerMTok: 1250,
      cachedWriteInputPerMTok: 31_250,
    });
  });

  test("accepts the known audio-input axis without adding it to token rates", () => {
    expect(
      modelRateFromModelsDev(
        model({ input: 0.25, output: 1, input_audio: 0.5 }),
        "google:gemini-test",
      ),
    ).toEqual({
      kind: "flat",
      inputPerMTok: 25_000,
      outputPerMTok: 100_000,
    });
  });

  test("keeps a zero cache price as no charge, not as a missing price", () => {
    expect(
      modelRateFromModelsDev(
        model({ input: 0.8, output: 3.2, cache_read: 0.2, cache_write: 0 }),
        "amazon-bedrock:nova-test",
      ),
    ).toEqual({
      kind: "flat",
      inputPerMTok: 80_000,
      outputPerMTok: 320_000,
      cachedInputPerMTok: 20_000,
      cachedWriteInputPerMTok: 0,
    });
    expect(
      modelRateFromModelsDev(
        model({ input: 1, output: 2, cache_read: 0 }),
        "provider:free-cache-read",
      ),
    ).toEqual({
      kind: "flat",
      inputPerMTok: 100_000,
      outputPerMTok: 200_000,
      cachedInputPerMTok: 0,
    });
  });

  test("rejects negative or non-numeric cache prices", () => {
    expect(() =>
      modelRateFromModelsDev(
        model({ input: 1, output: 2, cache_write: -0.1 }),
        "provider:model-test",
      ),
    ).toThrow("cost.cache_write must be a non-negative finite number");
    expect(() =>
      modelRateFromModelsDev(
        model({ input: 1, output: 2, cache_read: "0.1" }),
        "provider:model-test",
      ),
    ).toThrow("cost.cache_read must be a non-negative finite number");
  });

  test("still requires positive input and output prices", () => {
    expect(() =>
      modelRateFromModelsDev(model({ input: 0, output: 2 }), "provider:m"),
    ).toThrow("cost.input must be a positive finite number");
  });

  test("rejects prices below the ledger's exact decimal resolution", () => {
    expect(() =>
      modelRateFromModelsDev(
        model({ input: 0.000001, output: 1 }),
        "openai:gpt-test",
      ),
    ).toThrow("does not map to an exact safe integer");
  });

  test("converts one context tier into a complete schedule", () => {
    expect(
      modelRateFromModelsDev(
        model({
          input: 1,
          output: 4,
          cache_read: 0.1,
          cache_write: 1.25,
          tiers: [
            {
              tier: { type: "context", size: 200_000 },
              input: 2,
              output: 8,
              cache_read: 0.2,
              cache_write: 2.5,
            },
          ],
        }),
        "openai:gpt-tiered",
      ),
    ).toEqual({
      kind: "input-token-tiered",
      inputTokenThreshold: 200_000,
      standard: {
        inputPerMTok: 100_000,
        outputPerMTok: 400_000,
        cachedInputPerMTok: 10_000,
        cachedWriteInputPerMTok: 125_000,
      },
      aboveThreshold: {
        inputPerMTok: 200_000,
        outputPerMTok: 800_000,
        cachedInputPerMTok: 20_000,
        cachedWriteInputPerMTok: 250_000,
      },
    });
  });

  test("requires the legacy long-context mirror to equal the tier", () => {
    expect(() =>
      modelRateFromModelsDev(
        model({
          input: 1,
          output: 4,
          context_over_200k: { input: 2, output: 7 },
          tiers: [
            {
              tier: { type: "context", size: 200_000 },
              input: 2,
              output: 8,
            },
          ],
        }),
        "google:gemini-tiered",
      ),
    ).toThrow("context_over_200k disagrees");

    expect(() =>
      modelRateFromModelsDev(
        model({
          input: 1,
          output: 4,
          context_over_200k: { input: 2, output: 8 },
          tiers: [],
        }),
        "google:gemini-tiered",
      ),
    ).toThrow("context_over_200k exists without a supported context tier");
  });

  test("rejects unknown cost axes", () => {
    expect(() =>
      modelRateFromModelsDev(
        model({ input: 1, output: 4, output_audio: 8 }),
        "google:gemini-test",
      ),
    ).toThrow("unsupported models.dev cost fields: output_audio");
  });

  test.each([
    ["missing cost object", {}, "has no cost object"],
    ["missing input", { cost: { output: 1 } }, "cost.input"],
    ["missing output", { cost: { input: 1 } }, "cost.output"],
    [
      "malformed tier",
      { cost: { input: 1, output: 2, tiers: [{}] } },
      "tiers[0]",
    ],
  ])("rejects %s", (_label, value, message) => {
    expect(() => modelRateFromModelsDev(value, "google:model-test")).toThrow(
      message,
    );
  });

  test("rejects unsupported and multiple context tiers", () => {
    expect(() =>
      modelRateFromModelsDev(
        model({
          input: 1,
          output: 2,
          tiers: [{ tier: { type: "output", size: 100_000 } }],
        }),
        "google:model-test",
      ),
    ).toThrow("unsupported cost tier");

    expect(() =>
      modelRateFromModelsDev(
        model({
          input: 1,
          output: 2,
          tiers: [
            {
              tier: {
                type: "context",
                size: 100_000,
                inclusive: false,
              },
              input: 2,
              output: 4,
            },
          ],
        }),
        "google:model-test",
      ),
    ).toThrow("unsupported context-tier fields: inclusive");

    expect(() =>
      modelRateFromModelsDev(
        model({
          input: 1,
          output: 2,
          tiers: [
            { tier: { type: "context", size: 100_000 } },
            { tier: { type: "context", size: 200_000 } },
          ],
        }),
        "google:model-test",
      ),
    ).toThrow("exactly one context-price tier");
  });
});

describe("model rate module rendering", () => {
  test("is stable and preserves source provenance", () => {
    const rows = [
      {
        modelId: "gpt-test",
        rate: {
          kind: "flat",
          inputPerMTok: 875,
          outputPerMTok: 3125,
        },
        corrections: [],
        source: "openai:gpt-test",
        sourceReason: null,
        sourceUrl: null,
      },
      {
        modelId: "claude-alias",
        rate: {
          kind: "flat",
          inputPerMTok: 25_000,
          outputPerMTok: 100_000,
        },
        corrections: ["cost.cache_read 0.1 -> 0.2 (dated reason; url)"],
        source: "anthropic:claude-source",
        sourceReason: "2026-09-03: provider alias",
        sourceUrl: "https://example.com/provider-alias",
      },
    ] satisfies GeneratedModelRateRow[];

    const rendered = renderModelRatesModule(rows);

    expect(rendered).toBe(renderModelRatesModule(rows));
    expect(rendered).toContain("// models.dev: openai:gpt-test");
    expect(rendered).toContain("// models.dev: anthropic:claude-source");
    expect(rendered).toContain(
      "// reviewed source mapping: 2026-09-03: provider alias",
    );
    expect(rendered).toContain(
      "// reviewed source: https://example.com/provider-alias",
    );
    expect(rendered).toContain(
      "// reviewed rate correction: cost.cache_read 0.1 -> 0.2 (dated reason; url)",
    );
    expect(rendered).toContain("inputPerMTok: 875,");
    expect(rendered).toContain("outputPerMTok: 3125,");
    expect(rendered.indexOf('"gpt-test"')).toBeLessThan(
      rendered.indexOf('"claude-alias"'),
    );
  });
});

describe("rated model retention", () => {
  test("every rated model is still offered or retained", () => {
    expect(
      findDroppedRatedModelIds(
        Object.keys(MODEL_RATES),
        listModelRateTargetIds(),
      ),
    ).toEqual([]);
  });

  test("reports a rated model that left the catalog without being retained", () => {
    expect(
      findDroppedRatedModelIds(
        ["gpt-kept", "gpt-withdrawn"],
        new Set(["gpt-kept", "gpt-new"]),
      ),
    ).toEqual(["gpt-withdrawn"]);
  });

  test("lets a retired model with a successor drop its rate", () => {
    expect(
      findDroppedRatedModelIds(
        ["gpt-kept", "gpt-retired", "gpt-withdrawn"],
        new Set(["gpt-kept"]),
        new Set(["gpt-retired"]),
      ),
    ).toEqual(["gpt-withdrawn"]);
    // The catalog's own retirements are recognised by default.
    expect(
      findDroppedRatedModelIds(
        ["gpt-5.4-nano", "mistral-medium-latest"],
        new Set(),
      ),
    ).toEqual([]);
  });
});

describe("reviewed rate corrections", () => {
  const corrections = {
    "anthropic:claude-test": [
      {
        field: "cache_read",
        upstreamUsd: 0.1,
        correctedUsd: 0.2,
        reason: "2026-10-07: upstream lists half the provider price",
        sourceUrl: "https://example.com/pricing",
      },
    ],
  } as const;

  test("replaces only the pinned upstream value", () => {
    const corrected = applyModelRateCorrections(
      model({ input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }),
      "anthropic:claude-test",
      corrections,
    );

    expect(
      modelRateFromModelsDev(corrected.modelValue, "anthropic:claude-test"),
    ).toEqual({
      kind: "flat",
      inputPerMTok: 200_000,
      outputPerMTok: 1_000_000,
      cachedInputPerMTok: 20_000,
      cachedWriteInputPerMTok: 250_000,
    });
    expect(corrected.corrections).toEqual([
      "cost.cache_read 0.1 -> 0.2 (2026-10-07: upstream lists half the " +
        "provider price; https://example.com/pricing)",
    ]);
  });

  test("leaves sources without a correction untouched", () => {
    const value = model({ input: 1, output: 2 });

    expect(
      applyModelRateCorrections(value, "openai:gpt-test", corrections),
    ).toEqual({ corrections: [], modelValue: value });
  });

  test("fails once upstream no longer publishes the pinned value", () => {
    expect(() =>
      applyModelRateCorrections(
        model({ input: 2, output: 10, cache_read: 0.2 }),
        "anthropic:claude-test",
        corrections,
      ),
    ).toThrow("delete or re-review");
  });

  test("reports a correction whose source no rated model reads", () => {
    expect(
      findUnusedModelRateCorrections(new Set(["openai:gpt-test"]), corrections),
    ).toEqual(["anthropic:claude-test"]);
  });
});
