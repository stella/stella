import { panic } from "better-result";

// Tests need precise control over content operators and object order, including
// inputs a production writer would normalise. Each code unit is one PDF byte.
export function pdfObjects(objects: readonly string[], trailer = "") {
  let data = "%PDF-1.7\n";
  const offsets = ["0000000000 65535 f "];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(data.length).padStart(10, "0")} 00000 n `);
    data += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  data += `xref\n0 ${offsets.length}\n${offsets.join("\n")}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R ${trailer} >>\nstartxref\n${data.length}\n%%EOF\n`;
  const bytes = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    bytes[i] = data.codePointAt(i) ?? panic("Missing PDF byte");
  }
  return bytes;
}

const hex = (code: number) => code.toString(16).padStart(4, "0");
const filename = (name: string) =>
  `<feff${name
    .split("")
    .map((c) => hex(c.codePointAt(0) ?? panic("Empty filename unit")))
    .join("")}>`;
export const pdfStream = (body: string, entries = "") =>
  `<< ${entries} /Length ${body.length} >>\nstream\n${body}\nendstream`;

/** The places a file can say what a marked part of a page stands for. */
export const PDF_MARKINGS = [
  "content",
  "namedList",
  "nested",
  "structureElement",
] as const;
type PdfMarking = (typeof PDF_MARKINGS)[number];

type MarkedPdfOptions = {
  drawn: string;
  /** What the marking says; the page draws none of it. */
  property: string;
  marking: PdfMarking;
};

/** One page: `drawn`, then a filled box without a character inside the marking. */
export const markedPdf = ({ drawn, property, marking }: MarkedPdfOptions) => {
  const words = `/ActualText (${property})`;
  const box = "BT /T 20 Tf 100 100 Td <01> Tj ET";
  const inline = `/Span << ${words} >> BDC`;
  const content = {
    content: `${inline} ${box} EMC`,
    namedList: `/Span /P BDC ${box} EMC`,
    nested: `${inline} ${inline} ${box} EMC EMC`,
    structureElement: `/Span << /MCID 0 >> BDC ${box} EMC`,
  }[marking];
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R /MarkInfo << /Marked true >> /StructTreeRoot 8 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /StructParents 0 /Contents 4 0 R /Resources << /Font << /F 5 0 R /T 6 0 R >> /Properties << /P << ${words} >> >> >> >>`,
    pdfStream(`BT /F 12 Tf 20 150 Td (${drawn}) Tj ET ${content}`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /zz1 7 0 R >> /Encoding << /Type /Encoding /Differences [1 /zz1] >> /FirstChar 1 /LastChar 1 /Widths [1000] >>",
    pdfStream("1000 0 0 0 1000 700 d1 0 0 1000 700 re f"),
    "<< /Type /StructTreeRoot /K 9 0 R /ParentTree << /Nums [0 [9 0 R]] >> >>",
    `<< /Type /StructElem /S /Span /P 8 0 R /Pg 3 0 R /K 0 ${words} /Alt (${property}) /E (${property}) >>`,
  ]);
};

const binary = (bytes: Uint8Array) => {
  let result = "";
  for (const byte of bytes) {
    result += String.fromCodePoint(byte);
  }
  return result;
};

