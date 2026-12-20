import { panic } from "better-result";

import { unpackPageGlyphs } from "@stll/api-contract/pdf-mark-placement";
import { normalizeUnicode } from "@stll/text-normalize";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import { inspectPrintedPdf } from "@/api/lib/files/darkline-page-editor";
import type { PdfPage } from "@/api/lib/files/pdf-worker-protocol";

const withoutSpaces = (text: string): string =>
  normalizeUnicode(text, "NFKC").replaceAll(/\s/gu, "");

/** Compare with ink in the field itself. A label elsewhere is no evidence
 * that the PDF actually draws the current value. */
const holdsFilledIn = (
  { text, boxesByOffset }: ReturnType<typeof unpackPageGlyphs>,
  {
    values,
    boxes,
    incomplete,
  }: Awaited<ReturnType<typeof inspectPrintedPdf>>["pages"][number],
) =>
  !incomplete &&
  values.every((value, index) => {
    const [x0, y0, x1, y1, exact] = boxes.subarray(index * 5, index * 5 + 5);
    if (
      x0 === undefined ||
      y0 === undefined ||
      x1 === undefined ||
      y1 === undefined
    ) {
      return false;
    }
    let inside = "";
    for (const [offset, box] of boxesByOffset.entries()) {
      if (!box) {
        continue;
      }
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      if (
        x >= Math.min(x0, x1) &&
        x <= Math.max(x0, x1) &&
        y >= Math.min(y0, y1) &&
        y <= Math.max(y0, y1)
      ) {
        inside += text.charAt(offset);
      }
    }
    const drawn = withoutSpaces(inside);
    const expected = withoutSpaces(value);
    return exact === 1 ? drawn === expected : drawn.includes(expected);
  });

export const readPdfPages = async (source: Uint8Array): Promise<PdfPage[]> => {
  const { pages, bytes } = await inspectPrintedPdf(source);
  const pdf = (await openDarklineDocument(bytes)).unwrap(
    "Darkline must open the inspected PDF.",
  );
  try {
    if (pdf.pageCount !== pages.length) {
      return panic("Page count changed during inspection");
    }
    return pages.map((facts, index) => {
      const glyphs = unpackPageGlyphs(
        pdf
          .glyphs(index)
          .unwrap("Darkline must read glyphs from the inspected page."),
      );
      return {
        lines: glyphs.text.split("\n"),
        imagePixels: facts.imagePixels,
        lacksFilledInText: !holdsFilledIn(glyphs, facts),
      };
    });
  } finally {
    pdf.close();
  }
};
