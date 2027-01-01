import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import {
  INVOICE_LINE_SOURCE,
  type InvoiceLineSource,
} from "@stll/api-contract";
import type {
  InvoiceExportLine,
  InvoiceExportRecord,
  InvoiceExportSeller,
  InvoiceLine,
  InvoiceParty,
  InvoiceTotals,
} from "@stll/invoicing";
import type { CentsAmount } from "@stll/money";
import type { TimeZoneId } from "@stll/time";

import { INVOICE_STATUS } from "@/api/db/schema";
import type { InvoiceStatus } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { deductionAmountsOf } from "@/api/lib/billing/invoice-advance-deductions";
import {
  INVOICE_DETAIL_RELATIONS,
  INVOICE_DOCUMENT_COLUMNS,
  INVOICE_ORIGINAL_SCOPE,
  INVOICE_SELLER_COLUMNS,
  invoiceExportMatterIds,
  PAYMENT_EVIDENCE_RELATION,
} from "@/api/lib/billing/invoice-detail";
import { readInvoiceDocumentLines } from "@/api/lib/billing/invoice-lines";
import {
  INVOICE_CREDITED_AMOUNT_EXTRA,
  invoiceSettlement,
  paidAmountOf,
} from "@/api/lib/billing/invoice-payments";
import {
  invoiceInMatter,
  invoiceTouchesMatter,
  invoiceWithinMatterAllowlist,
} from "@/api/lib/billing/invoice-scope";
import { invoiceSettledOn } from "@/api/lib/billing/invoice-settlement-date";
import { selectTimekeeperNames } from "@/api/lib/billing/timekeeper-names";
import type { SafeId } from "@/api/lib/branded-types";
import { outerColumnReference } from "@/api/lib/db/outer-column-reference";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";

/**
 * The day an invoice was settled by payment: the date of the latest payment
 * still counted, which is the one that covered what its credit notes leave.
 * A document its credit notes cover alone has none. An invoice marked paid
 * before payments were recorded carries only the moment it was marked.
 */
export const exportPaidDate = (
  invoice: {
    status: InvoiceStatus;
    paidAt: Date | null;
    totalAmount: number;
    creditedAmount: number;
    payments: readonly {
      amount: number;
      paidOn: string;
      voidedAt: Date | null;
    }[];
  },
  timeZone: TimeZoneId,
): string | null => {
  let latestPaidOn: string | null = null;
  for (const payment of invoice.payments) {
    if (
      payment.voidedAt === null &&
      (latestPaidOn === null || payment.paidOn > latestPaidOn)
    ) {
      latestPaidOn = payment.paidOn;
    }
  }
  return invoiceSettledOn({
    settlement: invoiceSettlement({
      totalAmount: invoice.totalAmount,
      paidAmount: paidAmountOf(invoice.payments),
      creditedAmount: invoice.creditedAmount,
      status: invoice.status,
    }),
    paidAt: invoice.paidAt,
    latestPaidOn,
    timeZone,
  });
};

/**
 * The most invoices one export holds. Every line is built in memory before
 * the file is written, so a larger matter exports a selection at a time.
 */
export const MAX_EXPORT_INVOICES = 500;

/** Issued documents only: a draft has no number, a void one is not booked. */
const EXPORTABLE_STATUSES = [
  INVOICE_STATUS.FINALIZED,
  INVOICE_STATUS.SENT,
  INVOICE_STATUS.PAID,
] as const;
type ExportableStatus = (typeof EXPORTABLE_STATUSES)[number];
const EXPORTABLE_STATUS_SET: ReadonlySet<string> = new Set(EXPORTABLE_STATUSES);
const isExportable = (status: string): status is ExportableStatus =>
  EXPORTABLE_STATUS_SET.has(status);

/** UTBMS expense codes for stella's expense categories. */
const UTBMS_EXPENSE_CODE = new Map<string, string>([
  ["filing_fee", "E112"],
  ["expert_witness", "E119"],
  ["travel", "E110"],
  ["printing", "E102"],
  ["courier", "E107"],
]);

const EXPORT_RELATIONS = {
  ...INVOICE_DETAIL_RELATIONS,
  payments: PAYMENT_EVIDENCE_RELATION,
  timeEntries: {
    ...INVOICE_DETAIL_RELATIONS.timeEntries,
    columns: {
      ...INVOICE_DETAIL_RELATIONS.timeEntries.columns,
      userId: true,
      taskCode: true,
      activityCode: true,
    },
  },
} as const;

