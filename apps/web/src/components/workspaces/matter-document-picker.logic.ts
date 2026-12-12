import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";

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

export const filterVisibleDocuments = <T extends MatterDocument>(
  files: readonly T[],
  search: string,
) => {
  const matches = createSearchQueryMatcher(search);
  return pickableDocuments(files)
    .filter((file) => matches(file.name ?? file.fileName))
    .slice(0, MAX_VISIBLE_DOCUMENTS);
};
