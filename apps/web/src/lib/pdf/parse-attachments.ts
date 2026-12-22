import type { PdfDocument } from "@stll/pdf-engine";

export type PDFAttachment = {
  content: Uint8Array;
  filename: string;
};

/** Copy out of Wasm before releasing the file handles, including on failure. */
export const portfolioFiles = (document: PdfDocument): PDFAttachment[] => {
  const files = document.portfolioFiles();
  try {
    return files.map(({ filename, content }) => ({ filename, content }));
  } finally {
    for (const file of files) {
      file.free();
    }
  }
};
