import { expect, test } from "bun:test";

import { EPUB_MIME_TYPE } from "@stll/api-contract/mime-types";
import { plainTextOf } from "@stll/legal-ast/document-ast";

import { packageOf } from "@/api/tests/helpers/converted-document-fixtures";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { ingestEpubBook, ingestEpubChapters } from "./ingest-epub";

const bookWithNavigation = async (
  navigation: string | null,
  kind: "nav" | "ncx",
) => {
  const descriptor =
    kind === "nav"
      ? 'media-type="application/xhtml+xml" properties="nav"'
      : 'media-type="application/x-dtbncx+xml"';
  const bytes = await packageOf({
    mimetype: EPUB_MIME_TYPE,
    "META-INF/container.xml":
      '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="Book/content.opf"/></rootfiles></container>',
    "Book/content.opf": `<package xmlns="http://www.idpf.org/2007/opf"><manifest>
     <item id="toc" href="Index/nav" ${descriptor}/>
     <item id="body" href="my%20chapter.xhtml" media-type="application/xhtml+xml"/>
     <item id="end" href="end.xhtml" media-type="application/xhtml+xml"/>
    </manifest><spine toc="toc"><itemref idref="body"/><itemref idref="end"/></spine></package>`,
    "Book/my chapter.xhtml":
      '<section id="first"><h1>One</h1><p>Paragraph</p></section><a id="část"></a><p>Two</p><p>Another paragraph</p>',
    "Book/end.xhtml": "<p>Three</p>",
    ...(navigation === null ? {} : { "Book/Index/nav": navigation }),
  });
  return testScannedFile({
    bytes: new Uint8Array(bytes).buffer,
    mimeType: EPUB_MIME_TYPE,
  });
};

const nav = `<!DOCTYPE html><nav epub:type="landmarks"><ol><li><a href="../end.xhtml">Wrong</a></li></ol></nav>
<nav epub:type="toc"><ol><li><a href="../my%20chapter.xhtml#first">Part <b>I</b></a><ol>
<li><a href="../my%20chapter.xhtml#%C4%8D%C3%A1st">Scope</a></li>
<li><a href="../end.xhtml">Terms</a></li></ol></li></ol></nav>`;
const ncx = `<ncx><navMap><navPoint><navLabel><text>Part I</text></navLabel><content src="../my%20chapter.xhtml"/>
<navPoint><navLabel><text>Scope</text></navLabel><content src="../my%20chapter.xhtml#část"/></navPoint>
<navPoint><navLabel><text>Terms</text></navLabel><content src="../end.xhtml"/></navPoint></navPoint></navMap></ncx>`;

for (const kind of ["nav", "ncx"] as const) {
  test(`resolves nested ${kind} targets in the archive and keeps their sections in spine order`, async () => {
    const file = await bookWithNavigation(kind === "nav" ? nav : ncx, kind);
    const book = (await ingestEpubBook(file)).unwrap();
    expect(
      book.sections.map(({ title, parentSectionIndex }) => [
        title,
        parentSectionIndex,
      ]),
    ).toEqual([
      ["Part I", null],
      ["Scope", 0],
      ["Terms", 0],
    ]);
    expect(book.toc.at(0)?.children.map((c) => c.title)).toEqual([
      "Scope",
      "Terms",
    ]);
    expect(book.sections.map((s) => s.plainText)).toEqual([
      "One\n\nParagraph",
      "Two\n\nAnother paragraph",
      "Three",
    ]);
    const split = (
      await ingestEpubBook(file, { maxBlocksPerShard: 1 })
    ).unwrap();
    expect(split.sections.flatMap((s) => s.blocks)).toEqual(
      book.sections.flatMap((s) => s.blocks),
    );
    expect(split.completenessManifest.extractedUnits).toBe(2);
  });
}
test("unresolved fragments fall back to headings and report the gap", async () => {
  const file = await bookWithNavigation(
    '<nav role="doc-toc"><ol><li><a href="../my%20chapter.xhtml#absent">Missing</a></li></ol></nav>',
    "nav",
  );
  const book = (await ingestEpubBook(file)).unwrap();
  expect(book.completenessManifest.warnings).toHaveLength(1);
  expect(book.sections.at(0)?.title).toBe("One");
});

test("a missing navigation document leaves readable text with a diagnostic", async () => {
  const file = await bookWithNavigation(null, "nav");
  const book = (await ingestEpubBook(file)).unwrap();
  expect(book.completenessManifest.warnings.length).toBeGreaterThan(0);
  expect(book.sections.at(0)?.title).toBe("One");
});

test("heading fallback preserves mixed prose, table emphasis, links and list text exactly once", () => {
  const book = ingestEpubChapters([
    {
      path: "chapter.xhtml",
      html: `<h1>Part</h1><div>Before<p>Read <em>the <strong>act</strong></em> <a href="https://example.test/act">here</a>.</p>After</div>
 <h2>Scope</h2><ul><li>Outer<ul><li><p>Inner</p></li></ul></li></ul><table><tr><td><strong>Entry</strong></td></tr></table>`,
    },
  ]).unwrap();
  expect(book.sections.map((s) => s.parentSectionIndex)).toEqual([null, 0]);
  const blocks = book.sections.flatMap((s) => s.blocks);
  expect(blocks.map((b) => b.plainText)).toEqual([
    "Part",
    "Before",
    "Read the act here.",
    "After",
    "Scope",
    "Outer",
    "Inner",
    "Entry",
  ]);
  for (const block of blocks) {
    if (block.type === "table") {
      expect(block.rows.at(0)?.at(0)?.inlines.at(0)?.type).toBe("bold");
    } else if (block.type !== "image") {
      expect(plainTextOf(block.inlines)).toBe(block.plainText);
    }
  }
  expect(blocks.at(2)).toMatchObject({
    inlines: [
      { type: "text" },
      { type: "italic", children: [{ type: "text" }, { type: "bold" }] },
      { type: "text" },
      { type: "link", href: "https://example.test/act" },
      { type: "text" },
    ],
  });
});
