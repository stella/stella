import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture, pdfStream } from "@stll/pdf-engine/test-fixture";

import { renderPdfFirstPagePng } from "@/api/lib/files/pdf-first-page";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";

export const mixedPdfBook = async () => {
  const source = new PdfFixture();
  const size = { width: 420, height: 180 };
  source.addPage(size).drawText("Printed notice", {
    x: 30,
    y: 90,
    size: 38,
    font: "Helvetica",
  });
  const png = (await renderPdfFirstPagePng(source.bytes())).unwrap();
  const book = new PdfFixture();
  book.addPage(size).drawText("Before", { x: 20, y: 80, size: 15 });
  book
    .addPage(size)
    .drawImage(
      pdfStream(
        Buffer.from(await new Bun.Image(png).jpeg().bytes()).toString("latin1"),
        `/Type /XObject /Subtype /Image /Width ${new DataView(png.buffer, png.byteOffset).getUint32(16)} /Height ${new DataView(png.buffer, png.byteOffset).getUint32(20)} /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode`,
      ),
      { x: 0, y: 0, ...size },
    );
  book.addPage(size).drawText("After", { x: 20, y: 80, size: 15 });
  const bytes = new Uint8Array(book.bytes()).buffer;
  return testScannedFile({ bytes, mimeType: PDF_MIME_TYPE });
};
