// The mock model's answers when a new file gets its name and its description
// and when a matter's files are put in folders
// (lib/uploads/document-naming, lib/document-understanding and
// handlers/entities/placements/suggest.ts). It answers from the request, so a
// name or a folder a screen shows proves which text reached the model.

import * as v from "valibot";

const STATED_TYPE = /\b(?<docType>Contract|Invoice): (?<title>[^.\n]+)/u;
const STATED_DATE = /\bdated (?<date>\d{4}-\d{2}-\d{2})\b/u;
const NO_STATED_TYPE = "A document that states no type.";

const filingRequestSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    files: v.array(
      v.object({
        entityId: v.string(),
        originalName: v.string(),
        summary: v.nullable(v.string()),
      }),
    ),
  }),
);

const statedIn = (text: string) => {
  const stated = STATED_TYPE.exec(text)?.groups;
  return {
    docType: stated?.["docType"] ?? null,
    title: stated?.["title"] ?? null,
  };
};

/** The "Invoice: <title>" and "dated <ISO date>" of the document. */
const mockDocumentNaming = (request: string) => ({
  date: STATED_DATE.exec(request)?.groups?.["date"] ?? null,
  ...statedIn(request),
});

const mockDocumentDescription = (request: string) => {
  const { docType, title } = statedIn(request);
  return {
    summary:
      docType === null || title === null
        ? NO_STATED_TYPE
        : `${docType}: ${title}.`,
    sections: [],
    documentTypeKey: null,
  };
};

/** One folder for each type the descriptions state; every name stays. */
const mockFilePlacements = (request: string) => ({
  suggestions: v
    .parse(filingRequestSchema, request)
    .files.map(({ entityId, originalName, summary }) => {
      const { docType } = statedIn(summary ?? "");
      return {
        entityId,
        folderPath: docType === null ? "" : `${docType}s`,
        suggestedName: originalName,
        detectedDate: null,
        documentType: docType ?? "Document",
      };
    }),
  deleteFolders: [],
  matter: null,
});

/** Null when the answer asked for is none of the three. */
export const answerDocumentFiling = (
  properties: Record<string, unknown>,
  request: string,
) => {
  if ("docType" in properties) {
    return mockDocumentNaming(request);
  }
  if ("documentTypeKey" in properties) {
    return mockDocumentDescription(request);
  }
  return "deleteFolders" in properties ? mockFilePlacements(request) : null;
};
