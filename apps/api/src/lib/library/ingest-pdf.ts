import { Result, TaggedError } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { pushEach } from "@stll/collections";
import type { HeadingLevel, InlineBlock } from "@stll/legal-ast/document-ast";
import { readPdfLineJoins } from "@stll/legal-ast/hard-wrapped-lines";
import { withDesignatorHeadingLevels } from "@stll/legal-ast/heading-designator-levels";
import { LINE_JOIN } from "@stll/legal-ast/line-wrap";
import {
  bookPageNumberToken,
  hasReplacementCharacter,
  withoutSoftHyphens,
} from "@stll/legal-ast/page-furniture";

import type {
  LibraryCompletenessManifest,
  LibraryPageProvenanceEntry,
} from "@/api/db/schema";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readIsolatedPdfLayoutPages } from "@/api/lib/files/pdf-text-lines";
import { LIMITS } from "@/api/lib/limits";

import { createBookSections, type ShardOptions } from "./book-sections";
import { buildTocTree, type IngestedLibraryBook } from "./ingest-docx";
import { linkPdfFootnotes } from "./pdf-footnotes";
import { pageHeadingReader } from "./pdf-outline";
import {
  type BookPage,
  type PageBlock,
  prepareBookPage,
  type PreparedBookPage,
} from "./pdf-page-layout";
import {
  type BookOcrReader,
  recognizeBookScans,
  recoverPdfPages,
} from "./pdf-recovery";

export const LIBRARY_PDF_PROCESSOR_VERSION = 6;

export class IngestPdfError extends TaggedError("IngestPdfError")<{
  message: string;
  cause?: unknown;
}> {}

const splitPageIntoBlocks = (
  page: PreparedBookPage,
  nextBlockId: () => string,
  {
    seenHeaders,
    label,
  }: { seenHeaders: Set<string>; label: PrintedLabel | null | undefined },
): PageBlock[] => {
  // Each newline separates printed lines. Keep each page independent
  // so every reconstructed block still has one unambiguous source page.
  const boxes = page.lineBoxes;
  const detectHeadingLevel = pageHeadingReader(page);
  const folio = label ? boxes?.at(label.lineIndex) : undefined;
  const lines = page.lines.map((raw, index) => {
    const text = raw.trim();
    const box = boxes?.[index];
    // A running title may be a separate run beside a confirmed folio.
    if (box && folio && Math.abs(box.y - folio.y) <= folio.height * 0.4) {
      return { text, headingLevel: null };
    }
    const headingLevel = detectHeadingLevel(text, index);
    // Facing pages can mirror the same running head horizontally. Keep
    // the first occurrence and retain subsequent copies as ordinary text.
    if (headingLevel !== null && index < 2 && box) {
      const key = JSON.stringify([
        text,
        Math.round(box.y),
        Math.round(box.height),
      ]);
      if (seenHeaders.has(key)) {
        return { text, headingLevel: null };
      }
      seenHeaders.add(key);
    }
    return { text, headingLevel };
  });
  const joins =
    boxes !== null
      ? readPdfLineJoins(
          lines.map(({ text, headingLevel }, index) => {
            const box = boxes[index];
            return headingLevel === null && text !== "" && box
              ? { text, layout: { ...box, pageIndex: page.pageNumber } }
              : null;
          }),
        )
      : null;

  const items: PageBlock[] = [];
  let paragraph: string[] = [];
  let startLineIndex = 0;
  const flush = (headingLevel: HeadingLevel | null) => {
    if (paragraph.length === 0) {
      return;
    }
    const text = withoutSoftHyphens(
      paragraph
        .join("\n")
        .replaceAll(/(\p{L})[-\u00ad]\n(?=\p{Ll})/gu, "$1")
        .replaceAll("\n", " "),
    );
    paragraph = [];
    const id = nextBlockId();
    const block: InlineBlock =
      headingLevel !== null
        ? {
            id,
            anchorId: id,
            type: "heading",
            level: headingLevel,
            plainText: text,
            inlines: [{ type: "text", text }],
          }
        : {
            id,
            anchorId: id,
            type: "paragraph",
            plainText: text,
            inlines: [{ type: "text", text }],
          };
    items.push({
      block,
      startLineIndex,
      pageNumber: page.pageNumber,
    });
  };
  for (const [index, { text, headingLevel }] of lines.entries()) {
    if (
      text === "" ||
      page.noteStarts.has(index) ||
      headingLevel !== null ||
      joins?.[index] === LINE_JOIN.BREAK
    ) {
      flush(null);
    }
    if (text !== "") {
      if (paragraph.length === 0) {
        startLineIndex = index;
      }
      paragraph.push(text);
      if (headingLevel !== null) {
        flush(headingLevel);
      }
    }
  }
  flush(null);
  return items;
};

const MARGIN_FRACTION = 0.1;
// A single printed header can arrive as separate title, author and numeral runs.
const MARGIN_LINE_LIMIT = 4;
const WARNING_PAGE_LIMIT = 5;

