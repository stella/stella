import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import {
  buildEpcQrPaymentPayload,
  type EpcQrPaymentInput,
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

  // The IBAN registry's sample account of every country in the SEPA scheme.
  test.each([
    "AT611904300234573201",
    "BE68539007547034",
    "BG80BNBG96611020345678",
    "CY17002001280000001200527600",
    "CZ6508000000192000145399",
    "DE89370400440532013000",
    "DK5000400440116243",
    "EE382200221020145685",
    "ES9121000418450200051332",
    "FI2112345600000785",
    "FR1420041010050500013M02606",
    "GR1601101250000000012300695",
    "HR1210010051863000160",
    "HU42117730161111101800000000",
    "IE29AIBK93115212345678",
    "IS140159260076545510730339",
    "IT60X0542811101000000123456",
    "LI21088100002324013AA",
    "LT121000011101001000",
    "LU280019400644750000",
    "LV80BANK0000435195001",
    "MT84MALT011000012345MTLCAST001S",
    "NL91ABNA0417164300",
    "NO9386011117947",
    "PL61109010140000071219812874",
    "PT50000201231234567890154",
    "RO49AAAA1B31007593840000",
    "SE4550000000058398257466",
    "SI56263300012039086",
    "SK3112000000198742637541",
  ])("pays %s, inside the EEA, without a BIC", (iban) => {
    expect(payloadOf({ iban, bic: null })?.split("\n")[6]).toBe(iban);
  });

  test.each([
    "AD1200012030200359100100",
    "AL47212110090000000235698741",
    "CH9300762011623852957",
    "GB29NWBK60161331926819",
    "GI75NWBK000000007099453",
    "MC5811222000010123456789030",
    "MD24AG000225100013104168",
    "ME25505000012345678951",
    "MK07250120000058984",
    "RS35260005601001611379",
    "SM86U0322509800000000270100",
    "VA59001123000012345678",
  ])("pays %s, outside the EEA, only with a BIC", (iban) => {
    expect(payloadOf({ iban })?.split("\n")[6]).toBe(iban);
    expect(
      buildEpcQrPaymentPayload({ ...payment, iban, bic: null }).unwrap(),
    ).toEqual({ status: "not_payable", reason: "bic_required" });
  });

  test("EPC QR payload stays within its byte budget with one line per field", async () => {
    await assertProperty(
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
