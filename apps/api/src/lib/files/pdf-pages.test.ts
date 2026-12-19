import { describe, expect, test } from "bun:test";

import { readPdfPages } from "./pdf-pages";

const LABEL = "Name of the debtor, part 1";
const RECT = "/Rect [50 600 300 624]";
const TEXT_FIELD = `/Type /Annot /Subtype /Widget /FT /Tx /T (debtor) ${RECT}`;

const stream = (entries: string, content: string) =>
  `<< ${entries} /Length ${String(content.length)} >>\nstream\n${content}\nendstream`;

const drawing = (text: string, entries = "/BBox [0 0 250 24]") =>
  stream(
    `/Type /XObject /Subtype /Form ${entries} /Resources << /Font << /Helv 5 0 R >> >>`,
    `BT /Helv 12 Tf 2 5 Td (${text}) Tj ET`,
  );

/** A page with a printed label and the annotation, numbered 6. */
const pdfWith = (
  annotation: string,
  {
    form = "/Fields [6 0 R]",
    catalog = "",
    times = 1,
    more = [],
  }: { form?: string; catalog?: string; times?: number; more?: string[] },
): Uint8Array => {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${catalog} /AcroForm << ${form} /DA (/Helv 12 Tf 0 g) >> >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /Helv 5 0 R >> >> /Annots [${"6 0 R ".repeat(times)}] >>`,
    stream("", `BT /Helv 14 Tf 50 700 Td (${LABEL}) Tj ET`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< ${annotation} >>`,
    ...more,
  ];
  let file = "%PDF-1.7\n";
  const offsets: string[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(file.length).padStart(10, "0")} 00000 n \n`);
    file += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  }
  const size = String(objects.length + 1);
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}`;
  return new TextEncoder().encode(
    `${file}${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${String(file.length)}\n%%EOF`,
  );
};

const readPage = async (file: Uint8Array) => (await readPdfPages(file)).at(0);

describe("readPdfPages", () => {
  test("reads a form value the file draws", async () => {
    const file = pdfWith(`${TEXT_FIELD} /V (Filled value) /AP << /N 7 0 R >>`, {
      more: [drawing("Filled value")],
    });
    expect(await readPage(file)).toEqual({
      lines: [LABEL, "Filled value"],
      imagePixels: 0,
      lacksFilledInText: false,
    });
  });

  test("checks inherited values against the widget and keeps the original bytes intact", async () => {
    const file = pdfWith(
      `/Subtype /Widget /Parent 7 0 R ${RECT} /AP << /N 8 0 R >>`,
      {
        form: "/Fields [7 0 R]",
        more: [
          "<< /FT /Tx /T (debtor) /V (Printed) /Kids [6 0 R] >>",
          drawing("Printed"),
        ],
      },
    );
    const original = file.slice();
    expect(await readPage(file)).toEqual({
      lines: [LABEL, "Printed"],
      imagePixels: 0,
      lacksFilledInText: false,
    });
    expect(file).toEqual(original);
  });

  test.each([2, 32])(
    "excludes hidden appearances with flags %i",
    async (flags) => {
      const file = pdfWith(
        `${TEXT_FIELD} /V (Hidden) /F ${String(flags)} /AP << /N 7 0 R >>`,
        {
          more: [drawing("Hidden")],
        },
      );
      expect(await readPage(file)).toEqual({
        lines: [LABEL],
        imagePixels: 0,
        lacksFilledInText: false,
      });
    },
  );

  test("counts an image inside a printed field appearance", async () => {
    const file = pdfWith(`${TEXT_FIELD} /AP << /N 7 0 R >>`, {
      more: [
        stream(
          "/Type /XObject /Subtype /Form /BBox [0 0 250 24] /Resources << /XObject << /Scan 8 0 R >> >>",
          "q 250 0 0 24 0 0 cm /Scan Do Q",
        ),
        stream(
          "/Type /XObject /Subtype /Image /ColorSpace /DeviceGray /Width 3 /Height 2 /BitsPerComponent 8",
          "000000",
        ),
      ],
    });
    expect((await readPage(file))?.imagePixels).toBe(6);
  });

  test("reads a list's choice by the text it shows", async () => {
    const file = pdfWith(
      `/Type /Annot /Subtype /Widget /FT /Ch /T (court) ${RECT} /V (1) /Opt [[(1) (Filled value)]] /AP << /N 7 0 R >>`,
      { more: [drawing("Filled value")] },
    );
    expect((await readPage(file))?.lacksFilledInText).toBe(false);
  });

  test.each([
    [
      "a value left for the reader to draw",
      `${TEXT_FIELD} /V (Filled value)`,
      { form: "/Fields [6 0 R] /NeedAppearances true" },
    ],
    // The label holds a "1" too, which is not where the field stands.
    ["a value the page prints elsewhere", `${TEXT_FIELD} /V (1)`, {}],
    [
      "a drawing without a size",
      `${TEXT_FIELD} /V (Filled value) /AP << /N 7 0 R >>`,
      { more: [drawing("Filled value", "")] },
    ],
    [
      "a value of the field it belongs to",
      `/Type /Annot /Subtype /Widget /Parent 7 0 R ${RECT}`,
      {
        form: "/Fields [7 0 R]",
        more: ["<< /FT /Tx /T (debtor) /V (Filled value) /Kids [6 0 R] >>"],
      },
    ],
    [
      "a drawing older than the value",
      `${TEXT_FIELD} /V (Filled value) /AP << /N 7 0 R >>`,
      { more: [drawing("Former text")] },
    ],
    [
      "a drawing whose text extends the value",
      `${TEXT_FIELD} /V (1000) /AP << /N 7 0 R >>`,
      { more: [drawing("10000")] },
    ],
    [
      "a note",
      `/Type /Annot /Subtype /FreeText /Contents (Filled value) ${RECT}`,
      { form: "/Fields []" },
    ],
    [
      "a form only a viewer lays out",
      `${TEXT_FIELD} /V (Filled value) /AP << /N 7 0 R >>`,
      { catalog: "/NeedsRendering true", more: [drawing("Filled value")] },
    ],
    [
      "more values than are compared",
      `${TEXT_FIELD} /V (Filled value) /AP << /N 7 0 R >>`,
      { times: 501, more: [drawing("Filled value")] },
    ],
  ])("says so when the text lacks %s", async (_, annotation, file) => {
    const page = await readPage(pdfWith(annotation, file));
    expect(page?.lacksFilledInText).toBe(true);
  });

  test.each([
    ["an empty field", `${TEXT_FIELD} /V ()`],
    ["a hidden field", `${TEXT_FIELD} /V (Filled value) /F 2`],
    [
      "a tick box",
      `/Type /Annot /Subtype /Widget /FT /Btn /T (agreed) /V /Yes ${RECT}`,
    ],
    ["a link", `/Type /Annot /Subtype /Link /Contents (Open) ${RECT}`],
    [
      "a field without a size",
      "/Type /Annot /Subtype /Widget /FT /Tx /T (debtor) /Rect [50 600 50 600] /V (Filled value)",
    ],
  ])("misses nothing in %s", async (_, annotation) => {
    const page = await readPage(pdfWith(annotation, {}));
    expect(page).toEqual({
      lines: [LABEL],
      imagePixels: 0,
      lacksFilledInText: false,
    });
  });
});
