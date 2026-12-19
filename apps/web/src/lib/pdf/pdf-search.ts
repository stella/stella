import {
  mergePdfTextBoxes,
  readPdfPageAnchorText,
} from "@stll/api-contract/pdf-mark-placement";
import type {
  PdfPageAnchorText,
  PdfPageGlyphText,
} from "@stll/api-contract/pdf-mark-placement";
import type { PdfTextBox } from "@stll/api-contract/pdf-page-lines";
import { locateDocumentPassage } from "@stll/legal-ast/passage-locate";
import type { PdfDocument } from "@stll/pdf-engine";
import { findSearchMatchRanges } from "@stll/text-normalize";

import { resolvePDFPageSource } from "@/lib/pdf/pdf-page-source";
import type { PDFPageSource } from "@/lib/pdf/pdf-page-source";
import type { PDFSearchQuery } from "@/lib/pdf/pdf-search-query";
import type { PageViewport } from "@/lib/pdf/viewer-loader";
import { MAX_SEARCH_PREVIEW_MATCHES } from "@/lib/search-match-navigation";
import {
  getSearchTextCandidates,
  selectNonOverlappingSearchMatches,
} from "@/lib/search-text";

export type PDFSearchBox = PdfTextBox;

type PDFSearchMatch = {
  pageIndex: number;
  boxes: PDFSearchBox[];
  textEndOffset: number;
  textOffset: number;
};

export type PDFSearchResult = {
  matches: PDFSearchMatch[];
  truncated: boolean;
};

export type PDFSearchViewportBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type FindPDFSearchResultsOptions = {
  bytes: Uint8Array;
  password?: string | undefined;
  pageSource: PDFPageSource;
  searchText: PDFSearchQuery;
  signal: AbortSignal;
};

type ViewerSearchPage = {
  document: PdfDocument;
  index: number;
  pageIndex: number;
};

/**
 * Live matches use Darkline geometry. Stored ranges still use their original
 * extraction order in extractPDFPageSearchTexts.
 */
export type PageSearchText = PdfPageGlyphText;

const getPDFSearchMatchKey = ({
  pageIndex,
  textEndOffset,
  textOffset,
}: PDFSearchMatch): string =>
  `${String(pageIndex)}:${String(textOffset)}:${String(textEndOffset)}`;

const comparePDFSearchMatches = (
  first: PDFSearchMatch,
  second: PDFSearchMatch,
) =>
  first.pageIndex - second.pageIndex ||
  first.textOffset - second.textOffset ||
  second.textEndOffset - first.textEndOffset;

type ToPDFSearchMatchOptions = {
  end: number;
  pageIndex: number;
  pageSearchText: PageSearchText;
  start: number;
};

const toPDFSearchMatch = ({
  end,
  pageIndex,
  pageSearchText,
  start,
}: ToPDFSearchMatchOptions): PDFSearchMatch => {
  const boxes = pageSearchText.boxesByOffset
    .slice(start, end)
    .filter((box): box is PDFSearchBox => box !== null);
  return {
    pageIndex,
    boxes: mergePdfTextBoxes(boxes),
    textEndOffset: end,
    textOffset: start,
  };
};

type FindNormalizedPageMatchesOptions = {
  candidate: string;
  maxMatches: number;
  pageIndex: number;
  pageSearchText: PageSearchText;
};

const findNormalizedPageMatches = ({
  candidate,
  maxMatches,
  pageIndex,
  pageSearchText,
}: FindNormalizedPageMatchesOptions): PDFSearchMatch[] =>
  findSearchMatchRanges(pageSearchText.text, candidate, {
    maxMatches,
  })
    .map(({ end, start }) =>
      toPDFSearchMatch({ end, pageIndex, pageSearchText, start }),
    )
    .filter((match) => match.boxes.length > 0);

type FindPageMatchesOptions = {
  candidate: string;
  maxMatches: number;
  pageIndex: number;
  pageSearchText: PageSearchText;
};

const findPageMatches = ({
  candidate,
  maxMatches,
  pageIndex,
  pageSearchText,
}: FindPageMatchesOptions): PDFSearchMatch[] =>
  findNormalizedPageMatches({
    candidate,
    maxMatches,
    pageSearchText,
    pageIndex,
  });

