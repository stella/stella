import { describe, expect, test } from "bun:test";

import { cents } from "@stll/money";

import { allocateAdvanceDeduction } from "./advance-deduction";
import type { VatBreakdownLine } from "./types";

const bucket = (
  vatRateBps: number,
  netAmountMinor: number,
  vatAmountMinor: number,
): VatBreakdownLine => ({
  vatRateBps,
  vatTreatment: "domestic_vat",
  netAmountMinor: cents(netAmountMinor),
  vatAmountMinor: cents(vatAmountMinor),
  grossAmountMinor: cents(netAmountMinor + vatAmountMinor),
});

// 10 000.00 at 21 % and 5 000.00 at 12 %.
const ADVANCE = [
  bucket(2100, 1_000_000, 210_000),
  bucket(1200, 500_000, 60_000),
];

describe("advance deduction allocation", () => {
  test("a full deduction takes exactly what the advance stated", () => {
    const parts = allocateAdvanceDeduction({
      advance: ADVANCE,
      alreadyDeducted: [],
      amountMinor: cents(1_770_000),
    }).unwrap();
    expect(parts).toEqual(ADVANCE);
  });

  test("a partial deduction splits by each rate's share and rounds VAT half up", () => {
    const parts = allocateAdvanceDeduction({
      advance: ADVANCE,
      alreadyDeducted: [],
      amountMinor: cents(100_001),
    }).unwrap();
    expect(parts.reduce((sum, part) => sum + part.grossAmountMinor, 0)).toBe(
      100_001,
    );
    // 1 210 000 / 1 770 000 of 100 001 is 68 362.3…; the 12 % bucket gets
    // 31 638.6…, so the leftover cent goes to it.
    expect(parts.map((part) => part.grossAmountMinor)).toEqual([
      cents(68_362),
      cents(31_639),
    ]);
    // 210 000 / 1 210 000 of 68 362 is 11 864.4…; 60 000 / 560 000 of 31 639
    // is 3 389.8…
    expect(parts.map((part) => part.vatAmountMinor)).toEqual([
      cents(11_864),
      cents(3390),
    ]);
  });

  test("a rate too small to share in the deduction gets no row", () => {
    const parts = allocateAdvanceDeduction({
      advance: ADVANCE,
      alreadyDeducted: [],
      amountMinor: cents(1),
    }).unwrap();
    expect(parts).toEqual([bucket(2100, 1, 0)]);
  });

  test("the last deduction takes the remainder that earlier ones left", () => {
    const first = allocateAdvanceDeduction({
      advance: ADVANCE,
      alreadyDeducted: [],
      amountMinor: cents(333_333),
    }).unwrap();
    const rest = allocateAdvanceDeduction({
      advance: ADVANCE,
      alreadyDeducted: first,
      amountMinor: cents(1_770_000 - 333_333),
    }).unwrap();
    for (const [index, full] of ADVANCE.entries()) {
      expect(
        (first[index]?.vatAmountMinor ?? 0) +
          (rest[index]?.vatAmountMinor ?? 0),
      ).toBe(full.vatAmountMinor);
      expect(
        (first[index]?.netAmountMinor ?? 0) +
          (rest[index]?.netAmountMinor ?? 0),
      ).toBe(full.netAmountMinor);
    }
  });

  test("an advance that charged no VAT yields a deduction without VAT", () => {
    const parts = allocateAdvanceDeduction({
      advance: [
        {
          vatRateBps: 0,
          vatTreatment: "not_vat_payer",
          netAmountMinor: cents(500_000),
          vatAmountMinor: cents(0),
          grossAmountMinor: cents(500_000),
        },
      ],
      alreadyDeducted: [],
      amountMinor: cents(200_000),
    }).unwrap();
    expect(parts).toEqual([
      {
        vatRateBps: 0,
        vatTreatment: "not_vat_payer",
        netAmountMinor: cents(200_000),
        vatAmountMinor: cents(0),
        grossAmountMinor: cents(200_000),
      },
    ]);
  });

  test("every earlier deduction must belong to an issued treatment and rate", () => {
    const advance = [bucket(0, 100, 0)];
    for (const foreign of [
      bucket(1200, 100, 12),
      { ...bucket(0, 10, 0), vatTreatment: "not_vat_payer" as const },
    ]) {
      expect(
        allocateAdvanceDeduction({
          advance,
          alreadyDeducted: [bucket(0, 10, 0), foreign],
          amountMinor: cents(1),
        }).isErr(),
      ).toBe(true);
    }
  });

  test("one issued bucket can fund several deductions but cannot be counted twice", () => {
    const original = bucket(2100, 100, 21);
    const earlier = bucket(2100, 25, 5);
    expect(
      allocateAdvanceDeduction({
        advance: [original],
        alreadyDeducted: [earlier, earlier],
        amountMinor: cents(61),
      }).unwrap(),
    ).toEqual([bucket(2100, 50, 11)]);
    expect(
      allocateAdvanceDeduction({
        advance: [original, original],
        alreadyDeducted: [],
        amountMinor: cents(122),
      }).isErr(),
    ).toBe(true);
  });

  test("a rate already deducted beyond what it stated is refused, whatever the other rates have left", () => {
    // Each row balances; the last two overdraw only the VAT or only the net.
    for (const overdrawn of [
      bucket(2100, 1_000_001, 210_000),
      bucket(2100, 999_999, 210_001),
      bucket(2100, 1_000_001, 209_999),
    ]) {
      expect(
        allocateAdvanceDeduction({
          advance: ADVANCE,
          alreadyDeducted: [overdrawn],
          amountMinor: cents(1),
        }).isErr(),
      ).toBe(true);
    }
  });

  test("inconsistent amounts cannot enter the remaining balance", () => {
    const original = bucket(2100, 100, 21);
    for (const invalid of [
      bucket(2100, -1, 0),
      { ...bucket(2100, 10, 2), grossAmountMinor: cents(11) },
    ]) {
      expect(
        allocateAdvanceDeduction({
          advance: [original],
          alreadyDeducted: [invalid],
          amountMinor: cents(1),
        }).isErr(),
      ).toBe(true);
      expect(
        allocateAdvanceDeduction({
          advance: [invalid],
          alreadyDeducted: [],
          amountMinor: cents(1),
        }).isErr(),
      ).toBe(true);
    }
  });

  test("refuses a deduction above what the advance has left, or not positive", () => {
    const taken = allocateAdvanceDeduction({
      advance: ADVANCE,
      alreadyDeducted: [],
      amountMinor: cents(1_000_000),
    }).unwrap();
    expect(
      allocateAdvanceDeduction({
        advance: ADVANCE,
        alreadyDeducted: taken,
        amountMinor: cents(770_001),
      }).isErr(),
    ).toBe(true);
    expect(
      allocateAdvanceDeduction({
        advance: ADVANCE,
        alreadyDeducted: [],
        amountMinor: cents(0),
      }).isErr(),
    ).toBe(true);
  });
});
