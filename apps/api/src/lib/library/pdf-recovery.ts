import type { Result } from "better-result";

import { hasReplacementCharacter } from "@stll/legal-ast/page-furniture";

import { OCR_MAX_PAGES } from "@/api/lib/document-processing-contract";
import { OCR_TIMEOUT_MS } from "@/api/lib/document-processing-ocr-result";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readIsolatedPdfGlyphPages } from "@/api/lib/files/pdf-text-lines";
import { PDF_GLYPH_PAGE_LIMIT } from "@/api/lib/files/pdf-worker-protocol";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { recognizeIndexedLocalPages } from "@/api/lib/ocr-local/local-pages";
import type { IndexedOcrPage } from "@/api/lib/ocr-local/native-pages";

import type { BookPage } from "./pdf-page-layout";

// An upload can run synchronously. Both decoders share a single extra
// deadline and OCR renders only a few pages even for a long book.
const RECOVERY_TIMEOUT_MS = 10_000;
const OCR_PAGE_LIMIT = 2;
const MIN_OCR_CONFIDENCE = 0.98;
const MAX_PAGE_LENGTH = 65_536;
const MIN_KNOWN_GLYPHS = 20;

const LETTER = /\p{L}/u;
const DOT = /[.·…]/u;

type Target = { page: BookPage; kind: "prose" | "leader" };

const selectTargets = (pages: readonly BookPage[]) => {
  const prose: Target[] = [];
  const leaders: Target[] = [];
  for (const page of pages) {
    const { text } = page;
    if (
      text.length > MAX_PAGE_LENGTH ||
      !hasReplacementCharacter(text) ||
      text.replaceAll(/[\s\uFFFD]/gu, "").length < MIN_KNOWN_GLYPHS
    ) {
      continue;
    }
    if (/(?:\uFFFD\s*){3}/u.test(text)) {
      if (leaders.length < PDF_GLYPH_PAGE_LIMIT) {
        leaders.push({ page, kind: "leader" });
      }
    } else if (!/(?<!\p{L})\uFFFD(?!\p{L})/u.test(text)) {
      prose.push({ page, kind: "prose" });
      if (prose.length === PDF_GLYPH_PAGE_LIMIT) {
        break;
      }
    }
  }
  return [...prose, ...leaders]
    .slice(0, PDF_GLYPH_PAGE_LIMIT)
    .toSorted((a, b) => a.page.pageNumber - b.page.pageNumber);
};

// Every readable glyph must agree in order, even when decoders disagree
// about line breaks. Only word letters or confirmed dots inside leaders
// may fill a gap. Never infer numbers or multi-character expansions.
const restoreGlyphs = ({ page, kind }: Target, candidate: string) => {
  const allowed = kind === "leader" ? DOT : LETTER;
  if (candidate.length > MAX_PAGE_LENGTH) {
    return null;
  }
  const glyphs = candidate.replaceAll(/\s/gu, "")[Symbol.iterator]();
  let restored = "";
  for (const original of page.text) {
    if (/\s/u.test(original)) {
      restored += original;
      continue;
    }
    const next = glyphs.next();
    if (
      next.done ||
      (original === "\uFFFD"
        ? !allowed.test(next.value)
        : next.value !== original)
    ) {
      return null;
    }
    restored += next.value;
  }
  return glyphs.next().done ? restored : null;
};

// Book layout and search can visit columns in different orders. Require
// the same glyph inventory before applying a uniform font correction.
const glyphInventory = (text: string) =>
  Array.from(text.replaceAll(/\s/gu, "")).toSorted().join("");
const confirmedPeriods = (page: BookPage, candidate: NativeReading) =>
  candidate.periods !== undefined &&
  candidate.periods > 0 &&
  candidate.text.length <= MAX_PAGE_LENGTH &&
  candidate.periods ===
    page.text.length - page.text.replaceAll("\uFFFD", "").length &&
  glyphInventory(candidate.text) === glyphInventory(page.text);

type NativeReading = { pageNumber: number; text: string; periods?: number };
type Reader<T> = (
  file: ScannedFile,
  pageNumbers: readonly number[],
  signal: AbortSignal,
) => Promise<T>;
export type BookOcrReader = Reader<Result<IndexedOcrPage[], unknown> | null>;
type RecoveryReaders = {
  readNative: Reader<Result<NativeReading[], unknown>>;
  readOcr: BookOcrReader | undefined;
};

const readNativePages: RecoveryReaders["readNative"] = async (
  file,
  numbers,
  signal,
) =>
  readIsolatedPdfGlyphPages(numbers)(
    new Uint8Array(file.bytes),
    RECOVERY_TIMEOUT_MS,
    {
      signal,
      maxRssBytes: LIMITS.pdfRenderWorkerRssMaxBytes,
    },
  );

export const readLocalPages: BookOcrReader = async (
  file,
  pageNumbers,
  signal,
) => {
  const { envDocumentProcessingWorker } =
    await import("@/api/env-document-processing-worker");
  const modelDir = envDocumentProcessingWorker.DOCUMENT_OCR_MODEL_DIR;
  if (!modelDir) {
    return null;
  }
  return recognizeIndexedLocalPages({
    source: new Blob([file.bytes]),
    modelDir,
    pageNumbers,
    signal,
  });
};

