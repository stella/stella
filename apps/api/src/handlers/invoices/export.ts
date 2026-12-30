import { Result } from "better-result";
import * as v from "valibot";

import { moneyExportSchema } from "@stll/api-contract/billing-money";
import { INVOICE_EXPORT_FORMATS } from "@stll/api-contract/invoice-report";
import { InvoiceExportUnsupportedError } from "@stll/invoicing";
import { withBillingRead } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { buildInvoiceExportFile } from "@/api/lib/billing/invoice-export-file";
import {
  invoiceAccountingRecords,
  loadInvoiceExport,
  MAX_EXPORT_INVOICES,
  validateInvoiceSelection,
} from "@/api/lib/billing/invoice-export-records";
import {
  invoiceXmlConflicts,
  invoiceXmlRefusal,
} from "@/api/lib/billing/invoice-xml-review";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  deliverFile,
  fileDeliveryRestTextInput,
} from "@/api/lib/file-delivery/delivery";
import { extractLangFromRequest } from "@/api/lib/locale";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { writeS3ObjectWithRetry } from "@/api/lib/s3";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

const EXPORT_URL_TTL_SECONDS = 300;

const exportInvoicesBody = v.object({
  ...fileDeliveryRestTextInput,
  format: v.pipe(
    v.picklist(INVOICE_EXPORT_FORMATS),
    v.description(
      "xlsx: one row per invoice; xlsx_lines: one row per invoice line; xlsx_payments: active payments and refunds with legacy settlements identified; pohoda, money_s3, flexibee: accounting import XML; isdoc: ISDOC 6.0.2; ubl: UBL 2.1 e-invoices per EN 16931; peppol_sk: Peppol BIS Billing 3.0 for Slovak sellers; ksef_fa3: Polish KSeF FA(3) e-invoices (isdoc, ubl, peppol_sk and ksef_fa3 are a zip for several invoices); eso9: ESO9 import sheet; ledes_1998b: LEDES 1998B e-billing file",
    ),
  ),
  invoiceIds: v.optional(
    v.pipe(
      v.array(resourceIdSchema("invoice")),
      v.minLength(1),
      v.maxLength(MAX_EXPORT_INVOICES),
      v.description(
        "Issued invoices to export; omit to export every issued invoice in the matter",
      ),
    ),
  ),
});

