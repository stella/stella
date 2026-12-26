import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import { allocateAdvanceDeduction } from "./advance-deduction";
import { exportRecord } from "./exports/exports.fixtures";
import { buildIsdocFiles } from "./exports/isdoc";
import { buildKsefFa3Files } from "./exports/ksef-fa3";
import {
  amountText,
  type InvoiceExportAdvanceDeduction,
} from "./exports/record";
import { buildUblFiles } from "./exports/ubl";
import { calculateDocumentTotals, vatBucketKey } from "./invoice-document";
import type { AdvanceDeductionAmounts, VatBreakdownLine } from "./types";

// Polish rates, so the same records also export to KSeF FA(3).
const RATES = [0, 500, 800, 2300] as const;
const FINAL_INVOICES = 3;

const lineArbitrary = fc.record({
  netAmountMinor: fc.integer({ min: 1, max: 2_000_000 }),
  vatRateBps: fc.constantFrom(...RATES),
  // The share of the line the advance asked for, in percent.
  advanceShare: fc.integer({ min: 0, max: 100 }),
});

const scenarioArbitrary = fc.record({
  lines: fc.array(lineArbitrary, { minLength: 1, maxLength: 6 }),
  paidShare: fc.integer({ min: 0, max: 100 }),
  steps: fc.array(
    fc.record({
      finalIndex: fc.integer({ min: 0, max: FINAL_INVOICES - 1 }),
      amountMinor: fc.integer({ min: 1, max: 3_000_000 }),
    }),
    { maxLength: 8 },
  ),
});

const sumInto = (
  target: Map<string, AdvanceDeductionAmounts>,
  amounts: AdvanceDeductionAmounts,
) => {
  const key = vatBucketKey(amounts);
  const prior = target.get(key);
  target.set(key, {
    ...amounts,
    netAmountMinor: cents(
      (prior?.netAmountMinor ?? 0) + amounts.netAmountMinor,
    ),
    vatAmountMinor: cents(
      (prior?.vatAmountMinor ?? 0) + amounts.vatAmountMinor,
    ),
    grossAmountMinor: cents(
      (prior?.grossAmountMinor ?? 0) + amounts.grossAmountMinor,
    ),
  });
};

const byKey = (rows: readonly VatBreakdownLine[]) =>
  new Map(rows.map((row) => [vatBucketKey(row), row]));

