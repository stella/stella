import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import type { InvoiceParticularCode } from "@stll/api-contract/billing";
import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import { exportRecord } from "./exports/exports.fixtures";
import { buildIsdocFiles } from "./exports/isdoc";
import { buildKsefFa3Files } from "./exports/ksef-fa3";
import { buildPeppolSkFiles } from "./exports/peppol-sk";
import type { InvoiceExportRecord } from "./exports/record";
import { buildUblFiles } from "./exports/ubl";
import {
  invoiceIssueBlockers,
  type InvoiceIssueDocument,
  type InvoiceIssueParty,
  type InvoiceIssueSeller,
} from "./issue-requirements";
import {
  INVOICE_COUNTRIES,
  INVOICE_COUNTRY_PROFILES,
  type InvoiceCountry,
  type InvoiceCountryProfile,
} from "./profiles/country-profiles";
import type { InvoiceDocumentType, InvoiceParty, VatTreatment } from "./types";

const VAT_TREATMENTS = [
  "domestic_vat",
  "not_vat_payer",
  "reverse_charge",
  "outside_scope",
  "exempt",
] as const satisfies readonly VatTreatment[];

const DOCUMENT_TYPES = [
  "invoice",
  "advance",
  "credit_note",
] as const satisfies readonly InvoiceDocumentType[];

/** Well-formed identifiers per seller country; the evaluator reads presence. */
const IDENTIFIERS = {
  CZ: { country: "CZ", taxId: null, vatId: "CZ12345678" },
  SK: { country: "SK", taxId: "2020123456", vatId: "SK2020123456" },
  PL: { country: "PL", taxId: "3607739190", vatId: "PL3607739190" },
  EU: { country: "DE", taxId: null, vatId: "DE123456789" },
} as const satisfies Record<
  InvoiceCountry,
  { country: string; taxId: string | null; vatId: string }
>;

const completeSeller = (
  country: InvoiceCountry,
  vatPayer: boolean,
): InvoiceIssueSeller => ({
  name: "Kancelář Novák s.r.o.",
  registrationId: "12345678",
  taxId: IDENTIFIERS[country].taxId,
  vatId: IDENTIFIERS[country].vatId,
  addressLine1: "Vodičkova 700/30",
  city: "Praha",
  country: IDENTIFIERS[country].country,
  vatPayer,
  registerEntry: "C 12345 vedená u Městského soudu v Praze",
  barRegistration: null,
});

const completeBuyer = (country: InvoiceCountry): InvoiceIssueParty => ({
  name: "Zelená louka a.s.",
  registrationId: "87654321",
  taxId: IDENTIFIERS[country].taxId,
  vatId: IDENTIFIERS[country].vatId,
  addressLine1: "Masarykova 12",
  city: "Brno",
  country: IDENTIFIERS[country].country,
});

type CompleteDocumentOptions = {
  country: InvoiceCountry;
  treatment: VatTreatment;
  documentType: InvoiceDocumentType;
};

const completeDocument = ({
  country,
  treatment,
  documentType,
}: CompleteDocumentOptions): InvoiceIssueDocument => ({
  documentType,
  issuance: "first",
  numbering: "default_series",
  seller: completeSeller(country, treatment !== "not_vat_payer"),
  buyer: completeBuyer(country),
  taxableSupplyDate: "2026-09-30",
  original:
    documentType === "credit_note"
      ? { number: "2026-0001", issueDate: "2026-09-01" }
      : null,
  lines: [
    {
      vatTreatment: treatment,
      exemptionReason: "art. 43 ust. 1",
      vatDecision: "current",
    },
  ],
});

/** The document without one particular, as its record would lack it. */
const withoutParticular = (
  document: InvoiceIssueDocument & { seller: InvoiceIssueSeller },
  code: InvoiceParticularCode,
): InvoiceIssueDocument => {
  const { seller, buyer } = document;
  switch (code) {
    case "invoice_seller_name_missing":
      return { ...document, seller: { ...seller, name: null } };
    case "invoice_seller_address_missing":
      return { ...document, seller: { ...seller, addressLine1: null } };
    case "invoice_seller_registration_id_missing":
      return { ...document, seller: { ...seller, registrationId: null } };
    case "invoice_seller_tax_id_missing":
      return { ...document, seller: { ...seller, taxId: null, vatId: null } };
    case "invoice_seller_vat_id_missing":
      return { ...document, seller: { ...seller, vatId: null } };
    case "invoice_seller_register_entry_missing":
      return {
        ...document,
        seller: { ...seller, registerEntry: null, barRegistration: null },
      };
    case "invoice_buyer_name_missing":
      return { ...document, buyer: { ...buyer, name: null } };
    case "invoice_buyer_address_missing":
      return { ...document, buyer: { ...buyer, city: null } };
    case "invoice_buyer_vat_id_missing":
      return { ...document, buyer: { ...buyer, vatId: null } };
    case "invoice_taxable_supply_date_missing":
      return { ...document, taxableSupplyDate: null };
    case "invoice_original_missing":
      return { ...document, original: null };
    case "invoice_exemption_reason_missing":
      return {
        ...document,
        lines: document.lines.map((line) => ({
          ...line,
          exemptionReason: null,
        })),
      };
    default:
      code satisfies never;
      return panic(`Unknown particular ${String(code)}`);
  }
};

