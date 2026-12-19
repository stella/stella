import { Result, TaggedError } from "better-result";

import type { Block, HeadingLevel } from "@stll/legal-ast/document-ast";

import type {
  LibraryCompletenessManifest,
  LibraryPageProvenanceEntry,
  LibraryTocNode,
} from "@/api/db/schema";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import type { PdfPageText } from "@/api/lib/files/pdf-page-text";
import { readIsolatedPdfTextPages } from "@/api/lib/files/pdf-text-lines";
import { LIMITS } from "@/api/lib/limits";

import {
  DEFAULT_MAX_BLOCKS_PER_SHARD,
  DEFAULT_MAX_BYTES_PER_SHARD,
  type IngestedLibraryBook,
  type IngestedLibrarySection,
} from "./ingest-docx";
import { claimSectionSlug } from "./section-slug";

export const LIBRARY_PDF_PROCESSOR_VERSION = 2;

export class IngestPdfError extends TaggedError("IngestPdfError")<{
  message: string;
  cause?: unknown;
}> {}

const NUMBERED_HEADING_PATTERN = /^\d+(?:\.\d+){0,2}\.\s+[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/u;
const RUNNING_HEADER_PROSE_PATTERN =
  /^(?:[Aa]rticle|[Ss]ection|[Čč]l\.|§)\s*\d+[a-z]?\s+\d+\s+\p{Ll}/u;

const detectHeadingLevel = (line: string): HeadingLevel | null => {
  const trimmed = line.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 140 ||
    /[.;,]\s*$/u.test(trimmed) ||
    RUNNING_HEADER_PROSE_PATTERN.test(trimmed)
  ) {
    return null;
  }
  if (/^(?:část|part|kapitola|chapter|hlava)\s+/iu.test(trimmed)) {
    return 1;
  }
  if (/^(?:§\s*\d+|čl\.\s*\d+|díl|oddíl|section|article)\b/iu.test(trimmed)) {
    return 2;
  }
  if (NUMBERED_HEADING_PATTERN.test(trimmed)) {
    return 2;
  }
  return null;
};

type PageBlock = {
  block: Block;
  pageNumber: number;
  headingLevel: HeadingLevel | null;
  headingText: string | null;
  plainText: string;
  byteLength: number;
};

const splitPageIntoBlocks = (
  page: PdfPageText,
  nextBlockNumber: () => number,
): PageBlock[] => {
  const rawParagraphs = page.text
    .replaceAll("\r\n", "\n")
    .split(/\n[ \t]*\n/u)
    .map((chunk) =>
      chunk
        .replaceAll(/(\p{L})-[ \t]*\n[ \t]*(\p{L})/gu, "$1$2")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join(" "),
    )
    .filter((chunk) => chunk.length > 0);

  const items: PageBlock[] = [];
  for (const text of rawParagraphs) {
    const id = `b-${nextBlockNumber()}`;
    const headingLevel = detectHeadingLevel(text);
    const block: Block =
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
      pageNumber: page.pageNumber,
      headingLevel,
      headingText: headingLevel !== null ? text : null,
      plainText: text,
      byteLength: Buffer.byteLength(text, "utf-8"),
    });
  }
  return items;
};

const buildPageProvenance = (
  items: readonly PageBlock[],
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
      });
    }
  }
  return entries;
};

export type IngestPdfOptions = {
  maxBlocksPerShard?: number;
  maxBytesPerShard?: number;
  fallbackTitle?: string;
};

/**
 * Pure PDF page-to-sharded-book converter so tests can exercise sharding and
 * page provenance without filesystem or PDF parser side effects.
 */
