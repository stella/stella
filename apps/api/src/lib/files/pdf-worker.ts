/**
 * Sandboxed PDF worker.
 *
 * Runs as a standalone Bun subprocess. Inspects a PDF's encryption, extracts
 * every page of PDF text in reading order, renders a PDF's first page as a
 * PNG, or renders a file stella lays out itself (an image, plain text, CSV) as
 * a PDF.
 *
 * Usage:  bun run pdf-worker.ts encryption|text-pages|layout-pages|verification-pages|mark-pages|glyph-pages|pages|thumbnail|visible|render
 *         [type budget | page limit]
 *   (`render` takes the file's type and a `PdfRenderBudget` as JSON;
 *   `text-pages` takes how many opening pages to read, every page without it)
 *   stdin  → raw PDF bytes; for `render`, the file of the given type
 *   stdout → "true"/"false" for encryption, a JSON string array for text,
 *            printed page details for pages,
 *            PNG bytes for thumbnail, the PDF bytes for render
 *   stderr → error messages (captured by parent)
 *   exit 0 = success, exit 65 (EX_DATAERR) = the parser or decoder refused
 *   the bytes, exit 66 = the rendered PDF is over the derivative size
 *   limit, exit 67 = an image fits the full render budget but not the one
 *   given. Any other exit (Bun failing to start or to load a module exits
 *   1) is a worker failure, not a verdict on the file.
 */

import { panic, Result } from "better-result";
import { Console } from "node:console";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { sanitizeErrorForOutput } from "@stll/errors";

import {
  DARKLINE_ENCRYPTED,
  openDarklineDocument,
} from "@/api/lib/files/darkline-document";
import { readBookLines } from "@/api/lib/files/pdf-break-marks";
import { renderPdfFirstPagePng } from "@/api/lib/files/pdf-first-page";
import {
  readPdfGlyphPages,
  verificationPage,
} from "@/api/lib/files/pdf-page-text";
import { renderPdf } from "@/api/lib/files/pdf-render";
import { pdfRenderBudgetSchema } from "@/api/lib/files/pdf-render-budget";
import { writeVisiblePdf } from "@/api/lib/files/pdf-visible-worker";
import { LIMITS } from "@/api/lib/limits";
import { writeWorkerStdout } from "@/api/lib/subprocess";

import {
  PDF_WORKER_OPERATION,
  PDF_WORKER_OVER_BUDGET_EXIT_CODE,
  PDF_WORKER_PARSE_ERROR_EXIT_CODE,
  PDF_WORKER_TOO_LARGE_EXIT_CODE,
  pdfGlyphSelectionSchema,
  pdfWorkerOperationSchema,
  VISIBLE_PDF_WANTED,
} from "./pdf-worker-protocol";

// stdout carries the answer; a decoder library that logs must not corrupt
// it, so the console's stdout methods write to stderr.
const stderrConsole = new Console({
  stderr: process.stderr,
  stdout: process.stderr,
});
globalThis.console.debug = (...values: unknown[]) => {
  stderrConsole.debug(...values);
};
globalThis.console.info = (...values: unknown[]) => {
  stderrConsole.info(...values);
};
globalThis.console.log = (...values: unknown[]) => {
  stderrConsole.log(...values);
};

const operation = v.safeParse(pdfWorkerOperationSchema, process.argv.at(2));
if (!operation.success) {
  process.stderr.write(
    "pdf-worker: expected encryption, text-pages, layout-pages, verification-pages, mark-pages, glyph-pages, pages, thumbnail, visible or render\n",
  );
  process.exit(64);
}
const operationName = operation.output;

// A declaration, so control flow knows it never returns.
function refuse(error: unknown): never {
  const outputError = sanitizeErrorForOutput(error);
  const type = outputError instanceof Error ? outputError.name : "UnknownError";
  process.stderr.write(`pdf-worker error: ${type}\n`);
  process.exit(PDF_WORKER_PARSE_ERROR_EXIT_CODE);
}

if (operationName === PDF_WORKER_OPERATION.render) {
  const budget = v.safeParse(
    pdfRenderBudgetSchema,
    Result.try((): unknown => JSON.parse(process.argv.at(4) ?? "")).unwrapOr(
      null,
    ),
  );
  if (!budget.success) {
    process.stderr.write("pdf-worker: render expects a type and a budget\n");
    process.exit(64);
  }
  // Only the decoders' refusal is a verdict on the file. Anything else that
  // throws while rendering is a defect here and exits as Bun does (1).
  const rendered = await renderPdf(
    process.argv.at(3) ?? "",
    new Uint8Array(await Bun.stdin.arrayBuffer()),
    budget.output,
  );
  if (Result.isError(rendered)) {
    refuse(rendered.error);
  } else if (rendered.value.type === "over-budget") {
    process.stderr.write(
      "pdf-worker: the image is past this render's budget\n",
    );
    process.exit(PDF_WORKER_OVER_BUDGET_EXIT_CODE);
  } else if (
    rendered.value.type === "too-large" ||
    rendered.value.bytes.byteLength > LIMITS.fileDerivativePdfMaxBytes
  ) {
    process.stderr.write("pdf-worker: the rendered PDF is too large\n");
    process.exit(PDF_WORKER_TOO_LARGE_EXIT_CODE);
  } else {
    await writeWorkerStdout(rendered.value.bytes);
    process.exit(0);
  }
}

