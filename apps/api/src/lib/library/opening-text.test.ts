import { expect, test } from "bun:test";

import {
  DOCX_MIME_TYPE,
  EPUB_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { readScannedMetadata } from "./opening-text";
import type { LibrarySourceFormat } from "./source-upload";

const TITLE_PAGE = [
  "Vzorový komentář",
  "3. vydání",
  "Nakladatelství: Vzorové nakladatelství",
  "© Vzorové nakladatelství 2031",
  "ISBN 978-0-306-40615-7",
];

const MIME_TYPES = {
  docx: DOCX_MIME_TYPE,
  epub: EPUB_MIME_TYPE,
  pdf: PDF_MIME_TYPE,
} as const satisfies Record<LibrarySourceFormat, string>;

const describe = async (format: LibrarySourceFormat, bytes: Uint8Array) => {
  const fileName = `book.${format}`;
  const file = testScannedFile({
    bytes: new Uint8Array(bytes).buffer,
    mimeType: MIME_TYPES[format],
  });
  const [metadata] = await readScannedMetadata([
    {
      format,
      scanned: {
        file,
        fileName,
        sha256Hex: "a".repeat(64),
        byteSize: bytes.byteLength,
        mimeType: MIME_TYPES[format],
      },
    },
  ]);
  return {
    edition: metadata?.editionLabel?.value,
    year: metadata?.publicationYear?.value,
    publisher: metadata?.publisher?.value,
    isbn: metadata?.isbn?.value,
  };
};

const STATED = {
  edition: "3. vydání",
  year: 2031,
  publisher: "Vzorové nakladatelství",
  isbn: "9780306406157",
};

const paragraph = (text: string) =>
  `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

test("a document of any length is described from its opening pages", async () => {
  const body = Array.from({ length: 60_000 }, (_, index) =>
    paragraph(`Vymyšlená věta číslo ${String(index * 7919)}.`),
  );
  const docx = await minimalDocx(
    [...TITLE_PAGE.map(paragraph), ...body].join(""),
  );
  expect(await describe("docx", docx)).toEqual(STATED);
});

test("an e-book is described from the first chapters it lists", async () => {
  const zip = new ZipArchive();
  zip.set("mimetype", "application/epub+zip");
  zip.set(
    "META-INF/container.xml",
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
  );
  zip.set(
    "book.opf",
    '<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="title" href="title.xhtml" media-type="application/xhtml+xml"/><item id="text" href="text.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="title"/><itemref idref="text"/></spine></package>',
  );
  const page = (lines: readonly string[]) =>
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${lines.map((line) => `<p>${line}</p>`).join("")}</body></html>`;
  zip.set("title.xhtml", page(TITLE_PAGE));
  zip.set("text.xhtml", page(["Vymyšlená věta."]));
  expect(
    await describe("epub", await zip.generate({ compression: "store" })),
  ).toEqual(STATED);
});

test("a PDF is described from its opening pages alone", async () => {
  const book = new PdfFixture();
  const lines = [
    "3rd edition, 2031",
    "Publisher: Invented Press",
    "ISBN 978-0-306-40615-7",
  ];
  const title = book.addPage({ width: 420, height: 600 });
  for (const [index, line] of lines.entries()) {
    title.drawText(line, {
      x: 30,
      y: 500 - index * 40,
      size: 14,
      font: "Helvetica",
    });
  }
  for (let index = 2; index <= 20; index += 1) {
    // A later chapter may name another edition.
    const text = index > 10 ? "7th edition" : "Contents";
    book
      .addPage({ width: 420, height: 600 })
      .drawText(text, { x: 30, y: 500, size: 14, font: "Helvetica" });
  }
  expect(await describe("pdf", book.bytes())).toEqual({
    edition: "3rd edition",
    year: 2031,
    publisher: "Invented Press",
    isbn: "9780306406157",
  });
});

test("a file whose opening pages cannot be read is described by its name", async () => {
  expect(await describe("docx", new Uint8Array([1, 2, 3]))).toEqual({
    edition: undefined,
    year: undefined,
    publisher: undefined,
    isbn: undefined,
  });
});
