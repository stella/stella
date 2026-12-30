/**
 * The document understanding record: what stella knows about one file of one
 * entity version, in layers. This module owns the structure layer's shape and
 * its deterministic builders; nothing here calls a model.
 *
 * The record is an index into the source, never evidence: a consumer uses it
 * to find where to look, then re-reads and cites the source span itself.
 */
import * as v from "valibot";

/** The layers of a record, each built by its own builder. */
const DOCUMENT_UNDERSTANDING_LAYERS = [
  "structure",
  "description",
  "facts",
] as const;
export type DocumentUnderstandingLayer =
  (typeof DOCUMENT_UNDERSTANDING_LAYERS)[number];

/** Whether a stored layer can be used as it is. */
export type DocumentUnderstandingLayerState = "missing" | "stale" | "ready";

/**
 * Which reading built the structure layer. `none` means no processing run
 * read the file (an encrypted or unsupported file); `ocr` outranks `native`
 * for the same source, because a scanned PDF's native reading saw no text.
 */
export const DOCUMENT_STRUCTURE_SOURCES = ["native", "ocr", "none"] as const;
export type DocumentStructureSource =
  (typeof DOCUMENT_STRUCTURE_SOURCES)[number];

/**
 * Bump when the structure builders' output changes; records built by an older
 * version are rebuilt lazily by the next processing run of their source.
 */
export const DOCUMENT_STRUCTURE_VERSION = 1;

/**
 * Bump when the description's prompt or shape changes; descriptions built by
 * an older version are rebuilt lazily when a consumer asks for them again.
 */
export const DOCUMENT_DESCRIPTION_VERSION = 1;

/**
 * The current builder version of each layer; null while the layer has no
 * builder. A stored layer built by a lower version is stale.
 */
const DOCUMENT_UNDERSTANDING_LAYER_VERSIONS = {
  structure: DOCUMENT_STRUCTURE_VERSION,
  description: DOCUMENT_DESCRIPTION_VERSION,
  facts: null,
} as const satisfies Record<DocumentUnderstandingLayer, number | null>;

/**
 * The one derivation of a layer's state: missing without content, stale when
 * built by an older builder (or one that no longer exists), ready otherwise.
 * A layer has no lifecycle column; every reader asks this function.
 */
export const documentUnderstandingLayerState = (
  layer: DocumentUnderstandingLayer,
  stored: { hasContent: boolean; version: number | null },
): DocumentUnderstandingLayerState => {
  if (!stored.hasContent || stored.version === null) {
    return "missing";
  }
  const current = DOCUMENT_UNDERSTANDING_LAYER_VERSIONS[layer];
  return current === null || stored.version < current ? "stale" : "ready";
};

/** How much of one unit (a page, a sheet, the whole file) could be read. */
const DOCUMENT_UNIT_READABILITIES = [
  "text",
  "ocr",
  "unreadable",
  "encrypted",
  "unsupported",
  "truncated",
] as const;
export type DocumentUnitReadability =
  (typeof DOCUMENT_UNIT_READABILITIES)[number];

export const DOCUMENT_STRUCTURE_LIMITS = {
  units: 5000,
  headings: 2000,
  headingChars: 300,
  sheetNameChars: 300,
  blockIds: 5000,
  blockIdChars: 128,
} as const;

const readabilitySchema = v.picklist(DOCUMENT_UNIT_READABILITIES);
const positiveIntegerSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const countSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

const unitSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("page"),
    /** One-based page number. */
    number: positiveIntegerSchema,
    readability: readabilitySchema,
  }),
  v.strictObject({
    kind: v.literal("sheet"),
    /** One-based sheet position in the workbook. */
    number: positiveIntegerSchema,
    name: v.pipe(
      v.string(),
      v.maxLength(DOCUMENT_STRUCTURE_LIMITS.sheetNameChars),
    ),
    /** One-based last header row; null when the sheet states none. */
    headerRow: v.nullable(positiveIntegerSchema),
    /** Rows below the header. */
    rowCount: countSchema,
    readability: readabilitySchema,
  }),
  v.strictObject({
    /** The whole file, for formats read without pages or sheets. */
    kind: v.literal("file"),
    readability: readabilitySchema,
  }),
]);
type DocumentStructureUnit = v.InferOutput<typeof unitSchema>;

