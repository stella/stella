import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type {
  InvoiceIssueBlocker,
  InvoiceIssueBlockerCode,
} from "@stll/api-contract/billing";
import {
  INVOICE_ISSUE_RULE_CITATIONS,
  type InvoiceDocumentType,
  invoiceIssueBlockers,
  type InvoiceIssueDocument,
  type InvoiceIssueNumbering,
  type InvoiceIssueParty,
  type InvoiceIssueSeller,
} from "@stll/invoicing";

import { invoiceLines, invoices, sellerProfiles } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  decideDraftVat,
  lineVatDecisionState,
} from "@/api/lib/billing/invoice-line-vat";
import type { InvoiceBuyerSnapshot } from "@/api/lib/billing/invoice-prefill.logic";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { findDefaultNumberSeries } from "@/api/lib/billing/number-series";
import type { SafeId } from "@/api/lib/branded-types";
import { lockSellerProfileForIssue } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** The seller profile columns the issue evaluator reads. */
export const ISSUE_SELLER_COLUMNS = {
  legalName: sellerProfiles.legalName,
  registrationId: sellerProfiles.registrationId,
  taxId: sellerProfiles.taxId,
  vatId: sellerProfiles.vatId,
  vatPayer: sellerProfiles.vatPayer,
  registerEntry: sellerProfiles.registerEntry,
  barRegistration: sellerProfiles.barRegistration,
  addressLine1: sellerProfiles.addressLine1,
  city: sellerProfiles.city,
  country: sellerProfiles.country,
} as const;

type IssueSellerRow = Pick<
  typeof sellerProfiles.$inferSelect,
  keyof typeof ISSUE_SELLER_COLUMNS
>;

export const issueSellerOf = (seller: IssueSellerRow): InvoiceIssueSeller => ({
  name: seller.legalName,
  registrationId: seller.registrationId,
  taxId: seller.taxId,
  vatId: seller.vatId,
  vatPayer: seller.vatPayer,
  registerEntry: seller.registerEntry,
  barRegistration: seller.barRegistration,
  addressLine1: seller.addressLine1,
  city: seller.city,
  country: seller.country,
});

export const issueBuyerOf = (
  buyer: Pick<
    InvoiceBuyerSnapshot,
    | "buyerName"
    | "buyerRegistrationId"
    | "buyerTaxId"
    | "buyerVatId"
    | "buyerAddressLine1"
    | "buyerCity"
    | "buyerCountry"
  >,
): InvoiceIssueParty => ({
  name: buyer.buyerName,
  registrationId: buyer.buyerRegistrationId,
  taxId: buyer.buyerTaxId,
  vatId: buyer.buyerVatId,
  addressLine1: buyer.buyerAddressLine1,
  city: buyer.buyerCity,
  country: buyer.buyerCountry,
});

type IssueNumberingOptions = {
  documentType: InvoiceDocumentType;
  sellerProfileId: SafeId<"sellerProfile"> | null;
  /** A number set by hand, or kept after reverting, needs no series. */
  invoiceNumber: string | null;
};

export const readIssueNumbering = async (
  tx: Transaction,
  { documentType, sellerProfileId, invoiceNumber }: IssueNumberingOptions,
): Promise<InvoiceIssueNumbering> => {
  if (invoiceNumber !== null) {
    return "assigned";
  }
  return (await findDefaultNumberSeries(tx, documentType, sellerProfileId)) ===
    undefined
    ? "none"
    : "default_series";
};

/** The parts of a stored invoice that decide whether it can be issued. */
type InvoiceIssueCandidate = IssueNumberingOptions & {
  id: SafeId<"invoice">;
  originalInvoiceId: SafeId<"invoice"> | null;
  taxableSupplyDate: string | null;
  /** An invoice issued before keeps its content when it is issued again. */
  finalizedAt: Date | null;
};

type ReadInvoiceIssueBlockersOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/** What an issue reads: its blockers, and the seller VAT status they were decided under. */
type InvoiceIssueReading = {
  blockers: InvoiceIssueBlocker[];
  /** The seller profile's VAT-payer status; null when the invoice names no seller. */
  sellerVatPayer: boolean | null;
};

/**
 * Everything that stops a stored invoice from being issued, read for the
 * `@stll/invoicing` evaluator: its seller profile, the buyer it carries, its
 * lines' VAT treatments and the original a credit note corrects. The seller
 * profile is share-locked, so the VAT status returned with the blockers holds
 * until the issuing transaction commits.
 */
