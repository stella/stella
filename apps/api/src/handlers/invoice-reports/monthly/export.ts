import { panic, Result } from "better-result";
import * as v from "valibot";

import { moneyExportSchema } from "@stll/api-contract/billing-money";
import {
  INVOICE_REPORT_FORMATS,
  INVOICE_REPORT_QUERY,
  type InvoiceReport,
} from "@stll/api-contract/invoice-report";
import { classifyFailure } from "@stll/errors";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { buildAccountantArchive } from "@/api/lib/billing/accountant-archive";
import {
  holdInvoiceExportAccess,
  invoiceExportUnavailable,
} from "@/api/lib/billing/invoice-export-access";
import {
  exportOriginalOf,
  invoiceAccountingRecords,
  invoiceExportWorkspaceId,
} from "@/api/lib/billing/invoice-export-records";
import { paidAmountOf } from "@/api/lib/billing/invoice-payments";
import {
  invoiceDocumentError,
  renderInvoiceDocumentPdf,
  UNREADABLE_LOGO,
} from "@/api/lib/billing/invoice-pdf/document";
import { loadInvoiceReport } from "@/api/lib/billing/invoice-report";
import {
  invoiceXmlConflicts,
  invoiceXmlRefusal,
} from "@/api/lib/billing/invoice-xml-review";
import {
  applySettlementToSeller,
  issuedInvoiceSettlementSnapshot,
} from "@/api/lib/billing/settlement-accounts";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { extractLangFromRequest } from "@/api/lib/locale";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { writeS3ObjectWithRetry } from "@/api/lib/s3";
import { callerDownloadSource } from "@/api/lib/s3-presign";

const TTL_SECONDS = 300;

const validatePreview = (report: InvoiceReport, revision: string) => {
  if (report.revision !== revision) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_total_changed",
        message: "The monthly report has changed.",
        hint: "Refresh the monthly preview and use its new revision.",
      }),
    );
  }
  if (report.groups.length === 0) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_export_empty",
        message: "No documents or payments for this month.",
      }),
    );
  }
  return Result.ok(undefined);
};

