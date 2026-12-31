import type { PdfDocument } from "@stll/pdf-engine";

import type { ViewerLine } from "./viewer-protocol";

export const viewLines = (doc: PdfDocument, page: number): ViewerLine[] =>
  doc.viewLines(page).map((line) => {
    try {
      const { text, x, y, width, height, angle } = line;
      return { text, x, y, width, height, angle };
    } finally {
      line.free();
    }
  });
