/**
 * `formerNames` came to the document types with the column
 * `document_types.former_names`. An earlier server does not name it, and one
 * may answer while a release rolls out. Drop this module once no server of an
 * earlier release can answer.
 */

import type { WebApiRoutes } from "@/lib/api-contract";

type DocumentTypesAnswer =
  WebApiRoutes["document-types"]["get"]["response"][200];

type DocumentType = DocumentTypesAnswer["items"][number];

type EarlierDocumentType = Omit<DocumentType, "formerNames"> &
  Partial<Pick<DocumentType, "formerNames">>;

/** The earlier server keeps no former names, so a type has none. */
export const withFormerNames = (
  items: readonly EarlierDocumentType[],
): DocumentType[] =>
  items.map(({ formerNames = [], ...type }) => ({ ...type, formerNames }));