const PARTY_FIELDS = [
  "registrationNumber",
  "taxId",
  "vatId",
  "addressLine1",
  "addressLine2",
  "city",
  "postalCode",
  "country",
] as const;

type StoredParty = Record<(typeof PARTY_FIELDS)[number], string | null>;

/**
 * Stored text as every export reads it: trimmed, and absent when blank. The
 * one place exports get identifiers from, so a format's validation and its
 * output never see different strings.
 */
const exportText = (value: string | null): string | null => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
};

/** A party as an export carries it: blank stored fields are left out. */
const partyOf = (name: string, stored: StoredParty): InvoiceParty => ({
  name,
  ...Object.fromEntries(
    PARTY_FIELDS.flatMap((field) => {
      const value = exportText(stored[field]);
      return value === null ? [] : [[field, value]];
    }),
  ),
});

type ExportScope =
  | {
      organizationId: SafeId<"organization">;
      period: { first: string; last: string; basis: "issue" | "supply" };
      workspaceIds: readonly SafeId<"workspace">[];
    }
  | {
      organizationId: SafeId<"organization">;
      workspaceId: SafeId<"workspace">;
      invoiceIds: readonly SafeId<"invoice">[] | undefined;
    };

/** Everything an invoice export reads, in the caller's transaction. */
export const loadInvoiceExport = async (
  tx: Transaction,
  scope: ExportScope,
) => {
  const { organizationId } = scope;
  const { workspaceId, invoiceIds } =
    "workspaceId" in scope
      ? scope
      : { workspaceId: undefined, invoiceIds: undefined };
  const matter =
    workspaceId === undefined
      ? undefined
      : await tx.query.workspaces.findFirst({
          where: {
            id: { eq: workspaceId },
            organizationId: { eq: organizationId },
          },
          columns: { id: true, name: true, reference: true },
        });
  const invoices = await tx.query.invoices.findMany({
    where: {
      RAW: (table) => {
        if ("workspaceId" in scope) {
          return invoiceIds === undefined
            ? invoiceTouchesMatter(table, scope)
            : invoiceInMatter(table, scope.workspaceId);
        }
        const { first, last, basis } = scope.period;
        const date =
          basis === "issue"
            ? sql`issued.invoice_date`
            : sql`coalesce(issued.taxable_supply_date, issued.invoice_date)`;
        // Include receipts for older invoices without moving the documents into this month.
        return sql`${invoiceWithinMatterAllowlist(table, scope.workspaceIds)}
          AND ${outerColumnReference(table.id)} IN (
            SELECT issued.id FROM public.invoices issued
            WHERE issued.organization_id = ${organizationId} AND ${date} BETWEEN ${first} AND ${last}
            UNION ALL
            SELECT movement.invoice_id FROM public.invoice_payments movement
            WHERE movement.organization_id = ${organizationId}
              AND movement.voided_at IS NULL AND movement.paid_on BETWEEN ${first} AND ${last}
          )`;
      },
      organizationId: { eq: organizationId },
      status: { in: [...EXPORTABLE_STATUSES] },
      ...(invoiceIds ? { id: { in: [...invoiceIds] } } : {}),
    },
    orderBy: { invoiceDate: "asc", invoiceNumber: "asc", id: "asc" },
    // One more than the cap, so an oversized matter is refused, not cut off.
    limit: MAX_EXPORT_INVOICES + 1,
    columns: INVOICE_DOCUMENT_COLUMNS,
    extras: INVOICE_CREDITED_AMOUNT_EXTRA,
    with: EXPORT_RELATIONS,
  });
  const sellerIds = [
    ...new Set(invoices.flatMap((invoice) => invoice.sellerProfileId ?? [])),
  ];
  const sellers =
    sellerIds.length === 0
      ? []
      : await tx.query.sellerProfiles.findMany({
          where: {
            id: { in: sellerIds },
            organizationId: { eq: organizationId },
          },
          columns: INVOICE_SELLER_COLUMNS,
          limit: sellerIds.length,
        });
  const originalIds = [
    ...new Set(invoices.flatMap((invoice) => invoice.originalInvoiceId ?? [])),
  ];
  const originals =
    originalIds.length === 0
      ? []
      : await tx.query.invoices.findMany({
          where: {
            id: { in: originalIds },
            RAW: (table) =>
              "workspaceId" in scope
                ? invoiceInMatter(table, scope.workspaceId)
                : invoiceWithinMatterAllowlist(table, scope.workspaceIds),
            organizationId: { eq: organizationId },
          },
          ...INVOICE_ORIGINAL_SCOPE,
          columns: {
            ...INVOICE_ORIGINAL_SCOPE.columns,
            id: true,
            invoiceDate: true,
          },
          limit: originalIds.length,
        });
  const matterIds = invoiceExportMatterIds({
    workspaceId,
    invoices,
    originals,
  });
  const matterRows =
    matterIds.length === 0
      ? []
      : await tx.query.workspaces.findMany({
          where: {
            id: { in: matterIds },
            organizationId: { eq: organizationId },
          },
          columns: { id: true, name: true, reference: true },
          limit: matterIds.length,
        });
  const userIds = new Set(
    invoices.flatMap((invoice) =>
      invoice.timeEntries.flatMap((entry) => entry.userId ?? []),
    ),
  );
  const timekeepers =
    userIds.size === 0
      ? []
      : await selectTimekeeperNames(tx, { organizationId, userIds });
  const timeZone = await readOrganizationTimeZone(tx, organizationId);
  return {
    matter,
    // A changed scope between reads must never shrink the set checked at delivery.
    requiredWorkspaceIds:
      originals.length === originalIds.length &&
      matterRows.length === matterIds.length
        ? matterIds
        : null,
    ledger: new Map(
      invoices.map(({ id, payments, creditedAmount }) => [
        id,
        { payments, creditedAmount },
      ]),
    ),
    matters: new Map(matterRows.map((row) => [row.id, row])),
    invoices: invoices.map(({ payments, creditedAmount, ...invoice }) => ({
      ...invoice,
      paidDate: exportPaidDate(
        { ...invoice, creditedAmount, payments },
        timeZone,
      ),
    })),
    sellers: new Map(sellers.map((seller) => [seller.id, seller])),
    originals: new Map(
      originals.map((original) => [
        original.id,
        { number: original.invoiceNumber, issueDate: original.invoiceDate },
      ]),
    ),
    timekeepers: new Map(timekeepers.map((u) => [u.id, u.name])),
    timeZone,
  };
};

