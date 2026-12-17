import {
  type PDF,
  type PdfDict,
  type PDFPage,
  type PdfRef,
  PdfStream,
} from "@libpdf/core";

import type { PdfPage } from "@/api/lib/files/pdf-worker-protocol";

/** Deeper nesting than any writer of documents produces. */
const MAX_FORM_DEPTH = 8;

/** The pixels of every image the page's resources name, nested ones too. */
const imagePixels = (pdf: PDF, page: PDFPage): number => {
  const resolve = (ref: PdfRef) => pdf.getObject(ref);
  const seen = new Set<PdfStream>();
  const pixelsIn = (resources: PdfDict | null, depth: number): number => {
    const named = resources?.getDict("XObject", resolve);
    if (named === undefined || depth > MAX_FORM_DEPTH) {
      return 0;
    }
    let pixels = 0;
    for (const { value: key } of named.keys()) {
      const object = named.get(key, resolve);
      if (!(object instanceof PdfStream) || seen.has(object)) {
        continue;
      }
      seen.add(object);
      const subtype = object.getName("Subtype", resolve)?.value;
      if (subtype === "Image") {
        const width = object.getNumber("Width", resolve)?.value ?? 0;
        const height = object.getNumber("Height", resolve)?.value ?? 0;
        pixels += width * height;
      } else if (subtype === "Form") {
        pixels += pixelsIn(
          object.getDict("Resources", resolve) ?? null,
          depth + 1,
        );
      }
    }
    return pixels;
  };
  return pixelsIn(page.resolveInheritedResources(), 0);
};

/**
 * Every page as it is printed: what was filled into its form and annotated on
 * it counts as its text, and its images tell a scan from a page of writing.
 */
export const readPdfPages = (pdf: PDF): PdfPage[] => {
  pdf.getForm()?.flatten();
  pdf.flattenAnnotations();
  return pdf.getPages().map((page) => ({
    lines: page.extractText().lines.map(({ text }) => text),
    imagePixels: imagePixels(pdf, page),
  }));
};