const readSearchPage = ({
  document,
  index,
}: ViewerSearchPage): PageSearchText => {
  using page = document.searchPage(index);
  const { text, boxes } = page;
  const boxesByOffset: PageSearchText["boxesByOffset"] = [];
  for (let i = 0; i < boxes.length; i += 4) {
    const x = boxes[i];
    const y = boxes[i + 1];
    const width = boxes[i + 2];
    const height = boxes[i + 3];
    boxesByOffset.push(
      x !== undefined &&
        y !== undefined &&
        width !== undefined &&
        height !== undefined &&
        width > 0 &&
        height > 0
        ? { x, y, width, height }
        : null,
    );
  }
  return { text, boxesByOffset };
};

// The viewer opens attached PDFs in name-tree order. Only a portfolio
// needs the attachment reader. Search each attachment without the outer password.
const portfolioFiles = async ({
  bytes,
  password,
  signal,
}: FindPDFSearchResultsOptions) => {
  const { PDF } = await import("@libpdf/core");
  signal.throwIfAborted();
  const pdf = await PDF.load(
    bytes,
    password ? { credentials: password } : undefined,
  );
  const files: Uint8Array[] = [];
  for (const [name, attachment] of pdf.getAttachments()) {
    signal.throwIfAborted();
    if (attachment.filename.trim().toLowerCase().endsWith(".pdf")) {
      const content = pdf.getAttachment(name);
      if (content) {
        files.push(content);
      }
    }
  }
  return files;
};

type FindPassageMatchOptions = {
  pages: readonly ViewerSearchPage[];
  signal: AbortSignal;
  text: string;
};

/**
 * The first page that holds the passage, as one match. A passage the text
 * layer does not hold (a scan without one, or a passage running across a page
 * break) finds nothing, and the document opens without a highlight.
 */
const findPassageMatch = ({
  pages,
  signal,
  text,
}: FindPassageMatchOptions): PDFSearchResult | null => {
  for (const page of pages) {
    const { pageIndex } = page;
    signal.throwIfAborted();
    const pageSearchText = readSearchPage(page);
    const span = locateDocumentPassage(pageSearchText.text, text);
    if (span === null) {
      continue;
    }
    const match = toPDFSearchMatch({
      end: span.end,
      pageIndex,
      pageSearchText,
      start: span.start,
    });
    if (match.boxes.length > 0) {
      return { matches: [match], truncated: false };
    }
  }
  return null;
};

export const findPDFSearchResults = async (
  options: FindPDFSearchResultsOptions,
): Promise<PDFSearchResult | null> => {
  const { signal, pageSource, bytes, password } = options;
  signal.throwIfAborted();
  const { PdfDocument } = await import("@stll/pdf-engine");
  signal.throwIfAborted();
  using root = new PdfDocument(bytes, password);
  const files =
    pageSource === "portfolio" && root.pageCount <= 1 && root.hasEmbeddedFiles
      ? await portfolioFiles(options)
      : [];
  signal.throwIfAborted();
  const attachments: PdfDocument[] = [];
  try {
    if (
      resolvePDFPageSource({
        pageSource,
        documentPageCount: root.pageCount,
        attachmentCount: files.length,
      }) === "portfolio"
    ) {
      for (const file of files) {
        signal.throwIfAborted();
        attachments.push(new PdfDocument(file));
      }
    }
    const pages: ViewerSearchPage[] = [];
    for (const document of attachments.length > 0 ? attachments : [root]) {
      for (let index = 0; index < document.pageCount; index++) {
        pages.push({ document, index, pageIndex: pages.length });
      }
    }
    return searchPages(pages, options);
  } finally {
    for (const document of attachments) {
      document.free();
    }
  }
};

