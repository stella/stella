/**
 * Download one review run as an issues table: a row per finding with the
 * draft's position, the precedent's position, the impact for the reviewed
 * side, the recommendation and the proposed wording. Synchronous like the
 * view export: a run holds at most a few dozen findings.
 */

import { panic, Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";
import * as v from "valibot";

import { REVIEW_EXPORT_FORMATS } from "@stll/api-contract/document-review";
import { DOCX_MIME_TYPE, XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  documentReviewFindings,
  documentReviewRuns,
  entities,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { boundedAll } from "@/api/lib/db/bounded-all";
import {
  buildIssuesTableRows,
  describeIssuesTableBasis,
  ISSUES_TABLE_COLUMNS,
  renderIssuesTableDocx,
} from "@/api/lib/document-review/issues-table";
import {
  basisReferenceWorkspaceIds,
  readReferencePassageTexts,
  referencePassageIds,
} from "@/api/lib/document-review/reference-passages";
import {
  basisForReader,
  findingForReader,
  readableReferenceWorkspaces,
} from "@/api/lib/document-review/reference-visibility";
import { DOCUMENT_REVIEW_FINDINGS_PER_RUN_MAX } from "@/api/lib/document-review/run-contract";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import {
  buildCsvExport,
  buildXlsxExport,
  sanitizeSpreadsheetCell,
} from "@/api/lib/views/table-export";
import type { ExportTableInput } from "@/api/lib/views/table-export";

type IssuesTableFormat = (typeof REVIEW_EXPORT_FORMATS)[number];

const CONTENT_TYPE = {
  xlsx: XLSX_MIME_TYPE,
  docx: DOCX_MIME_TYPE,
  csv: "text/csv; charset=utf-8",
} as const satisfies Record<IssuesTableFormat, string>;

const FILE_SUFFIX = " - review issues";
const WORKSHEET_NAME = "Issues";

// Document names usually keep their upload extension; the export gets its own.
const withoutExtension = (name: string): string => {
  const lastDot = name.lastIndexOf(".");
  return lastDot <= 0 ? name : name.slice(0, lastDot);
};

const config = {
  transport: {
    type: "file-response",
    response: { mediaTypes: Object.values(CONTENT_TYPE) },
    alternative: {
      type: "none",
      reason:
        "Only the review download renders the issues table as a document, spreadsheet or CSV.",
    },
  },
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: { type: "audited" },
  description:
    "Download a document review run as an issues table (XLSX, DOCX or CSV).",
  permissions: { workspace: ["read"] },
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({ runId: resourceIdSchema("documentReviewRun") }),
  query: v.object({ format: v.picklist([...REVIEW_EXPORT_FORMATS]) }),
} satisfies WorkspaceHandlerConfig;

const exportDocumentReviewRun = createSafeHandler(
  config,
  async function* ({ params, query, recordAuditEvent, safeDb, workspaceId }) {
    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const runs = await tx
          .select({
            id: documentReviewRuns.id,
            basis: documentReviewRuns.basis,
            targetName: entities.name,
          })
          .from(documentReviewRuns)
          .innerJoin(entities, eq(entities.id, documentReviewRuns.entityId))
          .where(
            and(
              eq(documentReviewRuns.id, params.runId),
              eq(documentReviewRuns.workspaceId, workspaceId),
            ),
          )
          .limit(1);
        const run = runs.at(0);
        if (run === undefined) {
          return null;
        }
        const findings = await boundedAll({
          invariant:
            "DOCUMENT_REVIEW_FINDINGS_PER_RUN_MAX (handlers/document-reviews/create-run.ts)",
          max: DOCUMENT_REVIEW_FINDINGS_PER_RUN_MAX,
          table: "document_review_findings",
          query: (limit) =>
            tx
              .select({
                positionTitle: documentReviewFindings.positionTitle,
                payload: documentReviewFindings.payload,
                decision: documentReviewFindings.decision,
              })
              .from(documentReviewFindings)
              .where(
                and(
                  eq(documentReviewFindings.runId, params.runId),
                  eq(documentReviewFindings.workspaceId, workspaceId),
                ),
              )
              .orderBy(
                asc(documentReviewFindings.createdAt),
                asc(documentReviewFindings.id),
              )
              .limit(limit),
        });

        // The precedent column quotes reference passages. Read through this
        // caller's own transaction, so a passage from a matter they cannot open
        // is absent from the export rather than copied into it.
        const passageTextById = await readReferencePassageTexts(
          tx,
          referencePassageIds(
            run.basis.playbook.definitionSnapshot.positions.items,
          ),
        );
        return { run, findings, passageTextById };
      }),
    );
    if (loaded === null) {
      return Result.err(
        new HandlerError({ status: 404, message: "Review run not found" }),
      );
    }
    const { run, findings, passageTextById } = loaded;
    const readable = yield* readableReferenceWorkspaces({
      safeDb,
      basis: run.basis,
    });
    const runSources = basisReferenceWorkspaceIds(run.basis);
    const basis = basisForReader(run.basis, readable);
    const rows = buildIssuesTableRows({
      basis,
      passageTextById,
      findings: findings.map(({ positionTitle, decision, payload }) => ({
        positionTitle,
        decision,
        payload: {
          finding: findingForReader(payload.finding, {
            runSources,
            readable,
          }),
        },
      })),
    });
    const exportName = `${withoutExtension(run.targetName)}${FILE_SUFFIX}`;
    const table: ExportTableInput = {
      columns: ISSUES_TABLE_COLUMNS.map(({ header }) => ({ header })),
      rows: rows.map((row) =>
        ISSUES_TABLE_COLUMNS.map(({ key }) => ({
          type: "text" as const,
          value: sanitizeSpreadsheetCell(row[key]),
          style: "default" as const,
        })),
      ),
    };

    let body: string | ArrayBuffer;
    switch (query.format) {
      case "csv":
        body = buildCsvExport(table);
        break;
      case "xlsx":
        body = await buildXlsxExport({
          ...table,
          worksheetName: WORKSHEET_NAME,
        });
        break;
      case "docx":
        body = await renderIssuesTableDocx({
          title: exportName,
          basisLine: describeIssuesTableBasis(basis),
          rows,
        });
        break;
      default:
        query.format satisfies never;
        return panic(`Unhandled format: ${String(query.format)}`);
    }

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DOWNLOAD,
          resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN,
          resourceId: run.id,
          metadata: { format: query.format, rowCount: rows.length },
        });
      }),
    );

    return Result.ok(
      secureDocumentResponse({
        body,
        contentType: CONTENT_TYPE[query.format],
        disposition: "attachment",
        fileName: sanitizeFilename(`${exportName}.${query.format}`),
      }),
    );
  },
);

export default exportDocumentReviewRun;