const headingSchema = v.strictObject({
  /** One-based heading depth. */
  level: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(9)),
  text: v.pipe(v.string(), v.maxLength(DOCUMENT_STRUCTURE_LIMITS.headingChars)),
  /** Index of the enclosing heading in `headings`; null at the top level. */
  parent: v.nullable(countSchema),
  /** The folio block that holds the heading, for DOCX. */
  blockId: v.nullable(
    v.pipe(v.string(), v.maxLength(DOCUMENT_STRUCTURE_LIMITS.blockIdChars)),
  ),
});
export type DocumentStructureHeading = v.InferOutput<typeof headingSchema>;

/** What a structure reading of a file's bytes found, before its text joins. */
export const documentStructureReadingSchema = v.strictObject({
  units: v.pipe(
    v.array(unitSchema),
    v.maxLength(DOCUMENT_STRUCTURE_LIMITS.units),
  ),
  unitsOmitted: countSchema,
  headings: v.pipe(
    v.array(headingSchema),
    v.maxLength(DOCUMENT_STRUCTURE_LIMITS.headings),
  ),
  headingsOmitted: countSchema,
  blockIds: v.pipe(
    v.array(
      v.pipe(v.string(), v.maxLength(DOCUMENT_STRUCTURE_LIMITS.blockIdChars)),
    ),
    v.maxLength(DOCUMENT_STRUCTURE_LIMITS.blockIds),
  ),
  blockIdsOmitted: countSchema,
});
export type DocumentStructureReading = v.InferOutput<
  typeof documentStructureReadingSchema
>;

export const documentStructureSchema = v.strictObject({
  ...documentStructureReadingSchema.entries,
  /** The MIME type the file was read as. */
  format: v.pipe(v.string(), v.maxLength(255)),
  /** Characters of extracted text the search projection holds. */
  textCharCount: countSchema,
  /** The extracted text stopped at the projection's character limit. */
  textTruncated: v.boolean(),
});
export type DocumentStructure = v.InferOutput<typeof documentStructureSchema>;

const truncate = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : text.slice(0, maxChars);

/** Keep the first `max` items and count the rest. */
const capItems = <T>(
  items: readonly T[],
  max: number,
): { kept: T[]; omitted: number } => ({
  kept: items.slice(0, max),
  omitted: Math.max(0, items.length - max),
});

/**
 * Link flat headings into a tree: each heading's parent is the nearest
 * earlier heading of a lower level. Input order is document order.
 */
export const linkHeadings = (
  headings: readonly {
    level: number;
    text: string;
    blockId: string | null;
  }[],
): { headings: DocumentStructureHeading[]; headingsOmitted: number } => {
  const { kept, omitted } = capItems(
    headings.filter((heading) => heading.text.trim().length > 0),
    DOCUMENT_STRUCTURE_LIMITS.headings,
  );
  const open: { level: number; index: number }[] = [];
  const linked = kept.map((heading, index): DocumentStructureHeading => {
    const level = Math.min(9, Math.max(1, Math.trunc(heading.level)));
    while ((open.at(-1)?.level ?? 0) >= level) {
      open.pop();
    }
    const parent = open.at(-1)?.index ?? null;
    open.push({ level, index });
    return {
      level,
      text: truncate(
        heading.text.trim(),
        DOCUMENT_STRUCTURE_LIMITS.headingChars,
      ),
      parent,
      blockId:
        heading.blockId === null
          ? null
          : truncate(heading.blockId, DOCUMENT_STRUCTURE_LIMITS.blockIdChars),
    };
  });
  return { headings: linked, headingsOmitted: omitted };
};

const FENCE_OPENING = /^ {0,3}(?:`{3,}|~{3,})/u;

type Fence = { marker: string; length: number; info: string };

/**
 * The fence a line opens or closes, or null. A closing fence repeats the
 * opening marker at least as long and carries no info string; a backtick
 * fence's info string holds no backtick.
 */
const fenceOf = (line: string): Fence | null => {
  const opening = FENCE_OPENING.exec(line)?.[0];
  if (opening === undefined) {
    return null;
  }
  const run = opening.trimStart();
  const marker = run.charAt(0);
  const info = line.slice(opening.length);
  return marker === "`" && info.includes("`")
    ? null
    : { marker, length: run.length, info };
};

const closesFence = (line: string, open: Fence) => {
  const fence = fenceOf(line);
  return (
    fence !== null &&
    fence.marker === open.marker &&
    fence.length >= open.length &&
    fence.info.trim() === ""
  );
};

/** An ATX heading line's level and text, or null. Linear: no backtracking. */
const atxHeading = (line: string): { level: number; text: string } | null => {
  let level = 0;
  while (level < line.length && line[level] === "#") {
    level += 1;
  }
  if (level === 0 || level > 6) {
    return null;
  }
  const separator = line[level];
  if (separator !== " " && separator !== "\t") {
    return null;
  }
  const isBlank = (char: string | undefined) => char === " " || char === "\t";
  let end = line.length;
  while (end > level && isBlank(line[end - 1])) {
    end -= 1;
  }
  // A closing run of `#` counts only when a blank precedes it.
  let closing = end;
  while (closing > level && line[closing - 1] === "#") {
    closing -= 1;
  }
  if (closing < end && isBlank(line[closing - 1])) {
    end = closing;
  }
  const text = line.slice(level, end).trim();
  return text.length === 0 ? null : { level, text };
};

