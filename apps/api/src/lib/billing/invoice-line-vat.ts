import { panic, Result } from "better-result";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { INVOICE_EXEMPTION_REASON_NOT_APPLICABLE_CODE } from "@stll/api-contract/billing";
import type { InvoiceLineVatBasis } from "@stll/api-contract/billing";
import {
  invoiceCountryOf,
  standardVatRateOn,
  statesExemptionReason,
  vatRatePeriodsForCountry,
} from "@stll/invoicing";
import type { VatRatePeriod, VatTreatment } from "@stll/invoicing";

import {
  invoiceLines,
  type invoices,
  sellerProfiles,
  vatRates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { type LineVat, priceLines } from "@/api/lib/billing/invoice-lines";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { typedPgArray } from "@/api/lib/search/sql";

import { decideInvoiceVat } from "./invoice-prefill.logic";
import type { InvoiceVatDecision } from "./invoice-prefill.logic";

// An organization keeps a handful of rate periods; a partial list would pick
// the wrong rate, so exceeding this is a defect, not a page boundary.
const VAT_RATE_PERIOD_LIMIT = 200;

/** The organization's rates that apply to the seller's country, as periods. */
export const readSellerVatRatePeriods = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  seller: { country: string | null; vatId: string | null } | null,
): Promise<VatRatePeriod[]> => {
  const periodRead = await readBounded(
    tx
      .select({
        code: vatRates.code,
        validFrom: vatRates.validFrom,
        validTo: vatRates.validTo,
        rateBps: vatRates.rateBps,
      })
      .from(vatRates)
      .where(
        and(
          eq(vatRates.organizationId, organizationId),
          isNull(vatRates.archivedAt),
        ),
      )
      .orderBy(desc(vatRates.validFrom)),
    VAT_RATE_PERIOD_LIMIT,
  );
  return vatRatePeriodsForCountry(
    periodRead.type === "complete"
      ? periodRead.rows
      : panic(
          `An organization keeps more than ${VAT_RATE_PERIOD_LIMIT} VAT rate periods`,
        ),
    invoiceCountryOf(seller ?? { country: null, vatId: null }),
  ).map(({ validFrom, validTo, rateBps }) => ({ validFrom, validTo, rateBps }));
};

/** The lines this creates carry VAT, or keep the basis of those they credit. */
export const exemptionReasonNotApplicable = () =>
  new HandlerError({
    status: 409,
    code: INVOICE_EXEMPTION_REASON_NOT_APPLICABLE_CODE,
    message:
      "An exemption reason applies only to new work billed without charging VAT",
    hint: "Read the VAT treatment again with invoices.prefill, then create the invoice without exemptionReason.",
  });

/**
 * The VAT a line billing new work carries, from the decision for its invoice.
 * Refuses when a VAT payer's organization has no rate for the supply date, or
 * when an exemption is stated for work that carries VAT after all.
 */
export const invoiceLineVat = (
  { reason, vatRateBps, vatTreatment }: InvoiceVatDecision,
  exemptionReason: string | null,
): Result<LineVat, HandlerError> => {
  if (reason === "no_vat_rate") {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "vat_rate_missing",
        message: "No VAT rate is in force on the invoice's supply date",
        hint: "Add a VAT rate covering the supply date (vat-rates.create), then try again.",
      }),
    );
  }
  if (exemptionReason !== null && !statesExemptionReason(vatTreatment)) {
    return Result.err(exemptionReasonNotApplicable());
  }
  return Result.ok({
    vatTreatment,
    vatRateBps,
    vatBasis: "decided",
    exemptionReason,
  });
};

/**
 * The date that decides a draft's VAT, read from what the draft stores: its
 * supply date, or its invoice date when it states none.
 */
export const draftVatDate = ({
  taxableSupplyDate,
  invoiceDate,
}: Pick<
  typeof invoices.$inferSelect,
  "taxableSupplyDate" | "invoiceDate"
>): string => taxableSupplyDate ?? invoiceDate;

type ReadDraftVatDecisionOptions = {
  organizationId: SafeId<"organization">;
  sellerProfileId: SafeId<"sellerProfile"> | null;
  buyerVatId: string | null;
  /** `draftVatDate` of the draft. */
  vatDate: string;
};

/**
 * The VAT decision for a draft's present seller and date, as a function of
 * the buyer's country. An archived seller still counts, because the draft can
 * still be issued under it.
 */
export const readDraftVatDecision = async (
  tx: Transaction,
  {
    organizationId,
    sellerProfileId,
    buyerVatId,
    vatDate,
  }: ReadDraftVatDecisionOptions,
): Promise<(buyerCountry: string | null) => InvoiceVatDecision> => {
  const seller =
    sellerProfileId === null
      ? null
      : ((
          await tx
            .select({
              country: sellerProfiles.country,
              vatId: sellerProfiles.vatId,
              vatPayer: sellerProfiles.vatPayer,
            })
            .from(sellerProfiles)
            .where(
              and(
                eq(sellerProfiles.id, sellerProfileId),
                eq(sellerProfiles.organizationId, organizationId),
              ),
            )
            .limit(1)
        ).at(0) ??
        panic("The seller profile a draft references does not exist"));
  const standardRateBps =
    seller === null
      ? null
      : standardVatRateOn(
          await readSellerVatRatePeriods(tx, organizationId, seller),
          vatDate,
        );
  return (buyerCountry) =>
    decideInvoiceVat({
      seller,
      buyerVatId,
      // The buyer copied onto an invoice does not say whether it pays VAT.
      buyerVatPayer: null,
      buyerCountry,
      standardRateBps,
    });
};