type AuthenticatedExport = Awaited<ReturnType<typeof loadInvoiceExport>>;
type AuthenticatedInvoice = AuthenticatedExport["invoices"][number];

/** A cross-matter invoice opens from any billed matter. */
export const invoiceExportWorkspaceId = (
  invoice: Pick<AuthenticatedInvoice, "workspaceId" | "lines">,
) => invoice.workspaceId ?? invoice.lines.at(0)?.workspaceId;

type DocumentSourceAmounts = Parameters<typeof readInvoiceDocumentLines>[0];
type LoadedInvoice = Omit<AuthenticatedInvoice, "timeEntries" | "expenses"> & {
  timeEntries: readonly (DocumentSourceAmounts["timeEntries"][number] &
    Pick<
      AuthenticatedInvoice["timeEntries"][number],
      "workspaceId" | "dateWorked"
    > &
    Partial<
      Pick<
        AuthenticatedInvoice["timeEntries"][number],
        "userId" | "taskCode" | "activityCode"
      >
    >)[];
  expenses: readonly (DocumentSourceAmounts["expenses"][number] &
    Pick<
      AuthenticatedInvoice["expenses"][number],
      "workspaceId" | "dateIncurred" | "category"
    >)[];
};
export type LoadedExport = Omit<
  AuthenticatedExport,
  "invoices" | "timekeepers" | "ledger" | "requiredWorkspaceIds"
> & {
  invoices: readonly LoadedInvoice[];
  timekeepers?: AuthenticatedExport["timekeepers"];
};

export const exportOriginalOf = (
  { originals }: Pick<LoadedExport, "originals">,
  { originalInvoiceId }: Pick<LoadedInvoice, "originalInvoiceId">,
) =>
  originalInvoiceId === null
    ? null
    : (originals.get(originalInvoiceId) ?? null);

/** The lines and totals `readInvoiceDocumentLines` computes for a document. */
type DocumentAmounts = {
  lines: readonly (InvoiceLine & {
    quantity: string | null;
    unit: string | null;
    unitPrice: CentsAmount | null;
    timeEntryId: SafeId<"timeEntry"> | null;
    expenseId: SafeId<"expense"> | null;
    exemptionReason: string | null;
  })[];
  totals: InvoiceTotals;
};

/** Where a line the read added for an attached entry came from. */
const sourceOf = (
  entry: object | undefined,
  expense: object | undefined,
): InvoiceExportLine["source"] => {
  if (entry !== undefined) {
    return "time_entry";
  }
  return expense === undefined ? "manual" : "expense";
};

