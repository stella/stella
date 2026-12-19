import type { Result } from "better-result";

import { hasReplacementCharacter } from "@stll/legal-ast/page-furniture";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { hasNativePdfWorker } from "@/api/lib/files/darkline";
import { readIsolatedPdfGlyphPages } from "@/api/lib/files/pdf-text-lines";
import { PDF_GLYPH_PAGE_LIMIT } from "@/api/lib/files/pdf-worker-protocol";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import {
  type IndexedOcrPage,
  recognizeIndexedNativePages,
} from "@/api/lib/ocr-local/native-pages";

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
  candidate.periods === page.text.split("\uFFFD").length - 1 &&
  glyphInventory(candidate.text) === glyphInventory(page.text);

type NativeReading = { pageNumber: number; text: string; periods?: number };
type Reader<T> = (
  file: ScannedFile,
  pageNumbers: readonly number[],
  signal: AbortSignal,
) => Promise<T>;
type RecoveryReaders = {
  readNative: Reader<Result<NativeReading[], unknown>>;
  readOcr: Reader<Result<IndexedOcrPage[], unknown> | null>;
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

const readLocalPages: RecoveryReaders["readOcr"] = async (
  file,
  pageNumbers,
  signal,
) => {
  if (!hasNativePdfWorker()) {
    return null;
  }
  const { envDocumentProcessingWorker } =
    await import("@/api/env-document-processing-worker");
  const modelDir = envDocumentProcessingWorker.DOCUMENT_OCR_MODEL_DIR;
  if (!modelDir) {
    return null;
  }
  return recognizeIndexedNativePages({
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
  {
    readNative = readNativePages,
    readOcr = readLocalPages,
  }: Partial<RecoveryReaders> = {},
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
        : await readOcr(file, numbers, signal);
    if (response === null) {
      return;
    }
    if (
      response.isErr() ||
      response.value.length !== numbers.length ||
      response.value.some(
        ({ pageNumber }, index) => pageNumber !== numbers[index],
      )
    ) {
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
