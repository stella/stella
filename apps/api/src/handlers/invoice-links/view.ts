import { Result } from "better-result";
import * as v from "valibot";

import { classifyFailure } from "@stll/errors";

import { deliverInvoiceLink } from "@/api/handlers/invoice-links/delivery";
import { loadLinkedInvoiceData } from "@/api/handlers/invoice-links/document";
import { buildLinkedEInvoice } from "@/api/handlers/invoice-links/e-invoice";
import {
  linkUnavailable,
  verifyInvoiceLinkCaller,
} from "@/api/handlers/invoice-links/link-access";
import type { InvoiceLinkCaller } from "@/api/handlers/invoice-links/link-access";
import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import type { TokenHandlerConfig } from "@/api/lib/api-handlers";
import { isInvoiceLinkTokenShape } from "@/api/lib/billing/invoice-links";
import { amountDueCents } from "@/api/lib/billing/invoice-payments";
import {
  invoiceDocumentError,
  invoiceDocumentRenderOptions,
  invoicePdfFileName,
} from "@/api/lib/billing/invoice-pdf/document";
import {
  createInvoiceFormatters,
  requestsPayment,
} from "@/api/lib/billing/invoice-pdf/render-helpers";
import { buildInvoiceTemplateData } from "@/api/lib/billing/invoice-pdf/typst/data";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { admitInvoiceLinkToken } from "@/api/lib/rate-limit/invoice-link-admission";
import type { TokenScopedDatabase } from "@/api/lib/root-scoped-db";

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "none",
    reason:
      "Returns the invoice summary its link holder may read; files leave through the audited download route.",
  },
  mcp: { type: "internal", reason: "session_token_exchange" },
  body: v.strictObject({
    token: v.pipe(
      v.string(),
      v.maxLength(64),
      v.check(isInvoiceLinkTokenShape),
    ),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Reads a token-scoped invoice and records access; the first-view timestamp is a conditional idempotent update without changing invoice state.",
  },
} satisfies TokenHandlerConfig;

const readFailed = (cause: unknown) =>
  classifyFailure(
    new HandlerError({
      status: 500,
      message: "Failed to open the invoice.",
      cause,
    }),
    "invoice_link_read_failed",
  );

/**
 * Opens an invoice from its link: the summary a recipient needs to pay it
 * and the files on offer. The first open stamps the send as viewed; every
 * open is audited on the invoice.
 */
export const createViewInvoiceLink = ({
  db,
  isAvailable = () => true,
  buildEInvoice = buildLinkedEInvoice,
  admitToken,
}: {
  db?: TokenScopedDatabase;
  isAvailable?: () => boolean;
  buildEInvoice?: typeof buildLinkedEInvoice;
  admitToken?: typeof admitInvoiceLinkToken;
} = {}) =>
  createSafeTokenHandler(
    config,
    verifyInvoiceLinkCaller({
      db,
      isAvailable,
      ...(admitToken === undefined ? {} : { admitToken }),
    }),
    async function* ({ caller, request, server }) {
      const opened = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await openLinkedInvoice(caller, {
              context: { request, server },
              buildEInvoice,
            }),
          catch: readFailed,
        }),
      );
      if (opened === null) {
        return Result.err(linkUnavailable());
      }
      return opened;
    },
  );

type OpenInvoiceOptions = {
  context: Parameters<typeof deliverInvoiceLink>[0]["context"];
  buildEInvoice: typeof buildLinkedEInvoice;
};

const openLinkedInvoice = async (
  caller: InvoiceLinkCaller,
  { context, buildEInvoice }: OpenInvoiceOptions,
) => {
  const linked = await caller.scopedDb(
    async (tx) => await loadLinkedInvoiceData(tx, caller),
  );
  if (linked === null) {
    return null;
  }
  const { document } = linked;
  const unavailable = invoiceDocumentError(document);
  if (unavailable !== null) {
    return Result.err(unavailable);
  }
  // The page states the document's text; only its PDF prints the logo.
  const data = buildInvoiceTemplateData(
    invoiceDocumentRenderOptions(document, linked.ledger, null),
  );
  if (data.isErr()) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_not_renderable",
        message: data.error.message,
      }),
    );
  }
  const eInvoice = await buildEInvoice(linked);
  const { invoice } = document;
  const { settlement } = linked;
  const { money } = createInvoiceFormatters({
    currency: invoice.currency,
    locale: invoice.language,
  });
  const { payment } = data.value;
  const payable =
    settlement.kind !== "open" ||
    payment?.status !== "due" ||
    !requestsPayment({
      documentType: invoice.documentType,
      amountMinor: linked.amountDue,
    })
      ? null
      : payment;
  return await deliverInvoiceLink({
    caller,
    workspaceId: invoice.workspaceId,
    delivery: { type: "view" },
    context,
    response: () => ({
      language: invoice.language,
      dir: data.value.dir,
      documentType: invoice.documentType,
      title: data.value.title,
      // Paid, credited in full, or paid beyond what credit notes left: the
      // page says which; an overpayment states the refund the client is owed.
      settlement:
        settlement.kind === "overpaid"
          ? {
              kind: settlement.kind,
              refund: money(settlement.refundAmount),
            }
          : { kind: settlement.kind },
      refunded: linked.refundedAmount > 0 ? money(linked.refundedAmount) : null,
      outstandingAmount: amountDueCents(linked.amountDue),
      seller: data.value.sellerName,
      buyer: data.value.buyer.name,
      meta: data.value.dates.map(({ label, value }) => ({ label, value })),
      // Net, VAT and the total, each with its label in the invoice language;
      // a seller outside VAT states only the total.
      totals: [
        ...(data.value.vatLayout === "vat_payer"
          ? [
              { label: data.value.labels.net, value: data.value.totals.net },
              { label: data.value.labels.vat, value: data.value.totals.vat },
            ]
          : []),
        { label: data.value.labels.total, value: data.value.totals.gross },
      ],
      payment: payable
        ? {
            label: data.value.labels.payment,
            fields: [
              payable.amountDue,
              payable.dueDate,
              // The page shows the account number on its own.
              ...payable.details.filter(
                (field) => field !== payable.accountNumber,
              ),
            ].filter((field) => field !== null),
            accountNumber: payable.accountNumber?.value ?? null,
            qrSvg: payable.qr?.svg ?? null,
          }
        : null,
      files: {
        pdf: { fileName: invoicePdfFileName(invoice) },
        eInvoice:
          eInvoice.isOk() && eInvoice.value !== null
            ? {
                format: eInvoice.value.format,
                fileName: eInvoice.value.fileName,
              }
            : null,
      },
      expiresAt: linked.send.expiresAt.toISOString(),
    }),
  });
};

const handler = createViewInvoiceLink();
export default handler;
