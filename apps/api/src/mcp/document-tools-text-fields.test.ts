import { expect, test } from "bun:test";

import { documentFieldContent } from "@/api/mcp/document-tools";
import { readDocumentDefaultTextFieldSpecs } from "@/api/mcp/document-tools-text-fields";
import { runTextFieldSpecs } from "@/api/mcp/text-field-spec";

type Citation = {
  rawText: string;
  decisionId: string | null;
  eli: string | null;
  readerPath: string | null;
};

const citationOf = (rawText: string): Citation => ({
  rawText,
  decisionId: `decision of ${rawText}`,
  eli: `/eli/${rawText}`,
  readerPath: `/law/${rawText}`,
});

test("a citation names its target only while its words are the document's", () => {
  const payload = {
    name: "Agreement",
    fields: [],
    citations: [citationOf("changed"), citationOf("kept")],
  };
  for (const field of runTextFieldSpecs(
    readDocumentDefaultTextFieldSpecs("ws_1"),
    payload,
  )) {
    field.apply(field.value === "changed" ? "[TEXT_1]" : field.value);
  }

  expect(payload.citations).toEqual([
    { rawText: "[TEXT_1]", decisionId: null, eli: null, readerPath: null },
    citationOf("kept"),
  ]);
});

test("a file's content leaves out what it was called on upload", () => {
  const file = {
    type: "file",
    version: 1,
    id: "019b5f00-0000-7000-8000-000000000001",
    fileName: "Lease agreement.docx",
    mimeType: "application/pdf",
    sizeBytes: 1,
    encrypted: false,
    sha256Hex: "a".repeat(64),
    pdfFileId: null,
  } as const;
  expect(
    documentFieldContent({ ...file, uploadedFileName: "Upload.docx" }),
  ).toEqual(file);
});
