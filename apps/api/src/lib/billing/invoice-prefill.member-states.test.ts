import { describe, expect, test } from "bun:test";

import {
  buyerSnapshotFromContact,
  decideInvoiceVat,
  invoiceDueDays,
} from "./invoice-prefill.logic";

/** Each member state's address code, a VAT ID in its syntax and one that is not. */
const MEMBER_STATES = [
  ["AT", "ATU12345678", "AT12345678"],
  ["BE", "BE0123456789", "BE2123456789"],
  ["BG", "BG123456789", "BG12345678"],
  ["CY", "CY12345678X", "CY123456789"],
  ["CZ", "CZ12345678", "CZ1234567"],
  ["DE", "DE123456789", "DE12345678"],
  ["DK", "DK12345678", "DK1234567"],
  ["EE", "EE123456789", "EE12345678"],
  ["ES", "ESX1234567X", "ESX123456X"],
  ["FI", "FI12345678", "FI1234567"],
  ["FR", "FRXX123456789", "FRXX12345678"],
  ["GR", "EL123456789", "EL12345678"],
  ["HR", "HR12345678901", "HR1234567890"],
  ["HU", "HU12345678", "HU1234567"],
  ["IE", "IE1234567WA", "IE1234567"],
  ["IT", "IT12345678901", "IT1234567890"],
  ["LT", "LT123456789", "LT1234567890"],
  ["LU", "LU12345678", "LU1234567"],
  ["LV", "LV12345678901", "LV1234567890"],
  ["MT", "MT12345678", "MT1234567"],
  ["NL", "NL123456789B01", "NL12345678901"],
  ["PL", "PL1234567890", "PL123456789"],
  ["PT", "PT123456789", "PT12345678"],
  ["RO", "RO12", "RO12345678901"],
  ["SE", "SE123456789012", "SE1234567890"],
  ["SI", "SI12345678", "SI1234567"],
  ["SK", "SK1234567890", "SK123456789"],
] as const;

describe("reverse charge across the EU (Directive 2006/112/EC, Art. 44 and 196)", () => {
  test.each(MEMBER_STATES)(
    "%s: a business there pays its own VAT, and its firms charge none to a business abroad",
    (state, vatId, malformedVatId) => {
      const abroad =
        state === "SE"
          ? { country: "FI", vatId: "FI12345678" }
          : { country: "SE", vatId: "SE123456789012" };
      const invoice = (
        seller: { country: string; vatId: string },
        buyer: { country: string; vatId: string },
      ) =>
        decideInvoiceVat({
          seller: { ...seller, vatPayer: true },
          buyerVatId: buyer.vatId,
          buyerVatPayer: true,
          buyerCountry: buyer.country,
          standardRateBps: 2100,
        });
      const reverseCharge = {
        vatTreatment: "reverse_charge",
        vatRateBps: 0,
        reason: "reverse_charge",
      } as const;

      expect(invoice(abroad, { country: state, vatId })).toEqual(reverseCharge);
      expect(invoice({ country: state, vatId }, abroad)).toEqual(reverseCharge);
      // Without a VAT ID in that state's syntax the seller owes the VAT itself.
      expect(
        invoice(abroad, { country: state, vatId: malformedVatId }),
      ).toEqual({
        vatTreatment: "domestic_vat",
        vatRateBps: 2100,
        reason: "client_vat_id_invalid",
      });
      expect(
        invoice({ country: state, vatId }, { country: state, vatId }),
      ).toEqual({
        vatTreatment: "domestic_vat",
        vatRateBps: 2100,
        reason: "domestic_rate",
      });
    },
  );

  test("a seller established in the EU without a VAT ID charges its rate to a business abroad", () => {
    expect(
      decideInvoiceVat({
        seller: { country: "CZ", vatId: null, vatPayer: true },
        buyerVatId: "DE123456789",
        buyerVatPayer: true,
        buyerCountry: "DE",
        standardRateBps: 2100,
      }),
    ).toEqual({
      vatTreatment: "domestic_vat",
      vatRateBps: 2100,
      reason: "domestic_rate",
    });
  });
});

describe("the address an invoice prints", () => {
  const office = {
    type: "office",
    line1: "Lipová 4",
    isPrimary: false,
  } as const;
  const seat = { type: "office", line1: "Dlouhá 12", isPrimary: true } as const;
  const billing = {
    type: "billing",
    line1: "Nádražní 9",
    isPrimary: false,
  } as const;

  test.each([
    [
      "the billing-type address before the seat",
      [office, seat, billing],
      "Nádražní 9",
    ],
    ["the seat when none is for billing", [office, seat], "Dlouhá 12"],
    ["the first when none is the seat", [office], "Lipová 4"],
    ["nothing when the client has no address", [], null],
    ["nothing when none were ever stored", null, null],
  ])("%s", (_name, addresses, line1) => {
    expect(
      buyerSnapshotFromContact({
        displayName: "Kamenictví Horák s.r.o.",
        registrationNumber: null,
        taxId: null,
        vatId: null,
        vatPayer: null,
        billingAddress: null,
        addresses,
      }).buyerAddressLine1,
    ).toBe(line1);
  });
});

test.each([
  [45, { days: 45, source: "client" }],
  // Due on receipt is an agreed term, not a missing one.
  [0, { days: 0, source: "client" }],
  [-1, { days: 14, source: "default" }],
  [null, { days: 14, source: "default" }],
] as const)(
  "a client term of %p days makes the invoice due in %p",
  (term, due) => {
    expect(invoiceDueDays(term)).toEqual(due);
  },
);