if (operationName === PDF_WORKER_OPERATION.thumbnail) {
  // Darkline's refusal (or a page with nothing to draw) is the verdict on the
  // file; anything that throws is a defect here and exits as Bun does (1).
  const png = await renderPdfFirstPagePng(
    new Uint8Array(await Bun.stdin.arrayBuffer()),
  );
  if (Result.isError(png)) {
    refuse(png.error);
  }
  await writeWorkerStdout(png.value);
  process.exit(0);
}

if (
  operationName === PDF_WORKER_OPERATION.pages ||
  operationName === PDF_WORKER_OPERATION.glyphPages
) {
  const selection =
    operationName === PDF_WORKER_OPERATION.glyphPages
      ? v.safeParse(
          pdfGlyphSelectionSchema,
          Result.try((): unknown =>
            JSON.parse(process.argv.at(3) ?? ""),
          ).unwrapOr(null),
        )
      : null;
  if (selection && !selection.success) {
    process.exit(64);
  }
  try {
    const { readPdfPages } = await import("@/api/lib/files/pdf-pages");
    const source = new Uint8Array(await Bun.stdin.arrayBuffer());
    const pages = selection
      ? await readPdfGlyphPages(source, new Set(selection.output))
      : await readPdfPages(source);
    await writeWorkerStdout(JSON.stringify(pages));
    process.exit(0);
  } catch (error) {
    refuse(error);
  }
}

if (operationName === PDF_WORKER_OPERATION.visible) {
  await writeVisiblePdf(
    new Uint8Array(await Bun.stdin.arrayBuffer()),
    Object.values(VISIBLE_PDF_WANTED).find(
      (wanted) => wanted === process.argv.at(3),
    ) ?? null,
  );
  process.exit(0);
}

const opened = await openDarklineDocument(
  new Uint8Array(await Bun.stdin.arrayBuffer()),
);
if (opened.isErr()) {
  if (
    operationName === PDF_WORKER_OPERATION.encryption &&
    opened.error.code === DARKLINE_ENCRYPTED
  ) {
    await writeWorkerStdout("true");
    process.exit(0);
  }
  refuse(opened.error);
}
const pdf = opened.value;
try {
  switch (operationName) {
    case PDF_WORKER_OPERATION.encryption:
      await writeWorkerStdout(String(pdf.encrypted));
      break;
    case PDF_WORKER_OPERATION.markPages: {
      await writeWorkerStdout("[");
      let separator = "";
      for (const pageArgument of process.argv.slice(3)) {
        const pageNumber = parseIntegerToken(pageArgument, {
          sign: "unsigned",
        }).unwrapOr(0);
        if (
          !Number.isSafeInteger(pageNumber) ||
          pageNumber < 1 ||
          pageNumber > pdf.pageCount
        ) {
          continue;
        }
        const glyphs = pdf.glyphs(pageNumber - 1);
        if (glyphs.isErr()) {
          refuse(glyphs.error);
        }
        await writeWorkerStdout(
          separator + JSON.stringify({ pageNumber, ...glyphs.value }),
        );
        separator = ",";
      }
      await writeWorkerStdout("]");
      break;
    }
    case PDF_WORKER_OPERATION.verificationPages:
    case PDF_WORKER_OPERATION.layoutPages: {
      // Stream one page at a time so the bounded pipe also limits large books.
      await writeWorkerStdout("[");
      for (let index = 0; index < pdf.pageCount; index += 1) {
        const size = pdf.pageSize(index);
        if (size.isErr()) {
          refuse(size.error);
        }
        const { pointHeight } = size.value;
        const content =
          operationName === PDF_WORKER_OPERATION.verificationPages
            ? pdf.glyphs(index).map(verificationPage)
            : readBookLines(pdf, index).map((lines) => ({
                text: lines.map((line) => line.text).join("\n"),
                // Darkline measures from the top left. The reader uses PDF user space.
                lineBoxes: lines.map(({ x, y, width, height }) => ({
                  x,
                  y: pointHeight - y - height,
                  width,
                  height,
                })),
              }));
        if (content.isErr()) {
          refuse(content.error);
        }
        const page = { pointHeight, ...content.value };
        await writeWorkerStdout(
          (index === 0 ? "" : ",") + JSON.stringify(page),
        );
      }
      await writeWorkerStdout("]");
      break;
    }
    case PDF_WORKER_OPERATION.textPages: {
      const pages: string[] = [];
      const limitArgument = process.argv.at(3);
      const pageLimit =
        limitArgument === undefined
          ? pdf.pageCount
          : parseIntegerToken(limitArgument, { sign: "unsigned" }).unwrapOr(0);
      const pageCount = Math.min(pdf.pageCount, pageLimit);
      for (let index = 0; index < pageCount; index += 1) {
        const text = pdf.text(index);
        if (text.isErr()) {
          refuse(text.error);
        }
        pages.push(text.value);
      }
      await writeWorkerStdout(JSON.stringify(pages));
      break;
    }
    default:
      operationName satisfies never;
      panic("Unhandled PDF worker operation");
  }
} finally {
  pdf.close();
}