/**
 * How an e-billing format types a stored line. A credit-note line that
 * credits an original line in full is, to the recipient, an adjustment like
 * any manual credit line.
 */
const exportLineSource = (
  source: InvoiceLineSource,
): InvoiceExportLine["source"] => {
  switch (source) {
    case INVOICE_LINE_SOURCE.MANUAL:
    case INVOICE_LINE_SOURCE.TIME_ENTRY:
    case INVOICE_LINE_SOURCE.EXPENSE:
      return source;
    case INVOICE_LINE_SOURCE.CREDITED_LINE:
      return INVOICE_LINE_SOURCE.MANUAL;
    default:
      source satisfies never;
      return panic("Unknown invoice line source");
  }
};

type ExportLinesOptions = {
  invoice: LoadedInvoice;
  amounts: DocumentAmounts;
  loaded: LoadedExport;
};

const exportLines = ({
  invoice,
  amounts,
  loaded,
}: ExportLinesOptions): InvoiceExportLine[] => {
  const timeEntries = new Map(
    invoice.timeEntries.map((entry) => [entry.id, entry]),
  );
  const expenses = new Map(
    invoice.expenses.map((expense) => [expense.id, expense]),
  );
  return amounts.lines.map((line, index): InvoiceExportLine => {
    // Stored lines come first; an invoice from before lines adds one per
    // attached entry after them, which only the line's own ids identify.
    const stored = invoice.lines.at(index);
    const entry = line.timeEntryId
      ? timeEntries.get(line.timeEntryId)
      : undefined;
    const expense = line.expenseId ? expenses.get(line.expenseId) : undefined;
    const workspaceId =
      stored?.workspaceId ??
      entry?.workspaceId ??
      expense?.workspaceId ??
      invoice.workspaceId;
    const matter =
      workspaceId === null ? undefined : loaded.matters.get(workspaceId);
    if (matter === undefined) {
      return panic("Exported invoice line has no authorized matter metadata");
    }
    return {
      matter,
      position: index + 1,
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      unitPriceMinor: line.unitPrice,
      netAmountMinor: line.netAmountMinor,
      vatAmountMinor: line.vatAmountMinor,
      grossAmountMinor: line.grossAmountMinor,
      vatRateBps: line.vatRateBps,
      vatTreatment: line.vatTreatment,
      exemptionReason: exportText(line.exemptionReason),
      source:
        stored === undefined
          ? sourceOf(entry, expense)
          : exportLineSource(stored.source),
      date: entry?.dateWorked ?? expense?.dateIncurred ?? null,
      timekeeper: entry?.userId
        ? {
            id: entry.userId,
            name: loaded.timekeepers?.get(entry.userId) ?? "",
          }
        : null,
      taskCode: entry?.taskCode ?? null,
      activityCode: entry?.activityCode ?? null,
      expenseCode: expense
        ? (UTBMS_EXPENSE_CODE.get(expense.category) ?? null)
        : null,
    };
  });
};

const exportSellerOf = (
  seller: NonNullable<ReturnType<LoadedExport["sellers"]["get"]>>,
  invoice: LoadedExport["invoices"][number],
): InvoiceExportSeller => {
  const snapshotted = invoice.settlementSnapshottedAt !== null;
  const iban = exportText(snapshotted ? invoice.settlementIban : seller.iban);
  const bic = exportText(snapshotted ? invoice.settlementBic : seller.bic);
  const accountNumber = exportText(
    snapshotted ? invoice.settlementAccountNumber : seller.accountNumber,
  );
  const sortCode = snapshotted ? exportText(invoice.settlementSortCode) : null;
  const routingNumber = snapshotted
    ? exportText(invoice.settlementRoutingNumber)
    : null;
  const bankName = snapshotted ? exportText(invoice.settlementBankName) : null;
  return {
    ...partyOf(seller.legalName, {
      registrationNumber: seller.registrationId,
      taxId: seller.taxId,
      vatId: seller.vatId,
      addressLine1: seller.addressLine1,
      addressLine2: seller.addressLine2,
      city: seller.city,
      postalCode: seller.postalCode,
      country: seller.country,
    }),
    ...(iban === null ? {} : { iban }),
    ...(bic === null ? {} : { bic }),
    ...(accountNumber === null ? {} : { accountNumber }),
    ...(sortCode === null ? {} : { sortCode }),
    ...(routingNumber === null ? {} : { routingNumber }),
    ...(bankName === null ? {} : { bankName }),
    homeCurrency: seller.defaultCurrency,
  };
};