/** The particulars a complete document of this kind is required to carry. */
const requiredParticulars = (
  document: InvoiceIssueDocument & { seller: InvoiceIssueSeller },
  country: InvoiceCountry,
) => {
  // Read through the profile contract, as the evaluator does.
  const profile: InvoiceCountryProfile = INVOICE_COUNTRY_PROFILES[country];
  const holds = {
    always: true,
    vat_invoice: document.seller.vatPayer,
    reverse_charge: document.lines.some(
      (line) => line.vatTreatment === "reverse_charge",
    ),
    credit_note: document.documentType === "credit_note",
  };
  const exemptLine = document.lines.some((line) =>
    profile.exemptionReasonTreatments.includes(line.vatTreatment),
  );
  return new Set(
    profile.issueRequirements
      .filter((requirement) =>
        requirement.when.every((condition) => holds[condition]),
      )
      .map((requirement) => requirement.code)
      .filter(
        (code) => code !== "invoice_exemption_reason_missing" || exemptLine,
      ),
  );
};

const kindArbitrary = fc.record({
  country: fc.constantFrom(...INVOICE_COUNTRIES),
  treatment: fc.constantFrom(...VAT_TREATMENTS),
  documentType: fc.constantFrom(...DOCUMENT_TYPES),
});

test("removing any one required particular reports exactly that blocker", () => {
  assertProperty(
    "removing any one required particular reports exactly that blocker",
    fc.property(kindArbitrary, (kind) => {
      const document = completeDocument(kind);
      const seller =
        document.seller ?? panic("A complete document names its seller");
      expect(invoiceIssueBlockers(document)).toEqual([]);
      for (const code of requiredParticulars(
        { ...document, seller },
        kind.country,
      )) {
        const blockers = invoiceIssueBlockers(
          withoutParticular({ ...document, seller }, code),
        );
        expect(blockers.map((blocker) => blocker.code)).toEqual([code]);
      }
    }),
  );
});

test("a line whose VAT is no longer decided stops the first issue only", () => {
  assertProperty(
    "an outdated line stops the first issue of any document",
    fc.property(
      kindArbitrary,
      fc.constantFrom("first", "reissue"),
      fc.nat({ max: 3 }),
      (kind, issuance, currentLines) => {
        const document = completeDocument(kind);
        const [line] = document.lines;
        const complete = line ?? panic("A complete document has a line");
        const codes = invoiceIssueBlockers({
          ...document,
          issuance,
          lines: [
            ...Array.from({ length: currentLines }, () => complete),
            { ...complete, vatDecision: "outdated" },
          ],
        }).map((blocker) => blocker.code);
        expect(codes).toEqual(
          issuance === "first" ? ["invoice_line_vat_outdated"] : [],
        );
      },
    ),
  );
});

/** Each particular present or absent, so the evaluator decides both ways. */
const maybe = <T>(value: T) => fc.option(fc.constant(value), { nil: null });

const partyArbitrary = (country: InvoiceCountry) =>
  fc.record({
    name: maybe("Zelená louka a.s."),
    registrationId: maybe("87654321"),
    vatId: maybe(IDENTIFIERS[country].vatId),
    addressLine1: maybe("Masarykova 12"),
    city: maybe("Brno"),
  });

type VariedDocumentOptions = {
  country: InvoiceCountry;
  treatments: readonly VatTreatment[];
  documentTypes: readonly InvoiceDocumentType[];
  vatPayer: "always" | "by_treatment";
};

/**
 * A document whose particulars vary freely, within an export's domain: the
 * country, treatments and document types the export accepts.
 */
const variedDocument = ({
  country,
  treatments,
  documentTypes,
  vatPayer,
}: VariedDocumentOptions) =>
  fc
    .record({
      treatment: fc.constantFrom(...treatments),
      documentType: fc.constantFrom(...documentTypes),
      seller: partyArbitrary(country),
      registerEntry: maybe("C 12345"),
      // Only the Polish tax ID (the NIP) is a particular; the Slovak DIČ is
      // a Peppol SK field, held fixed.
      sellerTaxId:
        country === "PL"
          ? maybe(IDENTIFIERS[country].taxId)
          : fc.constant(IDENTIFIERS[country].taxId),
      buyer: partyArbitrary(country),
      taxableSupplyDate: maybe("2026-09-30"),
      original: maybe({ number: "2026-0001", issueDate: "2026-09-01" }),
    })
    .map((drawn): InvoiceIssueDocument => ({
      documentType: drawn.documentType,
      issuance: "first",
      numbering: "default_series",
      seller: {
        ...drawn.seller,
        taxId: drawn.sellerTaxId,
        country: IDENTIFIERS[country].country,
        vatPayer: vatPayer === "always" || drawn.treatment !== "not_vat_payer",
        registerEntry: drawn.registerEntry,
        barRegistration: null,
      },
      buyer: {
        ...drawn.buyer,
        taxId: IDENTIFIERS[country].taxId,
        country: IDENTIFIERS[country].country,
      },
      taxableSupplyDate: drawn.taxableSupplyDate,
      original: drawn.original,
      lines: [
        {
          vatTreatment: drawn.treatment,
          exemptionReason: "§ 37 ods. 1",
          vatDecision: "current",
        },
      ],
    }));