const searchPages = (
  pages: ViewerSearchPage[],
  { signal, searchText }: FindPDFSearchResultsOptions,
): PDFSearchResult | null => {
  if (typeof searchText !== "string" && searchText.type === "passage") {
    return findPassageMatch({ pages, signal, text: searchText.text });
  }
  const candidates = getSearchTextCandidates(searchText);
  const pageSearchTextCache = new WeakMap<ViewerSearchPage, PageSearchText>();

  const collectCandidateMatches = (candidate: string) => {
    const matches = new Map<string, PDFSearchMatch>();
    for (const page of pages) {
      const { pageIndex } = page;
      signal.throwIfAborted();
      const remainingMatchLimit = MAX_SEARCH_PREVIEW_MATCHES + 1 - matches.size;
      if (remainingMatchLimit <= 0) {
        return { matches, truncated: true };
      }
      let pageSearchText = pageSearchTextCache.get(page);
      if (!pageSearchText) {
        pageSearchText = readSearchPage(page);
        pageSearchTextCache.set(page, pageSearchText);
      }
      for (const match of findPageMatches({
        candidate,
        maxMatches: remainingMatchLimit,
        pageSearchText,
        pageIndex,
      })) {
        matches.set(getPDFSearchMatchKey(match), match);
        if (matches.size > MAX_SEARCH_PREVIEW_MATCHES) {
          return { matches, truncated: true };
        }
      }
    }
    return { matches, truncated: false };
  };

  const toResult = (
    matches: ReadonlyMap<string, PDFSearchMatch>,
    truncated: boolean,
  ): PDFSearchResult => {
    const selectedMatches = selectNonOverlappingSearchMatches({
      getRange: ({
        pageIndex: group,
        textEndOffset: end,
        textOffset: start,
      }) => ({ end, group, start }),
      matches: matches.values(),
      maxMatches: MAX_SEARCH_PREVIEW_MATCHES + 1,
    }).toSorted(comparePDFSearchMatches);
    return {
      matches: selectedMatches.slice(0, MAX_SEARCH_PREVIEW_MATCHES),
      truncated:
        truncated || selectedMatches.length > MAX_SEARCH_PREVIEW_MATCHES,
    };
  };

  const collectCandidates = (searchCandidates: readonly string[]) => {
    const matches = new Map<string, PDFSearchMatch>();
    let truncated = false;
    for (const candidate of searchCandidates) {
      const candidateResult = collectCandidateMatches(candidate);
      truncated ||= candidateResult.truncated;
      for (const [key, match] of candidateResult.matches) {
        matches.set(key, match);
      }
    }
    return { matches, truncated };
  };

  if (typeof searchText !== "string") {
    const result = collectCandidates(candidates);
    return toResult(result.matches, result.truncated);
  }

  const phraseCandidate = candidates.at(0);
  const phraseResult = phraseCandidate
    ? collectCandidateMatches(phraseCandidate)
    : { matches: new Map<string, PDFSearchMatch>(), truncated: false };
  if (phraseResult.matches.size > 0 || candidates.length <= 1) {
    return phraseResult.matches.size > 0
      ? toResult(phraseResult.matches, phraseResult.truncated)
      : null;
  }

  const result = collectCandidates(candidates.slice(1));

  if (result.matches.size === 0) {
    return null;
  }

  return toResult(result.matches, result.truncated);
};

export const toPDFSearchViewportBox = (
  box: PDFSearchBox,
  viewport: Pick<PageViewport, "convertToViewportPoint">,
): PDFSearchViewportBox | null => {
  const parsePoint = (value: unknown) => {
    if (!Array.isArray(value)) {
      return null;
    }
    const x: unknown = value.at(0);
    const y: unknown = value.at(1);
    if (typeof x !== "number" || typeof y !== "number") {
      return null;
    }
    return { x, y };
  };
  const start = parsePoint(viewport.convertToViewportPoint(box.x, box.y));
  const end = parsePoint(
    viewport.convertToViewportPoint(box.x + box.width, box.y + box.height),
  );
  if (!start || !end) {
    return null;
  }

  return {
    left: Math.min(start.x, end.x),
    top: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
};

/** One page's text for resolving stored anchors (`readPdfPageAnchorText`),
 *  by its 1-based number in the document. */
export type NumberedPageSearchText = PdfPageAnchorText & { pageNumber: number };

type ExtractPDFPageSearchTextsOptions = {
  bytes: Uint8Array;
  /** 1-based; a number past the last page is skipped. */
  pageNumbers: readonly number[];
  signal: AbortSignal;
};

/**
 * The anchor text of the document's own pages, read the way the server reads
 * a PDF for verification (`PDF.load(bytes)`, then each page's
 * `extractText()` in reading order), so a server offset into page N's text
 * indexes the same unit here. Embedded portfolio PDFs are not opened.
 */
export const extractPDFPageSearchTexts = async ({
  bytes,
  pageNumbers,
  signal,
}: ExtractPDFPageSearchTextsOptions): Promise<NumberedPageSearchText[]> => {
  signal.throwIfAborted();
  const { PDF } = await import("@libpdf/core");
  const pdf = await PDF.load(bytes);
  signal.throwIfAborted();
  const pages = pdf.getPages();
  const texts: NumberedPageSearchText[] = [];
  for (const pageNumber of new Set(pageNumbers)) {
    signal.throwIfAborted();
    const page = pages.at(pageNumber - 1);
    if (pageNumber < 1 || page === undefined) {
      continue;
    }
    texts.push({ pageNumber, ...readPdfPageAnchorText(page.extractText()) });
  }
  return texts;
};
