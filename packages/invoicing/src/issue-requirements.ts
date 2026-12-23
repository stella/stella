import {
  INVOICE_ISSUE_BLOCKERS,
  type InvoiceIssueBlocker,
  type InvoiceIssueRule,
  type InvoiceParticularBlocker,
  type InvoiceParticularCode,
} from "@stll/api-contract/billing";
import { missingInvoiceAddressFields } from "@stll/api-contract/invoice-address";

import { parseNip } from "./nip";
import {
  INVOICE_COUNTRY_PROFILES,
  invoiceCountryOf,
  type InvoiceCountryProfile,
  type InvoiceIssueCondition,
} from "./profiles/country-profiles";
import type { InvoiceDocumentType, VatTreatment } from "./types";

/** A party as the issued document names it. */
export type InvoiceIssueParty = {
  name: string | null;
  registrationId: string | null;
  taxId: string | null;
  vatId: string | null;
  addressLine1: string | null;
  city: string | null;
  country: string | null;
};

export type InvoiceIssueSeller = InvoiceIssueParty & {
  vatPayer: boolean;
  registerEntry: string | null;
  barRegistration: string | null;
};

/**
 * How the document gets its number: one already on it (set by hand, or kept
 * after reverting), the default series for its type, or neither.
 */
export type InvoiceIssueNumbering = "assigned" | "default_series" | "none";

/**
 * What a document is issued from. `seller` is null when the invoice names no
 * seller profile; `lines` are its VAT treatments and stored exemption bases.
 */
export type InvoiceIssueDocument = {
  documentType: InvoiceDocumentType;
  /** An invoice issued before keeps its content when it is issued again. */
  issuance: "first" | "reissue";
  numbering: InvoiceIssueNumbering;
  seller: InvoiceIssueSeller | null;
  buyer: InvoiceIssueParty;
  taxableSupplyDate: string | null;
  /** The corrected invoice of a credit note; null when none is referenced. */
  original: { number: string | null; issueDate: string | null } | null;
  lines: readonly {
    vatTreatment: VatTreatment;
    exemptionReason: string | null;
    /** `outdated` when the invoice's seller, buyer or date now decide another VAT. */
    vatDecision: "current" | "outdated";
  }[];
};

const present = (value: string | null) => (value?.trim() ?? "") !== "";

const hasAddress = ({ addressLine1, city, country }: InvoiceIssueParty) =>
  missingInvoiceAddressFields({ line1: addressLine1, city, country }).length ===
  0;

type IssuedDocument = InvoiceIssueDocument & { seller: InvoiceIssueSeller };

const CONDITION_HOLDS = {
  always: () => true,
  vat_invoice: ({ seller }) => seller.vatPayer,
  reverse_charge: ({ lines }) =>
    lines.some((line) => line.vatTreatment === "reverse_charge"),
  credit_note: ({ documentType }) => documentType === "credit_note",
} as const satisfies Record<
  InvoiceIssueCondition,
  (document: IssuedDocument) => boolean
>;

/** Whether the document carries the particular a blocker code names. */
const CARRIES_PARTICULAR = {
  invoice_seller_name_missing: ({ seller }) => present(seller.name),
  invoice_seller_address_missing: ({ seller }) => hasAddress(seller),
  invoice_seller_registration_id_missing: ({ seller }) =>
    present(seller.registrationId),
  // The only profile requiring it is Poland's, where the tax ID is the NIP;
  // people store it with or without the PL prefix in either field.
  invoice_seller_tax_id_missing: ({ seller }) =>
    [seller.taxId, seller.vatId].some(
      (value) => value !== null && parseNip(value) !== null,
    ),
  invoice_seller_vat_id_missing: ({ seller }) => present(seller.vatId),
  invoice_seller_register_entry_missing: ({ seller }) =>
    present(seller.registerEntry) || present(seller.barRegistration),
  invoice_buyer_name_missing: ({ buyer }) => present(buyer.name),
  invoice_buyer_address_missing: ({ buyer }) => hasAddress(buyer),
  invoice_buyer_vat_id_missing: ({ buyer }) => present(buyer.vatId),
  invoice_taxable_supply_date_missing: ({ taxableSupplyDate }) =>
    present(taxableSupplyDate),
  invoice_original_missing: ({ original }) =>
    original !== null &&
    present(original.number) &&
    present(original.issueDate),
  invoice_exemption_reason_missing: ({ lines }, profile) =>
    lines.every(
      (line) =>
        !profile.exemptionReasonTreatments.includes(line.vatTreatment) ||
        present(line.exemptionReason),
    ),
} as const satisfies Record<
  InvoiceParticularCode,
  (document: IssuedDocument, profile: InvoiceCountryProfile) => boolean
