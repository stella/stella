import { panic, Result } from "better-result";

import { DEFAULT_INVOICE_LAYOUT } from "@stll/api-contract";
import { classifyFailure, type FailureReason } from "@stll/errors";
import { invoicePaymentState } from "@stll/invoicing/payment-amounts";
import {
  typstRendererExitCode,
  TypstRendererExitError,
  type TypstRenderOutcome,
} from "@stll/invoicing/print-session";

import { INVOICE_BILLING_PURPOSE, INVOICE_STATUS } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  INVOICE_DETAIL_RELATIONS,
  INVOICE_DOCUMENT_COLUMNS,
  INVOICE_ORIGINAL_SCOPE,
  INVOICE_SELLER_COLUMNS,
  invoiceExportMatterIds,
} from "@/api/lib/billing/invoice-detail";
import { readInvoiceDocumentLines } from "@/api/lib/billing/invoice-lines";
import {
  INVOICE_CREDITED_AMOUNT_EXTRA,
  paidAmountOf,
} from "@/api/lib/billing/invoice-payments";
import type {
  InvoiceLineKind,
  RenderInvoicePdfOptions,
  SellerLogo,
} from "@/api/lib/billing/invoice-pdf/render-helpers";
import { buildInvoiceTemplateData } from "@/api/lib/billing/invoice-pdf/typst/data";
import { renderInvoiceWithTypst } from "@/api/lib/billing/invoice-pdf/typst/render-typst";
import { openTypstSession } from "@/api/lib/billing/invoice-pdf/typst/renderer-host";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { readSellerLogo } from "@/api/lib/billing/seller-logo/storage";
import { readEffectiveInvoiceSettlement } from "@/api/lib/billing/settlement-accounts";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

/**
 * One invoice as its document: everything the PDF prints, loaded in the
 * caller's transaction and laid out by the same template whoever asks (a
 * member exporting it, or a recipient opening the link it was sent with).
 */

const invoiceTypstSession = openTypstSession();

type InvoiceDocumentScope = {
  organizationId: SafeId<"organization">;
  /** A matter the invoice bills; it scopes the reads to that client. */
  workspaceId: SafeId<"workspace">;
  invoiceId: SafeId<"invoice">;
};

/** Everything the document prints, or null when the invoice is not visible. */
export const loadInvoiceDocument = async (
  tx: Transaction,
  { organizationId, workspaceId, invoiceId }: InvoiceDocumentScope,
) => {
  const invoice = await tx.query.invoices.findFirst({
    where: {
      id: { eq: invoiceId },
      RAW: (table) => invoiceInMatter(table, workspaceId),
      organizationId: { eq: organizationId },
    },
    columns: INVOICE_DOCUMENT_COLUMNS,
    extras: INVOICE_CREDITED_AMOUNT_EXTRA,
    with: INVOICE_DETAIL_RELATIONS,
  });
  if (!invoice) {
    return null;
  }
  const sellerRow =
    invoice.sellerProfileId === null
      ? null
      : await tx.query.sellerProfiles.findFirst({
          where: {
            id: { eq: invoice.sellerProfileId },
            organizationId: { eq: organizationId },
          },
          columns: INVOICE_SELLER_COLUMNS,
        });
  const settlement = await readEffectiveInvoiceSettlement(
    tx,
    invoice,
    sellerRow ?? null,
  );
  const seller =
    sellerRow === null || sellerRow === undefined
      ? null
      : {
          ...sellerRow,
          iban: settlement.settlementIban,
          bic: settlement.settlementBic,
          accountNumber: settlement.settlementAccountNumber,
          settlementScheme: settlement.settlementScheme,
          settlementSortCode: settlement.settlementSortCode,
          settlementRoutingNumber: settlement.settlementRoutingNumber,
          settlementAccountType: settlement.settlementAccountType,
          settlementBankName: settlement.settlementBankName,
        };
  const original =
    invoice.originalInvoiceId === null
      ? null
      : await tx.query.invoices.findFirst({
          where: {
            id: { eq: invoice.originalInvoiceId },
            RAW: (table) => invoiceInMatter(table, workspaceId),
            organizationId: { eq: organizationId },
          },
          ...INVOICE_ORIGINAL_SCOPE,
        });
  const matter = await tx.query.workspaces.findFirst({
    where: { id: { eq: workspaceId } },
    columns: { name: true },
  });
  return {
    matterName: matter?.name ?? panic("Authorized invoice matter disappeared"),
    workspaceId,
    requiredWorkspaceIds: invoiceExportMatterIds({
      workspaceId,
      invoices: [invoice],
      originals: original ? [original] : [],
    }),
    invoice,
    seller: seller ?? null,
    originalNumber: original?.invoiceNumber ?? null,
  };
};

