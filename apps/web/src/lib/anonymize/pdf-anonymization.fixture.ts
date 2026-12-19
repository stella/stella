import type { PDF } from "@libpdf/core";

import init, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };

import { collectAnonymizationText } from "./pdf-anonymization-geometry";

export const extractFixture = async (pdf: PDF) => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
  using doc = new PdfDocument(await pdf.save());
  return await collectAnonymizationText(doc.pageCount, async (index) => {
    using page = doc.searchPage(index);
    return await Promise.resolve({ text: page.text, boxes: page.boxes });
  });
};
