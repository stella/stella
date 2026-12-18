import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import {
  MODEL_RATES,
  TANSTACK_AI_PROVIDERS,
  TANSTACK_DEPLOYMENT_AI_PROVIDERS,
} from "@stll/ai-catalog";

import {
  computeRawUsageMicroUnits,
  MICRO_UNITS_PER_USAGE_UNIT,
  normalizeProviderPromptTokens,
  providerUsageFromTokens,
  usageUnitsFromTokens,
} from "@/api/lib/usage/unit-model";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";

/** Past the capture throttle window, so a repeat is admitted on its merits. */
const advancePastCaptureWindow = (): void => {
  setSystemTime(new Date(Date.now() + 61_000));
};

let analytics: RecordingAnalytics;

beforeEach(() => {
  analytics = installRecordingAnalytics();
});

afterEach(() => {
  analytics.restore();
  setSystemTime();
});

describe("computeRawUsageMicroUnits", () => {
  test("scales linearly in input + output tokens", () => {
    const small = computeRawUsageMicroUnits({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 1000,
      outputTokens: 1000,
    });
    const large = computeRawUsageMicroUnits({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 100_000,
      outputTokens: 100_000,
    });
    expect(large).toBeGreaterThan(small);
    // Allow a little ceiling-rounding slack.
    expect(large).toBeGreaterThanOrEqual(small * 99);
  });

  test("cached input tokens use the adjusted rate", () => {
    const noCache = computeRawUsageMicroUnits({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 100_000,
      outputTokens: 0,
    });
    const withCache = computeRawUsageMicroUnits({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 10_000,
      outputTokens: 0,
      cacheReadTokens: 90_000,
    });
    expect(withCache).toBeLessThan(noCache);
  });

  test("cache writes use the sourced write premium end to end", () => {
    const uncached = usageUnitsFromTokens({
      modelId: "claude-sonnet-5",
      uncachedInputTokens: 1000,
      outputTokens: 0,
      actionType: "chat",
      serviceTier: "standard",
      isByok: true,
    });
    const cacheWrite = usageUnitsFromTokens({
      modelId: "claude-sonnet-5",
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 1000,
      actionType: "chat",
      serviceTier: "standard",
      isByok: true,
    });

    expect(cacheWrite.rawUsageMicroUnits).toBeGreaterThan(
      uncached.rawUsageMicroUnits,
    );
  });

  // Every tiered schedule, pinned at and just past its threshold: exactly at
  // the threshold stays on the standard rate, one token past it reprices the
  // whole request.
  const TIER_BOUNDARY_UNITS = {
    "gemini-3.1-pro-preview": [200_000, 41_200, 81_801],
    "gpt-5.4": [272_000, 69_500, 138_251],
    "gpt-5.5": [272_000, 139_000, 276_501],
    "gpt-5.6": [272_000, 139_000, 276_501],
    "gpt-5.6-luna": [272_000, 5560, 11_061],
    "gpt-5.6-terra": [272_000, 55_600, 110_601],
    "gpt-6.2-astra": [272_000, 221_600, 441_202],
    "gpt-6.2-sol": [272_000, 55_400, 110_301],
    "gpt-6.3-astra": [272_000, 221_600, 441_202],
    "gpt-6-astra": [272_000, 277_000, 551_502],
    "gpt-6-sol": [272_000, 55_400, 110_301],
    "gpt-6-luna": [272_000, 2770, 5516],
    "gpt-6.1-sol": [272_000, 55_400, 110_301],
    "gpt-6.1-terra": [272_000, 27_700, 55_151],
    "claude-haiku-5-5": [100_000, 1050, 5251],
    "us.anthropic.claude-haiku-5-5": [100_000, 1155, 5776],
  } as const;

  test("the tier boundary table covers exactly the tiered rate schedules", () => {
    const tiered = Object.entries(MODEL_RATES).flatMap(([modelId, rate]) =>
      rate.kind === "input-token-tiered"
        ? [[modelId, rate.inputTokenThreshold] as const]
        : [],
    );
    const pinned = Object.entries(TIER_BOUNDARY_UNITS).map(
      ([modelId, [threshold]]) => [modelId, threshold] as const,
    );
    expect(new Map(tiered)).toEqual(new Map(pinned));
  });

  for (const [
    modelId,
    [threshold, atThresholdUnits, aboveThresholdUnits],
  ] of Object.entries(TIER_BOUNDARY_UNITS)) {
    test(`${modelId} switches the entire request above ${String(threshold)} input tokens`, () => {
      const atThreshold = computeRawUsageMicroUnits({
        modelId,
        uncachedInputTokens: threshold,
        outputTokens: 1000,
      });
      const aboveThreshold = computeRawUsageMicroUnits({
        modelId,
        uncachedInputTokens: threshold + 1,
        outputTokens: 1000,
      });

      expect(atThreshold).toBe(atThresholdUnits);
      expect(aboveThreshold).toBe(aboveThresholdUnits);
    });
  }

  test("GPT-5.6 applies its long-context multiplier to cached input", () => {
    // Tier resolution counts cached prompt tokens too: 300K cached reads
    // alone push the request over the 272K threshold.
    expect(
      computeRawUsageMicroUnits({
        modelId: "gpt-5.6",
        uncachedInputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 300_000,
      }),
    ).toBe(30_000);
  });

  test("GPT-5.6 Sol canonical ID shares the alias rate schedule", () => {
    const usage = {
      uncachedInputTokens: 300_000,
      outputTokens: 10_000,
    };
    expect(
      computeRawUsageMicroUnits({ modelId: "gpt-5.6-sol", ...usage }),
    ).toBe(computeRawUsageMicroUnits({ modelId: "gpt-5.6", ...usage }));
  });

  test("unknown models use the conservative fallback rate", () => {
    const units = computeRawUsageMicroUnits({
      modelId: "unknown-model-name",
      uncachedInputTokens: 10_000,
      outputTokens: 10_000,
    });
    expect(units).toBeGreaterThan(0);
  });

  test("zero tokens produce zero raw units", () => {
    expect(
      computeRawUsageMicroUnits({
        modelId: "gemini-2.5-flash",
        uncachedInputTokens: 0,
        outputTokens: 0,
      }),
    ).toBe(0);
  });

  test("meters malformed token counts conservatively without throwing", () => {
    // Each malformed field must coerce (never throw), report the shape,
    // and leave the well-formed fields metered normally.
    const invalidCounts = [-1, Number.NaN, Number.NEGATIVE_INFINITY];
    const fields = [
      "uncachedInputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
    ] as const;
    const baseline = computeRawUsageMicroUnits({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 100,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    for (const field of fields) {
      for (const invalidCount of invalidCounts) {
        const units = computeRawUsageMicroUnits({
          modelId: "gemini-2.5-flash",
          uncachedInputTokens: 100,
          outputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          [field]: invalidCount,
        });
        // The malformed field meters as 0; the others stay billed.
        expect(units).toBeGreaterThanOrEqual(0);
        expect(units).toBeLessThanOrEqual(baseline);
      }
    }
    // Repeated values share an issue, while each malformed field owns one.
    const exceptions = analytics.exceptions();
    expect(exceptions.map((event) => event.properties)).toMatchObject(
      fields.map((field) => ({
        "error.class": "TelemetryError",
        anomaly: `invalid-${field}`,
        source: "usage-unit-model",
      })),
    );
    expect(
      new Set(
        exceptions.map(
          ({ properties }) => properties["$exception_fingerprint"],
        ),
      ).size,
    ).toBe(fields.length);

    // +Infinity is an oversized positive count, not an absent one: it must
    // clamp to the ceiling (over-metering), never coerce to zero.
    for (const field of fields) {
      const units = computeRawUsageMicroUnits({
        modelId: "gemini-2.5-flash",
        uncachedInputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        [field]: Number.POSITIVE_INFINITY,
      });
      expect(units).toBeGreaterThan(baseline);
    }
  });

  test("rounds fractional token counts up", () => {
    // Anomaly telemetry dedupes per model id, so this test uses a model
    // the malformed-count test above did not touch.
    expect(
      computeRawUsageMicroUnits({
        modelId: "gemini-2.5-pro",
        uncachedInputTokens: 0.5,
        outputTokens: 0,
      }),
    ).toBe(
      computeRawUsageMicroUnits({
        modelId: "gemini-2.5-pro",
        uncachedInputTokens: 1,
        outputTokens: 0,
      }),
    );
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        anomaly: "invalid-uncachedInputTokens",
        modelId: "gemini-2.5-pro",
        source: "usage-unit-model",
      },
    ]);
  });

  test("clamps absurdly large counts instead of overflowing", () => {
    // 2^40 caps every component, so even MAX_SAFE_INTEGER tokens meter
    // to a finite conservative amount with telemetry, never a crash.
    // Its own model: an anomaly is reported once per model in a process.
    const units = computeRawUsageMicroUnits({
      modelId: "unknown-model-clamped",
      uncachedInputTokens: 0,
      outputTokens: Number.MAX_SAFE_INTEGER,
    });
    expect(Number.isSafeInteger(units)).toBe(true);
    expect(units).toBe(2 ** 41);
    // A model new to the process also reports that it has no rate.
    expect(analytics.exceptions().map((event) => event.properties)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          anomaly: "invalid-outputTokens",
          source: "usage-unit-model",
        }),
      ]),
    );
  });

  test("keeps rate scaling exact when the intermediate product is unsafe", () => {
    // (2^40 - 2) * 500_000 exceeds 2^53, so float math would round;
    // the bigint path must stay exact.
    expect(
      computeRawUsageMicroUnits({
        modelId: "unknown-model-name",
        uncachedInputTokens: 2 ** 40 - 2,
        outputTokens: 0,
      }),
    ).toBe(2 ** 39 - 1);
  });
});

