import { panic, Result, TaggedError } from "better-result";

import { mapWithConcurrency } from "@stll/concurrency";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";

import {
  openDocumentArchive,
  readArchiveEntryStart,
} from "@/api/lib/files/document-archive";
import {
  decodeEpubChapter,
  openEpubPackage,
} from "@/api/lib/files/epub-document";
import { readPdfOpeningPages } from "@/api/lib/files/pdf-text-lines";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import {
  decodeXmlEntities,
  type DerivedLibraryFileMetadata,
  deriveLibraryFileMetadata,
} from "./derive-metadata";
import { type EpubChapterInput, ingestEpubChapters } from "./ingest-epub";
import { type IngestMarkdownError, parseMarkdownBook } from "./ingest-markdown";
import type { MarkdownBook } from "./markdown-book";
import { OPENING_TEXT_MAX_CHARS } from "./opening-text-length";
import type {
  LibrarySourceFormat,
  ScannedLibrarySource,
} from "./source-upload";

const OPENING_TEXT_UNREADABLE_SINK = failureSink({
  event: "library.opening_text_unreadable",
  expected: [],
});

class OpeningTextError extends TaggedError("OpeningTextError")<{
  message: string;
  cause?: unknown;
}> {}

/** Title page, its verso and the contents: what a book states about itself. */
const OPENING_PDF_PAGES = 8;
const OPENING_EPUB_CHAPTERS = 8;
const OPENING_PDF_TIMEOUT_MS = 10_000;
/** Enough of a stored part for its first pages, whatever the part's length. */
const OPENING_PART_STORED_BYTES = 64 * 1024;
/** Markup read of one part, so an extremely compressible one costs no more. */
const OPENING_PART_MARKUP_BYTES = 1024 * 1024;
const DOCX_BODY_PATH = "word/document.xml";
/** Each PDF opens a worker process. */
const OPENING_READ_CONCURRENCY = 4;

const reportUnreadableOpening = (
  cause: unknown,
  source: LibrarySourceFormat,
): void => {
  observeFailure(
    new OpeningTextError({
      message: "A library file's opening pages could not be read",
      cause,
    }),
    { sink: OPENING_TEXT_UNREADABLE_SINK, ctx: { source } },
  );
};

const DOCX_TEXT_PATTERN =
  /<w:t(?:\s[^>]*)?>(?<text>[^<]*)<\/w:t>|<w:tab\b[^>]*>|(?<lineEnd><w:(?:br|cr)\b[^>]*>|<\/w:p>)/gu;

/** The text of a body whose end may be missing, one line per printed line. */
const docxBodyText = (xml: string): string => {
  let text = "";
  for (const { groups } of xml.matchAll(DOCX_TEXT_PATTERN)) {
    if (text.length >= OPENING_TEXT_MAX_CHARS) {
      break;
    }
    if (groups?.["lineEnd"] !== undefined) {
      text += "\n";
    } else {
      text += decodeXmlEntities(groups?.["text"] ?? " ");
    }
  }
  return text;
};

const openingDocxText = async (
  bytes: Uint8Array,
): Promise<Result<string, unknown>> => {
  const archive = await openDocumentArchive(bytes);
  if (Result.isError(archive)) {
    return archive;
  }
  const body = archive.value.get(DOCX_BODY_PATH);
  if (body === undefined) {
    return Result.err(
      new OpeningTextError({ message: "The document has no body part" }),
    );
  }
  return readArchiveEntryStart(body, OPENING_PART_STORED_BYTES).map((start) =>
    docxBodyText(decodeUtf8(start)),
  );
};

const openingEpubText = async (
  bytes: Uint8Array,
): Promise<Result<string, unknown>> => {
  const contents = await openEpubPackage(bytes, "library");
  if (Result.isError(contents)) {
    return contents;
  }
  const chapters: EpubChapterInput[] = [];
  for (const path of contents.value.chapters.slice(0, OPENING_EPUB_CHAPTERS)) {
    const html = contents.value
      .readStart(path, OPENING_PART_STORED_BYTES)
      .andThen((start) =>
        decodeEpubChapter(
          start.subarray(0, OPENING_PART_MARKUP_BYTES),
          "start",
        ),
      );
    if (Result.isError(html)) {
      // The chapters before it still say what they say of the book.
      reportUnreadableOpening(html.error, "epub");
      break;
    }
    chapters.push({ path, html: html.value });
  }
  return ingestEpubChapters(chapters).map(({ sections }) =>
    sections.map(({ plainText }) => plainText).join("\n"),
  );
};

const readOpeningText = async (
  bytes: Uint8Array,
  format: Exclude<LibrarySourceFormat, "markdown">,
): Promise<Result<string, unknown>> => {
  switch (format) {
    case "docx":
      return await openingDocxText(bytes);
    case "epub":
      return await openingEpubText(bytes);
    case "pdf":
      return (
        await readPdfOpeningPages(OPENING_PDF_PAGES)(
          bytes,
          OPENING_PDF_TIMEOUT_MS,
        )
      ).map((pages) => pages.join("\n"));
    default:
      format satisfies never;
      return panic("Unhandled library source format");
  }
};

export type ScannedLibraryDescription = {
  derived: DerivedLibraryFileMetadata;
  /** The first pages; empty for a file whose pages cannot be read. */
  openingText: string;
  /** For Markdown, the whole book: its front matter is read with its text. */
  markdown: Result<MarkdownBook, IngestMarkdownError> | null;
};

/**
 * What each file says of itself, in the order given. A file whose opening
 * pages cannot be read is still described, by its properties and its name.
 */
export const readScannedMetadata = async (
  inputs: readonly {
    readonly format: LibrarySourceFormat;
    readonly scanned: ScannedLibrarySource;
  }[],
): Promise<ScannedLibraryDescription[]> =>
  await mapWithConcurrency({
    items: inputs,
    limit: OPENING_READ_CONCURRENCY,
    operation: async ({ format, scanned }) => {
      const bytes = new Uint8Array(scanned.file.bytes);
      const identity = {
        filename: scanned.fileName,
        format,
        sha256Hex: scanned.sha256Hex,
        byteSize: scanned.byteSize,
        bytes,
      };
      if (format === "markdown") {
        const markdown = await parseMarkdownBook(scanned.file);
        return {
          derived: deriveLibraryFileMetadata(
            Result.isOk(markdown)
              ? {
                  ...identity,
                  openingText: markdown.value.openingText,
                  markdown: markdown.value,
                }
              : { ...identity, openingText: "" },
          ),
          openingText: markdown.map((book) => book.openingText).unwrapOr(""),
          markdown,
        };
      }
      const opening = await readOpeningText(bytes, format);
      if (Result.isError(opening)) {
        reportUnreadableOpening(opening.error, format);
      }
      return {
        derived: deriveLibraryFileMetadata({
          ...identity,
          openingText: opening.unwrapOr(""),
        }),
        openingText: opening.unwrapOr(""),
        markdown: null,
      };
    },
  });
