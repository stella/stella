import { panic, Result, TaggedError } from "better-result";

import { mapWithConcurrency } from "@stll/concurrency";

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
  OPENING_TEXT_MAX_CHARS,
} from "./derive-metadata";
import { type EpubChapterInput, ingestEpubChapters } from "./ingest-epub";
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
const OPENING_EPUB_CHAPTER_BYTES = 1024 * 1024;
const OPENING_PDF_TIMEOUT_MS = 10_000;
/** Enough of a compressed body for its first pages, whatever the book's length. */
const OPENING_DOCX_COMPRESSED_BYTES = 64 * 1024;
const DOCX_BODY_PATH = "word/document.xml";
/** Each PDF opens a worker process. */
const OPENING_READ_CONCURRENCY = 4;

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
  return readArchiveEntryStart(body, OPENING_DOCX_COMPRESSED_BYTES).map(
    (start) => docxBodyText(new TextDecoder().decode(start)),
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
    const chapter = contents.value.readBytes(path, OPENING_EPUB_CHAPTER_BYTES);
    if (Result.isError(chapter) || chapter.value === null) {
      // A chapter past the limit is the book's text, not its opening pages.
      break;
    }
    const html = decodeEpubChapter(chapter.value);
    if (Result.isError(html)) {
      return html;
    }
    chapters.push({ path, html: html.value });
  }
  return ingestEpubChapters(chapters).map(({ sections }) =>
    sections.map(({ plainText }) => plainText).join("\n"),
  );
};

const readOpeningText = async (
  bytes: Uint8Array,
  format: LibrarySourceFormat,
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

/**
 * What each file says of itself, in the order given. A file whose opening
 * pages cannot be read is still described, by its properties and its name.
 */
export const readScannedMetadata = async (
  inputs: readonly {
    readonly format: LibrarySourceFormat;
    readonly scanned: ScannedLibrarySource;
  }[],
): Promise<DerivedLibraryFileMetadata[]> =>
  await mapWithConcurrency({
    items: inputs,
    limit: OPENING_READ_CONCURRENCY,
    operation: async ({ format, scanned }) => {
      const bytes = new Uint8Array(scanned.file.bytes);
      const opening = await readOpeningText(bytes, format);
      if (Result.isError(opening)) {
        observeFailure(
          new OpeningTextError({
            message: "A library file's opening pages could not be read",
            cause: opening.error,
          }),
          { sink: OPENING_TEXT_UNREADABLE_SINK, ctx: { source: format } },
        );
      }
      return deriveLibraryFileMetadata({
        filename: scanned.fileName,
        format,
        sha256Hex: scanned.sha256Hex,
        byteSize: scanned.byteSize,
        bytes,
        openingText: opening.unwrapOr(""),
      });
    },
  });
