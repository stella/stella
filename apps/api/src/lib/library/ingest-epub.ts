import { Result, TaggedError } from "better-result";

import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import {
  ownTableRows,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { createElement, type Element, isTag } from "@stll/html/nodes";
import type {
  Block,
  HeadingLevel,
  TableCell,
} from "@stll/legal-ast/document-ast";
import { normalizeInlineLine } from "@stll/legal-ast/inline-line";

import type { LibraryCompletenessManifest } from "@/api/db/schema";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  decodeEpubChapter,
  openEpubPackage,
} from "@/api/lib/files/epub-document";

import {
  type BookHeading,
  createBookSections,
  type ShardOptions,
} from "./book-sections";
import {
  type EpubNavigation,
  loadEpubHtml,
  readEpubNavigation,
} from "./epub-navigation";
import { buildTocTree, type IngestedLibraryBook } from "./ingest-docx";

export const LIBRARY_EPUB_PROCESSOR_VERSION = 2;

export class IngestEpubError extends TaggedError("IngestEpubError")<{
  message: string;
  cause?: unknown;
}> {}

const MAX_PACKAGE_XML_BYTES = 4 * 1024 * 1024;
// Leave space for a shard suffix within the stored title.
const MAX_BASE_TITLE_LENGTH = 480;
const MAX_CHAPTER_BYTES = 16 * 1024 * 1024;
const BLOCK_TAGS = new Set([
  "p",
  "blockquote",
  "li",
  "ol",
  "ul",
  "dl",
  "dt",
  "dd",
  "div",
  "section",
  "article",
  "main",
  "aside",
  "figure",
  "figcaption",
  "nav",
  "header",
  "footer",
  "address",
  "pre",
]);
const epubError = (message: string, cause?: unknown) =>
  new IngestEpubError({ message, cause });

const normalizeSpace = (text: string): string =>
  text.replace(/\s+/gu, " ").trim();

const headingLevelFromTag = (tagName: string): HeadingLevel | null => {
  switch (tagName) {
    case "h1": {
      return 1;
    }
    case "h2": {
      return 2;
    }
    case "h3": {
      return 3;
    }
    case "h4": {
      return 4;
    }
    case "h5": {
      return 5;
    }
    case "h6": {
      return 6;
    }
    default: {
      return null;
    }
  }
};

export type EpubChapterInput = {
  path: string;
  html: string;
};

const extractBlocksFromChapterHtml = (
  html: string,
  nextBlockNumber: () => number,
  targets: ReadonlyMap<string, BookHeading> | undefined,
) => {
  const loaded = loadEpubHtml(html);
  if (loaded.isErr()) {
    return Result.err(
      epubError("Could not read EPUB chapter markup", loaded.error),
    );
  }
  const $ = loaded.value;
  const blocks: Block[] = [];
  const outline = new Map<number, BookHeading>();
  const marked = new Set<string>();
  const root = targets?.get("");
  if (root) {
    outline.set(0, root);
  }
  const mark = (el: Element) => {
    const id = el.attribs["id"] ?? el.attribs["name"];
    if (!id) {
      return;
    }
    const target = targets?.get(id);
    if (target && !marked.has(id) && !outline.has(blocks.length)) {
      marked.add(id);
      outline.set(blocks.length, target);
    }
  };

  const readLine = (el: Element) => {
    const { plainText, inlines } = normalizeInlineLine(
      walkInlines($, $(el), {
        sanitizeHref: sanitizeUrl,
        parseImgAlt: true,
        parseSpanStyle: true,
        superscripts: true,
      }),
    );
    return { plainText, inlines };
  };
  const emitTable = (table: Element) => {
    const rows: TableCell[][] = [];
    ownTableRows($(table)).each((_, tr) => {
      const cells: TableCell[] = [];
      $(tr)
        .children("th,td")
        .each((__, cell) => {
          cells.push({
            ...readLine(cell),
            ...(cell.tagName === "th" ? { header: true as const } : {}),
          });
        });
      if (cells.length) {
        rows.push(cells);
      }
    });
    if (rows.length) {
      const id = `b-${nextBlockNumber()}`;
      const plainText = rows
        .map((row) => row.map((cell) => cell.plainText).join("\t"))
        .join("\n");
      blocks.push({ id, anchorId: id, type: "table", plainText, rows });
    }
  };

  // Flush only the direct inline runs around child blocks. Reading a
  // container's entire text duplicates nested list items and loses emphasis.
  const walk = (el: Element) => {
    mark(el);
    if (el.tagName === "table") {
      emitTable(el);
      return;
    }
    const level = headingLevelFromTag(el.tagName);
    let run: Element["children"] = [];
    const flush = () => {
      if (run.length === 0) {
        return;
      }
      const line = readLine(createElement("span", {}, run));
      run = [];
      if (!line.plainText) {
        return;
      }
      const id = `b-${nextBlockNumber()}`;
      blocks.push(
        level === null
          ? { id, anchorId: id, type: "paragraph", ...line }
          : { id, anchorId: id, type: "heading", level, ...line },
      );
    };
    for (const child of el.children) {
      if (
        isTag(child) &&
        (BLOCK_TAGS.has(child.tagName) ||
          child.tagName === "table" ||
          headingLevelFromTag(child.tagName) !== null)
      ) {
        flush();
        walk(child);
      } else {
        if (isTag(child) && targets) {
          mark(child);
          $(child)
            .find("[id], a[name]")
            .each((_, nested) => mark(nested));
        }
        run.push(child);
      }
    }
    flush();
  };
  const body = $("body").get(0);
  if (body) {
    walk(body);
  }
  outline.delete(blocks.length);
  const unmatched = (targets?.size ?? 0) - outline.size;
  if (!outline.size) {
    for (const [index, block] of blocks.entries()) {
      if (block.type === "heading") {
        outline.set(index, { title: block.plainText, level: block.level });
      }
    }
  }
  const title = normalizeSpace(visibleHtmlText($("head title").first()));
  return Result.ok({ title, blocks, outline, unmatched });
};

