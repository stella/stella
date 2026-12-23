import { type SQL, sql } from "drizzle-orm";

import type { documentCitations } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { OCR_PAGE_SEPARATOR } from "@/api/lib/document-processing-ocr-result";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

import { extractDocumentCitations } from "./extract";
import {
  CITATION_BATCH_SIZE,
  resolveDocumentCitations,
  UNRESOLVED,
} from "./resolve";

type Source = {
  entityId: SafeId<"entity">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  sourceVersionId: SafeId<"entityVersion">;
  citationText: string;
  ocr: boolean;
};

/** Resolve outside the entity lock. Publication shares the search projection's
 * exact extraction timestamp, version set and current-version checks. */
export const prepareDocumentCitations = async (
  jurisdictions: readonly string[],
  source: Source,
  token: TimestampCasToken,
) => {
  const occurrences = extractDocumentCitations({
    text: source.citationText,
    jurisdictions,
  });
  const rows: (Omit<typeof documentCitations.$inferInsert, "extractedAt"> & {
    extractedAt: SQL;
  })[] = [];
  let page = 1;
  let boundary = source.citationText.indexOf(OCR_PAGE_SEPARATOR);
  const hasPages = source.ocr || boundary !== -1;
  for (
    let offset = 0;
    offset < occurrences.length;
    offset += CITATION_BATCH_SIZE
  ) {
    // db-await-in-loop: resolve one bounded batch at a time before locking the matter.
    const chunk = occurrences.slice(offset, offset + CITATION_BATCH_SIZE);
    const batch = await resolveDocumentCitations(chunk);
    if (batch.isErr()) {
      captureError(
        batch.error,
        handlerErrorContext("search.resolveDocumentCitations", {
          entityId: source.entityId,
        }),
      );
    }
    const items = batch.isOk()
      ? batch.value
      : chunk.map((item) => ({ ...item, ...UNRESOLVED }));
    for (const item of items) {
      while (boundary !== -1 && boundary < item.start) {
        page += 1;
        boundary = source.citationText.indexOf(
          OCR_PAGE_SEPARATOR,
          boundary + OCR_PAGE_SEPARATOR.length,
        );
      }
      rows.push({
        organizationId: source.organizationId,
        workspaceId: source.workspaceId,
        entityId: source.entityId,
        entityVersionId: source.sourceVersionId,
        extractedAt: sql`${token}::timestamptz`,
        ordinal: rows.length,
        start: item.start,
        end: item.end,
        rawText: item.rawText,
        page: hasPages ? page : null,
        jurisdiction: item.jurisdiction,
        kind: item.kind,
        identifier: item.kind === "decision" ? item.identifier : null,
        reference: item.kind === "provision" ? item.reference : null,
        eli: item.kind === "provision" ? item.eli : null,
        anchor: item.kind === "provision" ? item.anchor : null,
        resolution: item.resolution,
        decisionId: item.decisionId,
        legislationDocumentId: item.legislationDocumentId,
        readerPath: item.readerPath,
      });
    }
  }
  return rows;
};
