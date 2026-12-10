import { describe, expect, test } from "bun:test";

import { cents } from "@stll/money";

import {
  calculateLineNetAmount,
  issuedVatStatusOf,
  issuerVatStatusOf,
  sellerVatPayerAfterIssue,
} from "./line-amount";

describe("line net amount", () => {
  test("multiplies a decimal quantity and rounds half up once", () => {
    expect(
      calculateLineNetAmount({
        quantity: "1.5",
        unitPriceMinor: cents(333),
      }).unwrap(),
    ).toBe(cents(500));
    expect(
      calculateLineNetAmount({
        quantity: "0.1667",
        unitPriceMinor: cents(500_000),
      }).unwrap(),
    ).toBe(cents(83_350));
  });

  test("keeps amounts above 32-bit integers exact", () => {
    expect(
      calculateLineNetAmount({
        quantity: "3",
        unitPriceMinor: cents(2 ** 31 + 1),
      }).unwrap(),
    ).toBe(cents(3 * (2 ** 31 + 1)));
  });

  test("rejects a malformed quantity or an amount past the safe range", () => {
    for (const quantity of ["-1", "1,5", "1e3", "", ".5", "01"]) {
      expect(
        calculateLineNetAmount({ quantity, unitPriceMinor: cents(1) }).isErr(),
      ).toBe(true);
    }
    expect(
      calculateLineNetAmount({
        quantity: "2",
        unitPriceMinor: cents(Number.MAX_SAFE_INTEGER),
      }).isErr(),
    ).toBe(true);
  });
});

describe("issuer VAT status", () => {
  test("only a document billed wholly as not a VAT payer is a non-payer's", () => {
    expect(issuerVatStatusOf(["not_vat_payer", "not_vat_payer"])).toBe(
      "non_payer",
    );
    expect(issuerVatStatusOf(["not_vat_payer", "reverse_charge"])).toBe(
      "vat_payer",
    );
    expect(issuerVatStatusOf(["outside_scope"])).toBe("vat_payer");
    expect(issuerVatStatusOf(["domestic_vat"])).toBe("vat_payer");
  });

  test("a document without lines leaves the status unknown", () => {
    expect(issuerVatStatusOf([])).toBe("unknown");
  });
});

describe("issued VAT status", () => {
  const nonPayerLines = ["not_vat_payer", "not_vat_payer"] as const;

  test("a seller recorded as a VAT payer at issue stays one whatever its lines say", () => {
    expect(
      issuedVatStatusOf({
        sellerVatPayerAtIssue: true,
        treatments: nonPayerLines,
      }),
    ).toBe("vat_payer");
  });

  test("a non-payer at issue is one only when its lines confirm it", () => {
    expect(
      issuedVatStatusOf({
        sellerVatPayerAtIssue: false,
        treatments: nonPayerLines,
      }),
    ).toBe("non_payer");
    expect(
      issuedVatStatusOf({
        sellerVatPayerAtIssue: false,
        treatments: ["not_vat_payer", "domestic_vat"],
      }),
    ).toBe("vat_payer");
    expect(
      issuedVatStatusOf({ sellerVatPayerAtIssue: false, treatments: [] }),
    ).toBe("unknown");
  });

  test("no status recorded at issue is unknown", () => {
    expect(
      issuedVatStatusOf({
        sellerVatPayerAtIssue: null,
        treatments: nonPayerLines,
      }),
    ).toBe("unknown");
  });
});

describe("seller VAT-payer status over a document's issues", () => {
  const statuses = [true, false, null] as const;

  test("a first issue records what it reads", () => {
    for (const current of statuses) {
      for (const recorded of statuses) {
        expect(
          sellerVatPayerAfterIssue({ firstIssue: true, recorded, current }),
        ).toBe(current);
      }
    }
  });

  test("a later issue never clears a VAT payer's or an unknown status", () => {
    for (const current of statuses) {
      expect(
        sellerVatPayerAfterIssue({
          firstIssue: false,
          recorded: true,
          current,
        }),
      ).toBe(true);
      expect(
        sellerVatPayerAfterIssue({
          firstIssue: false,
          recorded: null,
          current,
        }),
      ).toBe(current === true ? true : null);
    }
  });

  test("a non-payer's status holds only while every issue is a non-payer's", () => {
    expect(
      sellerVatPayerAfterIssue({
        firstIssue: false,
        recorded: false,
        current: false,
      }),
    ).toBe(false);
    expect(
      sellerVatPayerAfterIssue({
        firstIssue: false,
        recorded: false,
        current: true,
      }),
    ).toBe(true);
    expect(
      sellerVatPayerAfterIssue({
        firstIssue: false,
        recorded: false,
        current: null,
      }),
    ).toBeNull();
  });
});