type LoadedInvoiceDocument = NonNullable<
  Awaited<ReturnType<typeof loadInvoiceDocument>>
>;

/** A document needs billed source amounts, not internal time-entry state or identity. */
export type InvoiceDocumentSource = Omit<
  LoadedInvoiceDocument,
  "invoice" | "requiredWorkspaceIds"
> & {
  invoice: Omit<
    LoadedInvoiceDocument["invoice"],
    "timeEntries" | "expenses" | "payments" | "creditedAmount"
  > &
    Pick<
      Parameters<typeof readInvoiceDocumentLines>[0],
      "timeEntries" | "expenses"
    >;
};

/** Why a loaded invoice cannot be laid out, or null when it can. */
export const invoiceDocumentError = (
  loaded: InvoiceDocumentSource,
): HandlerError | null => {
  if (loaded.invoice.sellerProfileId !== null && loaded.seller === null) {
    return new HandlerError({
      status: 409,
      code: "invoice_seller_unavailable",
      message: "Invoice seller profile is unavailable",
      hint: "Select an available seller profile before exporting the invoice.",
    });
  }
  if (
    loaded.invoice.documentType === "credit_note" &&
    loaded.originalNumber === null
  ) {
    return new HandlerError({
      status: 409,
      code: "invoice_original_unavailable",
      message: "Original invoice number is unavailable",
      hint: "The credit note must reference an issued invoice in this matter.",
    });
  }
  return null;
};

/** What the payment ledger holds against a document: its payments and issued credit notes. */
export type InvoiceDocumentLedger = {
  paidAmount: number;
  creditedAmount: number;
};

/** The ledger of a document read with its payments. */
export const loadedInvoiceLedger = ({
  invoice: { payments, creditedAmount },
}: LoadedInvoiceDocument): InvoiceDocumentLedger => ({
  paidAmount: paidAmountOf(payments),
  creditedAmount,
});

type StoredLine = InvoiceDocumentSource["invoice"]["lines"][number];

type LineKindSource = {
  /** Null for a legacy invoice's line, read from its attached entry. */
  source: StoredLine["source"] | null;
  billingPurpose: StoredLine["billingPurpose"] | null;
  timeEntryId: string | null;
  expenseId: string | null;
};

/** What a line bills, from where it came; see InvoiceLineKind. */
const lineKindOf = ({
  source,
  billingPurpose,
  timeEntryId,
  expenseId,
}: LineKindSource): InvoiceLineKind => {
  if (source === null) {
    if (expenseId !== null) {
      return "expense";
    }
    return timeEntryId === null ? "unclassified" : "fee";
  }
  switch (source) {
    case "time_entry":
      return "fee";
    case "expense":
      return "expense";
    case "manual":
      return billingPurpose === INVOICE_BILLING_PURPOSE.FLAT_FEE
        ? "fee"
        : "unclassified";
    case "credited_line":
      return "unclassified";
    default:
      source satisfies never;
      return panic("Unknown invoice line source");
  }
};

/**
 * The render input for a loaded invoice, with its lines and totals. The logo
 * is read from storage by the caller that prints it (see
 * `renderInvoiceDocumentPdf`); a caller that only lays out the document's
 * text passes null.
 */
