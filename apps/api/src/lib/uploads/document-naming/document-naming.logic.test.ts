import { expect, test } from "bun:test";

import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import {
  extensionOf,
  namingPrompt,
} from "@/api/lib/uploads/document-naming/document-naming.logic";

test("a file extension is kept with its dot", () => {
  expect(extensionOf("scan 0042.pdf")).toBe(".pdf");
  expect(extensionOf("Smlouva.docx")).toBe(".docx");
});

test("a name without a file extension has none", () => {
  expect(extensionOf("Smlouva č. 5")).toBe("");
  expect(extensionOf(".env")).toBe("");
  expect(extensionOf("draft.")).toBe("");
});

test("keeps the original name and bounded document excerpt in separate data blocks", () => {
  const name = "Dohoda.pdf";
  const text = "Č".repeat(6000);
  const prompt = namingPrompt(name, `${text}omitted`);
  expect(prompt.split(UNTRUSTED_CONTENT_OPEN)).toHaveLength(3);
  expect(prompt.split(UNTRUSTED_CONTENT_CLOSE)).toHaveLength(3);
  for (const value of [name, text]) {
    expect(prompt).toContain(
      `${UNTRUSTED_CONTENT_OPEN}\n${value}\n${UNTRUSTED_CONTENT_CLOSE}`,
    );
  }
  expect(prompt).not.toContain("omitted");
});
