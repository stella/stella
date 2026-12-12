import { Result, TaggedError } from "better-result";

import { load } from "@stll/html";
import type {
  Block,
  HeadingLevel,
  TableCell,
} from "@stll/legal-ast/document-ast";
import { slugify } from "@stll/text-normalize";

import type {
  LibraryCompletenessManifest,
  LibraryTocNode,
} from "@/api/db/schema";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  openDocumentArchive,
  readArchiveEntry,
} from "@/api/lib/files/document-archive";
import {
  type DocumentXmlNode,
  parseStandaloneXml,
} from "@/api/lib/files/xml-document-package";

import {
  DEFAULT_MAX_BLOCKS_PER_SHARD,
  DEFAULT_MAX_BYTES_PER_SHARD,
  type IngestedLibraryBook,
  type IngestedLibrarySection,
} from "./ingest-docx";

export const LIBRARY_EPUB_PROCESSOR_VERSION = 1;

export class IngestEpubError extends TaggedError("IngestEpubError")<{
  message: string;
  cause?: unknown;
}> {}

const CONTAINER_PATH = "META-INF/container.xml";
const CONTAINER_NS = "urn:oasis:names:tc:opendocument:xmlns:container";
const OPF_NS = "http://www.idpf.org/2007/opf";
const MAX_PACKAGE_XML_BYTES = 4 * 1024 * 1024;
const MAX_CHAPTER_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_READ_BYTES = 256 * 1024 * 1024;
const BLOCK_SELECTOR =
  "h1, h2, h3, h4, h5, h6, p, blockquote, li, table, div, section, article";
const CONTAINER_TAGS: ReadonlySet<string> = new Set([
  "div",
  "section",
  "article",
]);
const CHAPTER_TYPES: ReadonlySet<string> = new Set([
  "application/xhtml+xml",
  "text/html",
]);

const epubError = (message: string, cause?: unknown) =>
  new IngestEpubError({ message, cause });

const descendants = function* (
  node: DocumentXmlNode,
  namespace: string,
  localName: string,
): Generator<DocumentXmlNode> {
  for (const child of node.children) {
    if (child.namespaceURI === namespace && child.localName === localName) {
      yield child;
    }
    yield* descendants(child, namespace, localName);
  }
};

const resolvePackagePath = (
  owner: string,
  reference: string,
): string | null => {
  const [withoutFragment = ""] = reference.split("#", 1);
  const decoded = Result.try(() => decodeURIComponent(withoutFragment.trim()));
  if (
    Result.isError(decoded) ||
    decoded.value === "" ||
    decoded.value.startsWith("//") ||
    /^[a-z][a-z\d+.-]*:/iu.test(decoded.value)
  ) {
    return null;
  }
  const parts = decoded.value.startsWith("/")
    ? []
    : owner.split("/").slice(0, -1);
  for (const part of decoded.value.replace(/^\/+/u, "").split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (parts.pop() === undefined) {
        return null;
      }
      continue;
    }
    parts.push(part);
  }
  return parts.length === 0 ? null : parts.join("/");
};

const packageDocumentPath = (container: DocumentXmlNode): string | null => {
  for (const rootFile of descendants(container, CONTAINER_NS, "rootfile")) {
    const path = rootFile.attributes.get("full-path");
    if (path !== undefined && path.trim() !== "") {
      return resolvePackagePath("", path);
    }
  }
  return null;
};

