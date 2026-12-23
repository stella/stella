import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Temporal } from "@stll/time";

const MAX_VISIBLE_DOCUMENTS = 30;

type MatterDocument = {
  entityId: string;
  fileName: string;
  mimeType: string;
  name?: string | null;
};

/** The matter's documents a picker offers: the ones stored as DOCX or PDF. */
export const pickableDocuments = <T extends MatterDocument>(
  files: readonly T[],
) =>
  files.filter(
    (file) =>
      file.mimeType === DOCX_MIME_TYPE || file.mimeType === PDF_MIME_TYPE,
  );

type UploadedDocument = { entityId: string; uploadedAt: string };

/** The documents of the matter added after one of them, by their ids. */
export const documentsAddedAfter = (
  files: readonly UploadedDocument[],
  entityId: string | null,
): ReadonlySet<string> => {
  const reference = files.find((file) => file.entityId === entityId);
  if (reference === undefined) {
    return new Set();
  }
  const cutoff = Temporal.Instant.from(reference.uploadedAt);
  return new Set(
    files
      .filter(
        (file) =>
          Temporal.Instant.compare(
            Temporal.Instant.from(file.uploadedAt),
            cutoff,
          ) > 0,
      )
      .map((file) => file.entityId),
  );
};

export const filterVisibleDocuments = <T extends MatterDocument>(
  files: readonly T[],
  search: string,
) => {
  const matches = createSearchQueryMatcher(search);
  return pickableDocuments(files)
    .filter((file) => matches(file.name ?? file.fileName))
    .slice(0, MAX_VISIBLE_DOCUMENTS);
};
