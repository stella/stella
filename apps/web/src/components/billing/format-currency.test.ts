import { beforeEach, expect, test } from "bun:test";

import { useI18nStore } from "@/i18n/i18n-store";

import {
  formatCurrencyAmount,
  formatCurrencyCompact,
  formatSuggestedRate,
} from "./format-currency";

beforeEach(() => {
  useI18nStore.setState({
    region: "US",
    regionalFormat: "auto",
    calendar: "auto",
    numberingSystem: "auto",
    weekStart: "auto",
  });
  void useI18nStore.getState().loadMessages("en");
});

test("formats Indian currency using lakh and crore grouping", () => {
  useI18nStore.getState().setRegionalFormat("en-IN");

  expect(formatCurrencyAmount(10_000_000, "INR")).toBe("₹1,00,000.00");
  expect(formatCurrencyCompact(10_000_000, "INR")).toBe("₹1,00,000");
});

test("automatic format keeps non-Indian grouping for a US browser locale", () => {
  expect(formatCurrencyAmount(10_000_000, "INR")).toBe("₹100,000.00");
});

test("a zero-exponent currency is shown whole, not divided by a hundred", () => {
  expect(formatCurrencyAmount(10_000_000, "JPY")).toBe("¥10,000,000");
  expect(formatCurrencyCompact(10_000_000, "JPY")).toBe("¥10,000,000");
});

test("suggestions show whole rates and keep nonzero minor units in Czech and English", () => {
  expect(formatSuggestedRate(250_000, "CZK", "cs-CZ")).toBe(
    "2\u00a0500\u00a0Kč",
  );
  expect(formatSuggestedRate(25_000, "EUR", "en-GB")).toBe("€250");
  expect(formatSuggestedRate(30_050, "EUR", "en-GB")).toBe("€300.50");
  expect(formatSuggestedRate(250_050, "CZK", "cs-CZ")).toBe(
    "2\u00a0500,50\u00a0Kč",
  );
});
