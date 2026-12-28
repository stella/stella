import { readFile } from "node:fs/promises";
import path from "node:path";

import { ZipArchive } from "@stll/docx-core/zip";

const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

/** A Word document with one plain paragraph per text. */
export const docxWithParagraphs = async (
  paragraphs: readonly string[],
): Promise<Buffer> => {
  const zip = await ZipArchive.read(
    await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    ),
  );
  const body = paragraphs
    .map(
      (text) =>
        `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`,
    )
    .join("");
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  );
  return Buffer.from(await zip.generate());
};