export const ingestPdfPages = (
  pages: readonly PdfPageText[],
  options: IngestPdfOptions = {},
): Result<IngestedLibraryBook, IngestPdfError> => {
  const maxBlocks = options.maxBlocksPerShard ?? DEFAULT_MAX_BLOCKS_PER_SHARD;
  const maxBytes = options.maxBytesPerShard ?? DEFAULT_MAX_BYTES_PER_SHARD;
  const fallbackTitle = options.fallbackTitle ?? "Document";

  let blockCounter = 0;
  const nextBlockNumber = () => {
    blockCounter += 1;
    return blockCounter;
  };

  const allItems: PageBlock[] = [];
  let nonEmptyPageCount = 0;
  for (const page of pages) {
    const pageBlocks = splitPageIntoBlocks(page, nextBlockNumber);
    if (pageBlocks.length > 0) {
      nonEmptyPageCount += 1;
      allItems.push(...pageBlocks);
    }
  }

  if (allItems.length === 0) {
    return Result.err(
      new IngestPdfError({
        message:
          "No extractable text was found in this PDF. Image-only scanned PDFs require OCR before uploading to the library.",
      }),
    );
  }

  const sections: IngestedLibrarySection[] = [];
  const toc: LibraryTocNode[] = [];
  const nextSuffix = new Map<string, number>();

  let currentTitle = fallbackTitle;
  let currentLevel: HeadingLevel = 1;
  let currentItems: PageBlock[] = [];
  let currentBytes = 0;

  const flushShard = () => {
    if (currentItems.length === 0) {
      return;
    }
    const sectionIndex = sections.length;
    const slug = claimSectionSlug(nextSuffix, {
      title: currentTitle,
      fallback: "section",
      maxLength: 120,
    });
    const plainText = currentItems.map((i) => i.plainText).join("\n\n");
    sections.push({
      sectionIndex,
      slug,
      title: currentTitle,
      headingLevel: currentLevel,
      parentSectionIndex: null,
      blocks: currentItems.map((i) => i.block),
      notes: [],
      pageProvenance: buildPageProvenance(currentItems),
      plainText,
    });
    toc.push({
      sectionId: "",
      sectionIndex,
      slug,
      title: currentTitle,
      headingLevel: currentLevel,
      children: [],
    });
    currentItems = [];
    currentBytes = 0;
  };

  for (const item of allItems) {
    const startsNewHeading =
      item.headingLevel !== null &&
      item.headingLevel <= 2 &&
      currentItems.length > 0;
    const exceedsBudget =
      currentItems.length >= maxBlocks ||
      (currentItems.length > 0 && currentBytes + item.byteLength > maxBytes);

    if (startsNewHeading || exceedsBudget) {
      flushShard();
      if (item.headingText !== null && item.headingLevel !== null) {
        currentTitle = item.headingText;
        currentLevel = item.headingLevel;
      } else {
        currentTitle = `${fallbackTitle} (p. ${item.pageNumber})`;
        currentLevel = 1;
      }
    } else if (
      currentItems.length === 0 &&
      item.headingText !== null &&
      item.headingLevel !== null
    ) {
      currentTitle = item.headingText;
      currentLevel = item.headingLevel;
    }

    currentItems.push(item);
    currentBytes += item.byteLength;
  }
  flushShard();

  const missingPageCount = pages.length - nonEmptyPageCount;
  const warnings =
    missingPageCount > 0
      ? [
          `${missingPageCount} of ${pages.length} page(s) contained no extractable text and may require OCR.`,
        ]
      : [];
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
    footnoteCount: 0,
    endnoteCount: 0,
    truncated,
    warnings,
  };

  return Result.ok({ sections, toc, completenessManifest });
};

/**
 * Book sections reference page numbers. Keep blank pages in the sequence
 * so each section still points to the right page in the source file.
 */
export const ingestPdfBook = async (
  file: ScannedFile,
  options: IngestPdfOptions = {},
): Promise<Result<IngestedLibraryBook, IngestPdfError>> => {
  const loaded = await readIsolatedPdfTextPages(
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
  return ingestPdfPages(
    loaded.value.map((text, index) => ({
      pageNumber: index + 1,
      text,
      lineBoxes: null,
    })),
    options,
  );
};