/**
 * Pure EPUB spine-chapters-to-sharded-book converter with NO preview char cap
 * so full-length legal treatises and commentaries ingest completely.
 */
export const ingestEpubChapters = (
  chapters: readonly EpubChapterInput[],
  options: ShardOptions = {},
  navigation?: EpubNavigation,
): Result<IngestedLibraryBook, IngestEpubError> => {
  const { sections, appendChapter } = createBookSections("chapter", options);

  let blockCounter = 0;
  const nextBlockNumber = () => {
    blockCounter += 1;
    return blockCounter;
  };

  let totalBlocks = 0;
  let extractedChapters = 0;
  let skippedChapters = 0;
  let unmatchedTargets = 0;

  for (const [chapterIndex, chapter] of chapters.entries()) {
    const extracted = extractBlocksFromChapterHtml(
      chapter.html,
      nextBlockNumber,
      navigation?.get(chapter.path),
    );
    if (extracted.isErr()) {
      return extracted;
    }
    const { title, blocks, outline, unmatched } = extracted.value;
    unmatchedTargets += unmatched;
    if (blocks.length === 0) {
      skippedChapters += 1;
      continue;
    }
    extractedChapters += 1;
    const fallbackTitle =
      title.slice(0, MAX_BASE_TITLE_LENGTH) || `Chapter ${chapterIndex + 1}`;
    appendChapter({
      items: blocks,
      fallbackTitle,
      blockOf: (block) => block,
      headingOf: (_, index) => outline.get(index),
    });
    totalBlocks += blocks.length;
  }

  if (sections.length === 0) {
    return Result.err(
      epubError("No readable text chapters were found in this EPUB archive."),
    );
  }

  const warnings =
    skippedChapters > 0
      ? [
          `Skipped ${skippedChapters} empty chapter(s) with no extractable text.`,
        ]
      : [];

  if (unmatchedTargets > 0) {
    warnings.push(
      `${unmatchedTargets} EPUB outline target(s) had no distinct readable destination.`,
    );
  }
  const completenessManifest: LibraryCompletenessManifest = {
    sourceFormat: "epub",
    expectedUnits: chapters.length,
    extractedUnits: extractedChapters,
    sectionCount: sections.length,
    blockCount: totalBlocks,
    footnoteCount: 0,
    endnoteCount: 0,
    truncated: false,
    warnings,
  };

  return Result.ok({
    sections,
    toc: buildTocTree(sections),
    completenessManifest,
  });
};

/**
 * Reads an EPUB ZIP archive through the bounded, zip-bomb-safe archive reader
 * and converts all linear spine chapters without preview truncation.
 */
export const ingestEpubBook = async (
  file: ScannedFile,
  options: ShardOptions = {},
): Promise<Result<IngestedLibraryBook, IngestEpubError>> => {
  const contents = await openEpubPackage(new Uint8Array(file.bytes), "library");
  if (contents.isErr()) {
    return Result.err(epubError(contents.error.message, contents.error));
  }
  const { readBytes, navigation: references } = contents.value;
  const chapterPaths = new Set(contents.value.chapters);
  const chapters: EpubChapterInput[] = [];
  for (const path of chapterPaths) {
    const part = readBytes(path, MAX_CHAPTER_BYTES);
    if (part.isErr()) {
      return Result.err(epubError(part.error.message, part.error));
    }
    if (part.value === null) {
      return Result.err(
        epubError("An EPUB chapter is missing from the archive"),
      );
    }
    const decoded = decodeEpubChapter(part.value);
    if (Result.isError(decoded)) {
      return Result.err(
        epubError(`EPUB chapter ${path} could not be decoded`, decoded.error),
      );
    }
    chapters.push({ path, html: decoded.value });
  }

  let navigation: EpubNavigation | undefined;
  for (const reference of references) {
    let html = chapters.find(
      (chapter) => chapter.path === reference.path,
    )?.html;
    if (html === undefined) {
      const part = readBytes(reference.path, MAX_PACKAGE_XML_BYTES);
      if (part.isErr() || part.value === null) {
        continue;
      }
      const decoded = decodeEpubChapter(part.value);
      if (decoded.isErr()) {
        continue;
      }
      html = decoded.value;
    }
    const parsed = readEpubNavigation(html, reference, chapterPaths);
    if (parsed.isOk() && parsed.value.size > 0) {
      navigation = parsed.value;
      break;
    }
  }
  const result = ingestEpubChapters(chapters, options, navigation);
  if (result.isOk() && references.length > 0 && !navigation) {
    result.value.completenessManifest.warnings.push(
      "The EPUB outline could not be read. Chapter headings were used instead.",
    );
  }
  return result;
};