export const invoiceDocumentRenderOptions = (
  loaded: InvoiceDocumentSource,
  ledger: InvoiceDocumentLedger,
  sellerLogo: SellerLogo | null,
): RenderInvoicePdfOptions => {
  const amounts = readInvoiceDocumentLines(loaded.invoice);
  return {
    ...loaded,
    // The document's own gross, not the stored total: a legacy invoice (no
    // stored lines) prints entries its stored total may not count, and the
    // payment it asks for must match.
    settlement: invoicePaymentState({
      documentType: loaded.invoice.documentType,
      status: loaded.invoice.status,
      totalAmount: amounts.totals.grossAmountMinor,
      paidAmount: ledger.paidAmount,
      creditedAmount: ledger.creditedAmount,
    }),
    invoice: {
      ...loaded.invoice,
      lines: amounts.lines.map((line, index) => {
        // Stored lines come first; a legacy invoice follows them with lines
        // for its attached entries, which belong to the invoice's own matter.
        const stored = loaded.invoice.lines.at(index);
        const matter = stored
          ? (stored.workspace ?? panic("Invoice line matter is missing"))
          : null;
        return {
          workspaceId: stored ? stored.workspaceId : loaded.workspaceId,
          workspaceName: matter ? matter.name : loaded.matterName,
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          unitPrice: line.unitPrice,
          netAmount: line.netAmountMinor,
          vatAmount: line.vatAmountMinor,
          grossAmount: line.grossAmountMinor,
          vatRateBps: line.vatRateBps,
          vatTreatment: line.vatTreatment,
          exemptionReason: line.exemptionReason,
          kind: lineKindOf({
            source: stored?.source ?? null,
            billingPurpose: stored?.billingPurpose ?? null,
            timeEntryId: line.timeEntryId,
            expenseId: line.expenseId,
          }),
        };
      }),
    },
    advanceDeductions: loaded.invoice.advanceDeductions,
    totals: amounts.totals,
    sellerLogo,
    // An invoice issued without a profile prints in the default layout.
    layout: loaded.seller?.invoiceLayout ?? DEFAULT_INVOICE_LAYOUT,
  };
};

/** The PDF's file name: its number, or `draft` before it has one. */
export const invoicePdfFileName = (
  invoice: InvoiceDocumentSource["invoice"],
) => {
  const number =
    invoice.status === INVOICE_STATUS.DRAFT ? "draft" : invoice.invoiceNumber;
  return sanitizeFilenamePreservingExtension(
    `invoice-${number ?? invoice.id}.pdf`,
  );
};

const invoiceRenderError = (cause: unknown) => {
  if (cause instanceof HandlerError) {
    return cause;
  }
  return new HandlerError({
    status: 409,
    code: "invoice_not_renderable",
    message:
      cause instanceof Error
        ? cause.message
        : "The invoice PDF could not be rendered.",
    hint: "Check the seller payment details and invoice dates before exporting.",
    cause,
  });
};

/**
 * What the document says, or why it cannot be laid out. The page a link opens
 * states this, so a send runs it before its email leaves. The logo is only
 * printed, never stated.
 */
export const layOutInvoiceDocument = (
  loaded: InvoiceDocumentSource,
  ledger: InvoiceDocumentLedger,
) => {
  const unavailable = invoiceDocumentError(loaded);
  if (unavailable !== null) {
    return Result.err(unavailable);
  }
  const data = buildInvoiceTemplateData(
    invoiceDocumentRenderOptions(loaded, ledger, null),
  );
  return data.isErr()
    ? Result.err(invoiceRenderError(data.error))
    : Result.ok(data.value);
};

type InvoiceRenderRejection = Extract<
  TypstRenderOutcome,
  { status: "rejected" }
>;

// Renderer infrastructure failures are retryable and name their cause in
// telemetry; any other rejection names invoice data the user must correct. A
// renderer that ended without answering becomes the cause, so the request log
// names how it ended.
const INVOICE_RENDER_REJECTION_FAILURE = {
  "template-too-large": "conflict",
  "input-too-large": "conflict",
  diagnostics: "conflict",
  "output-too-large": "conflict",
  timeout: "invoice_renderer_timeout",
  memory: "invoice_renderer_memory",
  crashed: "invoice_renderer_crashed",
} as const satisfies Record<InvoiceRenderRejection["reason"], FailureReason>;

