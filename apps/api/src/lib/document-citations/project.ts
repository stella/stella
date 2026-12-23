import { type SQL, sql } from "drizzle-orm";

import type {
  documentCitations,
  DocumentCitationStatus,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { OCR_PAGE_SEPARATOR } from "@/api/lib/document-processing-ocr-result";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

import { extractDocumentCitations, MAX_DOCUMENT_CITATIONS } from "./extract";
import {
  CITATION_BATCH_SIZE,
  NOT_CHECKED,
  resolveDocumentCitations,
} from "./resolve";

type Source = {
  entityId: SafeId<"entity">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  sourceVersionId: SafeId<"entityVersion">;
  citationText: string;
  paged: boolean;
};

export type PreparedDocumentCitationRow = Omit<
  typeof documentCitations.$inferInsert,
  "extractedAt"
> & {
  extractedAt: SQL;
};

export type PreparedDocumentCitations = {
  rows: PreparedDocumentCitationRow[];
  citationsStatus: DocumentCitationStatus;
};

type PrepareOptions = {
  caseLawDb?: CaseLawPublicReadDb;
  legislationDb?: LegislationReadDb;
  limit?: number;
};

/** Resolve outside the entity lock. Publication shares the search projection's
 * exact extraction timestamp, version set and current-version checks. */
const citationStateOf = ({
  lookupFailed,
  truncated,
  count,
}: {
  lookupFailed: boolean;
  truncated: boolean;
  count: number;
}): DocumentCitationStatus => {
  if (lookupFailed) {
    return "failed";
  }
  if (truncated) {
    return "maximum_reached";
  }
  return count === 0 ? "none_found" : "indexed";
};

export const prepareDocumentCitations = async (
  jurisdictions: readonly string[],
  source: Source,
  token: TimestampCasToken,
  {
    caseLawDb,
    legislationDb,
    limit = MAX_DOCUMENT_CITATIONS,
  }: PrepareOptions = {},
): Promise<PreparedDocumentCitations> => {
  const { occurrences, truncated } = extractDocumentCitations({
    text: source.citationText,
    jurisdictions,
    limit,
  });
  const rows: PreparedDocumentCitationRow[] = [];
  let page = 1;
  let boundary = source.citationText.indexOf(OCR_PAGE_SEPARATOR);
  const hasPages = source.paged || boundary !== -1;
  let lookupFailed = false;

  for (
    let offset = 0;
    offset < occurrences.length;
    offset += CITATION_BATCH_SIZE
  ) {
    const chunk = occurrences.slice(offset, offset + CITATION_BATCH_SIZE);
    let items: Awaited<
      ReturnType<typeof resolveDocumentCitations>
    > extends infer R
      ? R extends { status: "ok"; value: infer V }
        ? V
        : never
      : never;
    if (lookupFailed) {
      items = chunk.map((item) => ({ ...item, ...NOT_CHECKED }));
    } else {
      const batch = await resolveDocumentCitations(chunk, {
        ...(caseLawDb === undefined ? {} : { caseLawDb }),
        ...(legislationDb === undefined ? {} : { legislationDb }),
      });
      if (batch.isErr()) {
        lookupFailed = true;
        captureError(
          batch.error,
          handlerErrorContext("search.resolveDocumentCitations", {
            entityId: source.entityId,
          }),
        );
        items = chunk.map((item) => ({ ...item, ...NOT_CHECKED }));
      } else {
        items = batch.value;
      }
    }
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
      });
    }
  }

  const citationsStatus = citationStateOf({
    lookupFailed,
    truncated,
    count: rows.length,
  });

  return { rows, citationsStatus };
};
