import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { documentCitations, extractedContent, fields } from "@/api/db/schema";
import listEntityCitations from "@/api/handlers/entities/citations/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

const PAGE_SIZE = 10;
const RAW_TEXT = "21 Cdo 1234/2020";
const EXTRACTED_AT = new Date("2026-01-02T03:04:05.678Z");

/**
 * One page of a document's citations. The document holds one citation more
 * than the fixture's size, so the page continues at either size.
 */
export const measureDocumentCitations = async ({
  db,
  organizationId,
  propertyIds,
  rows,
  safeDb,
  size,
  userId,
  workspaceId,
}: ReadFixture) => {
  const { id: entityId, versionId } =
    rows.at(0) ?? panic("Citation scaling requires a document");
  const propertyId =
    propertyIds.at(0) ?? panic("Citation scaling requires a property");
  const sourceField = and(
    eq(fields.entityVersionId, versionId),
    eq(fields.propertyId, propertyId),
  );
  const [replaced] = await db.select().from(fields).where(sourceField);
  if (replaced === undefined) {
    return panic("Citation scaling requires the document's first field");
  }
  const sourceFileId = Bun.randomUUIDv7();
  const sourceSha256Hex = "a".repeat(64);
  try {
    await db
      .update(fields)
      .set({
        content: {
          version: 1,
          type: "file",
          id: sourceFileId,
          fileName: "judgment.pdf",
          mimeType: PDF_MIME_TYPE,
          sizeBytes: 1,
          encrypted: true,
          sha256Hex: sourceSha256Hex,
          pdfFileId: null,
        },
      })
      .where(sourceField);
    await db.insert(extractedContent).values({
      entityId,
      organizationId,
      workspaceId,
      sourceEntityVersionId: versionId,
      sourceFieldId: replaced.id,
      sourceFileId,
      sourceSha256Hex,
      ciphertext: Buffer.from("text"),
      iv: Buffer.from("iv"),
      charCount: RAW_TEXT.length,
      citationsOutcome: "indexed",
      extractedAt: EXTRACTED_AT,
    });
    await db.insert(documentCitations).values(
      Array.from({ length: size + 1 }, (_, ordinal) => ({
        organizationId,
        workspaceId,
        entityId,
        entityVersionId: versionId,
        extractedAt: EXTRACTED_AT,
        ordinal,
        start: 0,
        end: RAW_TEXT.length,
        rawText: RAW_TEXT,
        kind: "decision" as const,
        identifier: { type: "case-number" as const, value: RAW_TEXT },
        resolution: "unresolved" as const,
      })),
    );
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listEntityCitations.handler(
        asTestRaw<Parameters<typeof listEntityCitations.handler>[0]>({
          workspaceId,
          user: { id: userId },
          session: { activeOrganizationId: organizationId },
          memberRole: sessionMemberRole("owner"),
          params: { entityId },
          query: { limit: PAGE_SIZE },
          safeDb,
          request: new Request("https://example.test/v1/entities/citations"),
          route:
            "/v1/entities/:workspaceId/entity/:entityId/citations" satisfies ApiRoutePath,
        }),
      );
      if (response instanceof HttpStatusResponse || !response.hasMore) {
        return panic("Citation scaling requires a page that continues");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.items.length,
      };
    });
  } finally {
    await db
      .delete(documentCitations)
      .where(eq(documentCitations.entityId, entityId));
    await db
      .delete(extractedContent)
      .where(eq(extractedContent.entityId, entityId));
    await db
      .update(fields)
      .set({ content: replaced.content })
      .where(sourceField);
  }
};