const readSpineChapterPaths = (
  opf: DocumentXmlNode,
  opfPath: string,
): Result<string[], IngestEpubError> => {
  const items = new Map<string, { path: string; type: string }>();
  for (const item of descendants(opf, OPF_NS, "item")) {
    const id = item.attributes.get("id");
    const href = item.attributes.get("href");
    const path = href === undefined ? null : resolvePackagePath(opfPath, href);
    if (id !== undefined && path !== null) {
      items.set(id, {
        path,
        type: (item.attributes.get("media-type") ?? "").toLowerCase(),
      });
    }
  }

  const chapters: string[] = [];
  for (const itemref of descendants(opf, OPF_NS, "itemref")) {
    if (itemref.attributes.get("linear") === "no") {
      continue;
    }
    const item = items.get(itemref.attributes.get("idref") ?? "");
    if (item === undefined) {
      return Result.err(
        epubError("EPUB spine references a missing manifest item"),
      );
    }
    if (CHAPTER_TYPES.has(item.type)) {
      chapters.push(item.path);
    }
  }
  return Result.ok([...new Set(chapters)]);
};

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
): { title: string | null; blocks: Block[] } => {
  const $ = load(html);
  const body = $("body");
  const elements =
    body.length > 0 ? body.find(BLOCK_SELECTOR) : $(BLOCK_SELECTOR);
  const blocks: Block[] = [];
  const pageTitle = normalizeSpace($("head title").first().text());

  elements.each((_, el) => {
    const node = $(el);
    if (el.tagName !== "table" && node.parents("table").length > 0) {
      return;
    }
    const tag = el.tagName.toLowerCase();
    const headingLevel = headingLevelFromTag(tag);

    if (headingLevel !== null) {
      const text = normalizeSpace(node.text());
      if (text.length === 0) {
        return;
      }
      const id = `b-${nextBlockNumber()}`;
      blocks.push({
        id,
        anchorId: id,
        type: "heading",
        level: headingLevel,
        plainText: text,
        inlines: [{ type: "text", text }],
      });
      return;
    }

    if (tag === "table") {
      const rows: TableCell[][] = [];
      node.find("tr").each((__, tr) => {
        const cells: TableCell[] = [];
        $(tr)
          .find("th, td")
          .each((___, cellEl) => {
            const cellText = normalizeSpace($(cellEl).text());
            cells.push({
              ...(cellEl.tagName.toLowerCase() === "th"
                ? { header: true as const }
                : {}),
              plainText: cellText,
              inlines: [{ type: "text", text: cellText }],
            });
          });
        if (cells.length > 0) {
          rows.push(cells);
        }
      });
      if (rows.length > 0) {
        const id = `b-${nextBlockNumber()}`;
        const plainText = rows
          .map((r) => r.map((c) => c.plainText).join("\t"))
          .join("\n");
        blocks.push({
          id,
          anchorId: id,
          type: "table",
          plainText,
          rows,
        });
      }
      return;
    }

    if (tag === "blockquote" && node.children("p").length > 0) {
      return;
    }
    if (CONTAINER_TAGS.has(tag) && node.find(BLOCK_SELECTOR).length > 0) {
      return;
    }
    const text = normalizeSpace(node.text());
    if (text.length === 0) {
      return;
    }
    const id = `b-${nextBlockNumber()}`;
    blocks.push({
      id,
      anchorId: id,
      type: "paragraph",
      plainText: text,
      inlines: [{ type: "text", text }],
    });
  });

  // Fallback for EPUB chapters that wrap prose directly inside leaf <div> or
  // <section> elements without <p> tags so content is never silently dropped.
  if (blocks.length === 0) {
    const rawFallbackText = normalizeSpace(
      body.length > 0 ? body.text() : $.root().text(),
    );
    if (rawFallbackText.length > 0) {
      const id = `b-${nextBlockNumber()}`;
      blocks.push({
        id,
        anchorId: id,
        type: "paragraph",
        plainText: rawFallbackText,
        inlines: [{ type: "text", text: rawFallbackText }],
      });
    }
  }

  const firstHeadingBlock = blocks.find((block) => block.type === "heading");
  const title =
    firstHeadingBlock?.plainText ?? (pageTitle.length > 0 ? pageTitle : null);

  return { title, blocks };
};

