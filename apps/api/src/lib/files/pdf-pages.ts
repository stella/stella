import {
  AnnotationFlags,
  type PDF,
  PdfArray,
  PdfDict,
  PdfNumber,
  type PdfObject,
  type PDFPage,
  type PdfRef,
  PdfStream,
  PdfString,
} from "@libpdf/core";

import { normalizeUnicode } from "@stll/text-normalize";

import type { PdfPage } from "@/api/lib/files/pdf-worker-protocol";

/** Deeper nesting than any writer of documents produces. */
const MAX_FORM_DEPTH = 8;

/** More values filled in on one page than are compared with its text. */
const MAX_FILLED_IN = 500;

type Resolve = (ref: PdfRef) => PdfObject | null;

type PageChar = ReturnType<
  PDFPage["extractText"]
>["lines"][number]["spans"][number]["chars"][number];

/** The pixels of every image the page's resources name, nested ones too. */
const imagePixels = (pdf: PDF, page: PDFPage): number => {
  const resolve = (ref: PdfRef) => pdf.getObject(ref);
  const seenAt = new Map<PdfStream, number>();
  const pixelsIn = (resources: PdfDict | null, depth: number): number => {
    const named = resources?.getDict("XObject", resolve);
    if (named === undefined || depth > MAX_FORM_DEPTH) {
      return 0;
    }
    let pixels = 0;
    for (const { value: key } of named.keys()) {
      const object = named.get(key, resolve);
      if (!(object instanceof PdfStream)) {
        continue;
      }
      const previousDepth = seenAt.get(object);
      const subtype = object.getName("Subtype", resolve)?.value;
      if (subtype === "Image") {
        if (previousDepth !== undefined) {
          continue;
        }
        seenAt.set(object, depth);
        const width = object.getNumber("Width", resolve)?.value ?? 0;
        const height = object.getNumber("Height", resolve)?.value ?? 0;
        pixels += width * height;
      } else if (subtype === "Form") {
        if (previousDepth !== undefined && previousDepth <= depth) {
          continue;
        }
        seenAt.set(object, depth);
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

type Box = { left: number; bottom: number; right: number; top: number };

/** Text a form or a note puts on the page, null where it cannot be told. */
type FilledIn = { text: string | null; box: Box | null; exact: boolean };

const withoutSpaces = (text: string): string =>
  normalizeUnicode(text, "NFKC").replaceAll(/\s/gu, "");

const boxOf = (rect: PdfArray | undefined, resolve: Resolve): Box | null => {
  const sides = [0, 1, 2, 3].flatMap((index) => {
    const side = rect?.at(index, resolve);
    return side instanceof PdfNumber ? [side.value] : [];
  });
  const [x1, y1, x2, y2] = sides;
  return x1 === undefined ||
    y1 === undefined ||
    x2 === undefined ||
    y2 === undefined
    ? null
    : {
        left: Math.min(x1, x2),
        bottom: Math.min(y1, y2),
        right: Math.max(x1, x2),
        top: Math.max(y1, y2),
      };
};

/** Whether a number of flags, each a power of two, has this one. */
const hasFlag = (flags: number, flag: AnnotationFlags): boolean =>
  Math.floor(flags / flag) % 2 === 1;

/** A field's entry, on the field or on one it belongs to. */
const fieldEntry = (
  widget: PdfDict,
  key: "V" | "Opt",
  resolve: Resolve,
): PdfObject | undefined => {
  let field: PdfDict | undefined = widget;
  for (let depth = 0; depth <= MAX_FORM_DEPTH; depth += 1) {
    const entry = field?.get(key, resolve);
    if (entry !== undefined) {
      return entry;
    }
    field = field?.getDict("Parent", resolve);
  }
  return undefined;
};

const stringsOf = (array: PdfArray, resolve: Resolve): PdfObject[] => {
  const items: PdfObject[] = [];
  for (let index = 0; index < array.length; index += 1) {
    const item = array.at(index, resolve);
    if (item !== undefined) {
      items.push(item);
    }
  }
  return items;
};

/** The text a list shows for each option it stores under another value. */
const shownOptions = (
  options: PdfObject | undefined,
  resolve: Resolve,
): ReadonlyMap<string, string> => {
  const shown = new Map<string, string>();
  if (!(options instanceof PdfArray)) {
    return shown;
  }
  for (const option of stringsOf(options, resolve)) {
    const [stored, printed] =
      option instanceof PdfArray ? stringsOf(option, resolve) : [];
    if (stored instanceof PdfString && printed instanceof PdfString) {
      shown.set(stored.asString(), printed.asString());
    }
  }
  return shown;
};

const textsOf = (
  value: PdfObject | undefined,
  resolve: Resolve,
): (string | null)[] => {
  if (value instanceof PdfString) {
    return [value.asString()];
  }
  if (value instanceof PdfStream) {
    return [null];
  }
  // A list's chosen options. A tick or a signature is no text.
  return value instanceof PdfArray
    ? stringsOf(value, resolve).flatMap((option) =>
        option instanceof PdfString ? [option.asString()] : [],
      )
    : [];
};

/** What the page's visible form fields and notes say, before they are drawn. */
const filledInOn = (page: PDFPage, resolve: Resolve): FilledIn[] => {
  const annotations = page.dict.getArray("Annots", resolve);
  const filled: FilledIn[] = [];
  for (let index = 0; index < (annotations?.length ?? 0); index += 1) {
    const annotation = annotations?.at(index, resolve);
    if (!(annotation instanceof PdfDict)) {
      continue;
    }
    const flags = annotation.getNumber("F", resolve)?.value ?? 0;
    const subtype = annotation.getName("Subtype", resolve)?.value;
    const isHidden =
      hasFlag(flags, AnnotationFlags.Hidden) ||
      hasFlag(flags, AnnotationFlags.NoView);
    if (isHidden || (subtype !== "Widget" && subtype !== "FreeText")) {
      continue;
    }
    const box = boxOf(annotation.getArray("Rect", resolve), resolve);
    if (box !== null && (box.left === box.right || box.bottom === box.top)) {
      continue;
    }
    const options = shownOptions(
      subtype === "Widget" ? fieldEntry(annotation, "Opt", resolve) : undefined,
      resolve,
    );
    const texts = textsOf(
      subtype === "Widget"
        ? fieldEntry(annotation, "V", resolve)
        : annotation.get("Contents", resolve),
      resolve,
    );
    const exact = texts.length === 1;
    filled.push(
      ...texts.map((text) => ({
        text: text === null ? null : (options.get(text) ?? text),
        box,
        exact,
      })),
    );
  }
  return filled;
};

/** Whether the page's text holds it, where it was filled in. */
const isDrawn = (
  { text, box, exact }: FilledIn,
  chars: readonly PageChar[],
): boolean => {
  const expected = text === null ? null : withoutSpaces(text);
  if (expected === "") {
    return true;
  }
  if (expected === null || box === null) {
    return false;
  }
  const inBox = chars
    .filter(({ bbox }) => {
      const x = bbox.x + bbox.width / 2;
      const y = bbox.y + bbox.height / 2;
      return x >= box.left && x <= box.right && y >= box.bottom && y <= box.top;
    })
    .map(({ char }) => char)
    .join("");
  const drawn = withoutSpaces(inBox);
  return exact ? drawn === expected : drawn.includes(expected);
};

/** Whether every value filled in on a page stands in its text. */
const holdsFilledIn = (
  filledIn: readonly FilledIn[],
  chars: readonly PageChar[],
): boolean =>
  filledIn.length <= MAX_FILLED_IN &&
  filledIn.every((filled) => isDrawn(filled, chars));

/**
 * Every page as it is printed: what was filled into its form and annotated on
 * it counts as its text, and its images tell a scan from a page of writing.
 * A program that fills a form may leave drawing it to the reader, and a form
 * only a viewer can lay out has no page text at all; a page lacking such a
 * text says so.
 */
export const readPdfPages = (pdf: PDF): PdfPage[] => {
  const resolve = (ref: PdfRef) => pdf.getObject(ref);
  const isLaidOutByViewer =
    pdf.getCatalog().getBool("NeedsRendering", resolve)?.value === true;
  const pages = pdf.getPages().map((page) => ({
    page,
    filledIn: filledInOn(page, resolve),
  }));
  pdf.getForm()?.flatten();
  pdf.flattenAnnotations();
  return pages.map(({ page, filledIn }) => {
    const { lines } = page.extractText();
    const chars = lines.flatMap(({ spans }) =>
      spans.flatMap((span) => span.chars),
    );
    return {
      lines: lines.map((line) => line.text),
      imagePixels: imagePixels(pdf, page),
      lacksFilledInText: isLaidOutByViewer || !holdsFilledIn(filledIn, chars),
    };
  });
};