describe("normalizeProviderPromptTokens", () => {
  test.each(["anthropic", "bedrock"] as const)(
    "%s cached tokens split out of canonical input",
    (provider) => {
      // The adapter adds native input, cache reads and cache writes before
      // exposing canonical TokenUsage to metering.
      const normalized = normalizeProviderPromptTokens({
        provider,
        modelId: "claude-sonnet-5",
        promptTokens: 46_503,
        cacheReadTokens: 45_082,
        cacheWriteTokens: 1204,
      });

      expect(normalized).toEqual({
        uncachedInputTokens: 217,
        cacheReadTokens: 45_082,
        cacheWriteTokens: 1204,
      });
      expect(analytics.exceptions()).toEqual([]);

      // End to end: 217 uncached at 200_000/MTok (44), 1204 cache-write at
      // 250_000/MTok (301), 45_082 cache-read at 20_000/MTok (902), and 1538
      // output at 1_000_000/MTok (1538).
      expect(
        computeRawUsageMicroUnits({
          modelId: "claude-sonnet-5",
          outputTokens: 1538,
          ...normalized,
        }),
      ).toBe(44 + 301 + 902 + 1538);
    },
  );

  test("OpenAI subset semantics: cached tokens split out of the prompt total", () => {
    // Production-shaped OpenAI usage: `prompt_tokens` includes
    // `prompt_tokens_details.cached_tokens` (1024-boundary multiples).
    const normalized = normalizeProviderPromptTokens({
      provider: "openai",
      modelId: "gpt-5.6",
      promptTokens: 32_512,
      cacheReadTokens: 31_744,
      cacheWriteTokens: 0,
    });

    expect(normalized).toEqual({
      uncachedInputTokens: 768,
      cacheReadTokens: 31_744,
      cacheWriteTokens: 0,
    });
    expect(analytics.exceptions()).toEqual([]);

    // 768 uncached at 500_000/MTok (384) + 31_744 cached at 50_000/MTok
    // (1588) + 2048 output at 3_000_000/MTok (6144).
    expect(
      computeRawUsageMicroUnits({
        modelId: "gpt-5.6",
        outputTokens: 2048,
        ...normalized,
      }),
    ).toBe(384 + 1588 + 6144);
  });

  test("subset-semantics disagreement meters the full prompt and reports", () => {
    // An included-in-input provider claiming more cached than prompt
    // tokens is a shape disagreement: bill everything at the input rate,
    // never throw.
    const normalized = normalizeProviderPromptTokens({
      provider: "openai",
      modelId: "gpt-5.6-shape-disagreement",
      promptTokens: 1024,
      cacheReadTokens: 2048,
      cacheWriteTokens: 0,
    });

    // Shape disagreement falls back to separate accounting: full prompt at
    // the input rate AND the reported cache operations at their rates, so the
    // larger reported amount is never discarded (conservative direction).
    expect(normalized).toEqual({
      uncachedInputTokens: 1024,
      cacheReadTokens: 2048,
      cacheWriteTokens: 0,
    });
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.class": "TelemetryError",
        anomaly: "cache-tokens-exceed-included-prompt",
        provider: "openai",
        source: "usage-unit-model",
      },
    ]);
  });

  test("malformed provider counts coerce conservatively and report", () => {
    const counts = {
      promptTokens: Number.NaN,
      cacheReadTokens: -512,
      cacheWriteTokens: 96.4,
    };
    const normalized = normalizeProviderPromptTokens({
      provider: "anthropic",
      modelId: "claude-sonnet-5-malformed-shape",
      ...counts,
    });

    // NaN and negative meter as 0; fractional rounds up.
    expect(normalized).toEqual({
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 97,
    });
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      ...Object.keys(counts).map((field) => ({
        anomaly: `invalid-${field}`,
        modelId: "claude-sonnet-5-malformed-shape",
        source: "usage-unit-model",
      })),
      {
        anomaly: "cache-tokens-exceed-included-prompt",
        modelId: "claude-sonnet-5-malformed-shape",
        source: "usage-unit-model",
      },
    ]);
  });

  test("anomaly telemetry dedupes per model id and anomaly", () => {
    const modelId = "claude-sonnet-5-anomaly-dedupe";
    const usage = {
      provider: "anthropic",
      modelId,
      promptTokens: -1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    } as const;

    normalizeProviderPromptTokens(usage);
    // Past the shared repeat throttle, so the module's own per-model dedupe
    // is what suppresses the second report.
    advancePastCaptureWindow();
    normalizeProviderPromptTokens(usage);

    expect(analytics.exceptions()).toHaveLength(1);
  });
});

