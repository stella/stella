import { panic, Result } from "better-result";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";

import {
  invoiceCountryOf,
  invoiceSellerCountryOf,
  standardVatRateOn,
  vatRatePeriodsForCountry,
} from "@stll/invoicing";
import type { VatRatePeriod } from "@stll/invoicing";

import {
  contacts,
  type invoices,
  organizationSettings,
  sellerProfiles,
  vatRates,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ISSUE_SELLER_COLUMNS } from "@/api/lib/billing/invoice-issue-readiness";
import type { LineVat } from "@/api/lib/billing/invoice-lines";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { invoiceLanguageForCountry } from "./invoice-language";
import {
  buyerSnapshotFromContact,
  decideInvoiceVat,
  EMPTY_BUYER_SNAPSHOT,
  invoiceDueDays,
} from "./invoice-prefill.logic";
import type { InvoiceVatDecision } from "./invoice-prefill.logic";

type ResolveInvoicePrefillOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** A seller profile the caller chose; the default profile otherwise. */
  sellerProfileId: SafeId<"sellerProfile"> | undefined;
  /** The taxable supply date, which decides the VAT rate in force. */
  supplyDate: string;
};

// An organization keeps a handful of rate periods; a partial list would pick
// the wrong rate, so exceeding this is a defect, not a page boundary.
const VAT_RATE_PERIOD_LIMIT = 200;

export const invoiceLanguageForSeller = (
  seller: {
    country: string | null;
    vatId: string | null;
  } | null,
) =>
  invoiceLanguageForCountry(
    invoiceSellerCountryOf(seller ?? { country: null, vatId: null }),
  );

const SELLER_COLUMNS = {
  ...ISSUE_SELLER_COLUMNS,
  id: sellerProfiles.id,
  defaultCurrency: sellerProfiles.defaultCurrency,
} as const;