const uniqueSlug = (base: string, seen: Set<string>): string => {
  const clean = slugify(base, {
    charset: "ascii",
    separator: "-",
    maxLength: 120,
    fallback: "chapter",
  });
  if (!seen.has(clean)) {
    seen.add(clean);
    return clean;
  }
  let suffix = 2;
  while (seen.has(`${clean}-${suffix}`)) {
    suffix += 1;
  }
  const candidate = `${clean}-${suffix}`;
  seen.add(candidate);
  return candidate;
};

const splitBlocksIntoShards = ({
  baseTitle,
  blocks,
  maxBlocks,
  maxBytes,
  seenSlugs,
  startingSectionIndex,
}: {
  baseTitle: string;
  blocks: readonly Block[];
  maxBlocks: number;
  maxBytes: number;
  seenSlugs: Set<string>;
  startingSectionIndex: number;
}): { sections: IngestedLibrarySection[]; toc: LibraryTocNode[] } => {
  const sections: IngestedLibrarySection[] = [];
  const toc: LibraryTocNode[] = [];
  let shardBlocks: Block[] = [];
  let shardBytes = 0;
  let partNumber = 1;

  const flush = () => {
    if (shardBlocks.length === 0) {
      return;
    }
    const shardTitle =
      partNumber === 1 ? baseTitle : `${baseTitle} (${partNumber})`;
    const slug = uniqueSlug(shardTitle, seenSlugs);
    const plainText = shardBlocks.map((b) => b.plainText).join("\n\n");
    const sectionIndex = startingSectionIndex + sections.length;
    sections.push({
      sectionIndex,
      slug,
      title: shardTitle,
      headingLevel: 1,
      parentSectionIndex: null,
      blocks: shardBlocks,
      notes: [],
      pageProvenance: [],
      plainText,
    });
    toc.push({
      sectionId: "",
      sectionIndex,
      slug,
      title: shardTitle,
      headingLevel: 1,
      children: [],
    });
    shardBlocks = [];
    shardBytes = 0;
    partNumber += 1;
  };

  for (const block of blocks) {
    const byteLength = Buffer.byteLength(block.plainText, "utf-8");
    if (
      shardBlocks.length >= maxBlocks ||
      (shardBlocks.length > 0 && shardBytes + byteLength > maxBytes)
    ) {
      flush();
    }
    shardBlocks.push(block);
    shardBytes += byteLength;
  }
  flush();

  return { sections, toc };
};

export type IngestEpubOptions = {
  maxBlocksPerShard?: number;
  maxBytesPerShard?: number;
};

/**
 * Pure EPUB spine-chapters-to-sharded-book converter with NO preview char cap
 * so full-length legal treatises and commentaries ingest completely.
 */
