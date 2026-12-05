import { describe, expect, test } from "bun:test";

import { usdPriceFor } from "./run-cost";

const MODEL = "gpt-5.6-luna";
const USAGE = {
  promptTokens: 100_000,
  completionTokens: 10_000,
  totalTokens: 110_000,
};

describe("usdPriceFor", () => {
  test("prices a run the same with or without a provider prefix", () => {
    const price = usdPriceFor(MODEL)?.(USAGE);

    expect(price).toBeGreaterThan(0);
    expect(usdPriceFor(`openai::${MODEL}`)?.(USAGE)).toBe(price);
  });

  test("prices cached input below fresh input", () => {
    const fresh = usdPriceFor(MODEL)?.(USAGE) ?? 0;
    const cached = usdPriceFor(MODEL)?.({
      ...USAGE,
      promptTokensDetails: { cachedTokens: USAGE.promptTokens },
    });

    expect(cached).toBeGreaterThan(0);
    expect(cached).toBeLessThan(fresh);
  });

  test("cache counts above the prompt total do not lower the price", () => {
    const fresh = usdPriceFor(MODEL)?.(USAGE) ?? 0;
    const contradictory = usdPriceFor(MODEL)?.({
      ...USAGE,
      promptTokensDetails: { cachedTokens: USAGE.promptTokens + 1 },
    });

    expect(contradictory).toBeGreaterThan(fresh);
  });

  test("gives no price for a model the catalog has no rate for", () => {
    expect(usdPriceFor("openai::not-a-model")).toBeNull();
  });
});