/** ATX headings of converter-written Markdown, outside fenced code. */
export const markdownHeadings = (
  markdown: string,
): { level: number; text: string; blockId: null }[] => {
  const headings: { level: number; text: string; blockId: null }[] = [];
  let open: Fence | null = null;
  for (const line of markdown.split("\n")) {
    if (open !== null) {
      if (closesFence(line, open)) {
        open = null;
      }
      continue;
    }
    open = fenceOf(line);
    const heading = open === null ? atxHeading(line) : null;
    if (heading !== null) {
      headings.push({ ...heading, blockId: null });
    }
  }
  return headings;
};

const capUnits = (units: readonly DocumentStructureUnit[]) => {
  const { kept, omitted } = capItems(units, DOCUMENT_STRUCTURE_LIMITS.units);
  return { units: kept, unitsOmitted: omitted };
};

/** A reading with nothing but one whole-file unit. */
export const fileReading = (
  readability: DocumentUnitReadability,
): DocumentStructureReading => ({
  units: [{ kind: "file", readability }],
  unitsOmitted: 0,
  headings: [],
  headingsOmitted: 0,
  blockIds: [],
  blockIdsOmitted: 0,
});

/**
 * A PDF read page by page: a page with a text layer is `text`. Only the pages
 * the record keeps are asked; the rest are counted as omitted.
 */
export const pdfReading = ({
  pageCount,
  pageHasText,
}: {
  pageCount: number;
  pageHasText: (index: number) => boolean;
}): DocumentStructureReading => {
  const read = Math.min(pageCount, DOCUMENT_STRUCTURE_LIMITS.units);
  return {
    ...fileReading("text"),
    units: Array.from({ length: read }, (_, index): DocumentStructureUnit => ({
      kind: "page",
      number: index + 1,
      readability: pageHasText(index) ? "text" : "unreadable",
    })),
    unitsOmitted: pageCount - read,
  };
};

/** A DOCX read as folio blocks: headings carry their block id. */
export const docxReading = (
  blocks: readonly {
    id: string;
    kind: string;
    text: string;
    headingLevel?: number | undefined;
  }[],
): DocumentStructureReading => {
  const headings = blocks.flatMap((block) =>
    block.kind === "heading"
      ? [
          {
            level: block.headingLevel ?? 1,
            text: block.text,
            blockId: block.id,
          },
        ]
      : [],
  );
  const ids = capItems(
    blocks.map((block) =>
      truncate(block.id, DOCUMENT_STRUCTURE_LIMITS.blockIdChars),
    ),
    DOCUMENT_STRUCTURE_LIMITS.blockIds,
  );
  return {
    ...fileReading("text"),
    ...linkHeadings(headings),
    blockIds: ids.kept,
    blockIdsOmitted: ids.omitted,
  };
};

/**
 * A spreadsheet read as the document model's blocks: each sheet is a heading
 * followed by its tables. The first table's header rows name the header row,
 * and every table row below them counts.
 */
