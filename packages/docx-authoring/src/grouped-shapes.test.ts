import { expect, test } from "bun:test";

import { OOXML_NS } from "@stll/docx-core/xml/namespaces";
import { ZipArchive } from "@stll/docx-core/zip";

import { canEditDocxShapes } from "./grouped-shapes.ts";

const shape = "<d:shape><d:textbox><word:txbxContent/></d:textbox></d:shape>";
const part = (content: string) =>
  `<word:document xmlns:word="${OOXML_NS.w}" xmlns:d="${OOXML_NS.v}" xmlns:m="${OOXML_NS.mc}">${content}</word:document>`;
const file = async (content: string, path = "word/document.xml") => {
  const zip = new ZipArchive();
  zip.set("word/document.xml", part(""));
  zip.set(path, part(content));
  return await zip.generate();
};

test.each([
  "document",
  "header1",
  "footer2",
  "footnotes",
  "endnotes",
  "comments",
])("checks legacy pictures in %s", async (name) => {
  const bytes = await file(
    `<word:pict><d:group>${shape}<d:line/></d:group></word:pict>`,
    `word/${name}.xml`,
  );
  const before = bytes.slice();
  expect(await canEditDocxShapes(bytes)).toBe(false);
  expect(bytes).toEqual(before);
});

test("counts parts within one picture and skips fallback pictures", async () => {
  const single = `<word:pict>${shape}</word:pict>`;
  const pair = `<word:pict>${shape}${shape}</word:pict>`;
  expect(await canEditDocxShapes(await file(pair))).toBe(false);
  expect(await canEditDocxShapes(await file(single + single))).toBe(true);
  expect(
    await canEditDocxShapes(
      await file(
        `<m:AlternateContent><m:Choice Requires="word"/><m:Fallback>${pair}</m:Fallback></m:AlternateContent>`,
      ),
    ),
  ).toBe(true);
  expect(
    await canEditDocxShapes(
      await file("<word:pict><d:rect/><d:line/></word:pict>"),
    ),
  ).toBe(true);
  expect(
    await canEditDocxShapes(
      await file(
        `<word:pict>${shape}<d:rect xmlns:d="urn:other"/></word:pict>`,
      ),
    ),
  ).toBe(true);
  expect(await canEditDocxShapes(new Uint8Array())).toBe(false);
});
