import { panic, Result } from "better-result";
import type * as PDFJS from "pdfjs-dist";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { withTimeout } from "@stll/concurrency/with-timeout";

import { getAnalytics } from "@/lib/analytics/provider";
import { DEFAULT_PDF_WIDTH } from "@/lib/pdf/consts";
import { parseAttachments } from "@/lib/pdf/parse-attachments";
import type { PDFAttachment } from "@/lib/pdf/parse-attachments";
import { destroyPDFDocument } from "@/lib/pdf/pdf-cleanup";
import type { PageInfo } from "@/lib/pdf/pdf-context";
import {
  browserUnsupportedViewerError,
  parsePasswordException,
  PDFViewerError,
} from "@/lib/pdf/pdf-errors";
import type { PasswordResponses } from "@/lib/pdf/pdf-errors";
import { resolvePDFPageSource } from "@/lib/pdf/pdf-page-source";
import type { PDFPageSource } from "@/lib/pdf/pdf-page-source";
import { loadPdfjs } from "@/lib/pdf/pdfjs-loader";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
} from "@/lib/pdf/pdfjs-loader";
import { getPageId, getPDFPageIdByNumber } from "@/lib/pdf/utils";

export type PDFDocument = {
  fileId: string;
  loadingTask: PDFDocumentLoadingTask;
  document: PDFDocumentProxy;
  attachmentLoadingTasks: PDFDocumentLoadingTask[];
  pageCount: number;
  firstPageDimensions: Pick<PageInfo, "originalWidth" | "originalHeight">;
  pages: Map<string, PageInfo>;
  attachmentLabels: Map<string, string>;
  pageSource: PDFPageSource;
  isXfa: boolean;
  baseScale: number;
  getPageIdForNumber: (pageNumber: number) => string;
  getPageNumberForId: (pageId: string) => number | undefined;
  loadPage: (pageId: string) => Promise<Result<PageInfo, PDFViewerError>>;
  materializeAllPages: () => Promise<
    Result<Map<string, PageInfo>, PDFViewerError>
  >;
  toJSON: () => {
    attachmentCount: number;
    attachmentLabelCount: number;
    baseScale: number;
    isXfa: boolean;
    pageCount: number;
  };
};

type LoadPortfolioOptions = {
  fileId: string;
  pdfAttachments: PDFAttachment[];
  attachmentLoadingTasks: PDFDocumentLoadingTask[];
  getDocument: typeof PDFJS.getDocument;
};

const loadPortfolio = async ({
  fileId,
  pdfAttachments,
  attachmentLoadingTasks,
  getDocument,
}: LoadPortfolioOptions) => {
  const sources = new Map<
    string,
    { document: PDFDocumentProxy; localNumber: number; pageNumber: number }
  >();
  const attachmentLabels = new Map<string, string>();

  let pageCount = 0;
  for (const [index, attachment] of pdfAttachments.entries()) {
    const attLoadingTask = getDocument({
      data: attachment.content,
      enableXfa: true,
    });
    // The caller must be able to destroy every started task after a failure.
    attachmentLoadingTasks.push(attLoadingTask);
    const attDoc = await attLoadingTask.promise;

    const firstPageNumber = pageCount + 1;
    const firstPageId = getPageId(fileId, firstPageNumber);
    attachmentLabels.set(firstPageId, `${index + 1}. ${attachment.filename}`);
    for (let localNumber = 1; localNumber <= attDoc.numPages; localNumber++) {
      pageCount++;
      sources.set(getPageId(fileId, pageCount), {
        document: attDoc,
        localNumber,
        pageNumber: pageCount,
      });
    }
  }

  return { sources, attachmentLabels, pageCount };
};

type LoadPDFProps = {
  fileId: string;
  buffer: ArrayBuffer;
  password?: string | undefined;
  pageSource: PDFPageSource;
};

/**
 * Load and parse a PDF from an ArrayBuffer. Each call
 * creates a new document instance; the caller (provider)
 * is responsible for caching and cleanup.
 */

