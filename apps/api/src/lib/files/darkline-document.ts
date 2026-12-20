// parser-output-unchanged: [sk-courts] The sk-courts adapter disables the optional collection reader and keeps its decision parser unchanged.
import { Result, TaggedError } from "better-result";

import { loadOnce } from "@stll/concurrency/load-once";
import { initSync, PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import { readPageLines } from "@stll/pdf-engine/lines";

export const DARKLINE_ENCRYPTED = "encrypted";

export class PdfEngineError extends TaggedError("PdfEngineError")<{
  message: string;
  operation: string;
  code: string;
}> {}

const failure = (operation: string) => (cause: unknown) =>
  new PdfEngineError({
    message: `Darkline failed to ${operation}`,
    operation,
    code: cause === DARKLINE_ENCRYPTED ? DARKLINE_ENCRYPTED : "unreadable",
  });

// Keep initialization outside the parser result. Missing assets are worker
// failures and must never be treated as a verdict on user bytes.
const initialize = loadOnce(async () => {
  initSync({ module: await Bun.file(enginePath).arrayBuffer() });
});

export const openDarklineDocument = async (bytes: Uint8Array) => {
  await initialize();
  return Result.try({
    try: () => {
      const document = new PdfDocument(bytes);
      return {
        encrypted: document.encrypted,
        text: (index: number) =>
          Result.try({
            try: () => document.text(index),
            catch: failure("read text"),
          }),
        pageCount: document.pageCount,
        glyphs: (index: number) =>
          Result.try({
            try: () => {
              using page = document.searchPage(index);
              return { text: page.text, boxes: Array.from(page.boxes) };
            },
            catch: failure("read mark glyphs"),
          }),
        lines: (index: number) =>
          Result.try({
            try: () => readPageLines(document, index),
            catch: failure("read lines"),
          }),
        pageSize: (index: number) =>
          Result.try({
            try: () => ({
              pointWidth: document.width(index),
              pointHeight: document.height(index),
            }),
            catch: failure("load page"),
          }),
        pageHasText: (index: number) =>
          Result.try({
            try: () => document.text(index).trim().length > 0,
            catch: failure("read text"),
          }),
        renderPage: ({
          index,
          width,
          height,
        }: {
          index: number;
          width: number;
          height: number;
        }) =>
          Result.try({
            try: () => ({
              width,
              height,
              rgba: document.render(index, width, height),
            }),
            catch: failure("render page"),
          }),
        close: () => document.free(),
      };
    },
    catch: failure("load document"),
  });
};