const readInvoiceIssueBlockers = async (
  tx: Transaction,
  candidate: InvoiceIssueCandidate,
  { organizationId, workspaceId }: ReadInvoiceIssueBlockersOptions,
): Promise<InvoiceIssueReading> => {
  if (candidate.sellerProfileId !== null) {
    await lockSellerProfileForIssue({
      tx,
      sellerProfileId: candidate.sellerProfileId,
      organizationId,
    });
  }
  const [seller, buyerRows, lines, originals, numbering] = await Promise.all([
    candidate.sellerProfileId === null
      ? undefined
      : tx
          .select(ISSUE_SELLER_COLUMNS)
          .from(sellerProfiles)
          .where(
            and(
              eq(sellerProfiles.id, candidate.sellerProfileId),
              eq(sellerProfiles.organizationId, organizationId),
            ),
          )
          .limit(1)
          .then((rows) => rows.at(0)),
    tx
      .select({
        buyerName: invoices.buyerName,
        buyerRegistrationId: invoices.buyerRegistrationId,
        buyerTaxId: invoices.buyerTaxId,
        buyerVatId: invoices.buyerVatId,
        buyerAddressLine1: invoices.buyerAddressLine1,
        buyerCity: invoices.buyerCity,
        buyerCountry: invoices.buyerCountry,
        invoiceDate: invoices.invoiceDate,
        taxableSupplyDate: invoices.taxableSupplyDate,
      })
      .from(invoices)
      .where(eq(invoices.id, candidate.id))
      .limit(1),
    tx
      .select({
        vatTreatment: invoiceLines.vatTreatment,
        vatRateBps: invoiceLines.vatRateBps,
        vatBasis: invoiceLines.vatBasis,
        exemptionReason: invoiceLines.exemptionReason,
      })
      .from(invoiceLines)
      .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
      .where(
        and(
          eq(invoiceLines.invoiceId, candidate.id),
          // Scoped through the joined invoice: a client invoice spans
          // matters, so its lines belong to the invoice's matters.
          invoiceInMatter(invoices, workspaceId),
        ),
      ),
    candidate.originalInvoiceId === null
      ? []
      : tx
          .select({
            number: invoices.invoiceNumber,
            issueDate: invoices.invoiceDate,
          })
          .from(invoices)
          .where(
            and(
              eq(invoices.id, candidate.originalInvoiceId),
              eq(invoices.organizationId, organizationId),
            ),
          )
          .limit(1),
    readIssueNumbering(tx, candidate),
  ]);
  const buyer =
    buyerRows.at(0) ?? panic("The invoice being issued is locked and exists");
  // Without a seller nothing is decided, and that is its own blocker. A credit
  // note repeats its original's VAT.
  const decision =
    candidate.sellerProfileId === null ||
    candidate.documentType === "credit_note"
      ? null
      : await decideDraftVat(tx, {
          organizationId,
          draft: { ...buyer, sellerProfileId: candidate.sellerProfileId },
        });
  const document: InvoiceIssueDocument = {
    documentType: candidate.documentType,
    issuance: candidate.finalizedAt === null ? "first" : "reissue",
    numbering,
    seller: seller === undefined ? null : issueSellerOf(seller),
    buyer: issueBuyerOf(buyer),
    taxableSupplyDate: candidate.taxableSupplyDate,
    original: originals.at(0) ?? null,
    lines: lines.map((line) => ({
      vatTreatment: line.vatTreatment,
      exemptionReason: line.exemptionReason,
      vatDecision:
        decision === null ? "current" : lineVatDecisionState(line, decision),
    })),
  };
  return {
    blockers: invoiceIssueBlockers(document),
    sellerVatPayer: seller?.vatPayer ?? null,
  };
};

type BlockerText = { message: string; hint: string };

