/**
 * The text of one document filed in an insolvency proceeding, read when
 * someone asks for it: one file for one request, and only a file the
 * proceeding's docket lists.
 *
 * The register serves scans too, alone or among pages of text, and stamps
 * its own file mark on each of their pages. Other files draw text in fonts
 * that do not say which characters they show. Every page whose text is missing
 * or incomplete is named, so a partly read document is never taken for a whole
 * one.
 */
import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
import { sha256Base64Url } from "@stll/sha256/bun";

import { readPdfPages } from "@/api/lib/files/pdf-text-lines";
import type { PdfPage } from "@/api/lib/files/pdf-worker-protocol";
import {
  readUntrustedFile,
  type UntrustedFileRead,
} from "@/api/lib/files/read-untrusted-file";
import { readShownPdfText } from "@/api/lib/files/visible-pdf";
import { LIMITS } from "@/api/lib/limits";
import { encodePaginationCursor } from "@/api/lib/pagination";

import { type IsirDocketReader, readSharedIsirDocket } from "./isir-docket";
import {
  ISIR_ORIGIN,
  type IsirFiling,
  isIsirDocumentPath,
} from "./isir-docket-page";
import {
  createIsirReader,
  invalidIsirCursor,
  ISIR_READ_FAILURES,
  type IsirReaderDependencies,
  isirReaderDependencies,
  type IsirReadError,
  type IsirReadRequest,
  isKeptByIsirReader,
  readIsirCursor,
  refusedRead,
  registerIsirReaderKeptCheck,
  unavailableRead,
} from "./isir-read";

/** A published document never changes, so its text is kept for longer. */
export const DOCUMENT_CACHE_MS = 60 * 60_000;
const DOCUMENT_CACHE_ENTRIES = 8;
/** The most text one document may hold: a thousand dense pages and more. */
const DOCUMENT_MAX_CHARS = 2_000_000;
/** The text one answer carries. */
export const ISIR_DOCUMENT_ANSWER_CHARS = 20_000;

const NOT_TEXT = /[^\p{L}\p{N}]/gu;
/**
 * The court's and the register's own marks, stamped on a page, by their
 * letters and digits: "KSPH 38 INS 1234/2024-B-7", "221 ICm 7/2025-6".
 */
const FILE_MARK =
  /[A-Z]{4}\d{1,4}INS\d{5,10}(?:[A-DP]\d{0,6})?|\d{1,4}ICm\d{5,14}/giu;
/** Fewer letters and digits than this beside the marks is a page number. */
const PAGE_TEXT_MIN_CHARS = 15;
/** The pixels of a page scanned at some 90 dots per inch; scans have more. */
const SCAN_MIN_PIXELS = 700_000;
/** Less text than this beside a scan is a stamp or a signature on it. */
const SCAN_TEXT_MIN_CHARS = 200;
/**
 * What no written line holds: a font that does not name its characters yields
 * glyph numbers, so its spaces, digits and punctuation read as controls.
 */
const GLYPH_NUMBER = /[[\p{Cc}\p{Cn}\uFFFD]--\s]/v;
/** Characters only a font gives a meaning to; a bullet is often one. */
const PRIVATE_USE = /\p{Co}/gu;
const PRIVATE_USE_MAX = 2;

export const ISIR_DOCUMENT_READ = v.strictObject({
  status: v.literal("document"),
  documentUrl: v.string(),
  filing: v.strictObject({
    number: v.string(),
    publishedAt: v.string(),
    title: v.string(),
  }),
  pageCount: v.number(),
  pages: v.array(v.strictObject({ page: v.number(), text: v.string() })),
  pagesNotFullyRead: v.pipe(
    v.array(v.string()),
    v.description(
      "Pages of the whole document whose text is missing or incomplete, such as '3' or '4-100', mostly scans. Tell the user; saving the file to a matter may make scans readable.",
    ),
  ),
  nextCursor: v.nullable(v.string()),
});

type IsirDocumentAnswer = v.InferOutput<typeof ISIR_DOCUMENT_READ>;

type PagePart = { page: number; text: string };

type ReadDocument = {
  pageCount: number;
  pagesNotFullyRead: string[];
  /** The text in order; a page longer than an answer takes is split. */
  parts: PagePart[];
};

/**
 * The letters and digits a text holds beside the marks: a line's own marks
 * first, so one does not run into the next, then those two lines share.
 */
const written = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.replaceAll(NOT_TEXT, "").replaceAll(FILE_MARK, ""))
    .join("")
    .replaceAll(FILE_MARK, "");

const isReadable = (line: string): boolean => {
  const named = line.replaceAll(PRIVATE_USE, "").length;
  const unnamed = line.length - named;
  return (
    !GLYPH_NUMBER.test(line) && (unnamed <= PRIVATE_USE_MAX || unnamed < named)
  );
};

