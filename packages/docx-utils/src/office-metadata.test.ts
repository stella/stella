import { expect, test } from "bun:test";

import { ZipArchive } from "@stll/docx-core/zip";

import { OOXML_NS } from "./namespaces.ts";
import { inspectDocxExport } from "./office-metadata.ts";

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
