import { panic, Result } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import { entityVersions, fields } from "@/api/db/schema";
import { createDocumentCompareGenerator } from "@/api/handlers/documents/compare";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { resolveDocxEditAuthorName } from "@/api/lib/entity-versions/resolve-docx-edit-author-name";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { withTimeout } from "@/api/lib/with-timeout";
import {
  COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION,
  handleCompareDocumentsDownloadTool,
} from "@/api/mcp/document-compare-tool";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mcpToolArgs } from "@/api/tests/helpers/mcp-tool-args";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import type { seedEntityReadScaling } from "./entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;
const REDLINE_FIXTURE_EXPIRY = "2099-01-01T00:00:00.000Z";

/** Compare one fixed pair against both matter sizes, with object storage replaced in the fixture. */
export const measureCompareDocumentsDownload = async ({
  db,
  organizationId,
  propertyIds,
  safeDb,
  userId,
  versionEntityId,
  workspaceId,
}: ReadFixture) => {
  const versions = await db
    .select({ id: entityVersions.id })
    .from(entityVersions)
    .where(eq(entityVersions.entityId, versionEntityId))
    .orderBy(asc(entityVersions.versionNumber), asc(entityVersions.id))
    .limit(2);
  const [base, target] = versions;
  const propertyId = propertyIds.at(0);
  if (!base || !target || !propertyId) {
    return panic(
      "Document comparison scaling requires two versions and a property",
    );
  }

  const bytes = await minimalDocx("<w:p><w:r><w:t>Agreement</w:t></w:r></w:p>");
  const scanned = testDocxFile(bytes);
  const fileName = "Agreement.docx";
  await db
    .update(fields)
    .set({
      content: {
        version: 1,
        type: "file",
        id: createSafeId<"userFile">(),
        fileName,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: bytes.byteLength,
        encrypted: false,
        sha256Hex: sha256Hex(bytes),
        pdfFileId: null,
      },
    })
    .where(
      and(
        eq(fields.propertyId, propertyId),
        inArray(fields.entityVersionId, [base.id, target.id]),
      ),
    );

  const scopedDb: ScopedDb = async (work) => (await safeDb(work)).unwrap();
  const context = asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: [workspaceId],
    organizationId,
    recordAuditEvent: async () => await Promise.resolve(),
    safeDb,
    scopedDb,
    userId,
  });
  const compare = createDocumentCompareGenerator({
    applyDisposition: async (file) => await Promise.resolve(file),
    compareDocx: async () =>
      await Promise.resolve(
        Result.ok({
          buffer: scanned.bytes,
          changes: [],
          compatibility: { status: "standard-ooxml" },
          verification: { status: "verified" },
          unsupported: [],
        }),
      ),
    createEntityVersionFromBuffer: () =>
      panic("A download must not save a version"),
    readEntityVersionFile: async () =>
      await Promise.resolve(Result.ok(scanned)),
    readFileHandler: () => panic("A download must not read a saved redline"),
    deliverTemporaryRedline: async (options) =>
      Result.ok(
        (
          await deliverFile({
            bytes: options.bytes,
            fileName: options.fileName,
            contentType: DOCX_MIME_TYPE,
            downloadUrl: "https://files.example.org/scaling/Agreement.docx",
            expiresAt: REDLINE_FIXTURE_EXPIRY,
            owner: {
              organizationId: options.organizationId,
              userId: options.userId,
              rights: options.rights,
              source: {
                type: "temporary",
                uploadId: createSafeId<"fileComparisonUpload">(),
                workspaceId: options.sourceWorkspaceId,
              },
            },
          })
        ).unwrap(),
      ),
    resolveDocxEditAuthorName,
    withTimeout,
  });

  return await runWithMeasuredQueryCounter(async (counter) => {
    const response = await handleCompareDocumentsDownloadTool(
      {
        args: mcpToolArgs(COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION, {
          source: {
            type: "versions",
            document_id: versionEntityId,
            base_version_id: base.id,
            target_version_ids: [target.id],
          },
          base_tracked_changes: "keep",
          target_tracked_changes: "keep",
        }),
        context,
      },
      {
        compare,
        runFileComparison: () =>
          panic("Expected a comparison of stored versions"),
      },
    );
    if (
      response.status !== "success" ||
      response.data.results.at(0)?.status !== "downloadable"
    ) {
      return panic(
        "Document comparison scaling requires a downloadable result",
      );
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response.data)),
      rows: response.data.results.length,
    };
  });
};
