import {
  PdfArray,
  PdfDict,
  PdfName,
  PdfNumber,
  PdfStream,
  PdfString,
} from "@libpdf/core";
import type { PDF } from "@libpdf/core";

import type { PositionedStampRow } from "@/api/lib/files/pdf-signing/stamp-layout";
import { prepareTextGroups } from "@/api/lib/files/pdf-text-operators";

type PreparedFont = ReturnType<typeof prepareTextGroups>["fonts"][number];

const embedFace = (pdf: PDF, font: PreparedFont) => {
  const { name, bytes } = font;
  const widths = font.widths.flatMap(([cid, width]) => [
    PdfNumber.of(cid),
    new PdfArray([PdfNumber.of(width)]),
  ]);
  const register = (object: PdfDict | PdfStream) =>
    pdf.context.registry.register(object);
  const fontFile = register(
    new PdfStream(PdfDict.of({ Length1: PdfNumber.of(bytes.length) }), bytes),
  );
  const toUnicode = register(new PdfStream(new PdfDict(), font.unicode));
  const descriptor = register(
    PdfDict.of({
      Type: PdfName.of("FontDescriptor"),
      FontName: PdfName.of(name),
      // Symbolic: glyphs are addressed by id, not by a standard encoding.
      Flags: PdfNumber.of(4),
      FontBBox: new PdfArray(font.bbox.map((value) => PdfNumber.of(value))),
      ItalicAngle: PdfNumber.of(font.italicAngle),
      Ascent: PdfNumber.of(font.ascent),
      Descent: PdfNumber.of(font.descent),
      CapHeight: PdfNumber.of(font.capHeight),
      StemV: PdfNumber.of(80),
      FontFile2: fontFile,
    }),
  );
  const cidFont = register(
    PdfDict.of({
      Type: PdfName.of("Font"),
      Subtype: PdfName.of("CIDFontType2"),
      BaseFont: PdfName.of(name),
      CIDSystemInfo: PdfDict.of({
        Registry: PdfString.fromString("Adobe"),
        Ordering: PdfString.fromString("Identity"),
        Supplement: PdfNumber.of(0),
      }),
      FontDescriptor: descriptor,
      W: new PdfArray(widths),
      CIDToGIDMap: PdfName.of("Identity"),
    }),
  );
  const ref = register(
    PdfDict.of({
      Type: PdfName.of("Font"),
      Subtype: PdfName.of("Type0"),
      BaseFont: PdfName.of(name),
      Encoding: PdfName.of("Identity-H"),
      DescendantFonts: new PdfArray([cidFont]),
      ToUnicode: toUnicode,
    }),
  );
  return ref;
};

/** Only signing registers resources in a LibPDF document. */
export const drawStampRows = ({
  pdf,
  rows,
}: {
  pdf: PDF;
  rows: readonly PositionedStampRow[];
}): { fonts: PdfDict; operators: string[] } => {
  const prepared = prepareTextGroups([rows]);
  const fonts = new PdfDict();
  for (const font of prepared.fonts) {
    fonts.set(font.resource, embedFace(pdf, font));
  }
  return { fonts, operators: prepared.operators[0] ?? [] };
};