// permissions-exempt: the export is a temporary copy of issued invoices the
// caller can already read in this matter; nothing in the matter changes.
export const createInvoicesExport = (writeObject = writeS3ObjectWithRetry) =>
  createSafeHandler(
    {
      effect: "write",
      moneyResponse: moneyExportSchema,
      contract: "patch",
      contentDelivery: { type: "audited" },
      description:
        "Export a matter's issued invoices, advance invoices and credit notes (drafts and void invoices excluded) as a spreadsheet, an accounting import file (POHODA, Money S3, ABRA Flexi, ESO9), ISDOC, UBL (EN 16931), Peppol BIS Billing 3.0 for Slovak sellers or Polish KSeF FA(3) e-invoices, or a LEDES 1998B e-billing file. Pass invoiceIds to export a selection; one export holds at most 500 invoices. Refused when a format cannot hold the data. Returns file metadata and a short-lived download URL.",
      permissions: withBillingRead({ workspace: ["read"] }),
      accountAccess: ACCOUNT_ACCESS.sandbox,
      featureAccess: { featureId: "time-billing", type: "required" },
      access: "write",
      mcp: {
        type: "capability",
        reason: "billing_admin",
        consumesServices: false,
      },
      params: workspaceParams({}),
      body: exportInvoicesBody,
      realtime: noResourceSetUpdates(
        "Stores a generated export download; nothing a web view lists changes.",
      ),
      aggregateMutation: {
        type: "independent",
        reason:
          "Reads issued invoices and writes only a temporary export object and its download audit event; no matter or invoice row changes.",
      },
    },
    async function* ({
      safeDb,
      workspaceId,
      session,
      user,
      body,
      request,
      recordAuditEvent,
      memberRole,
    }) {
      const organizationId = session.activeOrganizationId;
      const loaded = yield* Result.await(
        safeDb(
          async (tx) =>
            await loadInvoiceExport(tx, {
              organizationId,
              workspaceId,
              invoiceIds: body.invoiceIds,
            }),
        ),
      );
      const selected = yield* validateInvoiceSelection(loaded, body.invoiceIds);
      const conflicts = invoiceXmlConflicts(
        body.format,
        selected.invoices,
        selected.sellers,
      );
      if (conflicts.length > 0) {
        const refusal = yield* Result.await(
          safeDb(
            async (tx) =>
              await invoiceXmlRefusal(tx, {
                conflicts,
                sellers: loaded.sellers,
                request,
                organizationId,
                userId: user.id,
                memberRole,
                workspaceIds: [
                  ...new Set([workspaceId, ...loaded.matters.keys()]),
                ],
              }),
          ),
        );
        return Result.err(refusal);
      }
      const records = yield* invoiceAccountingRecords(selected);
      const file = yield* Result.await(
        buildInvoiceExportFile({
          format: body.format,
          ledger: loaded.ledger,
          records,
          lang: extractLangFromRequest(request) === "cs" ? "cs" : "en",
          packageId: `stella-${Bun.randomUUIDv7()}`,
        }).then((built) =>
          built.mapError(
            (error) =>
              new HandlerError({
                status: 409,
                ...(InvoiceExportUnsupportedError.is(error)
                  ? { code: "invoice_export_advance_deduction_unsupported" }
                  : {}),
                message: error.message,
                hint: "Choose another format, or export the invoices this format cannot hold separately.",
              }),
          ),
        ),
      );

      // A matter-wide export stays one even when it holds a single invoice.
      const single =
        body.invoiceIds?.length === 1 && records.length === 1
          ? records[0]
          : undefined;
      const stem = single
        ? `invoice-${single.number}`
        : `invoices-${loaded.matter?.reference ?? workspaceId}`;
      const fileName = sanitizeFilenamePreservingExtension(
        `${stem}-${body.format.replaceAll("_", "-")}.${file.extension}`,
      );
      const key = `exports/${organizationId}/${workspaceId}/invoices/${Bun.randomUUIDv7()}.${file.extension}`;
      yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await writeObject(
              { contentType: file.contentType, data: file.body, key },
              { type: "lifecycle-prefix", prefix: "exports/" },
            ),
          catch: (cause) =>
            new HandlerError({
              status: 502,
              code: "internal_error",
              message: "The invoice export could not be stored.",
              cause,
            }),
        }),
      );
      const downloadUrl = yield* Result.await(
        safeDb(async (tx) => {
          const access = await holdMemberAccessOnTx(tx, {
            organizationId,
            userId: user.id,
            workspaceIds: [workspaceId],
          });
          if (
            access.type !== "held" ||
            !access.workspaceIds.includes(workspaceId)
          ) {
            return null;
          }
          return await auditedPresignDownload({
            readSessionAuthority: ownerSyntheticSessionAuthorityReader,
            tx,
            recordAuditEvent,
            resourceType: single
              ? AUDIT_RESOURCE_TYPE.INVOICE
              : AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: single ? single.id : workspaceId,
            userId: user.id,
            source: callerDownloadSource(session),
            s3Key: key,
            s3Keyspace: "exports",
            expiresInSeconds: EXPORT_URL_TTL_SECONDS,
            fileName,
            organizationId,
            workspaceId,
            metadata: { format: body.format, invoiceCount: records.length },
          });
        }),
      );
      if (downloadUrl === null) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Invoice not found",
          }),
        );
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
                requiredWorkspaceIds: [],
                key,
                keyspace: "exports",
              },
            },
            contentType: file.contentType,
            bytes: file.body,
            includeText: body.includeText,
            textCursor: body.textCursor,
            expiresAt: Temporal.Now.instant()
              .add({ seconds: EXPORT_URL_TTL_SECONDS })
              .toString(),
          }),
        ),
      );
    },
  );

const exportInvoices = createInvoicesExport();

export default exportInvoices;