type PrintedLabel = {
  page: number;
  number: number;
  center: number;
  edge: "start" | "end" | "alone";
  lineIndex: number;
};

const printedCandidates = ({
  pageNumber,
  lines,
  lineBoxes,
  pointHeight,
}: PreparedBookPage) => {
  const candidates: PrintedLabel[] = [];
  if (!lineBoxes || pointHeight === undefined || pointHeight <= 0) {
    return candidates;
  }
  if (lines.length < 2) {
    return candidates;
  }
  for (const [lineIndex, box] of lineBoxes.entries()) {
    if (
      lineIndex >= MARGIN_LINE_LIMIT &&
      lineIndex < lines.length - MARGIN_LINE_LIMIT
    ) {
      continue;
    }
    const line = lines.at(lineIndex)?.trim();
    if (!line || box.height <= 0) {
      continue;
    }
    const center = (box.y + box.height / 2) / pointHeight;
    if (
      center < 0 ||
      center > 1 ||
      (center < 1 - MARGIN_FRACTION && center > MARGIN_FRACTION)
    ) {
      continue;
    }
    const add = (edge: PrintedLabel["edge"], token: string | undefined) => {
      if (!token) {
        return;
      }
      const number = parseIntegerToken(token, { sign: "unsigned" }).unwrapOr(
        null,
      );
      if (number !== null) {
        candidates.push({ page: pageNumber, number, center, edge, lineIndex });
      }
    };
    const standalone = bookPageNumberToken(line);
    if (standalone) {
      add("alone", standalone);
    } else if (line.length <= 140 && /\p{L}/u.test(line)) {
      const words = line.split(/\s+/u);
      add("start", bookPageNumberToken(words.at(0) ?? ""));
      add("end", bookPageNumberToken(words.at(-1) ?? ""));
    }
  }
  return candidates;
};

// A number beside a running head must switch sides on facing pages.
// Otherwise consecutive chapter or provision headings look like pagination.
const follows = (first: PrintedLabel, next: PrintedLabel) =>
  first.page + 1 === next.page &&
  first.number + 1 === next.number &&
  Math.abs(first.center - next.center) <= 0.01 &&
  (first.edge === "alone"
    ? next.edge === "alone"
    : next.edge !== "alone" && first.edge !== next.edge);

// Every printed label needs a run of three, with no interpolation over gaps.
const printedPageLabels = (pages: readonly PreparedBookPage[]) => {
  const labels = new Map<number, PrintedLabel | null>();
  let before: PrintedLabel[] = [];
  let previous: PrintedLabel[] = [];
  for (const page of pages) {
    const current = printedCandidates(page);
    for (const middle of previous) {
      const first = before.find((entry) => follows(entry, middle));
      const last = current.find((entry) => follows(middle, entry));
      if (first && last) {
        for (const entry of [first, middle, last]) {
          const prior = labels.get(entry.page);
          labels.set(
            entry.page,
            prior === undefined || prior === entry ? entry : null,
          );
        }
      }
    }
    before = previous;
    previous = current;
  }
  return labels;
};

const buildPageProvenance = (
  items: readonly PageBlock[],
  labels: ReadonlyMap<number, PrintedLabel | null>,
): LibraryPageProvenanceEntry[] => {
  const entries: LibraryPageProvenanceEntry[] = [];
  for (const item of items) {
    const last = entries.at(-1);
    if (last !== undefined && last.pdfPageIndex === item.pageNumber) {
      last.endBlockAnchorId = item.block.anchorId;
    } else {
      entries.push({
        startBlockAnchorId: item.block.anchorId,
        endBlockAnchorId: item.block.anchorId,
        pdfPageIndex: item.pageNumber,
        printedPage: labels.get(item.pageNumber)?.number.toString(),
      });
    }
  }
  return entries;
};

export type IngestPdfOptions = ShardOptions & {
  fallbackTitle?: string;
};

/**
 * Pure PDF page-to-sharded-book converter so tests can exercise sharding and
 * page provenance without filesystem or PDF parser side effects.
 */
