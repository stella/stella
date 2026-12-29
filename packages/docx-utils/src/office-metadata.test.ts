import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import { OOXML_NS } from "./namespaces.ts";
import {
  inspectDocxExport,
  inspectDocxForSharing,
  inspectWordDownload,
} from "./office-metadata.ts";

for (const namespace of [
  OOXML_NS.w,
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]) {
  test(`outgoing inspection counts declarations without retaining values in ${namespace}`, async () => {
    const zip = new ZipArchive();
    zip.set(
      "word/document.xml",
      `<d:document xmlns:d="${namespace}"><d:body><d:p><d:r><d:rPr><d:vanish d:val="off"/></d:rPr><d:t>private</d:t></d:r></d:p></d:body></d:document>`,
    );
    const inspect = async () =>
      await inspectDocxExport(
        (await zip.generate({ compression: "store" })).buffer,
      );
    expect(await inspect()).toEqual({
      status: "inspected",
      counts: { hidden: 0, comments: 0, metadata: 0 },
    });
    zip.set(
      "word/styles.xml",
      `<d:styles xmlns:d="${namespace}"><d:style><d:rPr><d:vanish/></d:rPr></d:style></d:styles>`,
    );
    zip.set(
      "word/comments.xml",
      `<d:comments xmlns:d="${namespace}"><d:comment d:author="private"/></d:comments>`,
    );
    zip.set(
      "docProps/core.xml",
      "<properties><creator>private</creator></properties>",
    );
    expect(await inspect()).toEqual({
      status: "inspected",
      counts: { hidden: 1, comments: 1, metadata: 2 },
    });
    zip.set("word/header1.xml", "<!DOCTYPE header><header/>");
    expect(await inspect()).toEqual({ status: "unavailable" });
  });
}

test("unreadable downloads never receive a clean inspection", async () => {
  expect(await inspectDocxExport(new ArrayBuffer(0))).toEqual({
    status: "unavailable",
  });
});

test("sharing reports collaboration details without extracting the document text", async () => {
  const zip = new ZipArchive();
  const xml = (body: string) =>
    `<w:document xmlns:w="${OOXML_NS.w}"><w:body><w:p>${body}</w:p></w:body></w:document>`;
  const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;
  const inspect = async () =>
    inspectDocxForSharing(
      (await zip.generate({ compression: "store" })).buffer,
    );
  zip.set("word/document.xml", xml(run("Rent")));
  expect(await inspect()).toEqual({
    status: "inspected",
    findings: {
      comments: 0,
      alternativeText: false,
      changes: 0,
      notes: 0,
      embedded: 0,
      authors: [],
      incomplete: false,
      properties: false,
      hidden: false,
    },
  });
  zip.set(
    "word/document.xml",
    xml(
      `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice>${run("Lease")}</mc:Choice><mc:Fallback>${run("Alternative")}</mc:Fallback></mc:AlternateContent>`,
    ),
  );
  expect(await inspect()).toMatchObject({ findings: { incomplete: true } });
  zip.set(
    "word/document.xml",
    xml(
      `${run("Lease")}<w:drawing><wp:docPr xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" descr="Floor plan"/></w:drawing>`,
    ),
  );
  expect(await inspect()).toMatchObject({
    findings: { alternativeText: true },
  });
  zip.set(
    "word/document.xml",
    xml(
      `<w:del>${run("earlier")}</w:del><w:ins>${run("Rent")}</w:ins><w:r><w:rPr><w:vanish/></w:rPr><w:t>aside</w:t></w:r>`,
    ),
  );
  zip.set("word/comments.xml", xml('<w:comment w:author="Reviewer"/>'));
  zip.set("word/footnotes.xml", xml("<w:footnote/>"));
  zip.set("word/embeddings/file.bin", "attachment");
  zip.set(
    "docProps/custom.xml",
    "<properties><property name='subject'>Topic</property></properties>",
  );
  expect(await inspect()).toEqual({
    status: "inspected",
    findings: {
      comments: 1,
      alternativeText: false,
      changes: 2,
      notes: 1,
      embedded: 1,
      authors: ["Reviewer"],
      incomplete: false,
      properties: true,
      hidden: true,
    },
  });
  zip.set(
    "word/styles.xml",
    xml("<w:style><w:rPr><w:vanish/></w:rPr></w:style>"),
  );
  expect(await inspect()).toMatchObject({ findings: { hidden: true } });
});