type Recovery = {
  pages: readonly BookPage[];
  recoveredPages: number[];
  ocrPages: number[];
  failures: ("native" | "ocr")[];
};

export const recoverPdfPages = async (
  file: ScannedFile,
  pages: readonly BookPage[],
  { readNative = readNativePages, readOcr }: Partial<RecoveryReaders> = {},
): Promise<Recovery> => {
  const result: Recovery = {
    pages,
    recoveredPages: [],
    ocrPages: [],
    failures: [],
  };
  const targets = selectTargets(pages);
  if (
    targets.length === 0 ||
    file.bytes.byteLength > FILE_SIZE_LIMIT_BYTES.document
  ) {
    return result;
  }

  const signal = AbortSignal.timeout(RECOVERY_TIMEOUT_MS);
  const repaired = new Map<number, string>();
  const attempt = async (
    source: "native" | "ocr",
    selected: readonly Target[],
  ) => {
    const numbers = selected.map(({ page }) => page.pageNumber);
    const response =
      source === "native"
        ? await readNative(file, numbers, signal)
        : await readOcr?.(file, numbers, signal);
    if (response === null || response === undefined) {
      return;
    }
    if (response.isErr() || !matchesSelection(response.value, numbers)) {
      result.failures.push(source);
      return;
    }
    for (const [index, candidate] of response.value.entries()) {
      const target = selected[index];
      if (!target) {
        continue;
      }
      let alternate;
      if ("content" in candidate) {
        const { lines } = candidate.content;
        if (lines.some((line) => line.confidence < MIN_OCR_CONFIDENCE)) {
          continue;
        }
        alternate = lines.map((line) => line.text).join("\n");
      } else {
        if (
          target.kind === "leader" &&
          confirmedPeriods(target.page, candidate)
        ) {
          repaired.set(
            candidate.pageNumber,
            target.page.text.replaceAll("\uFFFD", "."),
          );
          continue;
        }
        alternate = candidate.text;
      }
      const text = restoreGlyphs(target, alternate);
      if (text !== null) {
        repaired.set(candidate.pageNumber, text);
        if (source === "ocr") {
          result.ocrPages.push(candidate.pageNumber);
        }
      }
    }
  };
  await attempt("native", targets);
  const unresolved = targets
    .filter(
      ({ kind, page }) => kind === "prose" && !repaired.has(page.pageNumber),
    )
    .slice(0, OCR_PAGE_LIMIT);
  if (unresolved.length > 0 && !signal.aborted) {
    await attempt("ocr", unresolved);
  }
  if (repaired.size > 0) {
    result.pages = pages.map((page) => {
      const text = repaired.get(page.pageNumber);
      if (text === undefined) {
        return page;
      }
      result.recoveredPages.push(page.pageNumber);
      return { ...page, text };
    });
  }
  return result;
};

const matchesSelection = (
  pages: readonly { pageNumber: number }[],
  numbers: readonly number[],
) =>
  pages.length === numbers.length &&
  pages.every(({ pageNumber }, index) => pageNumber === numbers[index]);

// The recognizer returns top-left point coordinates, while PDF layout
// consumers use the lower-left corner of every line.
const scannedPage = ({ pageNumber, content }: IndexedOcrPage): BookPage => ({
  pageNumber,
  pointHeight: content.height,
  text: content.lines.map((line) => line.text).join("\n"),
  lineBoxes: content.lines.map(({ box: [left, top, right, bottom] }) => ({
    x: left,
    y: content.height - bottom,
    width: right - left,
    height: bottom - top,
  })),
});

type ScanResult = {
  pages: readonly BookPage[];
  recognized: number[];
  status: "complete" | "disabled" | "unavailable" | "failed" | "limit";
};

export const recognizeBookScans = async (
  file: ScannedFile,
  pages: readonly BookPage[],
  readOcr: BookOcrReader | undefined,
): Promise<ScanResult> => {
  const numbers = pages
    .filter((page) => !page.text.trim())
    .map((page) => page.pageNumber);
  if (!numbers.length || !readOcr) {
    return {
      pages,
      recognized: [],
      status: numbers.length ? "disabled" : "complete",
    };
  }
  if (
    numbers.length > OCR_MAX_PAGES ||
    file.bytes.byteLength > LIMITS.documentOcrSourceMaxBytes
  ) {
    return { pages, recognized: [], status: "limit" };
  }
  const response = await readOcr(
    file,
    numbers,
    AbortSignal.timeout(OCR_TIMEOUT_MS),
  );
  if (response === null) {
    return { pages, recognized: [], status: "unavailable" };
  }
  if (response.isErr() || !matchesSelection(response.value, numbers)) {
    return { pages, recognized: [], status: "failed" };
  }
  const recognized = new Map<number, BookPage>();
  for (const candidate of response.value) {
    if (candidate.content.lines.length) {
      recognized.set(candidate.pageNumber, scannedPage(candidate));
    }
  }
  return {
    pages: pages.map((page) => recognized.get(page.pageNumber) ?? page),
    recognized: [...recognized.keys()],
    status: "complete",
  };
};