export const ingestPdfPages = (
  pages: readonly BookPage[],
  options: IngestPdfOptions = {},
): Result<IngestedLibraryBook, IngestPdfError> => {
  const { sections, appendChapter, nextBlockId } = createBookSections(
    "section",
    options,
  );
  const fallbackTitle = options.fallbackTitle ?? "Document";

  const allItems: PageBlock[] = [];
  const seenHeaders = new Set<string>();
  const prepared = pages.map(prepareBookPage);
  const labels = printedPageLabels(prepared);
  let nonEmptyPageCount = 0;
  for (const page of prepared) {
    const pageBlocks = splitPageIntoBlocks(page, nextBlockId, {
      seenHeaders,
      label: labels.get(page.pageNumber),
    });
    if (pageBlocks.length > 0) {
      nonEmptyPageCount += 1;
      pushEach(allItems, pageBlocks);
    }
  }

  if (allItems.length === 0) {
    return Result.err(
      new IngestPdfError({
        message: "No readable text was found in this PDF.",
      }),
    );
  }

  const headings = allItems.filter(({ block }) => block.type === "heading");
  const nested = withDesignatorHeadingLevels(
    headings.map(({ block }) => block),
  );
  for (const [index, item] of headings.entries()) {
    const heading = nested.at(index);
    if (heading?.type === "heading") {
      item.block = heading;
    }
  }

  const pagesByNumber = new Map(
    prepared.map((page) => [page.pageNumber, page]),
  );
  let footnoteCount = 0;
  appendChapter({
    items: allItems,
    fallbackTitle,
    blockOf: (item) => item.block,
    headingOf: ({ block }) =>
      block.type === "heading"
        ? { title: block.plainText, level: block.level }
        : undefined,
    prepareShard: (items) => {
      footnoteCount += linkPdfFootnotes(items, pagesByNumber);
      return { pageProvenance: buildPageProvenance(items, labels) };
    },
  });

  const missingPageCount = pages.length - nonEmptyPageCount;
  const warnings =
    missingPageCount > 0
      ? [
          `${missingPageCount} of ${pages.length} page(s) contained no extractable text and may require OCR.`,
        ]
      : [];
  const damagedPages = pages.filter((page) =>
    hasReplacementCharacter(page.text),
  );
  if (damagedPages.length > 0) {
    const sample = damagedPages
      .slice(0, WARNING_PAGE_LIMIT)
      .map((page) => page.pageNumber)
      .join(", ");
    warnings.push(
      `Replacement characters appear on ${damagedPages.length} PDF ${damagedPages.length === 1 ? "page" : "pages"}. Check the original before quoting (${sample}${damagedPages.length > WARNING_PAGE_LIMIT ? ", …" : ""}).`,
    );
  }
  // Ordinary books frequently contain blank separator or verso pages; only
  // mark the revision truncated/incomplete when >20% of pages lack text.
  const truncated =
    missingPageCount > 0 && nonEmptyPageCount / pages.length < 0.8;

  const completenessManifest: LibraryCompletenessManifest = {
    sourceFormat: "pdf",
    expectedUnits: pages.length,
    extractedUnits: nonEmptyPageCount,
    sectionCount: sections.length,
    blockCount: allItems.length,
    footnoteCount,
    endnoteCount: 0,
    truncated,
    warnings,
  };

  return Result.ok({
    sections,
    toc: buildTocTree(sections),
    completenessManifest,
  });
};

const SCAN_WARNINGS = {
  complete: null,
  disabled:
    "No extractable text was found. Automatic OCR is disabled for this organization.",
  unavailable: "Local OCR is unavailable for pages without a text layer.",
  failed: "Local OCR could not read pages without a text layer.",
  limit:
    "The PDF exceeds the local OCR limit. Split it into smaller files or add a searchable text layer before uploading.",
} as const satisfies Record<
  Awaited<ReturnType<typeof recognizeBookScans>>["status"],
  string | null
>;

/**
 * Book sections reference page numbers. Keep blank pages in the sequence
 * so each section still points to the right page in the source file.
 */
export const ingestPdfBook = async (
  file: ScannedFile,
  {
    readOcr,
    ...options
  }: IngestPdfOptions & { readOcr?: BookOcrReader | undefined } = {},
): Promise<Result<IngestedLibraryBook, IngestPdfError>> => {
  const loaded = await readIsolatedPdfLayoutPages(
    new Uint8Array(file.bytes),
    LIMITS.extractionTimeoutMs,
  );
  if (Result.isError(loaded)) {
    return Result.err(
      new IngestPdfError({
        message: "Failed to read text from PDF file",
        cause: loaded.error,
      }),
    );
  }
  const recovery = await recoverPdfPages(
    file,
    loaded.value.map((page, index) => ({
      pageNumber: index + 1,
      ...page,
    })),
    { readOcr },
  );
  const scans = await recognizeBookScans(file, recovery.pages, readOcr);
  const book = ingestPdfPages(scans.pages, options);
  const warning = SCAN_WARNINGS[scans.status];
  if (book.isErr() && warning) {
    return Result.err(new IngestPdfError({ message: warning }));
  }
  if (book.isOk()) {
    const { warnings } = book.value.completenessManifest;
    if (warning && scans.status !== "disabled") {
      warnings.push(warning);
    }
    if (scans.recognized.length) {
      warnings.push(
        `Local OCR supplied text for ${scans.recognized.length} PDF page(s). Check the original before quoting (pages ${scans.recognized.slice(0, WARNING_PAGE_LIMIT).join(", ")}${scans.recognized.length > WARNING_PAGE_LIMIT ? ", …" : ""}).`,
      );
    }
    if (recovery.recoveredPages.length > 0) {
      warnings.push(
        `Recovered unreadable characters on ${recovery.recoveredPages.length} PDF page(s), including ${recovery.ocrPages.length} with local OCR. Check the original before quoting.`,
      );
    }
    for (const stage of recovery.failures) {
      warnings.push(
        `PDF text recovery could not complete the ${stage} pass. Unresolved characters remain in the text.`,
      );
    }
  }
  return book;
};