test("download findings come from the outgoing copy, regardless of ZIP order or author metadata", async () => {
  const zip = new ZipArchive();
  const xml = (tag: string, body: string) =>
    `<w:${tag} xmlns:w="${OOXML_NS.w}">${body}</w:${tag}>`;
  const inspect = async () =>
    await inspectWordDownload(
      (await zip.generate({ compression: "store" })).buffer,
    );
  zip.set(
    "docProps/core.xml",
    "<properties><creator>Example</creator></properties>",
  );
  zip.set(
    "word/document.xml",
    xml(
      "document",
      "<w:body><w:p><w:r><w:rPr><w:vanish w:val='0'/><w:rStyle w:val='Hidden'/></w:rPr><w:t>Shown</w:t></w:r></w:p></w:body>",
    ),
  );
  zip.set(
    "word/styles.xml",
    xml(
      "styles",
      "<w:style w:styleId='Hidden'><w:rPr><w:vanish/></w:rPr></w:style>",
    ),
  );
  expect(await inspect()).toEqual({
    status: "checked",
    changes: [],
    comments: [],
    hidden: [],
  });
  zip.set(
    "word/header1.xml",
    xml("hdr", "<w:p><w:ins/><w:commentReference w:id='2'/></w:p>"),
  );
  zip.set(
    "word/comments.xml",
    xml("comments", "<w:comment w:id='2' w:author='Example'/>"),
  );
  zip.set(
    "word/footer1.xml",
    xml(
      "ftr",
      "<w:p><w:r><w:rPr><w:rStyle w:val='Hidden'/></w:rPr><w:t>Example</w:t></w:r></w:p>",
    ),
  );
  zip.set(
    "word/document.xml",
    xml(
      "document",
      "<w:body><w:p><m:oMath xmlns:m='http://schemas.openxmlformats.org/officeDocument/2006/math'><w:del/><m:r><w:rPr><w:vanish/></w:rPr><m:t>x</m:t></m:r></m:oMath></w:p></w:body>",
    ),
  );
  expect(await inspect()).toEqual({
    status: "checked",
    changes: ["equation", "header"],
    comments: ["header"],
    hidden: ["equation", "footer"],
  });
  zip.set("word/footer1.xml", "<bad>");
  expect(await inspect()).toEqual({ status: "unavailable" });
});

test("a run overrides inherited hidden text, comments without anchors still count, and a linked subdocument is unchecked", async () => {
  const zip = new ZipArchive();
  const xml = (tag: string, body: string) =>
    `<w:${tag} xmlns:w="${OOXML_NS.w}">${body}</w:${tag}>`;
  zip.set(
    "word/styles.xml",
    xml(
      "styles",
      "<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>",
    ),
  );
  zip.set("word/comments.xml", xml("comments", '<w:comment w:id="5"/>'));
  const inspect = async (content: string) => {
    zip.set(
      "word/document.xml",
      xml("document", `<w:body>${content}</w:body>`),
    );
    return await inspectWordDownload(
      (await zip.generate({ compression: "store" })).buffer,
    );
  };
  expect(await inspect("<w:p><w:r><w:t>Example</w:t></w:r></w:p>")).toEqual({
    status: "checked",
    changes: [],
    comments: ["comment"],
    hidden: ["body"],
  });
  expect(
    await inspect(
      '<w:p><w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t>Example</w:t></w:r></w:p>',
    ),
  ).toEqual({
    status: "checked",
    changes: [],
    comments: ["comment"],
    hidden: [],
  });
  expect(await inspect("<w:altChunk/>")).toEqual({ status: "unavailable" });
});

test("a table style can hide text and equations only inside a table that uses it", async () => {
  const zip = new ZipArchive();
  const xml = (tag: string, body: string) =>
    `<w:${tag} xmlns:w="${OOXML_NS.w}">${body}</w:${tag}>`;
  zip.set(
    "word/styles.xml",
    xml(
      "styles",
      '<w:style w:type="table" w:styleId="Silent"><w:rPr><w:vanish/></w:rPr></w:style><w:style w:type="table" w:styleId="Conditional"><w:tblStylePr w:type="firstRow"><w:rPr><w:vanish/></w:rPr></w:tblStylePr></w:style><w:style w:type="table" w:styleId="Based"><w:basedOn w:val="Conditional"/></w:style>',
    ),
  );
  const inspect = async (style: string) => {
    zip.set(
      "word/document.xml",
      xml(
        "document",
        `<w:body><w:tbl><w:tblPr><w:tblStyle w:val="${style}"/></w:tblPr><w:tr><w:tc><w:p><w:r><w:t>Example</w:t></w:r><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath></w:p></w:tc></w:tr></w:tbl></w:body>`,
      ),
    );
    return await inspectWordDownload(
      (await zip.generate({ compression: "store" })).buffer,
    );
  };
  expect(await inspect("Based")).toEqual({ status: "unavailable" });
  expect(await inspect("Silent")).toMatchObject({
    status: "checked",
    hidden: ["body", "equation"],
  });
  expect(await inspect("Plain")).toMatchObject({
    status: "checked",
    hidden: [],
  });
});
