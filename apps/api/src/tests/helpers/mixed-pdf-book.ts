import { PDF, StandardFonts } from "@libpdf/core";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { renderPdfFirstPagePng } from "@/api/lib/files/pdf-first-page";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

export const mixedPdfBook = async () => {
  const source = PDF.create();
  const size = { width: 420, height: 180 };
  source.addPage(size).drawText("Printed notice", {
    x: 30,
    y: 90,
    size: 38,
    font: StandardFonts.Helvetica,
  });
  const png = (await renderPdfFirstPagePng(await source.save())).unwrap();
  const book = PDF.create();
  book.addPage(size).drawText("Before", { x: 20, y: 80, size: 15 });
  book.addPage(size).drawImage(book.embedPng(png), { x: 0, y: 0, ...size });
  book.addPage(size).drawText("After", { x: 20, y: 80, size: 15 });
  const bytes = new Uint8Array(await book.save()).buffer;
  return testScannedFile({ bytes, mimeType: PDF_MIME_TYPE });
};