export const loadPDF = async ({
  fileId,
  buffer,
  password,
  pageSource,
}: LoadPDFProps): Promise<Result<PDFDocument, PDFViewerError>> => {
  let passwordResponses: PasswordResponses | null = null;

  const documentResult = await Result.tryPromise({
    try: async () => {
      const pdfjs = await loadPdfjs();
      if (pdfjs.isErr()) {
        return Result.err(browserUnsupportedViewerError(pdfjs.error));
      }
      const { getDocument, PasswordResponses } = pdfjs.value;
      passwordResponses = PasswordResponses;
      const loadingTask = getDocument({
        data: buffer.slice(0),
        enableXfa: true,
        ...(password && { password }),
      });

      const document = await loadingTask.promise;
      return Result.ok({ getDocument, loadingTask, document });
    },
    catch: (error) => {
      const passwordException = parsePasswordException(
        error,
        passwordResponses,
      );

      if (passwordException) {
        return new PDFViewerError({
          code: passwordException.code,
          message: passwordException.message,
          cause: error,
        });
      }

      return new PDFViewerError({
        code: "LOAD_FAILED",
        message: "Failed to load PDF",
        cause: error,
      });
    },
  }).then(Result.flatten);

  if (Result.isError(documentResult)) {
    return Result.err(documentResult.error);
  }

  const { getDocument, loadingTask, document } = documentResult.value;
  const attachmentLoadingTasks: PDFDocumentLoadingTask[] = [];

  return Result.tryPromise({
    try: async () => {
      const attachments: unknown =
        pageSource === "portfolio" ? await document.getAttachments() : null;
      const pdfAttachments = parseAttachments(attachments);

      const resolvedPageSource = resolvePDFPageSource({
        pageSource,
        documentPageCount: document.numPages,
        attachmentCount: pdfAttachments.length,
      });
      const isPortfolio = resolvedPageSource === "portfolio";

      const portfolio = isPortfolio
        ? await loadPortfolio({
            fileId,
            pdfAttachments,
            attachmentLoadingTasks,
            getDocument,
          })
        : undefined;
      const pageCount = portfolio?.pageCount ?? document.numPages;
      const attachmentLabels =
        portfolio?.attachmentLabels ?? new Map<string, string>();

      if (pageCount === 0) {
        await destroyPDFDocument({ loadingTask, attachmentLoadingTasks });
        return Result.err(
          new PDFViewerError({
            code: "NO_RENDERABLE_PAGES",
            message: "PDF has no renderable pages",
          }),
        );
      }

      const getPage = async (pageNumber: number) => {
        const source = portfolio?.sources.get(getPageId(fileId, pageNumber));
        if (portfolio && !source) {
          panic("Missing PDF attachment page");
        }
        const owner = source?.document ?? document;
        return await withTimeout(
          async () => await owner.getPage(source?.localNumber ?? pageNumber),
          { label: "PDF.js getPage", timeoutMs: 30_000 },
        );
      };

      const firstPage = await getPage(1);
      let isXfa = false;
      if (!isPortfolio) {
        const xfaHtml = await firstPage.getXfa().catch((error: unknown) => {
          getAnalytics().captureError(error, {
            fingerprintKey: "loadPDF:failure",
            scope: { type: "handler", handlerId: "loadPDF:failure" },
          });
          return null;
        });
        isXfa = xfaHtml !== null;
      }

      const cache = createPageCache({
        fileId,
        pageCount,
        firstPage,
        getPage,
        portfolio,
      });

      return Result.ok({
        fileId,
        loadingTask,
        document,
        attachmentLoadingTasks,
        pageCount,
        ...cache,
        attachmentLabels,
        pageSource: resolvedPageSource,
        isXfa,
        toJSON: () => ({
          attachmentCount: attachmentLoadingTasks.length,
          attachmentLabelCount: attachmentLabels.size,
          baseScale: cache.baseScale,
          isXfa,
          pageCount,
        }),
      });
    },
    catch: async (error) => {
      await destroyPDFDocument({ loadingTask, attachmentLoadingTasks });
      return new PDFViewerError({
        code: "LOAD_FAILED",
        message: "Failed to load PDF",
        cause: error,
      });
    },
  }).then(Result.flatten);
};