/**
 * A page's readable lines. A page mostly of glyph numbers has none: the lines
 * left there are the same gibberish, only without a space or a digit.
 */
const readPage = ({ lines, imagePixels, lacksFilledInText }: PdfPage) => {
  const readable = lines.filter(isReadable);
  const text = readable.join("\n").trim();
  const chars = written(text);
  const isText = chars.length * 2 > written(lines.join("\n")).length;
  const enough =
    imagePixels < SCAN_MIN_PIXELS ? PAGE_TEXT_MIN_CHARS : SCAN_TEXT_MIN_CHARS;
  const hasText = isText && /\p{L}/u.test(chars);
  return {
    text: hasText ? text : "",
    isWhole:
      hasText &&
      !lacksFilledInText &&
      chars.length >= enough &&
      readable.length === lines.length,
  };
};

/** Page numbers as a reader writes them: "3", "4-100". */
const pageRanges = (pages: readonly number[]): string[] => {
  const ranges: { from: number; to: number }[] = [];
  for (const page of pages) {
    const last = ranges.at(-1);
    if (last?.to === page - 1) {
      last.to = page;
    } else {
      ranges.push({ from: page, to: page });
    }
  }
  return ranges.map(({ from, to }) =>
    from === to ? String(from) : `${String(from)}-${String(to)}`,
  );
};

/** A page's text in parts an answer can carry, no character cut in two. */
const partsOf = ({ page, text }: PagePart): PagePart[] => {
  const parts: PagePart[] = [];
  let start = 0;
  while (start < text.length) {
    const limit = start + ISIR_DOCUMENT_ANSWER_CHARS;
    const isCut = (text.codePointAt(limit - 1) ?? 0) > 0xff_ff;
    const end = isCut ? limit - 1 : limit;
    parts.push({ page, text: text.slice(start, end) });
    start = end;
  }
  return parts;
};

export const readDocumentPages = (pages: readonly PdfPage[]): ReadDocument => {
  const read = pages.map((page, index) => ({
    page: index + 1,
    ...readPage(page),
  }));
  return {
    pageCount: pages.length,
    pagesNotFullyRead: pageRanges(
      read.filter(({ isWhole }) => !isWhole).map(({ page }) => page),
    ),
    parts: read.flatMap(partsOf),
  };
};

type ReadPdf = (bytes: Uint8Array) => Promise<UntrustedFileRead<PdfPage[]>>;

const readPdf: ReadPdf = async (bytes) =>
  await readUntrustedFile({
    bytes,
    mimeType: PDF_MIME_TYPE,
    fileName: "document.pdf",
    kind: "insolvency-document-text",
    read: async (file, worker) => {
      const source = new Uint8Array(file.bytes);
      // Parties file these: what a page does not show is not its text.
      const checked = await readShownPdfText(
        source,
        LIMITS.extractionTimeoutMs,
        worker,
      );
      if (checked.isErr()) {
        return Result.err(checked.error);
      }
      const { shown, remainingMs } = checked.value;
      const read = await readPdfPages(source, remainingMs, worker);
      return shown === null
        ? read
        : read.map((pages) =>
            pages.map((page, index) =>
              shown.hidingPages.includes(index + 1)
                ? {
                    ...page,
                    lines: (shown.pages[index] ?? "")
                      .split("\n")
                      .filter((line) => line !== ""),
                  }
                : page,
            ),
          );
    },
  });

/** Runs what it is given one after another: the server has one such slot. */
const createTurns = () => {
  let active = false;
  const waiting: (() => void)[] = [];
  const release = () => {
    const wake = waiting.shift();
    if (wake !== undefined) {
      wake();
    } else {
      active = false;
    }
  };
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active) {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      waiting.push(() => {
        resolve(undefined);
      });
      await promise;
    } else {
      active = true;
    }
    try {
      return await work();
    } finally {
      release();
    }
  };
};

/** Reads documents by their address at the register. */
export const createIsirDocumentReader = ({
  readPages = readPdf,
  ...dependencies
}: IsirReaderDependencies & { readPages?: ReadPdf }) => {
  const inTurn = createTurns();
  return createIsirReader<IsirReadRequest, ReadDocument>(
    {
      accept: PDF_MIME_TYPE,
      maxBytes: LIMITS.documentProcessingInlineMaxBytes,
      keptFor: DOCUMENT_CACHE_MS,
      keptEntries: DOCUMENT_CACHE_ENTRIES,
      parse: async (bytes) => {
        const read = await inTurn(async () => await readPages(bytes));
        if (read.status === "deferred") {
          return refusedRead(
            ISIR_READ_FAILURES.BUSY,
            "The server has no capacity to read the document yet",
          );
        }
        if (read.status === "failed") {
          return read.isFinal
            ? refusedRead(
                ISIR_READ_FAILURES.DOCUMENT_UNREADABLE,
                "The document is no readable PDF",
              )
            : refusedRead(
                ISIR_READ_FAILURES.INTERRUPTED,
                "Reading the document ended early",
              );
        }
        const document = readDocumentPages(read.value);
        let chars = 0;
        for (const { text } of document.parts) {
          chars += text.length;
        }
        return chars > DOCUMENT_MAX_CHARS
          ? refusedRead(
              ISIR_READ_FAILURES.TOO_LARGE,
              "The document holds more text than a read takes",
            )
          : Result.ok(document);
      },
    },
    dependencies,
  );
};

