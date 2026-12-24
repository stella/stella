import { expect, test } from "bun:test";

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
