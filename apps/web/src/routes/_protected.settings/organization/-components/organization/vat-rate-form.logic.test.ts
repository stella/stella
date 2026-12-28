import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { VAT_RATE_LIMITS } from "@stll/api-contract/billing";

import type { VatRate } from "@/lib/organization/vat-rates";

import {
  isVatPeriodValid,
  parseVatRatePercent,
  vatRateFormSchema,
  vatRatePatch,
  vatRatePercentInput,
} from "./vat-rate-form.logic";

const TODAY = "2024-01-31";
const schema = vatRateFormSchema({
  today: TODAY,
  messages: {
    required: "Required",
    invalidField: "Invalid field",
    invalidRate: "Invalid rate",
    invalidPeriod: "Invalid period",
  },
});
const raw = {
  code: " STANDARD ",
  name: " Standard VAT ",
  ratePercent: "21,25",
  validFrom: "2024-02-29",
  validTo: "",
} satisfies v.InferInput<typeof schema>;

describe("VAT percentage input", () => {
  test("maps decimal text to exact integer basis points", () => {
    for (const [text, expected] of [
      ["0", 0],
      ["0.01", 1],
      ["0,1", 10],
      ["21", 2100],
      [" 21,25 ", 2125],
      ["00021.20", 2120],
      ["21474836.47", VAT_RATE_LIMITS.maxBps],
    ] as const) {
      expect(parseVatRatePercent(text)).toBe(expected);
    }
  });

  test("basis points round trip through both accepted decimal separators", () => {
    for (let rateBps = 0; rateBps <= 10_000; rateBps += 7) {
      const text = vatRatePercentInput(rateBps);
      expect(parseVatRatePercent(text)).toBe(rateBps);
      expect(parseVatRatePercent(text.replace(".", ","))).toBe(rateBps);
    }
  });

  test("accepts locale-native digits and decimal separators", () => {
    for (const [text, expected] of [
      ["٢١٫٥", 2150],
      ["٢١,٢٥", 2125],
      ["۲۰", 2000],
      ["۰٫۰۱", 1],
      ["２１．５", 2150],
      ["٢1٫5", 2150],
    ] as const) {
      expect(parseVatRatePercent(text)).toBe(expected);
    }
    const arabicIndic = (text: string) =>
      text
        .replaceAll(/\d/gu, (digit) =>
          String.fromCodePoint(0x06_60 + Number(digit)),
        )
        .replace(".", "٫");
    for (let rateBps = 0; rateBps <= 10_000; rateBps += 13) {
      expect(
        parseVatRatePercent(arabicIndic(vatRatePercentInput(rateBps))),
      ).toBe(rateBps);
    }
  });

  test("still rejects malformed locale-native input", () => {
    for (const text of ["٢١٫٥٫٥", "٢١٫٥٥٥", "٢١٬٥", "-٢١", "٢١%"]) {
      expect(parseVatRatePercent(text)).toBeNull();
    }
    for (const rateBps of [10_001, 999_999, VAT_RATE_LIMITS.maxBps - 1]) {
      expect(parseVatRatePercent(vatRatePercentInput(rateBps))).toBe(rateBps);
    }
  });

  test("rejects malformed, excessive precision and out-of-range values", () => {
    for (const text of [
      "",
      " ",
      "-1",
      "+1",
      "1.001",
      "1,001",
      "1.",
      "1,",
      "1,000.00",
      "1e2",
      "NaN",
      "Infinity",
      "21474836.48",
      "999999999999999999999",
    ]) {
      expect(parseVatRatePercent(text)).toBeNull();
    }
  });
});