type IsirDocumentReader = (
  url: string,
  request: IsirReadRequest,
) => Promise<Result<ReadDocument, IsirReadError>>;

let sharedReader: IsirDocumentReader | undefined;

const readSharedDocument: IsirDocumentReader = async (url, request) => {
  sharedReader ??= createIsirDocumentReader(isirReaderDependencies());
  return await sharedReader(url, request);
};
registerIsirReaderKeptCheck(
  readSharedDocument,
  (url) =>
    sharedReader !== undefined &&
    isKeptByIsirReader(sharedReader, url) === true,
);

/** Whether an address can be a document of the register at all. */
export const isIsirDocumentUrl = (url: string): boolean =>
  url.startsWith(ISIR_ORIGIN) &&
  isIsirDocumentPath(url.slice(ISIR_ORIGIN.length));

export const notAListedDocument = () =>
  Result.err({
    code: "validation_error",
    message: "document_url is no document of this proceeding's filings",
    hint: "Pass a documentUrl or attachmentUrl from the filings this lookup lists.",
    input: "document_url",
    reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
  } as const);

type DocumentFiling = Pick<IsirFiling, "number" | "publishedAt" | "title">;

type ReadIsirDocumentOptions = IsirReadRequest & {
  fileNumber: CzInsolvencyFileNumber;
  sourceUrl: string | null;
  documentUrl: string;
  cursor?: string | undefined;
  /** The document's filing when an earlier answer already found it. */
  listedAs?: DocumentFiling | undefined;
};

type IsirDocumentDependencies = {
  readDocket: IsirDocketReader;
  readDocument: IsirDocumentReader;
};

/** Where the text a cursor asks for starts, or why it is not valid. */
const partStart = (
  cursor: string,
  documentUrl: string,
  parts: readonly PagePart[],
) => {
  const issued = readIsirCursor(cursor);
  if (issued === null) {
    return invalidIsirCursor(AGENT_INPUT_REFUSAL_REASON.malformedCursor);
  }
  return issued.key === sha256Base64Url(documentUrl) &&
    issued.position < parts.length
    ? Result.ok(issued.position)
    : invalidIsirCursor(AGENT_INPUT_REFUSAL_REASON.foreignCursor);
};

/** One answer's share of the text of a document the docket lists. */
export const readIsirDocument = async (
  { documentUrl, cursor, listedAs, ...request }: ReadIsirDocumentOptions,
  {
    readDocket = readSharedIsirDocket,
    readDocument = readSharedDocument,
  }: Partial<IsirDocumentDependencies> = {},
) => {
  let filing =
    listedAs !== undefined &&
    isKeptByIsirReader(readDocument, documentUrl) !== false
      ? listedAs
      : undefined;
  if (filing === undefined) {
    const listed = await readDocket(request);
    if (listed.isErr()) {
      return Result.ok(unavailableRead(listed.error.reason));
    }
    filing = listed.value.docket.filings.find(
      (candidate) =>
        candidate.documentUrl === documentUrl ||
        candidate.attachmentUrl === documentUrl,
    );
  }
  if (filing === undefined) {
    return notAListedDocument();
  }
  const read = await readDocument(documentUrl, request);
  if (read.isErr()) {
    return Result.ok(unavailableRead(read.error.reason));
  }
  const { pageCount, pagesNotFullyRead, parts } = read.value;
  const resumed =
    cursor === undefined ? Result.ok(0) : partStart(cursor, documentUrl, parts);
  if (resumed.isErr()) {
    return resumed;
  }
  const start = resumed.value;
  const pages: PagePart[] = [];
  let chars = 0;
  for (const part of parts.slice(start)) {
    chars += part.text.length;
    if (pages.length > 0 && chars > ISIR_DOCUMENT_ANSWER_CHARS) {
      break;
    }
    pages.push(part);
  }
  const next = start + pages.length;
  const { number, publishedAt, title } = filing;
  return Result.ok({
    status: "document",
    documentUrl,
    filing: { number, publishedAt, title },
    pageCount,
    pages,
    pagesNotFullyRead,
    nextCursor:
      next < parts.length
        ? encodePaginationCursor([sha256Base64Url(documentUrl), next])
        : null,
  } satisfies IsirDocumentAnswer);
};