/**
 * The loaded invoices as export records. Refused when a selected invoice is
 * not an issued one in this matter, or an invoice has no seller profile:
 * accounting files name the issuing company.
 */
export const validateInvoiceSelection = (
  loaded: LoadedExport,
  selected: readonly string[] | undefined,
): Result<LoadedExport, HandlerError> => {
  const { matter } = loaded;
  if (!matter) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Matter not found",
      }),
    );
  }
  if (selected && loaded.invoices.length !== new Set(selected).size) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_export_not_issued",
        message: "Only issued invoices in this matter can be exported",
        hint: "Drafts and void invoices have no export; finalize the draft first.",
      }),
    );
  }
  if (loaded.invoices.length > MAX_EXPORT_INVOICES) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_export_too_many",
        message: `The matter has more than ${MAX_EXPORT_INVOICES} issued invoices to export at once`,
        hint: "Pass invoiceIds to export a selection of invoices at a time.",
      }),
    );
  }
  if (loaded.invoices.length === 0) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_export_empty",
        message: "The matter has no issued invoices to export",
      }),
    );
  }
  return Result.ok(loaded);
};

export const toExportRecords = (
  loaded: LoadedExport,
  selected: readonly string[] | undefined,
): Result<InvoiceExportRecord[], HandlerError> => {
  const validated = validateInvoiceSelection(loaded, selected);
  return validated.isErr()
    ? Result.err(validated.error)
    : invoiceAccountingRecords(validated.value);
};

export const invoiceAccountingRecords = (
  loaded: LoadedExport,
): Result<InvoiceExportRecord[], HandlerError> => {
  const records: InvoiceExportRecord[] = [];
  for (const invoice of loaded.invoices) {
    const seller =
      invoice.sellerProfileId === null
        ? undefined
        : loaded.sellers.get(invoice.sellerProfileId);
    // The query reads issued invoices only; this narrows the status type.
    if (!isExportable(invoice.status) || invoice.invoiceNumber === null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_export_not_issued",
          message: `Invoice ${invoice.id} is not issued`,
        }),
      );
    }
    if (invoice.vatExchangeRate !== null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_export_home_currency_vat",
          message: `Invoice ${invoice.invoiceNumber} includes VAT stated in the seller's home currency`,
          hint: "This export cannot yet carry the home-currency VAT; use the PDF.",
        }),
      );
    }
    if (!seller) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_export_missing_seller",
          message: `Invoice ${invoice.invoiceNumber} has no seller profile`,
          hint: "Select a seller profile on the invoice; accounting files need the issuing company.",
        }),
      );
    }
    const amounts = readInvoiceDocumentLines(invoice);
    const lines = exportLines({ invoice, amounts, loaded });
    const invoiceMatters = [
      ...new Map(lines.map((line) => [line.matter.id, line.matter])).values(),
    ];
    const original = exportOriginalOf(loaded, invoice);
    records.push({
      id: invoice.id,
      number: invoice.invoiceNumber,
      documentType: invoice.documentType,
      originalNumber: original?.number ?? null,
      originalIssueDate: original?.issueDate ?? null,
      status: invoice.status,
      issueDate: invoice.invoiceDate,
      taxableSupplyDate: invoice.taxableSupplyDate,
      dueDate: invoice.dueDate,
      paymentInstruction: invoice.paymentInstruction,
      paidDate: invoice.paidDate,
      currency: invoice.currency,
      reference: invoice.reference,
      notes: invoice.notes,
      scope:
        invoice.workspaceId === null
          ? {
              type: "client",
              clientId:
                invoice.clientId ?? panic("Client invoice has no client"),
              matters: invoiceMatters,
            }
          : {
              type: "matter",
              matter:
                loaded.matters.get(invoice.workspaceId) ??
                panic("Invoice has no authorized matter metadata"),
            },
      seller: exportSellerOf(seller, invoice),
      buyer: partyOf(invoice.buyerName ?? "", {
        registrationNumber: invoice.buyerRegistrationId,
        taxId: invoice.buyerTaxId,
        vatId: invoice.buyerVatId,
        addressLine1: invoice.buyerAddressLine1,
        addressLine2: invoice.buyerAddressLine2,
        city: invoice.buyerCity,
        postalCode: invoice.buyerPostalCode,
        country: invoice.buyerCountry,
      }),
      lines,
      advanceDeductions: invoice.advanceDeductions.map((row) => ({
        ...deductionAmountsOf(row),
        advanceNumber: row.advanceNumber,
        advanceIssueDate: row.advanceIssueDate,
      })),
      totals: amounts.totals,
    });
  }
  return Result.ok(records);
};
