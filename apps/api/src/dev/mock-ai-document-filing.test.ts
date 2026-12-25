import { expect, test } from "bun:test";
import * as v from "valibot";

import { answerDocumentFiling } from "@/api/dev/mock-ai-document-filing";
import { suggestionsAIOutputSchema } from "@/api/handlers/entities/placements/suggest";
import {
  describeDocumentPrompt,
  documentDescriptionOutputSchema,
} from "@/api/lib/document-understanding/description-layer";
import {
  documentNamingSchema,
  namingPrompt,
} from "@/api/lib/uploads/document-naming/document-naming.logic";

const TEXT = "Invoice: Oak boards.\nThis invoice is dated 2030-01-05.";
const UNTYPED = "Call back.";

const nameOf = (text: string) =>
  v.parse(
    documentNamingSchema,
    answerDocumentFiling(
      documentNamingSchema.entries,
      namingPrompt("scan-1.docx", text),
    ),
  );
const summaryOf = (text: string) =>
  v.parse(
    documentDescriptionOutputSchema,
    answerDocumentFiling(
      documentDescriptionOutputSchema.entries,
      describeDocumentPrompt({
        documentTypes: { type: "listed", types: [] },
        fileName: "scan-1.docx",
        structure: null,
        text,
      }).prompt,
    ),
  ).summary;

test("a new file takes its name and description from its own text", () => {
  expect(nameOf(TEXT)).toEqual({
    date: "2030-01-05",
    docType: "Invoice",
    title: "Oak boards",
  });
  expect(nameOf(UNTYPED)).toEqual({ date: null, docType: null, title: null });
  expect(summaryOf(TEXT)).toBe("Invoice: Oak boards.");
  expect(summaryOf(UNTYPED)).toBe("A document that states no type.");
});

test("a file goes where its description says, never where its name does", () => {
  const file = (entityId: string, summary: string | null) => ({
    entityId,
    originalName: "Invoice: copy.docx",
    summary,
  });
  const { suggestions } = v.parse(
    suggestionsAIOutputSchema,
    answerDocumentFiling(
      suggestionsAIOutputSchema.entries,
      JSON.stringify({
        files: [
          file("described", summaryOf(TEXT)),
          file("untyped", summaryOf(UNTYPED)),
          file("undescribed", null),
        ],
      }),
    ),
  );
  expect(
    suggestions.map(({ entityId, folderPath }) => [entityId, folderPath]),
  ).toEqual([
    ["described", "Invoices"],
    ["untyped", ""],
    ["undescribed", ""],
  ]);
});

test("another request is left to the other answers", () => {
  expect(answerDocumentFiling({ tier: {} }, TEXT)).toBeNull();
});
