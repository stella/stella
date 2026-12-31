import { Result } from "better-result";
import * as v from "valibot";

import { moneyExportSchema } from "@stll/api-contract/billing-money";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import {
  holdInvoiceExportAccess,
  invoiceExportUnavailable,
} from "@/api/lib/billing/invoice-export-access";
import {
  invoiceDocumentError,
  invoicePdfFileName,
  loadedInvoiceLedger,
  loadInvoiceDocument,
  renderInvoiceDocumentPdf,
  UNREADABLE_LOGO,
} from "@/api/lib/billing/invoice-pdf/document";
import type { InvoicePdfRenderer } from "@/api/lib/billing/invoice-pdf/document";
import { renderInvoiceWithTypst } from "@/api/lib/billing/invoice-pdf/typst/render-typst";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  deliverFile,
  fileDeliveryRestTextQuery,
} from "@/api/lib/file-delivery/delivery";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { writeS3ObjectWithRetry } from "@/api/lib/s3";
import { callerDownloadSource } from "@/api/lib/s3-presign";

const EXPORT_URL_TTL_SECONDS = 300;

const config = {
  effect: "write",
  moneyResponse: moneyExportSchema,
  contract: "patch",
  contentDelivery: { type: "audited" },
  description:
    "Download an invoice, advance invoice or credit note as PDF, including its parties, lines, VAT breakdown and payment QR. Drafts have no document number. Returns file metadata and a short-lived download URL. Use includeText for bounded extracted text.",
  permissions: BILLING_MATTER_READ_PERMISSION,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  access: "write",
  mcp: {
    type: "capability",
    reason: "billing_admin",
    consumesServices: false,
  },
  params: workspaceParams({ invoiceId: resourceIdSchema("invoice") }),
  query: v.strictObject(fileDeliveryRestTextQuery),
  realtime: noResourceSetUpdates(
    "Stores a generated PDF download; nothing a web view lists changes.",
  ),
} satisfies WorkspaceHandlerConfig;

// permissions-exempt: rendering a temporary copy needs the same matter read
// permission as the invoice; it does not modify the invoice.
export const createInvoicePdfExport = (
  writeObject = writeS3ObjectWithRetry,
  renderInvoice: InvoicePdfRenderer = renderInvoiceWithTypst,
) =>
  createSafeHandler(
    config,
    async function* ({
      query: { includeText, textCursor },
      safeDb,
      workspaceId,
      session,
      params,
      user,
      recordAuditEvent,
      memberRole,
    }) {
      const organizationId = session.activeOrganizationId;
      const access = {
        organizationId,
        userId: user.id,
        memberRole,
        workspaceIds: [workspaceId],
      };
      const loaded = yield* Result.await(
        safeDb(async (tx) => {
          if (!(await holdInvoiceExportAccess(tx, access, "prepare"))) {
            return null;
          }
          return await loadInvoiceDocument(tx, {
            organizationId,
            workspaceId,
            invoiceId: params.invoiceId,
          });
        }),
      );
      if (!loaded) {
        return Result.err(invoiceExportUnavailable("invoice"));
      }
      const unavailable = invoiceDocumentError(loaded);
      if (unavailable !== null) {
        return Result.err(unavailable);
      }
      const delivery = { ...access, workspaceIds: loaded.requiredWorkspaceIds };
      const body = yield* Result.await(
        renderInvoiceDocumentPdf({
          loaded,
          ledger: loadedInvoiceLedger(loaded),
          unreadableLogo: UNREADABLE_LOGO.refuse,
          renderInvoice,
        }),
      );
      const fileName = invoicePdfFileName(loaded.invoice);
      const key = `exports/${organizationId}/${workspaceId}/invoices/${loaded.invoice.id}/${Bun.randomUUIDv7()}.pdf`;
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await writeObject(
              { contentType: PDF_MIME_TYPE, data: body, key },
              { type: "lifecycle-prefix", prefix: "exports/" },
            ),
          catch: (cause) =>
            new HandlerError({
              status: 502,
              code: "internal_error",
              message: "The invoice PDF could not be stored.",
              cause,
            }),
        }),
      );
      const downloadUrl = yield* Result.await(
        safeDb(async (tx) => {
          if (!(await holdInvoiceExportAccess(tx, delivery, "deliver"))) {
            return null;
          }
          return await auditedPresignDownload({
            readSessionAuthority: ownerSyntheticSessionAuthorityReader,
            tx,
            recordAuditEvent,
            resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
            resourceId: loaded.invoice.id,
            userId: user.id,
            source: callerDownloadSource(session),
            s3Key: key,
            s3Keyspace: "exports",
            expiresInSeconds: EXPORT_URL_TTL_SECONDS,
            fileName,
            organizationId,
            workspaceId,
            metadata: { format: "pdf" },
          });
        }),
      );
      if (downloadUrl === null) {
        return Result.err(invoiceExportUnavailable("invoice"));
      }
      return Result.ok(
        yield* Result.await(
          deliverFile({
            downloadUrl,
            fileName,
            owner: {
              organizationId,
              userId: user.id,
              source: {
                type: "stored",
                workspaceId,
                requiredWorkspaceIds: delivery.workspaceIds,
                key,
                keyspace: "exports",
              },
            },
            contentType: PDF_MIME_TYPE,
            bytes: body,
            includeText,
            textCursor,
            expiresAt: Temporal.Now.instant()
              .add({ seconds: EXPORT_URL_TTL_SECONDS })
              .toString(),
          }),
        ),
      );
    },
  );

export default createInvoicePdfExport();
