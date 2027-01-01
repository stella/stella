import { describe, expect, test } from "bun:test";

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

const box = `<word:r><word:pict>${shape}</word:pict></word:r>`;
const drawnBox =
  '<word:r><word:drawing><s:wsp xmlns:s="urn:s"><s:txbx><word:txbxContent/></s:txbx></s:wsp></word:drawing></word:r>';
const inside = (name: string, content: string) =>
  `<word:${name}>${content}</word:${name}>`;
const control = (content: string) =>
  inside("sdt", inside("sdtContent", content));

describe.each([
  "bdo",
  "customXml",
  "dir",
  "fldSimple",
  "hyperlink",
  "smartTag",
])("a text box in %s", (name) => {
  test.each([
    ["old format", inside(name, box)],
    ["new format", inside(name, drawnBox)],
    ["around a tracked insertion", inside(name, inside("ins", box))],
    ["in a tracked insertion", inside("ins", inside(name, box))],
    ["in a content control", control(inside(name, box))],
  ])("opens for reading: %s", async (_, content) => {
    expect(await canEditDocxShapes(await file(inside("p", content)))).toBe(
      false,
    );
  });

  const keepsControl = name === "fldSimple" || name === "hyperlink";
  test.each([
    ["between them", inside(name, control(box)), keepsControl],
    ["in a bdo", inside("bdo", inside(name, control(box))), keepsControl],
    ["around a bdo", inside(name, inside("bdo", control(box))), false],
    ["in an insertion", inside(name, inside("ins", control(box))), false],
    ["around a deletion", inside(name, control(inside("del", box))), false],
    ["around another", inside(name, control(control(box))), keepsControl],
    [
      "around a link",
      inside(name, control(inside("hyperlink", control(box)))),
      true,
    ],
  ])("with a content control %s", async (_, content, editable) => {
    expect(await canEditDocxShapes(await file(inside("p", content)))).toBe(
      editable,
    );
  });

  test("opens for editing when the container is beside or inside the box", async () => {
    const text = inside("r", inside("t", "Text"));
    const beside = inside("p", inside(name, text) + box);
    const within = inside(
      "p",
      box.replace("<word:txbxContent/>", () =>
        inside("txbxContent", inside("p", inside(name, text))),
      ),
    );
    expect(await canEditDocxShapes(await file(beside + within))).toBe(true);
  });
});

test.each([
  "document",
  "header1",
  "footer1",
  "footnotes",
  "endnotes",
  "comments",
])("checks a contained text box in a table cell of %s", async (name) => {
  const linked = inside("p", inside("hyperlink", box));
  const table = inside("tbl", inside("tr", inside("tc", linked)));
  expect(await canEditDocxShapes(await file(table, `word/${name}.xml`))).toBe(
    false,
  );
});

test.each(["customXml", "sdt"])(
  "%s around whole paragraphs opens for editing",
  async (name) => {
    expect(
      await canEditDocxShapes(await file(inside(name, inside("p", box)))),
    ).toBe(true);
  },
);

test.each(["wgp", "wpc"])(
  "a drawing %s in a link opens for editing",
  async (name) => {
    const group = drawnBox
      .replace("<s:wsp ", () => `<g:${name} xmlns:g="urn:g"><s:wsp `)
      .replace("</s:wsp>", () => `</s:wsp></g:${name}>`);
    expect(
      await canEditDocxShapes(
        await file(inside("p", inside("hyperlink", group))),
      ),
    ).toBe(true);
  },
);

test("checks the Strict namespace", async () => {
  const zip = archive();
  zip.set(
    "word/document.xml",
    part(inside("p", inside("hyperlink", drawnBox))).replace(
      OOXML_NS.w,
      "http://purl.oclc.org/ooxml/wordprocessingml/main",
    ),
  );
  expect(await canEditDocxShapes(await zip.generate())).toBe(false);
});