type PageCacheOptions = {
  fileId: string;
  pageCount: number;
  firstPage: PDFPageProxy;
  portfolio: Awaited<ReturnType<typeof loadPortfolio>> | undefined;
  getPage: (pageNumber: number) => Promise<PDFPageProxy>;
};

const createPageCache = ({
  fileId,
  pageCount,
  firstPage,
  getPage,
  portfolio,
}: PageCacheOptions) => {
  const firstPageViewport = firstPage.getViewport({ scale: 1 });
  const baseScale = DEFAULT_PDF_WIDTH / firstPageViewport.width;
  const firstPageDimensions = {
    originalWidth: firstPageViewport.width,
    originalHeight: firstPageViewport.height,
  };
  const pages = new Map<string, PageInfo>([
    [
      getPageId(fileId, 1),
      {
        proxy: firstPage,
        ...firstPageDimensions,
        viewport: firstPage.getViewport({ scale: baseScale }),
      },
    ],
  ]);
  const pageRequests = new Map<
    string,
    Promise<Result<PageInfo, PDFViewerError>>
  >();

  const getPageIdForNumber = (pageNumber: number) =>
    getPDFPageIdByNumber({ fieldId: fileId, pageCount, pageNumber }) ??
    panic(`PDF page number out of bounds: ${pageNumber}`);
  const getPageNumberForId = (pageId: string) => {
    if (portfolio) {
      return portfolio.sources.get(pageId)?.pageNumber;
    }
    const parsed = parseIntegerToken(
      pageId.slice(pageId.lastIndexOf("-") + 1),
      {
        sign: "unsigned",
        min: 1,
        max: pageCount,
      },
    );
    if (parsed.isErr()) {
      return undefined;
    }
    const pageNumber = parsed.value;
    return getPDFPageIdByNumber({ fieldId: fileId, pageCount, pageNumber }) ===
      pageId
      ? pageNumber
      : undefined;
  };
  const loadPage: PDFDocument["loadPage"] = async (pageId) => {
    const page = pages.get(pageId);
    if (page) {
      return Result.ok(page);
    }
    const cached = pageRequests.get(pageId);
    if (cached) {
      return cached;
    }
    const pageNumber = getPageNumberForId(pageId);
    if (pageNumber === undefined) {
      return Result.err(
        new PDFViewerError({
          code: "LOAD_FAILED",
          message: "Unknown PDF page ID",
        }),
      );
    }
    const pending = Result.tryPromise({
      try: async () => {
        const proxy = await getPage(pageNumber);
        const { width, height } = proxy.getViewport({ scale: 1 });
        const pageInfo = {
          proxy,
          originalWidth: width,
          originalHeight: height,
          viewport: proxy.getViewport({ scale: baseScale }),
        };
        pages.set(pageId, pageInfo);
        return pageInfo;
      },
      catch: (cause) =>
        new PDFViewerError({
          code: "LOAD_FAILED",
          message: `Failed to load PDF page ${pageNumber}`,
          cause,
        }),
    });
    pageRequests.set(pageId, pending);
    const result = await pending;
    if (result.isOk()) {
      pageRequests.delete(pageId);
    }
    return result;
  };

  const materializeAllPages: PDFDocument["materializeAllPages"] = async () => {
    const allPages = new Map<string, PageInfo>();
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const pageId = getPageId(fileId, pageNumber);
      const result = await loadPage(pageId);
      if (result.isErr()) {
        return Result.err(result.error);
      }
      allPages.set(pageId, result.value);
    }
    return Result.ok(allPages);
  };
  return {
    firstPageDimensions,
    pages,
    baseScale,
    getPageIdForNumber,
    getPageNumberForId,
    loadPage,
    materializeAllPages,
  };
};
