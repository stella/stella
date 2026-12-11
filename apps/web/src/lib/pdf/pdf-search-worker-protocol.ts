import type { PDFPageSource } from "@/lib/pdf/pdf-page-source";
import type { PDFSearchResult } from "@/lib/pdf/pdf-search";
import type { PDFSearchQuery } from "@/lib/pdf/pdf-search-query";

export type PDFSearchWorkerRequest = {
  bytes: ArrayBuffer;
  pageSource: PDFPageSource;
  password?: string | undefined;
  requestId: number;
  searchText: PDFSearchQuery;
};

export type PDFSearchWorkerResponse =
  | { status: "error"; message: string; requestId: number }
  | { status: "success"; requestId: number; result: PDFSearchResult | null };

export const isPDFSearchWorkerResponseForRequest = (
  response: PDFSearchWorkerResponse,
  requestId: number,
): boolean => response.requestId === requestId;
