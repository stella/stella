import { readFile } from "node:fs/promises";

import init, { PdfDocument } from "@stll/pdf-engine";

import { pageGeometry } from "../../src/lib/pdf/page-geometry.fixture";

const escaped = (text: string) => text.replace(/[\\()]/gu, "\\$&");

const assemblePdf = (objects: readonly (string | Buffer)[]): Buffer => {
  const parts: Buffer[] = [];
  let length = 0;
  const append = (part: string | Buffer) => {
    const bytes = typeof part === "string" ? Buffer.from(part, "latin1") : part;
    parts.push(bytes);
    length += bytes.length;
  };
  append("%PDF-1.4\n");
  const rows: string[] = [];
  for (const [index, object] of objects.entries()) {
    rows.push(`${String(length).padStart(10, "0")} 00000 n \n`);
    append(`${String(index + 1)} 0 obj\n`);
    append(object);
    append("\nendobj\n");
  }
  const xref = length;
  const size = String(objects.length + 1);
  append(`xref\n0 ${size}\n0000000000 65535 f \n${rows.join("")}`);
  append(
    `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`,
  );
  return Buffer.concat(parts);
};

const stream = (content: string | Buffer, entries = "") =>
  Buffer.concat([
    Buffer.from(
      `<< ${entries}/Length ${String(Buffer.byteLength(content))} >>\nstream\n`,
    ),
    Buffer.from(content),
    Buffer.from("\nendstream"),
  ]);

/**
 * A PDF with one Helvetica line of text per entry of each page, shown turned
 * clockwise by `rotation` degrees.
 */
export const textPdf = (
  pages: readonly (readonly string[])[],
  { rotation = 0 }: { rotation?: 0 | 90 } = {},
): Buffer => {
  const FONT = 3;
  const pageObject = (index: number) => FONT + 1 + index * 2;
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${String(pageObject(index))} 0 R`).join(" ")}] /Count ${String(pages.length)} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((lines, index) => {
      const runs = lines.map((line) => `(${escaped(line)}) Tj T*`).join(" ");
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate ${String(rotation)} /Resources << /Font << /F1 ${String(FONT)} 0 R >> >> /Contents ${String(pageObject(index) + 1)} 0 R >>`,
        stream(`BT /F1 14 Tf 72 720 Td 24 TL ${runs} ET`),
      ];
    }),
  ]);
};

type ImagePdfOptions = { jpeg: Buffer; width: number; height: number };

/** An A4 page that holds one picture and no text, as a scanner makes it. */
export const imagePdf = ({ jpeg, width, height }: ImagePdfOptions): Buffer =>
  assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Scan 4 0 R >> >> /Contents 5 0 R >>",
    stream(
      jpeg,
      `/Type /XObject /Subtype /Image /Width ${String(width)} /Height ${String(height)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode `,
    ),
    stream("q 595 0 0 842 0 0 cm /Scan Do Q"),
  ]);

/** The rotation and text of each page of a saved PDF. */
export const readPdfPages = async (bytes: Buffer) => {
  await init({
    module_or_path: await readFile(
      new URL(import.meta.resolve("@stll/pdf-engine/darkline.wasm")),
    ),
  });
  using pdf = new PdfDocument(bytes);
  return Array.from({ length: pdf.pageCount }, (_, index) => ({
    rotation: pageGeometry(pdf, index).rotation,
    text: pdf.text(index),
  }));
};
