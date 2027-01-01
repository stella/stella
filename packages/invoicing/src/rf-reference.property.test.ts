import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  formatRfReference,
  generateRfReference,
  normalizeRfReference,
  parseRfReference,
  resolvePaymentReference,
  rfReferenceFromInvoiceNumber,
} from "./rf-reference";

const rfBodyArb = fc.stringMatching(/^[A-Za-z0-9]{1,21}$/u);

describe("ISO 11649 RF creditor reference", () => {
  test("matches the ISO 11649 reference vector", () => {
    const generated = generateRfReference("539007547034").unwrap();
    expect(generated).toBe("RF18539007547034");
    expect(formatRfReference(generated)).toBe("RF18 5390 0754 7034");
    expect(parseRfReference("rf18 5390 0754 7034").unwrap()).toBe(
      "RF18539007547034",
    );
  });

  test("generateRfReference and parseRfReference round-trip for every valid body", async () => {
    await assertProperty(
      "generateRfReference and parseRfReference round-trip for every valid body",
      fc.property(rfBodyArb, (body) => {
        const generated = generateRfReference(body).unwrap();
        expect(generated.startsWith("RF")).toBe(true);
        expect(generated.length).toBe(4 + body.length);
        expect(generated.slice(4)).toBe(body.toUpperCase());

        const reparsed = parseRfReference(
          formatRfReference(generated),
        ).unwrap();
        expect(reparsed).toBe(generated);
      }),
      { numRuns: 300 },
    );
  });

  test("mutating any single character of a valid RF reference breaks validation", async () => {
    const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    await assertProperty(
      "mutating any single character of a valid RF reference breaks validation",
      fc.property(
        rfBodyArb,
        fc.nat(),
        fc.integer({ min: 1, max: alphabet.length - 1 }),
        (body, indexSeed, offset) => {
          const valid = generateRfReference(body).unwrap();
          const pos = 2 + (indexSeed % (valid.length - 2));
          const original = valid[pos]!;
          const originalIndex = alphabet.indexOf(original);
          const replacement =
            alphabet[(originalIndex + offset) % alphabet.length]!;
          const mutated = `${valid.slice(0, pos)}${replacement}${valid.slice(pos + 1)}`;
          expect(normalizeRfReference(mutated)).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  test("strips invoice-number punctuation and supports optional per-seller prefix", () => {
    const fromPunctuated = rfReferenceFromInvoiceNumber({
      invoiceNumber: "FV-2026/0016",
    }).unwrap();
    expect(fromPunctuated).toBe(generateRfReference("FV20260016").unwrap());

    const withSellerPrefix = rfReferenceFromInvoiceNumber({
      invoiceNumber: "2026-0016",
      sellerPrefix: "BRN",
    }).unwrap();
    expect(withSellerPrefix).toBe(generateRfReference("BRN20260016").unwrap());

    // Refuses overlong body rather than silently truncating
    const tooLong = rfReferenceFromInvoiceNumber({
      invoiceNumber: "INV-2026-000000000000000001",
    });
    expect(tooLong.isErr()).toBe(true);

    const noAlnum = rfReferenceFromInvoiceNumber({ invoiceNumber: "---///" });
    expect(noAlnum.isErr()).toBe(true);
  });

  test("coexists cleanly with domestic variable symbols and SEPA EPC references", () => {
    // Domestic SPAYD prefers numeric variable symbol even if reference is non-numeric
    expect(
      resolvePaymentReference({
        invoiceNumber: "FV-2026/0016",
        reference: null,
        transferScheme: "spayd",
      }),
    ).toEqual({ kind: "variable_symbol", value: "20260016" });

    // SEPA EPC derives an RF reference from the invoice number
    expect(
      resolvePaymentReference({
        invoiceNumber: "FV-2026/0016",
        reference: null,
        transferScheme: "epc",
      }),
    ).toEqual({
      kind: "rf_reference",
      value: generateRfReference("FV20260016").unwrap(),
    });

    // Explicit valid RF reference is preserved for international / EPC transfers
    const explicit = generateRfReference("CASE20260042").unwrap();
    expect(
      resolvePaymentReference({
        invoiceNumber: "20260042",
        reference: formatRfReference(explicit),
        transferScheme: "epc",
      }),
    ).toEqual({ kind: "rf_reference", value: explicit });

    // Non-QR transfer without explicit RF falls back to unstructured
    expect(
      resolvePaymentReference({
        invoiceNumber: "INV-2026-009",
        reference: "PO-881",
        transferScheme: null,
      }),
    ).toEqual({ kind: "unstructured", value: "PO-881" });
  });
});
