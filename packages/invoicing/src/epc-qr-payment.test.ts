import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import {
  buildEpcQrPaymentPayload,
  type EpcQrPaymentInput,
  isSepaIban,
} from "./epc-qr-payment";

// The published sample code (EPC069-12, reproduced in public references):
// a credit transfer of EUR 1 to a Belgian charity.
const PUBLISHED_SAMPLE = [
  "BCD",
  "001",
  "1",
  "SCT",
  "BPOTBEB1",
  "Red Cross",
  "BE72000000001616",
  "EUR1",
  "CHAR",
  "",
  "Urgency fund",
  "Sample EPC QR code",
];

const payment = {
  documentType: "invoice" as const,
  iban: "BE72 0000 0000 1616",
  bic: "BPOTBEB1",
  amountMinor: cents(100),
  currency: "EUR",
  beneficiaryName: "Red Cross",
  remittance: "Urgency fund",
};

const payloadOf = (input: Partial<EpcQrPaymentInput>) => {
  const result = buildEpcQrPaymentPayload({ ...payment, ...input }).unwrap();
  return result.status === "payable" ? result.payload : null;
};

describe("EPC QR payment payload", () => {
  test("matches the published sample, which also carries a purpose code and information line", () => {
    // The builder emits no purpose code and no beneficiary information, so
    // those two lines of the sample stay empty and absent.
    expect(payloadOf({})).toBe(
      [
        ...PUBLISHED_SAMPLE.slice(0, 8),
        "",
        ...PUBLISHED_SAMPLE.slice(9, 11),
      ].join("\n"),
    );
  });

  test("drops trailing zeros from the amount", () => {
    expect(payloadOf({ amountMinor: cents(1230) })?.split("\n")[7]).toBe(
      "EUR12.3",
    );
    expect(payloadOf({ amountMinor: cents(12_345) })?.split("\n")[7]).toBe(
      "EUR123.45",
    );
  });

  test("uses version 002 without a BIC, inside the EEA only", () => {
    expect(payloadOf({ bic: null, iban: "DE89 3704 0044 0532 0130 00" })).toBe(
      [
        "BCD",
        "002",
        "1",
        "SCT",
        "",
        "Red Cross",
        "DE89370400440532013000",
        "EUR1",
        "",
        "",
        "Urgency fund",
      ].join("\n"),
    );
    expect(
      buildEpcQrPaymentPayload({
        ...payment,
        bic: null,
        iban: "GB33BUKB20201555555555",
      }).unwrap(),
    ).toEqual({ status: "not_payable", reason: "bic_required" });
  });

  test("ends at the last used line", () => {
    expect(payloadOf({ remittance: null })).toBe(
      PUBLISHED_SAMPLE.slice(0, 8).join("\n"),
    );
  });

  test("refuses other currencies, accounts outside SEPA and credit notes", () => {
    expect(
      buildEpcQrPaymentPayload({ ...payment, currency: "GBP" }).unwrap(),
    ).toEqual({ status: "not_payable", reason: "not_eur" });
    expect(
      buildEpcQrPaymentPayload({
        ...payment,
        iban: "BR1800360305000010009795493C1",
      }).unwrap(),
    ).toEqual({ status: "not_payable", reason: "not_sepa" });
    expect(
      buildEpcQrPaymentPayload({
        ...payment,
        documentType: "credit_note",
      }).unwrap(),
    ).toEqual({ status: "not_payable", reason: "credit_note" });
    expect(
      buildEpcQrPaymentPayload({ ...payment, bic: "NOT A BIC" }).isErr(),
    ).toBe(true);
  });

  test("covers SEPA members outside the EU", () => {
    expect(isSepaIban("CH9300762011623852957")).toBe(true);
    expect(isSepaIban("BR1800360305000010009795493C1")).toBe(false);
  });

  test("EPC QR payload stays within its byte budget with one line per field", () => {
    assertProperty(
      "EPC QR payload stays within its byte budget with one line per field",
      fc.property(
        fc.string({ unit: "binary", maxLength: 120 }),
        fc.string({ unit: "binary", maxLength: 200 }),
        (name, remittance) => {
          fc.pre(name.trim() !== "");
          const result = buildEpcQrPaymentPayload({
            ...payment,
            beneficiaryName: name,
            remittance,
          });
          if (result.isErr()) {
            return;
          }
          const value = result.value;
          expect(value.status).toBe("payable");
          if (value.status !== "payable") {
            return;
          }
          expect(
            new TextEncoder().encode(value.payload).length,
          ).toBeLessThanOrEqual(331);
          let fields = 1;
          for (const char of value.payload) {
            if (char === "\n") {
              fields += 1;
            }
          }
          expect(fields).toBeLessThanOrEqual(11);
          expect(value.payload.endsWith("\n")).toBe(false);
        },
      ),
    );
  });
});