describe("usageUnitsFromTokens", () => {
  test("BYOK actions consume zero units but still report raw attribution", () => {
    const result = usageUnitsFromTokens({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 10_000,
      outputTokens: 10_000,
      actionType: "chat",
      serviceTier: "standard",
      isByok: true,
    });
    expect(result.unitsConsumed).toBe(0);
    expect(result.rawUsageMicroUnits).toBeGreaterThan(0);
  });

  test("trivial calls floor at the action weight", () => {
    const result = usageUnitsFromTokens({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 10,
      outputTokens: 10,
      actionType: "case_law",
      serviceTier: "flex",
      isByok: false,
    });
    // case_law weight is 8: even a tiny call should consume at
    // least that floor.
    expect(result.unitsConsumed).toBeGreaterThanOrEqual(8);
  });

  test("large calls consume more than the action floor", () => {
    const result = usageUnitsFromTokens({
      modelId: "gemini-2.5-pro",
      uncachedInputTokens: 500_000,
      outputTokens: 50_000,
      actionType: "chat",
      serviceTier: "standard",
      isByok: false,
    });
    // chat weight is 1; a half-million-token gemini-pro call
    // should consume far above 1.
    expect(result.unitsConsumed).toBeGreaterThan(100);
  });

  test("standard tier consumes more than flex tier for identical usage", () => {
    const usage = {
      modelId: "gemini-2.5-pro",
      uncachedInputTokens: 100_000,
      outputTokens: 10_000,
      actionType: "doc_review" as const,
      isByok: false,
    };
    const standard = usageUnitsFromTokens({
      ...usage,
      serviceTier: "standard",
    });
    const flex = usageUnitsFromTokens({ ...usage, serviceTier: "flex" });
    expect(standard.unitsConsumed).toBeGreaterThan(flex.unitsConsumed);
  });

  test("units derive from raw micro-units via the documented denomination", () => {
    const result = usageUnitsFromTokens({
      modelId: "gemini-2.5-pro",
      uncachedInputTokens: 100_000,
      outputTokens: 10_000,
      actionType: "chat",
      serviceTier: "flex",
      isByok: false,
    });
    // unitsConsumed >= ceil(raw micro-units / 100): the floor
    // (action weight) can push it above the raw conversion
    // but never below.
    expect(result.unitsConsumed).toBeGreaterThanOrEqual(
      Math.ceil(result.rawUsageMicroUnits / MICRO_UNITS_PER_USAGE_UNIT),
    );
  });
});

