import type { PdfDocument } from "@stll/pdf-engine";

import { rotationOf, viewportFor } from "./viewer-geometry";

export const pageGeometry = (pdf: PdfDocument, index: number) => {
  const geometry = {
    matrix: pdf.transform(index),
    width: pdf.width(index),
    height: pdf.height(index),
  };
  const viewport = viewportFor(geometry, 1, 0);
  const [x, y] = viewport.convertToPdfPoint(0, viewport.height);
  return {
    rotation: rotationOf(geometry),
    x,
    y,
    width: viewport.width,
    height: viewport.height,
  };
};