/** What a draft states that decides the VAT of its lines. */
type VatDraft = Pick<
  typeof invoices.$inferSelect,
  | "sellerProfileId"
  | "buyerCountry"
  | "buyerVatId"
  | "invoiceDate"
  | "taxableSupplyDate"
>;

type DraftVatOptions = {
  organizationId: SafeId<"organization">;
  draft: VatDraft;
};

export const decideDraftVat = async (
  tx: Transaction,
  { organizationId, draft }: DraftVatOptions,
): Promise<InvoiceVatDecision> => {
  const decide = await readDraftVatDecision(tx, {
    organizationId,
    sellerProfileId: draft.sellerProfileId,
    buyerVatId: draft.buyerVatId,
    vatDate: draftVatDate(draft),
  });
  return decide(draft.buyerCountry);
};

/**
 * The VAT for work added to an existing draft, decided as creation decides it
 * but from what the draft states: its seller, its buyer and its date
 * (`draftVatDate`). The rates of its other lines do not matter, as each may
 * have been set by hand.
 */
export const resolveDraftLineVat = async (
  tx: Transaction,
  options: DraftVatOptions,
): Promise<Result<LineVat, HandlerError>> =>
  options.draft.sellerProfileId === null
    ? Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_seller_profile_missing",
          message: "The invoice has no seller profile to decide the VAT from",
          hint: "Set sellerProfileId with invoices.update, then add the entries again; or add each one with invoices.lines.create and state its VAT.",
        }),
      )
    : invoiceLineVat(await decideDraftVat(tx, options), null);

type LineRate = { vatTreatment: VatTreatment; vatRateBps: number };

const isSameRate = (left: LineRate, right: LineRate) =>
  left.vatTreatment === right.vatTreatment &&
  left.vatRateBps === right.vatRateBps;

/**
 * Where a stored line's VAT comes from: `decided` follows the invoice's
 * seller, buyer and date, `stated` was given for the line and stays. A line written before this was
 * recorded counts as decided at the 0 % an invoice without a seller gives,
 * and as stated otherwise.
 */
export const lineVatBasis = (
  line: LineRate & { vatBasis: InvoiceLineVatBasis | null },
): InvoiceLineVatBasis => {
  if (line.vatBasis !== null) {
    return line.vatBasis;
  }
  return line.vatTreatment === "domestic_vat" && line.vatRateBps === 0
    ? "decided"
    : "stated";
};

/**
 * Whether a line's VAT still is what the invoice's seller, buyer and date
 * decide. A decision without a rate in force never confirms a line.
 */
export const lineVatDecisionState = (
  line: LineRate & { vatBasis: InvoiceLineVatBasis | null },
  decision: InvoiceVatDecision,
): "current" | "outdated" =>
  lineVatBasis(line) === "stated" ||
  (decision.reason !== "no_vat_rate" && isSameRate(line, decision))
    ? "current"
    : "outdated";

type RedecideDraftLineVatOptions = {
  invoiceId: SafeId<"invoice">;
  organizationId: SafeId<"organization">;
  /** The draft as the calling update leaves it. */
  draft: VatDraft & Pick<typeof invoices.$inferSelect, "documentType">;
  now: Date;
};

/**
 * Gives every line that follows the invoice the VAT its present seller, buyer
 * and date decide. The caller holds the draft's row lock, has written the
 * draft, and recalculates the totals when lines changed. Refuses when a VAT
 * payer has no rate in force on the draft's date.
 */
export const redecideDraftLineVat = async (
  tx: Transaction,
  { invoiceId, organizationId, draft, now }: RedecideDraftLineVatOptions,
): Promise<Result<"changed" | "unchanged", HandlerError>> => {
  if (draft.documentType === "credit_note") {
    return Result.ok("unchanged");
  }
  const read = await readBounded(
    tx
      .select({
        id: invoiceLines.id,
        description: invoiceLines.description,
        netAmount: invoiceLines.netAmount,
        vatRateBps: invoiceLines.vatRateBps,
        vatTreatment: invoiceLines.vatTreatment,
        vatBasis: invoiceLines.vatBasis,
      })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (read.type === "overflow") {
    return panic("An invoice holds more lines than the line limit");
  }
  const decision = await decideDraftVat(tx, { organizationId, draft });
  const outdated = read.rows.filter(
    (line) => lineVatDecisionState(line, decision) === "outdated",
  );
  if (outdated.length === 0) {
    return Result.ok("unchanged");
  }
  const vat = invoiceLineVat(decision, null);
  if (vat.isErr()) {
    return Result.err(vat.error);
  }
  const priced = priceLines(
    outdated.map((line) => ({ ...line, ...vat.value })),
    draft.documentType,
  );
  if (priced.isErr()) {
    return Result.err(priced.error);
  }
  const ids = priced.value.map((line) => line.id);
  const amounts = (values: readonly number[]) =>
    sql`${typedPgArray(values.map(String), "text")}::bigint[]`;
  // audit: skip - the calling update records the change that decided the VAT
  await tx
    .update(invoiceLines)
    .set({
      ...vat.value,
      vatAmount: sql`priced.vat_amount`,
      grossAmount: sql`priced.gross_amount`,
      updatedAt: now,
    })
    .from(
      sql`unnest(${typedPgArray(ids, "uuid")}, ${amounts(
        priced.value.map((line) => line.vatAmount),
      )}, ${amounts(
        priced.value.map((line) => line.grossAmount),
      )}) AS priced(id, vat_amount, gross_amount)`,
    )
    .where(
      and(
        eq(invoiceLines.invoiceId, invoiceId),
        inArray(invoiceLines.id, ids),
        sql`${invoiceLines.id} = priced.id`,
      ),
    );
  return Result.ok("changed");
};