describe("catalog-miss telemetry", () => {
  test("reports a telemetry error once per unknown model id", () => {
    const modelId = "unit-model-test-unknown-model-once";

    computeRawUsageMicroUnits({
      modelId,
      outputTokens: 100,
      uncachedInputTokens: 100,
    });
    // Past the shared repeat throttle, so the per-model dedupe is what the
    // second miss has to clear.
    advancePastCaptureWindow();
    computeRawUsageMicroUnits({
      modelId,
      outputTokens: 200,
      uncachedInputTokens: 200,
    });

    // Deduped per process by model id: the second miss for the same id
    // must not capture again.
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      { "error.class": "TelemetryError", modelId, source: "usage-unit-model" },
    ]);
  });

  test("does not report telemetry for a model already in the rate catalog", () => {
    computeRawUsageMicroUnits({
      modelId: "gemini-2.5-flash",
      uncachedInputTokens: 100,
      outputTokens: 100,
    });

    expect(analytics.exceptions()).toEqual([]);
  });
});

describe("providerUsageFromTokens", () => {
  const usage = {
    actionType: "chat",
    isByok: true,
    outputTokens: 1000,
    serviceTier: "standard",
    uncachedInputTokens: 10_000,
  } as const;

  test.each(TANSTACK_DEPLOYMENT_AI_PROVIDERS)(
    "%s deployment models are unpriced and report nothing",
    (provider) => {
      // A custom id per call: a priced lookup would miss the catalog and
      // report each one.
      for (const modelId of ["org-llama-70b", "qwen3:32b", "gpt-5.4"]) {
        expect(
          providerUsageFromTokens({ ...usage, modelId, provider }),
        ).toEqual({ type: "unpriced" });
      }
      expect(analytics.exceptions()).toEqual([]);
    },
  );

  test.each(TANSTACK_AI_PROVIDERS)(
    "%s models are priced from the rate table",
    (provider) => {
      expect(
        providerUsageFromTokens({ ...usage, modelId: "gpt-5.4", provider }),
      ).toEqual({
        type: "priced",
        ...usageUnitsFromTokens({ ...usage, modelId: "gpt-5.4" }),
      });
    },
  );
});