>;

/**
 * The blocker for each particular. Its party and field are checked against
 * `INVOICE_ISSUE_BLOCKERS` by the blocker type, so they cannot drift.
 */
const PARTICULAR_BLOCKER = {
  invoice_seller_name_missing: (rule) => ({
    code: "invoice_seller_name_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_seller_name_missing,
    rule,
  }),
  invoice_seller_address_missing: (rule) => ({
    code: "invoice_seller_address_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_seller_address_missing,
    rule,
  }),
  invoice_seller_registration_id_missing: (rule) => ({
    code: "invoice_seller_registration_id_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_seller_registration_id_missing,
    rule,
  }),
  invoice_seller_tax_id_missing: (rule) => ({
    code: "invoice_seller_tax_id_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_seller_tax_id_missing,
    rule,
  }),
  invoice_seller_vat_id_missing: (rule) => ({
    code: "invoice_seller_vat_id_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_seller_vat_id_missing,
    rule,
  }),
  invoice_seller_register_entry_missing: (rule) => ({
    code: "invoice_seller_register_entry_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_seller_register_entry_missing,
    rule,
  }),
  invoice_buyer_name_missing: (rule) => ({
    code: "invoice_buyer_name_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_buyer_name_missing,
    rule,
  }),
  invoice_buyer_address_missing: (rule) => ({
    code: "invoice_buyer_address_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_buyer_address_missing,
    rule,
  }),
  invoice_buyer_vat_id_missing: (rule) => ({
    code: "invoice_buyer_vat_id_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_buyer_vat_id_missing,
    rule,
  }),
  invoice_taxable_supply_date_missing: (rule) => ({
    code: "invoice_taxable_supply_date_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_taxable_supply_date_missing,
    rule,
  }),
  invoice_original_missing: (rule) => ({
    code: "invoice_original_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_original_missing,
    rule,
  }),
  invoice_exemption_reason_missing: (rule) => ({
    code: "invoice_exemption_reason_missing",
    ...INVOICE_ISSUE_BLOCKERS.invoice_exemption_reason_missing,
    rule,
  }),
} as const satisfies {
  [TCode in InvoiceParticularCode]: (
    rule: InvoiceIssueRule,
  ) => Extract<InvoiceParticularBlocker, { code: TCode }>;
};

/**
 * The particulars the seller's country profile requires that the document
 * does not carry, in the profile's order, one blocker per particular.
 */
const missingInvoiceParticulars = (
  document: IssuedDocument,
): InvoiceParticularBlocker[] => {
  const profile = INVOICE_COUNTRY_PROFILES[invoiceCountryOf(document.seller)];
  const decided = new Set<InvoiceParticularCode>();
  const blockers: InvoiceParticularBlocker[] = [];
  for (const requirement of profile.issueRequirements) {
    if (
      decided.has(requirement.code) ||
      !requirement.when.every((condition) =>
        CONDITION_HOLDS[condition](document),
      )
    ) {
      continue;
    }
    decided.add(requirement.code);
    if (!CARRIES_PARTICULAR[requirement.code](document, profile)) {
      blockers.push(PARTICULAR_BLOCKER[requirement.code](requirement.rule));
    }
  }
  return blockers;
};

/**
 * Everything that stops this document from being issued: the billing setup
 * first, then each particular its seller's country requires. Empty when it
 * can be issued. The one owner of these preconditions: issuing refuses with
 * them and the prefill reports them.
 */
export const invoiceIssueBlockers = (
  document: InvoiceIssueDocument,
): InvoiceIssueBlocker[] => {
  const blockers: InvoiceIssueBlocker[] = [];
  if (document.seller === null && document.issuance === "first") {
    blockers.push({
      code: "invoice_seller_profile_missing",
      ...INVOICE_ISSUE_BLOCKERS.invoice_seller_profile_missing,
    });
  }
  if (document.numbering === "none") {
    blockers.push({
      code: "invoice_number_series_missing",
      ...INVOICE_ISSUE_BLOCKERS.invoice_number_series_missing,
    });
  }
  if (
    document.issuance === "first" &&
    document.lines.some((line) => line.vatDecision === "outdated")
  ) {
    blockers.push({
      code: "invoice_line_vat_outdated",
      ...INVOICE_ISSUE_BLOCKERS.invoice_line_vat_outdated,
    });
  }
  const { seller } = document;
  return seller === null
    ? blockers
    : [...blockers, ...missingInvoiceParticulars({ ...document, seller })];
};