export const invoiceRenderRejection = ({
  reason,
  diagnostics,
  exit,
}: InvoiceRenderRejection) => {
  const failure = INVOICE_RENDER_REJECTION_FAILURE[reason];
  const infrastructureFailure = failure !== "conflict";
  return classifyFailure(
    new HandlerError({
      status: infrastructureFailure ? 503 : 409,
      code: "internal_error",
      message: infrastructureFailure
        ? "The invoice PDF renderer is temporarily unavailable."
        : diagnostics.join("\n") || `Invoice rendering was rejected: ${reason}`,
      hint: infrastructureFailure
        ? "Try exporting the invoice again later."
        : "Check the seller payment details and invoice dates before exporting.",
      retryable: infrastructureFailure,
      ...(exit === undefined
        ? {}
        : {
            cause: new TypstRendererExitError({
              message: diagnostics.join("\n"),
              code: typstRendererExitCode(exit),
            }),
          }),
    }),
    failure,
  );
};

export type InvoicePdfRenderer = typeof renderInvoiceWithTypst;

/**
 * What a render does when the issuer's stored logo cannot be read. A member's
 * export refuses with the issuer's next step, so the organization never
 * issues a document without the logo it set. A recipient opening the invoice
 * link cannot take that step, so the link prints the document without the
 * logo and the failure goes to telemetry instead.
 */
export const UNREADABLE_LOGO = {
  refuse: "refuse",
  omit: "omit",
} as const;

type UnreadableLogo = (typeof UNREADABLE_LOGO)[keyof typeof UNREADABLE_LOGO];

const LOGO_OMITTED = failureSink({
  event: "invoice_links.seller_logo_omitted",
  expected: [],
});

type RenderInvoiceDocumentPdfOptions = {
  loaded: InvoiceDocumentSource;
  /** The caller's payment ledger snapshot the document states its balance from. */
  ledger: InvoiceDocumentLedger;
  unreadableLogo: UnreadableLogo;
  renderInvoice?: InvoicePdfRenderer;
  readLogo?: typeof readSellerLogo;
};

type PrintedSellerLogoOptions = {
  organizationId: SafeId<"organization">;
  seller: Parameters<typeof readSellerLogo>[1] | null;
  unreadableLogo: UnreadableLogo;
  readLogo: typeof readSellerLogo;
};

/** The logo a render prints, under the caller's unreadable-logo policy. */
export const printedSellerLogo = async ({
  organizationId,
  seller,
  unreadableLogo,
  readLogo,
}: PrintedSellerLogoOptions): Promise<
  Result<SellerLogo | null, HandlerError>
> => {
  if (seller === null) {
    return Result.ok(null);
  }
  const read = await readLogo(organizationId, seller);
  if (read.isOk()) {
    return read;
  }
  switch (unreadableLogo) {
    case UNREADABLE_LOGO.refuse:
      return read;
    case UNREADABLE_LOGO.omit:
      observeFailure(read.error, { sink: LOGO_OMITTED });
      return Result.ok(null);
    default:
      unreadableLogo satisfies never;
      return panic(`Unknown unreadable-logo policy: ${String(unreadableLogo)}`);
  }
};

/** Lays a loaded invoice out as its PDF bytes without changing document totals. */
export const renderInvoiceDocumentPdf = async ({
  loaded,
  ledger,
  unreadableLogo,
  renderInvoice = renderInvoiceWithTypst,
  readLogo = readSellerLogo,
}: RenderInvoiceDocumentPdfOptions): Promise<
  Result<Uint8Array, HandlerError>
> => {
  const sellerLogo = await printedSellerLogo({
    organizationId: loaded.invoice.organizationId,
    seller: loaded.seller,
    unreadableLogo,
    readLogo,
  });
  if (sellerLogo.isErr()) {
    return Result.err(sellerLogo.error);
  }
  const outcome = await Result.tryPromise({
    try: async () =>
      await renderInvoice({
        session: invoiceTypstSession,
        createdAt: new Date(),
        invoice: invoiceDocumentRenderOptions(loaded, ledger, sellerLogo.value),
      }),
    catch: invoiceRenderError,
  });
  if (outcome.isErr()) {
    return Result.err(invoiceRenderError(outcome.error));
  }
  if (outcome.value.isErr()) {
    return Result.err(invoiceRenderError(outcome.value.error));
  }
  if (outcome.value.value.status === "rejected") {
    return Result.err(invoiceRenderRejection(outcome.value.value));
  }
  return Result.ok(outcome.value.value.pdf);
};
