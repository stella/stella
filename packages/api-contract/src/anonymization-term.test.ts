import { expect, test } from "bun:test";

import {
  anonymizationTermKey,
  normalizeAnonymizationTerm,
} from "./anonymization-term";

test("composed, decomposed and differently cased spellings share one key", () => {
  const composed = "Nov\u00E1k";
  const decomposed = "Nova\u0301k";
  expect(normalizeAnonymizationTerm(` ${decomposed} `)).toBe(composed);
  expect(anonymizationTermKey(decomposed)).toBe(anonymizationTermKey(composed));
  expect(anonymizationTermKey("NOV\u00C1K")).toBe(
    anonymizationTermKey(decomposed),
  );
});

test("compatibility variants stay separate terms", () => {
  expect(anonymizationTermKey("\uFB01rm")).not.toBe(
    anonymizationTermKey("firm"),
  );
});
