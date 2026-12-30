import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { eInvoiceSchema } from "./e-invoice";
import {
  eInvoiceIdentifierScheme,
  eInvoiceQuantityCount,
  eInvoiceUnit,
  isVatAddressScheme,
  statedInvoiceTotals,
} from "./e-invoice-codes";

describe("eInvoiceUnit", () => {
  test.each([
    ["C62", { type: "named", name: "unit" }],
    ["H87", { type: "named", name: "unit" }],
    ["HUR", { type: "named", name: "hour" }],
    ["day", { type: "named", name: "day" }],
    ["MON", { type: "named", name: "month" }],
    ["KGM", { type: "symbol", symbol: "kg" }],
    ["MTK", { type: "symbol", symbol: "m²" }],
    ["MTR", { type: "symbol", symbol: "m" }],
  ] as const)("names %s", (code, unit) => {
    expect(eInvoiceUnit(code)).toEqual(unit);
  });

  test("keeps a code no list names as the file writes it", () => {
    expect(eInvoiceUnit("ks")).toEqual({ type: "code", code: "ks" });
    expect(eInvoiceUnit("XPK")).toEqual({ type: "code", code: "XPK" });
    expect(eInvoiceUnit("constructor")).toEqual({
      type: "code",
      code: "constructor",
    });
  });
});

describe("eInvoiceQuantityCount", () => {
  test.each([
    ["14", 14],
    ["1", 1],
    ["0.5", 0.5],
    [" 32 ", 32],
    ["-2", -2],
  ] as const)("reads %p as %p", (literal, count) => {
    expect(eInvoiceQuantityCount(literal)).toBe(count);
  });

  test.each(["1,5", "1e3", "", "dvě", "0x10", ".25", "+2"])(
    "does not read %p as a number",
    (literal) => {
      expect(eInvoiceQuantityCount(literal)).toBeNull();
    },
  );
});

describe("identifier schemes", () => {
  test("a VAT or tax id needs no scheme beside its kind", () => {
    for (const scheme of ["VAT", "VA", "IdFiscaleIVA", "9944", null]) {
      expect(eInvoiceIdentifierScheme({ kind: "vat", scheme })).toEqual({
        type: "none",
      });
    }
    expect(eInvoiceIdentifierScheme({ kind: "tax", scheme: "FC" })).toEqual({
      type: "none",
    });
  });

  test("names a known ISO 6523 scheme and keeps an unknown code", () => {
    expect(eInvoiceIdentifierScheme({ kind: "other", scheme: "0088" })).toEqual(
      { type: "named", name: "GLN" },
    );
    expect(
      eInvoiceIdentifierScheme({ kind: "registration", scheme: "0106" }),
    ).toEqual({ type: "named", name: "KvK" });
    expect(eInvoiceIdentifierScheme({ kind: "other", scheme: "0999" })).toEqual(
      { type: "code", code: "0999" },
    );
    expect(eInvoiceIdentifierScheme({ kind: "other", scheme: null })).toEqual({
      type: "none",
    });
  });

  test("tells VAT electronic address schemes from the others", () => {
    for (const scheme of ["9929", "9944", "9950", "9930", "0211", "9957"]) {
      expect(isVatAddressScheme(scheme)).toBeTrue();
    }
    for (const scheme of ["0088", "0208", "9918", "9921", "9954", null]) {
      expect(isVatAddressScheme(scheme)).toBeFalse();
    }
  });
});

describe("statedInvoiceTotals", () => {
  test("every declared total appears once under its own label, independent of input order", () => {
    const schema = eInvoiceSchema.entries.totals;
    const keys = [...v.keyof(schema).options];
    const input = Object.fromEntries(
      keys.toReversed().map((key) => [key, "0.00"]),
    );
    v.assert(schema, input);
    const rows = statedInvoiceTotals(input);
    expect(rows.map(({ key }) => key)).toEqual(keys);
    expect(new Set(rows.map(({ label }) => label)).size).toBe(keys.length);
    expect(new Set(rows.map(({ summary }) => summary)).size).toBe(keys.length);
    expect(rows.every(({ value }) => value === "0.00")).toBe(true);
  });

  test("omits absent, ambiguous and unknown fields and preserves exact signed values", () => {
    const totals = {
      grossAmount: "-90071992547409.90",
      taxAmount: null,
      netAmount: null,
      alreadyClaimedGross: null,
      grossDifference: "0",
      prepaidAmount: null,
      payableAmount: null,
      unknown: "42",
    };
    expect(
      statedInvoiceTotals(totals).map(({ key, value }) => [key, value]),
    ).toEqual([
      ["grossAmount", "-90071992547409.90"],
      ["grossDifference", "0"],
    ]);
  });
});