type Box = { x: number; y: number; width: number; height: number };
type TextOptions = {
  x: number;
  y: number;
  size: number;
  font?: string;
  rotate?: number;
  /** How far the top leans to the right, by height: 0.2 makes italics. */
  slant?: number;
};
class FixturePage {
  private readonly commands: string[] = [];
  private rotation = 0;
  private crop = "";
  private image = "";
  readonly width: number;
  readonly height: number;
  private readonly encode: (text: string) => string;
  constructor(
    { width, height }: Pick<Box, "width" | "height">,
    encode: (text: string) => string,
  ) {
    this.width = width;
    this.height = height;
    this.encode = encode;
  }
  setRotation(angle: number) {
    this.rotation = angle;
  }
  setCropBox({ x, y, width, height }: Box) {
    this.crop = `/CropBox [${x} ${y} ${x + width} ${y + height}]`;
  }
  drawRectangle({ x, y, width, height, gray = 0 }: Box & { gray?: number }) {
    this.commands.push(`q ${gray} g ${x} ${y} ${width} ${height} re f Q`);
  }
  drawText(
    text: string,
    { x, y, size, font = "Helvetica", rotate = 0, slant = 0 }: TextOptions,
  ) {
    const radians = (rotate * Math.PI) / 180;
    const c = +Math.cos(radians).toFixed(6);
    const s = +Math.sin(radians).toFixed(6);
    const up = [slant * c - s, slant * s + c].map((part) => +part.toFixed(6));
    this.commands.push(
      `BT /${font} ${size} Tf ${c} ${s} ${up.join(" ")} ${x} ${y} Tm ${this.encode(text)} Tj ET`,
    );
  }
  operators(commands: string) {
    this.commands.push(commands);
  }
  drawImage(stream: string, { x, y, width, height }: Box) {
    this.image = stream;
    this.commands.push(`q ${width} 0 0 ${height} ${x} ${y} cm /Im Do Q`);
  }
  write(objects: string[]) {
    const image = this.image
      ? `/XObject << /Im ${objects.push(this.image)} 0 R >>`
      : "";
    const content = objects.push(pdfStream(this.commands.join("\n")));
    return objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width} ${this.height}] /Rotate ${this.rotation} ${this.crop} /Resources << /Font << /Helvetica 3 0 R /Helvetica-Bold 4 0 R /Courier 5 0 R >> ${image} >> /Contents ${content} 0 R >>`,
    );
  }
}

export class PdfFixture {
  private readonly pages: FixturePage[] = [];
  private readonly files = new Map<string, Uint8Array>();
  private readonly extra = new Map<string, number>();
  addPage(options?: { size: "a4" | "letter" } | Pick<Box, "width" | "height">) {
    const sizes = {
      letter: { width: 612, height: 792 },
      a4: { width: 595, height: 842 },
    };
    const { width, height } =
      options && "width" in options ? options : sizes[options?.size ?? "a4"];
    const page = new FixturePage({ width, height }, (text) =>
      this.encode(text),
    );
    this.pages.push(page);
    return page;
  }
  addAttachment(name: string, bytes: Uint8Array) {
    this.files.set(name, bytes);
  }
  // Retain WinAnsi widths for Latin text. Map additional Central European
  // characters through ToUnicode rather than losing them in a byte string, and
  // name their shapes, so that the page draws the letters its text holds.
  encode(text: string) {
    let out = "";
    for (const letter of text) {
      let code = letter.codePointAt(0) ?? panic("Empty glyph");
      if (code > 255) {
        code = this.extra.get(letter) ?? 128 + this.extra.size;
        if (code >= 160 || letter.length !== 1) {
          panic("Unsupported custom glyph in PDF fixture");
        }
        this.extra.set(letter, code);
      }
      out += code.toString(16).padStart(2, "0");
    }
    return `<${out}>`;
  }
  bytes(info?: string) {
    const objects = ["", ""];
    const shapes = Array.from(
      this.extra,
      ([char, code]) =>
        // Glyph names take capital digits only.
        `${code} /uni${hex(char.codePointAt(0) ?? panic("Empty glyph")).toUpperCase()}`,
    );
    const encoding = this.extra.size
      ? `<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [${shapes.join(" ")}] >>`
      : "/WinAnsiEncoding";
    for (const font of ["Helvetica", "Helvetica-Bold", "Courier"]) {
      objects.push(
        `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding ${encoding} ${this.extra.size ? "/ToUnicode 6 0 R" : ""} >>`,
      );
    }
    if (this.extra.size) {
      const mappings = Array.from(
        this.extra,
        ([char, code]) =>
          `<${code.toString(16)}> <${hex(char.codePointAt(0) ?? panic("Empty glyph"))}>`,
      );
      objects.push(
        pdfStream(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CMapName /Fixture def /CMapType 2 def
1 begincodespacerange <00> <ff> endcodespacerange
2 beginbfrange <00> <7f> <0000> <a0> <ff> <00a0> endbfrange
${mappings.length} beginbfchar
${mappings.join("\n")}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`),
      );
    }
    const kids = this.pages.map((page) => `${page.write(objects)} 0 R`);
    const names = Array.from(this.files)
      .toSorted(([a], [b]) => Number(a > b) - Number(a < b))
      .map(([name, bytes]) => {
        const file = objects.push(
          pdfStream(binary(bytes), "/Type /EmbeddedFile"),
        );
        const key = filename(name);
        const spec = objects.push(
          `<< /Type /Filespec /F ${key} /UF ${key} /EF << /F ${file} 0 R >> >>`,
        );
        return `${key} ${spec} 0 R`;
      });
    objects[0] = `<< /Type /Catalog /Pages 2 0 R ${names.length ? `/Names << /EmbeddedFiles << /Names [${names.join(" ")}] >> >>` : ""} >>`;
    objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(" ")}] >>`;
    return pdfObjects(objects, info ? `/Info ${objects.push(info)} 0 R` : "");
  }
}