export const ingestEpubChapters = (
  chapters: readonly EpubChapterInput[],
  options: IngestEpubOptions = {},
): Result<IngestedLibraryBook, IngestEpubError> => {
  const maxBlocks = options.maxBlocksPerShard ?? DEFAULT_MAX_BLOCKS_PER_SHARD;
  const maxBytes = options.maxBytesPerShard ?? DEFAULT_MAX_BYTES_PER_SHARD;

  let blockCounter = 0;
  const nextBlockNumber = () => {
    blockCounter += 1;
    return blockCounter;
  };

  const sections: IngestedLibrarySection[] = [];
  const toc: LibraryTocNode[] = [];
  const seenSlugs = new Set<string>();
  let totalBlocks = 0;
  let extractedChapters = 0;
  let skippedChapters = 0;

  for (const [chapterIndex, chapter] of chapters.entries()) {
    const { title, blocks } = extractBlocksFromChapterHtml(
      chapter.html,
      nextBlockNumber,
    );
    if (blocks.length === 0) {
      skippedChapters += 1;
      continue;
    }
    extractedChapters += 1;
    const baseTitle = title ?? `Chapter ${chapterIndex + 1}`;
    const sharded = splitBlocksIntoShards({
      baseTitle,
      blocks,
      maxBlocks,
      maxBytes,
      seenSlugs,
      startingSectionIndex: sections.length,
    });
    sections.push(...sharded.sections);
    toc.push(...sharded.toc);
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

  return Result.ok({ sections, toc, completenessManifest });
};

/**
 * Reads an EPUB ZIP archive through the bounded, zip-bomb-safe archive reader
 * and converts all linear spine chapters without preview truncation.
 */
export const ingestEpubBook = async (
  file: ScannedFile,
  options: IngestEpubOptions = {},
): Promise<Result<IngestedLibraryBook, IngestEpubError>> => {
  const archive = await openDocumentArchive(new Uint8Array(file.bytes));
  if (Result.isError(archive)) {
    return Result.err(epubError("Failed to open EPUB archive", archive.error));
  }
  const entries = archive.value;

  const containerEntry = entries.get(CONTAINER_PATH);
  if (containerEntry === undefined) {
    return Result.err(
      epubError("EPUB archive is missing META-INF/container.xml"),
    );
  }
  if (containerEntry.uncompressedSize > MAX_PACKAGE_XML_BYTES) {
    return Result.err(epubError("EPUB container.xml exceeds maximum size"));
  }
  const containerBytes = readArchiveEntry(containerEntry);
  if (Result.isError(containerBytes)) {
    return Result.err(
      epubError("Failed to read EPUB container.xml", containerBytes.error),
    );
  }

  const containerXml = parseStandaloneXml(
    containerBytes.value,
    MAX_PACKAGE_XML_BYTES,
  );
  if (Result.isError(containerXml)) {
    return Result.err(
      epubError("Invalid EPUB container.xml", containerXml.error),
    );
  }

  const opfPath = packageDocumentPath(containerXml.value);
  if (opfPath === null) {
    return Result.err(
      epubError("EPUB container.xml does not declare a rootfile package path"),
    );
  }

  const opfEntry = entries.get(opfPath);
  if (opfEntry === undefined) {
    return Result.err(
      epubError("EPUB package OPF document is missing from archive"),
    );
  }
  if (opfEntry.uncompressedSize > MAX_PACKAGE_XML_BYTES) {
    return Result.err(epubError("EPUB package OPF exceeds maximum size"));
  }
  const opfBytes = readArchiveEntry(opfEntry);
  if (Result.isError(opfBytes)) {
    return Result.err(
      epubError("EPUB package OPF document could not be read", opfBytes.error),
    );
  }

  const opfXml = parseStandaloneXml(opfBytes.value, MAX_PACKAGE_XML_BYTES);
  if (Result.isError(opfXml)) {
    return Result.err(epubError("Invalid EPUB package OPF XML", opfXml.error));
  }

  const chapterPaths = readSpineChapterPaths(opfXml.value, opfPath);
  if (Result.isError(chapterPaths)) {
    return chapterPaths;
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chapters: EpubChapterInput[] = [];
  let totalReadBytes = 0;

  for (const path of chapterPaths.value) {
    const entry = entries.get(path);
    if (entry === undefined) {
      return Result.err(
        epubError(`EPUB chapter ${path} is missing from archive`),
      );
    }
    if (
      entry.uncompressedSize > MAX_CHAPTER_BYTES ||
      totalReadBytes + entry.uncompressedSize > MAX_TOTAL_READ_BYTES
    ) {
      return Result.err(
        epubError(
          "EPUB decompressed content exceeds maximum allowed library book size",
        ),
      );
    }
    const chapterBytes = readArchiveEntry(entry);
    if (Result.isError(chapterBytes)) {
      return Result.err(
        epubError(`Failed to read EPUB chapter ${path}`, chapterBytes.error),
      );
    }
    const decoded = Result.try(() => decoder.decode(chapterBytes.value));
    if (Result.isError(decoded)) {
      return Result.err(
        epubError(
          `EPUB chapter ${path} is not valid UTF-8 text`,
          decoded.error,
        ),
      );
    }
    totalReadBytes += chapterBytes.value.byteLength;
    chapters.push({ path, html: decoded.value });
  }

  return ingestEpubChapters(chapters, options);
};