const exportParty = (party: InvoiceIssueParty): InvoiceParty => ({
  name: party.name ?? "",
  ...(party.registrationId === null
    ? {}
    : { registrationNumber: party.registrationId }),
  ...(party.taxId === null ? {} : { taxId: party.taxId }),
  ...(party.vatId === null ? {} : { vatId: party.vatId }),
  ...(party.addressLine1 === null ? {} : { addressLine1: party.addressLine1 }),
  ...(party.city === null ? {} : { city: party.city }),
  ...(party.country === null ? {} : { country: party.country }),
});

type ExportRecordOptions = {
  currency: string;
  vatRateBps: number;
  iban?: string;
};

/** The issued record an export reads, for a document the evaluator passed. */
const recordOf = (
  document: InvoiceIssueDocument,
  { currency, vatRateBps, iban }: ExportRecordOptions,
): InvoiceExportRecord => {
  if (document.seller === null) {
    return panic("An issued document names its seller");
  }
  return exportRecord({
    number: "2026-0042",
    documentType: document.documentType,
    originalNumber: document.original?.number ?? null,
    originalIssueDate: document.original?.issueDate ?? null,
    taxableSupplyDate: document.taxableSupplyDate,
    currency,
    seller: {
      ...exportParty(document.seller),
      ...(iban === undefined ? {} : { iban }),
      homeCurrency: currency,
    },
    buyer: exportParty(document.buyer),
    lines: document.lines.map((line) => ({
      description: "Legal advice",
      netAmountMinor: cents(100_000),
      unitPriceMinor: cents(100_000),
      vatRateBps,
      vatTreatment: line.vatTreatment,
      exemptionReason: line.exemptionReason,
    })),
  });
};

const issuable = (document: InvoiceIssueDocument) =>
  invoiceIssueBlockers(document).length === 0;

test("a document the evaluator issues passes UBL and ISDOC", () => {
  assertProperty(
    "a document the evaluator issues passes UBL and ISDOC",
    fc.property(
      fc.constantFrom(...INVOICE_COUNTRIES).chain((country) =>
        variedDocument({
          country,
          treatments: VAT_TREATMENTS,
          documentTypes: DOCUMENT_TYPES,
          vatPayer: "by_treatment",
        }),
      ),
      (document) => {
        fc.pre(issuable(document));
        const record = recordOf(document, {
          currency: "EUR",
          vatRateBps: 2100,
        });
        expect(buildUblFiles([record]).isOk()).toBe(true);
        expect(buildIsdocFiles([record]).isOk()).toBe(true);
      },
    ),
  );
});

test("a Slovak VAT payer's document the evaluator issues passes Peppol", () => {
  assertProperty(
    "a Slovak VAT payer's document the evaluator issues passes Peppol",
    fc.property(
      variedDocument({
        country: "SK",
        // Peppol SK refuses non-payer sellers and advance invoices, and
        // carries one VAT category per invoice for outside-scope lines.
        treatments: [
          "domestic_vat",
          "reverse_charge",
          "outside_scope",
          "exempt",
        ],
        documentTypes: ["invoice", "credit_note"],
        vatPayer: "always",
      }),
      (document) => {
        fc.pre(issuable(document));
        const record = recordOf(document, {
          currency: "EUR",
          vatRateBps: 2300,
          iban: "SK3112000000198742637541",
        });
        const built = buildPeppolSkFiles([record]);
        expect(built.isOk() ? null : built.error.message).toBeNull();
      },
    ),
  );
});

test("a Polish document the evaluator issues passes KSeF FA(3)", () => {
  assertProperty(
    "a Polish document the evaluator issues passes KSeF FA(3)",
    fc.property(
      variedDocument({
        country: "PL",
        // FA(3) export covers invoices only and needs the exemption basis
        // in a field stella does not fill.
        treatments: ["domestic_vat", "reverse_charge", "outside_scope"],
        documentTypes: ["invoice"],
        vatPayer: "by_treatment",
      }),
      (document) => {
        fc.pre(issuable(document));
        const built = buildKsefFa3Files(
          [recordOf(document, { currency: "PLN", vatRateBps: 2300 })],
          new Date("2026-10-01T08:00:00Z"),
        );
        expect(built.isOk() ? null : built.error.message).toBeNull();
      },
    ),
  );
});