describe("VAT validity periods", () => {
  test("allows open periods and requires the exclusive end after the start", () => {
    expect(isVatPeriodValid({ validFrom: "2024-02-29", validTo: null })).toBe(
      true,
    );
    expect(
      isVatPeriodValid({ validFrom: "2024-02-29", validTo: "2024-03-01" }),
    ).toBe(true);
    expect(
      isVatPeriodValid({ validFrom: "2024-12-31", validTo: "2025-01-01" }),
    ).toBe(true);
    expect(
      isVatPeriodValid({ validFrom: "2024-02-29", validTo: "2024-02-29" }),
    ).toBe(false);
    expect(
      isVatPeriodValid({ validFrom: "2024-02-29", validTo: "2024-02-28" }),
    ).toBe(false);
  });

  test("rejects invalid calendar dates at either boundary", () => {
    for (const date of [
      "2025-02-29",
      "2024-04-31",
      "2024-13-01",
      "2024-2-01",
      "",
      "invalid",
    ]) {
      expect(isVatPeriodValid({ validFrom: date, validTo: null })).toBe(false);
      expect(isVatPeriodValid({ validFrom: "2024-01-01", validTo: date })).toBe(
        false,
      );
    }
  });
});

describe("VAT form normalization", () => {
  test("accepts both labels at their maximum lengths", () => {
    const code = "X".repeat(64);
    const name = "Ř".repeat(128);
    expect(v.parse(schema, { ...raw, code, name })).toMatchObject({
      code,
      name,
    });
  });

  test("trims labels, parses the rate and clears the end date with null", () => {
    expect(v.parse(schema, raw)).toEqual({
      code: "STANDARD",
      name: "Standard VAT",
      rateBps: 2125,
      validFrom: "2024-02-29",
      validTo: null,
    });
    expect(
      v.parse(schema, { ...raw, ratePercent: "0", validTo: "2024-03-01" }),
    ).toEqual({
      code: "STANDARD",
      name: "Standard VAT",
      rateBps: 0,
      validFrom: "2024-02-29",
      validTo: "2024-03-01",
    });
  });

  test("rejects invalid numeric and period fields through the form schema", () => {
    expect(() => v.parse(schema, { ...raw, ratePercent: "21.001" })).toThrow(
      "Invalid rate",
    );
    expect(() => v.parse(schema, { ...raw, validFrom: "2025-02-29" })).toThrow(
      "Invalid period",
    );
    expect(() => v.parse(schema, { ...raw, validTo: raw.validFrom })).toThrow(
      "Invalid period",
    );
    expect(() => v.parse(schema, { ...raw, code: " " })).toThrow("Required");
    expect(() => v.parse(schema, { ...raw, name: " " })).toThrow("Required");
    expect(() => v.parse(schema, { ...raw, code: "x".repeat(65) })).toThrow(
      "Invalid field",
    );
    expect(() => v.parse(schema, { ...raw, name: "x".repeat(129) })).toThrow(
      "Invalid field",
    );
  });
});

describe("VAT rate edits", () => {
  const original = {
    code: "STANDARD",
    name: "Standard VAT",
    rateBps: 2125,
    validFrom: "2024-02-29",
    validTo: "2025-01-01",
  } satisfies Partial<VatRate>;
  const edit = (
    change: Partial<v.InferInput<typeof schema>>,
  ): Record<string, unknown> =>
    vatRatePatch({
      original,
      next: v.parse(schema, { ...raw, validTo: "2025-01-01", ...change }),
    });

  test("an edit sends only the field it changed", () => {
    expect(edit({})).toEqual({});
    expect(edit({ name: "Renamed" })).toEqual({ name: "Renamed" });
    expect(edit({ ratePercent: "20" })).toEqual({ rateBps: 2000 });
  });

  test("an emptied end date is sent as null", () => {
    expect(edit({ validTo: "" })).toEqual({ validTo: null });
  });
});

test("a start that was not picked is the current day, a cleared one is refused", () => {
  expect(v.parse(schema, { ...raw, validFrom: null }).validFrom).toBe(TODAY);
  expect(v.safeParse(schema, { ...raw, validFrom: "" }).success).toBe(false);
  expect(
    v.safeParse(schema, { ...raw, validFrom: null, validTo: TODAY }).success,
  ).toBe(false);
});
