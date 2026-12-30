import { expect, test } from "bun:test";

import { OOXML_NS } from "@stll/docx-core/xml/namespaces";
import { ZipArchive } from "@stll/docx-core/zip";

import { canEditDocxShapes } from "./grouped-shapes.ts";

const shape = "<d:shape><d:textbox><word:txbxContent/></d:textbox></d:shape>";
const part = (content: string) =>
  `<word:document xmlns:word="${OOXML_NS.w}" xmlns:d="${OOXML_NS.v}" xmlns:m="${OOXML_NS.mc}">${content}</word:document>`;
const archive = (declarations = "") => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    `<Types xmlns="${OOXML_NS.ct}"><Default Extension="xml" ContentType="application/xml"/>${declarations}</Types>`,
  );
  return zip;
};
const file = async (content: string, path = "word/document.xml") => {
  const zip = archive();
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

test("checks a main part named document2.xml without requiring document.xml", async () => {
  const zip = archive();
  zip.set(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${OOXML_NS.r}/officeDocument" Target="word/document2.xml"/></Relationships>`,
  );
  zip.set("word/document2.xml", part(`<word:pict>${shape}</word:pict>`));
  expect(await canEditDocxShapes(await zip.generate())).toBe(true);
  zip.set(
    "word/document2.xml",
    part(`<word:pict><d:group>${shape}<d:rect/></d:group></word:pict>`),
  );
  expect(await canEditDocxShapes(await zip.generate())).toBe(false);
});

test("uses the package reader for UTF-16 stories outside the usual paths", async () => {
  const zip = archive();
  zip.set("word/document.xml", part(""));
  for (const grouped of [false, true]) {
    const xml = part(
      `<word:pict>${shape}${grouped ? "<d:oval/>" : ""}</word:pict>`,
    );
    zip.set("custom/story.xml", Buffer.from(`\uFEFF${xml}`, "utf16le"));
    expect(await canEditDocxShapes(await zip.generate())).toBe(!grouped);
  }
});

test.each([
  '<Override PartName="/word/document.part" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
  '<Default Extension="part" ContentType="application/xml"/>',
])("checks document.part by its declared type %s", async (declaration) => {
  const zip = archive(declaration);
  zip.set("word/document.part", part(`<word:pict>${shape}</word:pict>`));
  expect(await canEditDocxShapes(await zip.generate())).toBe(true);
  zip.set(
    "word/document.part",
    part(`<word:pict>${shape}<d:line/></word:pict>`),
  );
  expect(await canEditDocxShapes(await zip.generate())).toBe(false);
});

test("a binary override takes precedence over an XML default", async () => {
  const zip = archive(
    '<Override PartName="/word/media/image.xml" ContentType="image/png"/>',
  );
  zip.set("word/document.xml", part(""));
  zip.set(
    "word/media/image.xml",
    part(`<word:pict>${shape}<d:line/></word:pict>`),
  );
  expect(await canEditDocxShapes(await zip.generate())).toBe(true);
});

test("checks document.xml even without a declared content type", async () => {
  const zip = new ZipArchive();
  zip.set("[Content_Types].xml", `<Types xmlns="${OOXML_NS.ct}"/>`);
  zip.set(
    "word/document.xml",
    part(`<word:pict><d:group>${shape}<d:line/></d:group></word:pict>`),
  );
  expect(await canEditDocxShapes(await zip.generate())).toBe(false);
});
