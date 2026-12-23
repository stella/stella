import { describe, expect, test } from "bun:test";

import { docxHasTrackedChanges } from "@/api/lib/skill-blind-tests/documents";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;
const paragraph = (content: string) => `<w:p>${content}</w:p>`;
const AUTHOR = 'w:id="1" w:author="Author" w:date="2026-01-01T00:00:00Z"';

const hasChanges = async (body: string) =>
  await docxHasTrackedChanges(await minimalDocx(body));

describe("a document with pending tracked changes", () => {
  test.each([
    ["an insertion", `<w:ins ${AUTHOR}>${run("new")}</w:ins>`],
    [
      "a deletion",
      `<w:del ${AUTHOR}><w:r><w:delText>old</w:delText></w:r></w:del>`,
    ],
    ["a move away", `<w:moveFrom ${AUTHOR}>${run("moved")}</w:moveFrom>`],
    ["a move here", `<w:moveTo ${AUTHOR}>${run("moved")}</w:moveTo>`],
    [
      "an inserted paragraph mark",
      `<w:pPr><w:rPr><w:ins ${AUTHOR}/></w:rPr></w:pPr>${run("text")}`,
    ],
  ])("is recognised by %s", async (_name, change) => {
    expect(await hasChanges(paragraph(run("before") + change))).toBe(true);
  });

  test("is not a document whose text or styling only looks like one", async () => {
    expect(
      await hasChanges(
        paragraph(
          `${run("The words ins and del stay text: &lt;w:ins&gt;")}<w:proofErr w:type="spellStart"/>` +
            `<w:r><w:instrText>PAGE</w:instrText></w:r>`,
        ),
      ),
    ).toBe(false);
  });
});