/** The organization's rates that apply to the seller's country, as periods. */
const readSellerVatRatePeriods = async (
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

/**
 * What a new invoice in a matter starts from: the issuing seller profile, the
 * buyer copied from the matter's client, the VAT its lines get and the payment
 * term. Each value names where it came from so a person can check it. A
 * requested seller profile that is missing or archived resolves to `null`
 * with `sellerSource: "not_found"`; callers refuse it.
 */
export const readInvoicePrefillContext = async (
  tx: Transaction,
  {
    organizationId,
    workspaceIds,
    sellerProfileId,
  }: Omit<ResolveInvoicePrefillOptions, "workspaceId" | "supplyDate"> & {
    workspaceIds: readonly SafeId<"workspace">[];
  },
) => {
  const matters = await tx
    .select({
      workspaceId: workspaces.id,
      clientId: workspaces.clientId,
      clientName: contacts.displayName,
      registrationNumber: contacts.registrationNumber,
      taxId: contacts.taxId,
      vatId: contacts.vatId,
      vatPayer: contacts.vatPayer,
      billingAddress: contacts.billingAddress,
      addresses: contacts.addresses,
      paymentTermDays: contacts.paymentTermDays,
      clientCurrency: contacts.currency,
      clientInvoiceLanguage: contacts.invoiceLanguage,
      organizationInvoiceLanguage: organizationSettings.invoiceLanguage,
    })
    .from(workspaces)
    .leftJoin(
      contacts,
      and(
        eq(contacts.id, workspaces.clientId),
        eq(contacts.organizationId, workspaces.organizationId),
      ),
    )
    .leftJoin(
      organizationSettings,
      eq(organizationSettings.organizationId, workspaces.organizationId),
    )
    .where(
      and(
        inArray(workspaces.id, workspaceIds),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .limit(workspaceIds.length);
  const [seller] = await tx
    .select(SELLER_COLUMNS)
    .from(sellerProfiles)
    .where(
      and(
        eq(sellerProfiles.organizationId, organizationId),
        isNull(sellerProfiles.archivedAt),
        sellerProfileId === undefined
          ? eq(sellerProfiles.isDefault, true)
          : eq(sellerProfiles.id, sellerProfileId),
      ),
    )
    .limit(1);
  // Every period is returned so a client can re-resolve the rate when the
  // supply date moves with the selected work.
  const vatRatePeriods = await readSellerVatRatePeriods(
    tx,
    organizationId,
    seller ?? null,
  );

  return {
    matters: new Map(matters.map((matter) => [matter.workspaceId, matter])),
    seller: seller ?? null,
    sellerProfileId,
    vatRatePeriods,
  };
};

type ResolveInvoicePrefillContextOptions = Pick<
  ResolveInvoicePrefillOptions,
  "workspaceId" | "supplyDate"
>;

export const resolveInvoicePrefillContext = (
  {
    matters,
    seller,
    sellerProfileId,
    vatRatePeriods,
  }: Awaited<ReturnType<typeof readInvoicePrefillContext>>,
  { workspaceId, supplyDate }: ResolveInvoicePrefillContextOptions,
) => {
  const matter = matters.get(workspaceId);
  const buyer =
    matter !== undefined && matter.clientName !== null
      ? buyerSnapshotFromContact({
          displayName: matter.clientName,
          registrationNumber: matter.registrationNumber,
          taxId: matter.taxId,
          vatId: matter.vatId,
          vatPayer: matter.vatPayer,
          billingAddress: matter.billingAddress,
          addresses: matter.addresses,
        })
      : EMPTY_BUYER_SNAPSHOT;
  let sellerSource: "requested" | "default" | "none" | "not_found" = "none";
  if (seller) {
    sellerSource = sellerProfileId === undefined ? "default" : "requested";
  } else if (sellerProfileId !== undefined) {
    sellerSource = "not_found";
  }
  const due = invoiceDueDays(matter?.paymentTermDays ?? null);
  return {
    seller: seller ?? null,
    sellerSource,
    buyer,
    buyerSource:
      buyer.buyerName === null ? ("none" as const) : ("client" as const),
    clientId: matter?.clientId ?? null,
    clientCurrency: matter?.clientCurrency ?? null,
    language:
      matter?.clientInvoiceLanguage ??
      matter?.organizationInvoiceLanguage ??
      invoiceLanguageForSeller(seller ?? null),
    vat: decideInvoiceVat({
      seller: seller ?? null,
      buyerVatId: buyer.buyerVatId,
      buyerVatPayer: matter?.vatPayer ?? null,
      buyerCountry: buyer.buyerCountry,
      standardRateBps: standardVatRateOn(vatRatePeriods, supplyDate),
    }),
    vatRatePeriods,
    dueDays: due.days,
    dueDaysSource: due.source,
  };
};

export const resolveInvoicePrefill = async (
  tx: Transaction,
  { workspaceId, supplyDate, ...options }: ResolveInvoicePrefillOptions,
) =>
  resolveInvoicePrefillContext(
    await readInvoicePrefillContext(tx, {
      ...options,
      workspaceIds: [workspaceId],
    }),
    { workspaceId, supplyDate },
  );

/**
 * The VAT a line billing new work carries, from the decision for its invoice.
 * Refuses when a VAT payer's organization has no rate for the supply date.
 */
export const invoiceLineVat = ({
  reason,
  vatRateBps,
  vatTreatment,
}: InvoiceVatDecision): Result<LineVat, HandlerError> =>
  reason === "no_vat_rate"
    ? Result.err(
        new HandlerError({
          status: 409,
          code: "vat_rate_missing",
          message: "No VAT rate is in force on the invoice's supply date",
          hint: "Add a VAT rate covering the supply date (vat-rates.create), then try again.",
        }),
      )
    : Result.ok({ vatTreatment, vatRateBps, exemptionReason: null });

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

type ResolveDraftLineVatOptions = {
  organizationId: SafeId<"organization">;
  draft: Pick<
    typeof invoices.$inferSelect,
    | "sellerProfileId"
    | "buyerCountry"
    | "buyerVatId"
    | "invoiceDate"
    | "taxableSupplyDate"
  >;
};

/**
 * The VAT for work added to an existing draft, decided as creation decides it
 * but from what the draft states: its seller, its buyer and its date
 * (`draftVatDate`). The rates of its other lines do not
 * matter, as each may have been set by hand. An archived seller still counts,
 * because the draft can still be issued under it.
 */
export const resolveDraftLineVat = async (
  tx: Transaction,
  { organizationId, draft }: ResolveDraftLineVatOptions,
): Promise<Result<LineVat, HandlerError>> => {
  if (draft.sellerProfileId === null) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_seller_profile_missing",
        message: "The invoice has no seller profile to decide the VAT from",
        hint: "Set sellerProfileId with invoices.update, then add the entries again; or add each one with invoices.lines.create and state its VAT.",
      }),
    );
  }
  const [seller] = await tx
    .select(SELLER_COLUMNS)
    .from(sellerProfiles)
    .where(
      and(
        eq(sellerProfiles.id, draft.sellerProfileId),
        eq(sellerProfiles.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!seller) {
    return panic("The seller profile a draft references does not exist");
  }
  return invoiceLineVat(
    decideInvoiceVat({
      seller,
      buyerVatId: draft.buyerVatId,
      // The buyer copied onto an invoice does not say whether it pays VAT.
      buyerVatPayer: null,
      buyerCountry: draft.buyerCountry,
      standardRateBps: standardVatRateOn(
        await readSellerVatRatePeriods(tx, organizationId, seller),
        draftVatDate(draft),
      ),
    }),
  );
};
