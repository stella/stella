import type { PdfDocument } from "./generated/darkline.js";

/** Copy the line geometry into plain values before releasing the Wasm handles. */
export const readPageLines = (document: PdfDocument, index: number) => {
  const lines = document.lines(index);
  try {
    return lines.map(({ text, x, y, width, height }) => ({
      text,
      x,
      y,
      width,
      height,
    }));
  } finally {
    for (const line of lines) {
      line.free();
    }
  }
};
