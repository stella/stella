import { and, eq, inArray, isNull } from "drizzle-orm";

import {
  INVOICE_BUYER_ADDRESS_FIELDS,
  invoiceTakesClientAddress,
} from "@stll/api-contract/invoice-address";
import { invoiceSellerCountryOf, standardVatRateOn } from "@stll/invoicing";
import type { InvoiceDocumentType } from "@stll/invoicing";

import {
  contacts,
  invoiceLines,
  invoices,
  organizationSettings,
  sellerProfiles,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { ISSUE_SELLER_COLUMNS } from "@/api/lib/billing/invoice-issue-readiness";
import {
  draftVatDate,
  lineVatDecisionState,
  readDraftVatDecision,
  readSellerVatRatePeriods,
} from "@/api/lib/billing/invoice-line-vat";
import type { SafeId } from "@/api/lib/branded-types";

import { invoiceLanguageForCountry } from "./invoice-language";
import {
  buyerSnapshotFromContact,
  buyerSnapshotOf,
  decideInvoiceVat,
  EMPTY_BUYER_SNAPSHOT,
  invoiceDueDays,
} from "./invoice-prefill.logic";

type ResolveInvoicePrefillOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** A seller profile the caller chose; the default profile otherwise. */
  sellerProfileId: SafeId<"sellerProfile"> | undefined;
  /** The taxable supply date, which decides the VAT rate in force. */
  supplyDate: string;
};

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

type CopyClientAddressOptions = {
  organizationId: SafeId<"organization">;
  invoiceId: SafeId<"invoice">;
  documentType: InvoiceDocumentType;
  sellerProfileId: SafeId<"sellerProfile"> | null;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/**
 * - `kept`: the draft says where its buyer is, or its client has no address.
 * - `copied`: the draft now carries its client's address.
 * - `changes_vat`: the client's address calls for other VAT than the draft's
 *   lines carry, so it was not copied.
 */
export type CopyClientAddressResult = "kept" | "copied" | "changes_vat";

/**
 * Copies the client's address onto a draft without one, as a new invoice for
 * that client would start. The caller holds the draft's row lock and is about
 * to issue it for the first time.
 */
export const copyClientAddressToDraft = async (
  tx: Transaction,
  {
    organizationId,
    invoiceId,
    documentType,
    sellerProfileId,
    now,
    recordAuditEvent,
  }: CopyClientAddressOptions,
): Promise<CopyClientAddressResult> => {
  const [draft] = await tx
    .select({
      buyerName: invoices.buyerName,
      buyerRegistrationId: invoices.buyerRegistrationId,
      buyerTaxId: invoices.buyerTaxId,
      buyerVatId: invoices.buyerVatId,
      buyerAddressLine1: invoices.buyerAddressLine1,
      buyerAddressLine2: invoices.buyerAddressLine2,
      buyerCity: invoices.buyerCity,
      buyerPostalCode: invoices.buyerPostalCode,
      buyerCountry: invoices.buyerCountry,
      invoiceDate: invoices.invoiceDate,
      taxableSupplyDate: invoices.taxableSupplyDate,
      displayName: contacts.displayName,
      registrationNumber: contacts.registrationNumber,
      taxId: contacts.taxId,
      vatId: contacts.vatId,
      vatPayer: contacts.vatPayer,
      billingAddress: contacts.billingAddress,
      addresses: contacts.addresses,
    })
    .from(invoices)
    .innerJoin(
      contacts,
      and(
        eq(contacts.id, invoices.clientId),
        eq(contacts.organizationId, invoices.organizationId),
      ),
    )
    .where(
      and(
        eq(invoices.id, invoiceId),
        eq(invoices.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (draft === undefined) {
    return "kept";
  }
  const client = buyerSnapshotFromContact(draft);
  if (
    INVOICE_BUYER_ADDRESS_FIELDS.every((field) => client[field] === null) ||
    !invoiceTakesClientAddress({ invoice: buyerSnapshotOf(draft), client })
  ) {
    return "kept";
  }
  // A credit note repeats the VAT of the invoice it corrects.
  if (sellerProfileId !== null && documentType !== "credit_note") {
    const decide = await readDraftVatDecision(tx, {
      organizationId,
      sellerProfileId,
      buyerVatId: draft.buyerVatId,
      vatDate: draftVatDate(draft),
    });
    const next = decide(client.buyerCountry);
    const lines = await tx
      .selectDistinct({
        vatTreatment: invoiceLines.vatTreatment,
        vatRateBps: invoiceLines.vatRateBps,
        vatBasis: invoiceLines.vatBasis,
      })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId));
    if (lines.some((line) => lineVatDecisionState(line, next) === "outdated")) {
      return "changes_vat";
    }
  }
  await tx
    .update(invoices)
    .set({
      buyerAddressLine1: client.buyerAddressLine1,
      buyerAddressLine2: client.buyerAddressLine2,
      buyerCity: client.buyerCity,
      buyerPostalCode: client.buyerPostalCode,
      buyerCountry: client.buyerCountry,
      updatedAt: now,
    })
    .where(eq(invoices.id, invoiceId));
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
    resourceId: invoiceId,
    // Buyer details are personal data: record which changed, not values.
    metadata: {
      changedBuyerFields: INVOICE_BUYER_ADDRESS_FIELDS.filter(
        (field) => client[field] !== null,
      ),
      source: "client",
    },
  });
  return "copied";
};