// permissions-exempt: creates an audited temporary copy of visible billing data only.
const exportMonthlyInvoiceReport = createSafeRootHandler(
  {
    effect: "write",
    moneyResponse: moneyExportSchema,
    contract: "patch",
    contentDelivery: { type: "audited" },
    description:
      "Download a monthly ZIP of accessible invoice PDFs, document, payment and VAT tables, and optional accounting XML by seller and currency. Legacy settlements appear separately in legacy-settlements.csv by record date when present. Current excess payments on selected documents appear in current-excess.csv when present. Use the same month, basis and revision as invoice-reports.monthly.get. Choose none for no XML.",
    permissions: BILLING_MATTER_READ_PERMISSION,
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    access: "write",
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: v.strictObject({
      ...INVOICE_REPORT_QUERY.entries,
      format: v.picklist(INVOICE_REPORT_FORMATS),
      revision: v.pipe(v.string(), v.maxLength(64), v.regex(/^[a-f0-9]{64}$/u)),
    }),
    realtime: noResourceSetUpdates(
      "Temporary download with no change to the invoice list.",
    ),
    aggregateMutation: {
      type: "independent",
      reason:
        "Creates a temporary export and its download audit event without changing the invoices.",
    },
  },
  async function* ({
    safeDb,
    body,
    getActiveWorkspaceIds,
    session,
    user,
    request,
    recordAuditEvent,
    memberRole,
  }) {
    const organizationId = session.activeOrganizationId;
    const workspaceIds = await getActiveWorkspaceIds();
    const result = yield* Result.await(
      safeDb(
        async (tx) =>
          await loadInvoiceReport(tx, {
            organizationId,
            workspaceIds,
            query: body,
          }),
      ),
    );
    const { report, loaded, documents } = yield* result;
    yield* validatePreview(report, body.revision);
    const matters = loaded.requiredWorkspaceIds;
    if (matters === null) {
      return Result.err(invoiceExportUnavailable("report"));
    }
    const access = {
      organizationId,
      userId: user.id,
      memberRole,
      workspaceIds: matters,
    };
    const conflicts = invoiceXmlConflicts(
      body.format,
      [...documents.values()],
      loaded,
    );
    if (conflicts.length > 0) {
      const refusal = yield* Result.await(
        safeDb(
          async (tx) =>
            await invoiceXmlRefusal(tx, {
              conflicts,
              sellers: loaded.sellers,
              request,
              ...access,
            }),
        ),
      );
      return Result.err(refusal);
    }
    const allowed = yield* Result.await(
      safeDb(
        async (tx) => await holdInvoiceExportAccess(tx, access, "prepare"),
      ),
    );
    if (!allowed) {
      return Result.err(invoiceExportUnavailable("report"));
    }
    const records =
      body.format === "none"
        ? []
        : yield* invoiceAccountingRecords({
            ...loaded,
            invoices: [...documents.values()],
          });
    const file = yield* Result.await(
      buildAccountantArchive({
        report,
        records,
        format: body.format,
        lang: extractLangFromRequest(request) === "cs" ? "cs" : "en",
        renderPdf: async (id) => {
          const invoice = documents.get(id) ?? panic("Report document missing");
          const workspaceId = invoiceExportWorkspaceId(invoice);
          const matter = workspaceId && loaded.matters.get(workspaceId);
          if (workspaceId === undefined || !matter) {
            return Result.err(
              new HandlerError({
                status: 404,
                code: "not_found",
                message: "Invoice matter not found",
              }),
            );
          }
          const sellerRow =
            invoice.sellerProfileId === null
              ? null
              : (loaded.sellers.get(invoice.sellerProfileId) ?? null);
          const source = {
            workspaceId,
            matterName: matter.name,
            invoice,
            seller: applySettlementToSeller(
              sellerRow,
              issuedInvoiceSettlementSnapshot(invoice, sellerRow),
            ),
            originalNumber: exportOriginalOf(loaded, invoice)?.number ?? null,
          };
          const error = invoiceDocumentError(source);
          if (error) {
            return Result.err(error);
          }
          const { payments, creditedAmount } =
            loaded.ledger.get(invoice.id) ?? panic("Report ledger missing");
          return await renderInvoiceDocumentPdf({
            loaded: source,
            ledger: { paidAmount: paidAmountOf(payments), creditedAmount },
            unreadableLogo: UNREADABLE_LOGO.refuse,
          });
        },
      }),
    );
    const exportId = Bun.randomUUIDv7();
    const key = `exports/${organizationId}/invoice-reports/${exportId}.zip`;
    const fileName = `invoices-${report.month}-${report.basis}.zip`;
    yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await writeS3ObjectWithRetry(
            { key, contentType: file.contentType, data: file.body },
            { type: "lifecycle-prefix", prefix: "exports/" },
          ),
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 502,
              code: "internal_error",
              message: "The monthly archive could not be stored.",
              cause,
            }),
            "tagged_failure",
          ),
      }),
    );
    const downloadUrl = yield* Result.await(
      safeDb(async (tx) => {
        if (!(await holdInvoiceExportAccess(tx, access, "deliver"))) {
          return null;
        }
        return await auditedPresignDownload({
          readSessionAuthority: ownerSyntheticSessionAuthorityReader,
          tx,
          recordAuditEvent,
          resourceType: AUDIT_RESOURCE_TYPE.REPORT_EXPORT,
          resourceId: exportId,
          userId: user.id,
          source: callerDownloadSource(session),
          s3Key: key,
          s3Keyspace: "exports",
          expiresInSeconds: TTL_SECONDS,
          fileName,
          organizationId,
          workspaceId: null,
          metadata: {
            month: body.month,
            basis: body.basis,
            format: body.format,
            invoiceCount: documents.size,
          },
        });
      }),
    );
    if (downloadUrl === null) {
      return Result.err(invoiceExportUnavailable("report"));
    }
    return Result.ok(
      yield* Result.await(
        deliverFile({
          downloadUrl,
          fileName,
          contentType: file.contentType,
          bytes: file.body,
          owner: {
            organizationId,
            userId: user.id,
            source: {
              type: "stored",
              workspaceId: null,
              requiredWorkspaceIds: matters,
              key,
              keyspace: "exports",
            },
          },
          expiresAt: Temporal.Now.instant()
            .add({ seconds: TTL_SECONDS })
            .toString(),
        }),
      ),
    );
  },
);
export default exportMonthlyInvoiceReport;