export const sheetReading = (
  blocks: readonly {
    kind: string;
    content?: readonly { text?: string | undefined }[] | undefined;
    table?: { grid: readonly unknown[]; headerRows: number } | undefined;
  }[],
): DocumentStructureReading => {
  type Sheet = {
    name: string;
    headerRow: number | null;
    rowCount: number;
    hasTable: boolean;
  };
  const sheets: Sheet[] = [];
  let current: Sheet | null = null;
  for (const block of blocks) {
    if (block.kind === "heading") {
      current = {
        name: truncate(
          block.content?.map((inline) => inline.text ?? "").join("") ?? "",
          DOCUMENT_STRUCTURE_LIMITS.sheetNameChars,
        ),
        headerRow: null,
        rowCount: 0,
        hasTable: false,
      };
      sheets.push(current);
      continue;
    }
    if (block.kind !== "table" || !block.table) {
      continue;
    }
    if (current === null) {
      // A table before any sheet name (a CSV) is one unnamed sheet.
      current = { name: "", headerRow: null, rowCount: 0, hasTable: false };
      sheets.push(current);
    }
    const headerRows = Math.max(0, Math.trunc(block.table.headerRows));
    if (!current.hasTable) {
      current.hasTable = true;
      current.headerRow = headerRows === 0 ? null : headerRows;
    }
    current.rowCount += Math.max(0, block.table.grid.length - headerRows);
  }
  return {
    ...fileReading("text"),
    ...capUnits(
      sheets.map((sheet, index): DocumentStructureUnit => ({
        kind: "sheet",
        number: index + 1,
        name: sheet.name,
        headerRow: sheet.headerRow,
        rowCount: sheet.rowCount,
        readability: "text",
      })),
    ),
  };
};

/** How readable a file is that only its extracted text describes. */
const textReadability = (
  text: string | null,
  truncated: boolean,
): DocumentUnitReadability => {
  if ((text ?? "").trim().length === 0) {
    return "unreadable";
  }
  return truncated ? "truncated" : "text";
};

/** An OCR page: unreadable without lines, truncated past the text limit. */
type OcrPageReadability = Extract<
  DocumentUnitReadability,
  "ocr" | "text" | "unreadable"
>;

type ExtractedTextLength = {
  charCount: number;
  maxChars: number;
};

/**
 * Extraction cuts a text at `maxChars`, so a stored text of that length goes on
 * in its file.
 */
export const isExtractedTextCut = ({
  charCount,
  maxChars,
}: ExtractedTextLength): boolean => charCount >= maxChars;

/**
 * Join a reading with the extracted text: Markdown headings fill in when the
 * reading found none, and a whole-file unit reflects whether text came out.
 */
export const composeDocumentStructure = ({
  format,
  reading,
  text,
  textIsMarkdown,
  maxChars,
}: {
  format: string;
  reading: DocumentStructureReading | null;
  text: string | null;
  textIsMarkdown: boolean;
  maxChars: number;
}): DocumentStructure => {
  const textCharCount = text?.length ?? 0;
  const textTruncated = isExtractedTextCut({
    charCount: textCharCount,
    maxChars,
  });
  const readability = textReadability(text, textTruncated);
  const base = reading ?? fileReading(readability);
  // A whole-file reading that only says the file parsed takes its
  // readability from the text that came out; an explicit outcome stays.
  const units = base.units.map((unit) =>
    unit.kind === "file" && unit.readability === "text"
      ? { ...unit, readability }
      : unit,
  );
  // Pages mean a PDF, whatever type it is stored under: its text is plain.
  const hasPages = base.units.some((unit) => unit.kind === "page");
  const headings =
    base.headings.length === 0 && textIsMarkdown && !hasPages && text
      ? linkHeadings(markdownHeadings(text))
      : { headings: base.headings, headingsOmitted: base.headingsOmitted };
  return {
    ...base,
    ...headings,
    units,
    format: truncate(format, 255),
    textCharCount,
    textTruncated,
  };
};

/**
 * The structure an OCR reading gives a PDF: a page with recognized lines is
 * `ocr`, one where recognition found none is `unreadable`, a page the file
 * itself gives is `text`, and a page whose text the projection cut is
 * `truncated`. `pageTextLengths` are each page's full text
 * length, so the cut is found as `assembleDocumentOcrResult` makes it.
 */
export const ocrDocumentStructure = ({
  format,
  pageReadabilities,
  pageTextLengths,
  pageSeparatorChars,
  maxChars,
  textCharCount,
  textTruncated,
}: {
  format: string;
  pageReadabilities: readonly OcrPageReadability[];
  pageTextLengths: readonly number[];
  pageSeparatorChars: number;
  maxChars: number;
  textCharCount: number;
  textTruncated: boolean;
}): DocumentStructure => {
  let consumed = 0;
  const units = pageReadabilities.map((readability, index) => {
    const start = consumed + (index === 0 ? 0 : pageSeparatorChars);
    const end = start + (pageTextLengths[index] ?? 0);
    consumed = end;
    return {
      kind: "page",
      number: index + 1,
      readability:
        readability !== "unreadable" && end > maxChars
          ? "truncated"
          : readability,
    } as const;
  });
  return {
    ...fileReading("ocr"),
    ...capUnits(units),
    format: truncate(format, 255),
    textCharCount,
    textTruncated,
  };
};