const firstAmount = (xml: string, tag: string): string =>
  new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`, "u").exec(xml)?.[1] ?? "";

/** The sum, in minor units, of every two-decimal amount in matching tags. */
const sumOf = (xml: string, tagPattern: string): number => {
  let sum = 0;
  for (const match of xml.matchAll(
    new RegExp(`<(${tagPattern})(?: [^>]*)?>(-?\\d+)\\.(\\d{2})</\\1>`, "gu"),
  )) {
    // Every record here is in CZK or PLN: two decimals, read digit by digit.
    sum += Number(`${match[2] ?? "0"}${match[3] ?? "00"}`);
  }
  return sum;
};

const polishRecord = (
  seed: Parameters<typeof exportRecord>[0],
): ReturnType<typeof exportRecord> =>
  exportRecord({
    currency: "PLN",
    seller: {
      name: "Kancelaria Prawna Kowalski i Wspólnicy sp.k.",
      vatId: "PL 123-456-32-18",
      addressLine1: "ul. Marszałkowska 10/12",
      city: "Warszawa",
      postalCode: "00-590",
      country: "PL",
      iban: "PL61 1090 1014 0000 0712 1981 2874",
      homeCurrency: "PLN",
    },
    buyer: {
      name: "Zielona Łąka S.A.",
      vatId: "725-001-85-13",
      registrationNumber: "0001963308",
      addressLine1: "ul. Piotrkowska 100",
      city: "Łódź",
      postalCode: "90-004",
      country: "PL",
    },
    ...seed,
  });

test("advance deductions keep per-rate totals, due and export totals consistent", async () => {
  await assertProperty(
    "advance deductions keep per-rate totals, due and export totals consistent",
    fc.property(scenarioArbitrary, ({ lines, paidShare, steps }) => {
      const finalLines = lines.map((line, index) => ({
        description: `Právní služby ${String(index + 1)}`,
        netAmountMinor: cents(line.netAmountMinor),
        vatRateBps: line.vatRateBps,
        vatTreatment: "domestic_vat" as const,
      }));
      // The advance asks for part of each final line, so each of its buckets
      // fits within the matching bucket of every final invoice.
      const advance = calculateDocumentTotals({
        documentType: "advance",
        lines: lines.map((line, index) => ({
          description: `Záloha ${String(index + 1)}`,
          netAmountMinor: cents(
            Math.floor((line.netAmountMinor * line.advanceShare) / 100),
          ),
          vatRateBps: line.vatRateBps,
          vatTreatment: "domestic_vat" as const,
        })),
        advanceDeductions: [],
      }).unwrap().totals;
      const paid = Math.floor((advance.grossAmountMinor * paidShare) / 100);

      const perFinal: AdvanceDeductionAmounts[][] = Array.from(
        { length: FINAL_INVOICES },
        () => [],
      );
      const all: AdvanceDeductionAmounts[] = [];
      let deducted = 0;
      for (const step of steps) {
        const amount = Math.min(step.amountMinor, paid - deducted);
        if (amount <= 0) {
          continue;
        }
        const parts = allocateAdvanceDeduction({
          advance: advance.vatBreakdown,
          alreadyDeducted: all,
          amountMinor: cents(amount),
        }).unwrap();
        expect(
          parts.reduce((sum, part) => sum + part.grossAmountMinor, 0),
        ).toBe(amount);
        deducted += amount;
        all.push(...parts);
        perFinal[step.finalIndex]?.push(...parts);
      }

      expect(deducted).toBeLessThanOrEqual(paid);
      const cumulative = new Map<string, AdvanceDeductionAmounts>();
      for (const part of all) {
        sumInto(cumulative, part);
      }
      const advanceBuckets = byKey(advance.vatBreakdown);
      for (const [key, taken] of cumulative) {
        const bucket = advanceBuckets.get(key);
        expect(bucket).toBeDefined();
        expect(taken.netAmountMinor).toBeLessThanOrEqual(
          bucket?.netAmountMinor ?? -1,
        );
        expect(taken.vatAmountMinor).toBeLessThanOrEqual(
          bucket?.vatAmountMinor ?? -1,
        );
        expect(taken.grossAmountMinor).toBeLessThanOrEqual(
          bucket?.grossAmountMinor ?? -1,
        );
      }
      if (deducted === advance.grossAmountMinor && deducted > 0) {
        for (const bucket of advance.vatBreakdown) {
          if (bucket.grossAmountMinor === 0) {
            continue;
          }
          expect(cumulative.get(vatBucketKey(bucket))).toEqual(bucket);
        }
      }

      const plain = calculateDocumentTotals({
        documentType: "invoice",
        lines: finalLines,
        advanceDeductions: [],
      }).unwrap().totals;
      for (const [index, deductions] of perFinal.entries()) {
        const { totals } = calculateDocumentTotals({
          documentType: "invoice",
          lines: finalLines,
          advanceDeductions: deductions,
        }).unwrap();
        const taken = new Map<string, AdvanceDeductionAmounts>();
        for (const deduction of deductions) {
          sumInto(taken, deduction);
        }
        const after = byKey(totals.vatBreakdown);
        for (const bucket of plain.vatBreakdown) {
          const key = vatBucketKey(bucket);
          const reduced = after.get(key);
          const less = taken.get(key);
          for (const amount of [
            "netAmountMinor",
            "vatAmountMinor",
            "grossAmountMinor",
          ] as const) {
            const value: number = reduced?.[amount] ?? -1;
            expect(value).toBe(bucket[amount] - (less?.[amount] ?? 0));
            expect(value).toBeGreaterThanOrEqual(0);
          }
        }
        let deductedHere = 0;
        for (const part of deductions) {
          deductedHere += part.grossAmountMinor;
        }
        const due: number = totals.grossAmountMinor;
        expect(due).toBeGreaterThanOrEqual(0);
        expect(due).toBe(plain.grossAmountMinor - deductedHere);

        const advanceDeductions: InvoiceExportAdvanceDeduction[] =
          deductions.map((deduction) => ({
            ...deduction,
            advanceNumber: "ZAL/2026/0007",
            advanceIssueDate: "2026-08-31",
          }));
        const seed = {
          number: `FV/2026/${String(index + 1)}`,
          lines: finalLines,
          advanceDeductions,
        };
        const czech = exportRecord(seed);
        expect(czech.totals).toEqual(totals);
        const major = (amountMinor: number) =>
          amountText(amountMinor, czech.currency);
        const payable = major(czech.totals.grossAmountMinor);
        const [isdoc] = buildIsdocFiles([czech]).unwrap();
        const isdocXml = isdoc?.content ?? "";
        expect(firstAmount(isdocXml, "PayableAmount")).toBe(payable);
        // The difference ISDOC taxes now is the document's own VAT.
        expect(sumOf(isdocXml, "DifferenceTaxAmount")).toBe(
          czech.totals.vatAmountMinor,
        );
        const [ubl] = buildUblFiles([czech]).unwrap();
        const ublXml = ubl?.content ?? "";
        expect(firstAmount(ublXml, "cbc:PayableAmount")).toBe(payable);
        expect(firstAmount(ublXml, "cbc:TaxExclusiveAmount")).toBe(
          major(czech.totals.netAmountMinor),
        );
        expect(firstAmount(ublXml, "cbc:TaxAmount")).toBe(
          major(czech.totals.vatAmountMinor),
        );
        const [ksef] = buildKsefFa3Files(
          [polishRecord(seed)],
          new Date("2026-10-20T08:15:30Z"),
        ).unwrap();
        const ksefXml = ksef?.content ?? "";
        expect(firstAmount(ksefXml, "P_15")).toBe(payable);
        expect(sumOf(ksefXml, "P_13_\\d+(?:_\\d+)?")).toBe(
          czech.totals.netAmountMinor,
        );
        expect(sumOf(ksefXml, "P_14_\\d+")).toBe(czech.totals.vatAmountMinor);
      }
    }),
    { numRuns: 200 },
  );
});

test("allocateAdvanceDeduction satisfies conservation, quota fairness, and exact reversal over every small two-bucket domain", () => {
  // Exhaustively verifies every 2-bucket advance with 1..6 minor units per
  // bucket, every valid VAT split 0..gross, and every 1- or 2-step deduction
  // summing to the advance total.
  const MAX_GROSS = 6;
  for (let g1 = 1; g1 <= MAX_GROSS; g1 += 1) {
    for (let g2 = 1; g2 <= MAX_GROSS; g2 += 1) {
      const total = g1 + g2;
      for (let v1 = 0; v1 <= g1; v1 += 1) {
        for (let v2 = 0; v2 <= g2; v2 += 1) {
          const advance: VatBreakdownLine[] = [
            {
              vatRateBps: 2100,
              vatTreatment: "domestic_vat",
              netAmountMinor: cents(g1 - v1),
              vatAmountMinor: cents(v1),
              grossAmountMinor: cents(g1),
            },
            {
              vatRateBps: 1200,
              vatTreatment: "domestic_vat",
              netAmountMinor: cents(g2 - v2),
              vatAmountMinor: cents(v2),
              grossAmountMinor: cents(g2),
            },
          ];

          for (
            let splitFirstAmount = 1;
            splitFirstAmount <= total;
            splitFirstAmount += 1
          ) {
            const firstParts = allocateAdvanceDeduction({
              advance,
              alreadyDeducted: [],
              amountMinor: cents(splitFirstAmount),
            }).unwrap();

            // Gross conservation & per-part identity.
            let firstGrossSum = 0;
            for (const part of firstParts) {
              expect(part.netAmountMinor).toBeGreaterThanOrEqual(0);
              expect(part.vatAmountMinor).toBeGreaterThanOrEqual(0);
              expect(part.grossAmountMinor).toBe(
                cents(part.netAmountMinor + part.vatAmountMinor),
              );
              firstGrossSum += part.grossAmountMinor;
            }
            expect(firstGrossSum).toBe(splitFirstAmount);

            // Largest-remainder quota property: each bucket's allocated gross
            // is strictly within 1 minor unit of its exact rational share.
            const byBucket = new Map(
              firstParts.map((part) => [vatBucketKey(part), part]),
            );
            for (const bucket of advance) {
              const part = byBucket.get(vatBucketKey(bucket));
              const allocated = part?.grossAmountMinor ?? 0;
              const floorShare = Math.floor(
                (splitFirstAmount * bucket.grossAmountMinor) / total,
              );
              const ceilShare = Math.ceil(
                (splitFirstAmount * bucket.grossAmountMinor) / total,
              );
              expect(allocated).toBeGreaterThanOrEqual(floorShare);
              expect(allocated).toBeLessThanOrEqual(ceilShare);
            }

            // Completing the remainder in a second step reverses every bucket's
            // net, VAT, and gross to the exact minor unit.
            const remainder = total - splitFirstAmount;
            const secondParts =
              remainder > 0
                ? allocateAdvanceDeduction({
                    advance,
                    alreadyDeducted: firstParts,
                    amountMinor: cents(remainder),
                  }).unwrap()
                : [];
            const cumulative = new Map<string, AdvanceDeductionAmounts>();
            for (const part of [...firstParts, ...secondParts]) {
              sumInto(cumulative, part);
            }
            for (const bucket of advance) {
              expect(cumulative.get(vatBucketKey(bucket))).toEqual(bucket);
            }
          }
        }
      }
    }
  }
});
