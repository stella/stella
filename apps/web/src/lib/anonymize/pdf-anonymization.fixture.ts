import init, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import type { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { collectAnonymizationText } from "./pdf-anonymization-geometry";

export const extractFixtureBytes = async (data: ArrayBuffer | Uint8Array) => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
  using doc = new PdfDocument(
    data instanceof Uint8Array ? data : new Uint8Array(data),
  );
  return await collectAnonymizationText(doc.pageCount, async (index) => {
    using page = doc.searchPage(index);
    return await Promise.resolve({ text: page.text, boxes: page.boxes });
  });
};

export const extractFixture = async (pdf: PdfFixture) =>
  await extractFixtureBytes(pdf.bytes());