/** What each blocker tells an agent, naming the call that fixes it. */
const BLOCKER_TEXT = {
  invoice_seller_profile_missing: {
    message: "The invoice has no seller profile",
    hint: "Create a seller profile (seller-profiles.create), set its id as sellerProfileId with invoices.update, then finalize again.",
  },
  invoice_number_series_missing: {
    message: "No default number series configured for this document type",
    hint: "Create a number series (number-series.create) for this documentType and this seller or all sellers, set it as default, then finalize again.",
  },
  invoice_seller_name_missing: {
    message: "The seller profile has no legal name",
    hint: "Set legalName with seller-profiles.update, then finalize again.",
  },
  invoice_seller_address_missing: {
    message: "The seller profile has no complete address",
    hint: "Set addressLine1, city and country with seller-profiles.update, then finalize again.",
  },
  invoice_seller_registration_id_missing: {
    message: "The seller profile has no registration ID (IČO)",
    hint: "Set registrationId with seller-profiles.update, then finalize again.",
  },
  invoice_seller_tax_id_missing: {
    message: "The seller profile has no valid tax ID (NIP)",
    hint: "Set taxId to the seller's NIP with seller-profiles.update, then finalize again.",
  },
  invoice_seller_vat_id_missing: {
    message: "The seller profile has no VAT ID",
    hint: "Set vatId with seller-profiles.update, then finalize again.",
  },
  invoice_seller_register_entry_missing: {
    message: "The seller profile has no register entry",
    hint: "Set registerEntry (or barRegistration for an advocate) with seller-profiles.update, then finalize again.",
  },
  invoice_buyer_name_missing: {
    message: "The invoice has no buyer name",
    hint: "Set buyerName with invoices.update, or name the matter's client, then finalize again.",
  },
  invoice_buyer_address_missing: {
    message: "The invoice has no complete buyer address",
    hint: "Set the client's billing_address with contacts.update, which a draft without any address takes when it is finalized, or buyerAddressLine1, buyerCity and buyerCountry with invoices.update; then finalize again.",
  },
  invoice_buyer_vat_id_missing: {
    message: "The invoice has a reverse-charge line but no buyer VAT ID",
    hint: "Set buyerVatId with invoices.update, then finalize again.",
  },
  invoice_taxable_supply_date_missing: {
    message: "The invoice has no taxable supply date",
    hint: "Set taxableSupplyDate with invoices.update, then finalize again.",
  },
  invoice_original_missing: {
    message: "The credit note does not reference an issued original invoice",
    hint: "Create the credit note with the originalInvoiceId of the issued invoice it corrects (invoices.create).",
  },
  invoice_line_vat_outdated: {
    message:
      "The VAT of a line is not what the invoice's seller, buyer and date decide",
    hint: "Send recalculateVat: true with invoices.update to decide the VAT again, check the new total, then finalize again.",
  },
  invoice_exemption_reason_missing: {
    message: "An exempt line has no statutory exemption basis",
    hint: "Set exemptionReason on every exempt or non-VAT-payer line with invoices.lines.update, then finalize again.",
  },
} as const satisfies Record<InvoiceIssueBlockerCode, BlockerText>;

const requiredBy = (blocker: InvoiceIssueBlocker) =>
  blocker.party === "settings" || blocker.party === "lines"
    ? ""
    : ` (required by ${INVOICE_ISSUE_RULE_CITATIONS[blocker.rule]})`;

/**
 * The 409 issuing answers with: the first blocker's code, message and hint,
 * and every blocker as an issue (`party.field`, code, message), so a caller
 * can fix all of them before finalizing again.
 */
export const invoiceIssueRefusal = ([first, ...rest]: readonly [
  InvoiceIssueBlocker,
  ...InvoiceIssueBlocker[],
]): HandlerError =>
  new HandlerError({
    status: 409,
    code: first.code,
    message: `${BLOCKER_TEXT[first.code].message}${requiredBy(first)}`,
    hint:
      rest.length === 0
        ? BLOCKER_TEXT[first.code].hint
        : `${BLOCKER_TEXT[first.code].hint} Fix every entry of issues before finalizing again.`,
    issues: [first, ...rest].map((blocker) => ({
      path: `${blocker.party}.${blocker.field}`,
      code: blocker.code,
      message: `${BLOCKER_TEXT[blocker.code].message}${requiredBy(blocker)}`,
    })),
  });

const issueCleared: unique symbol = Symbol("issueCleared");

/**
 * Proof that nothing stops the invoice from being issued as it is stored now.
 * Only `clearInvoiceForIssue` makes one, and issuing asks for it.
 */
export type InvoiceIssueClearance = Pick<
  InvoiceIssueReading,
  "sellerVatPayer"
> & { readonly [issueCleared]: true };

/**
 * Checks a stored invoice for issuing. Call it after the last write to the
 * invoice's lines: a line written later would be issued unchecked.
 */
export const clearInvoiceForIssue = async (
  tx: Transaction,
  candidate: InvoiceIssueCandidate,
  scope: ReadInvoiceIssueBlockersOptions,
): Promise<Result<InvoiceIssueClearance, HandlerError>> => {
  const { blockers, sellerVatPayer } = await readInvoiceIssueBlockers(
    tx,
    candidate,
    scope,
  );
  const [blocker, ...others] = blockers;
  return blocker === undefined
    ? Result.ok({ sellerVatPayer, [issueCleared]: true })
    : Result.err(invoiceIssueRefusal([blocker, ...others]));
};
