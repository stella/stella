/**
 * Sandboxed searchable-PDF worker.
 *
 * stdin: four-byte big-endian JSON length, OCR payload JSON, source PDF bytes
 * stdout: source PDF with an invisible OCR text layer, or the source unchanged
 *         when it is signed or encrypted; the OCR text then lives only in the
 *         extracted-text and search data
 */
import { TaggedError } from "better-result";

import { sanitizeErrorForOutput } from "@stll/errors";
import { normalizeUnicode } from "@stll/text-normalize";

import type {
  DocumentOcrLine,
  DocumentOcrPage,
  DocumentOcrPayload,
} from "@/api/lib/document-processing-contract";
import {
  DARKLINE_ENCRYPTED,
  openDarklineDocument,
} from "@/api/lib/files/darkline-document";
import { openPdfEditor } from "@/api/lib/files/darkline-page-editor";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

const INPUT_HEADER_BYTES = 4;

class OcrSearchablePdfWorkerError extends TaggedError(
  "OcrSearchablePdfWorkerError",
)<{ message: string; cause?: unknown }> {}

const fail = (message: string): never => {
  throw new OcrSearchablePdfWorkerError({ message });
};

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isOcrBox = (
  value: unknown,
  width: number,
  height: number,
): value is DocumentOcrLine["box"] => {
  if (!isUnknownArray(value) || value.length !== 4) {
    return false;
  }
  const [xMin, yMin, xMax, yMax] = value;
  return (
    isFiniteNumber(xMin) &&
    isFiniteNumber(yMin) &&
    isFiniteNumber(xMax) &&
    isFiniteNumber(yMax) &&
    xMin >= 0 &&
    yMin >= 0 &&
    xMax > xMin &&
    yMax > yMin &&
    xMax <= width &&
    yMax <= height
  );
};

const isOcrLine = (
  value: unknown,
  width: number,
  height: number,
): value is DocumentOcrLine => {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value["text"] === "string" &&
    isFiniteNumber(value["confidence"]) &&
    value["confidence"] >= 0 &&
    value["confidence"] <= 1 &&
    isOcrBox(value["box"], width, height)
  );
};

const isOcrPayload = (value: unknown): value is DocumentOcrPayload => {
  if (!isRecord(value)) {
    return false;
  }
  if (value["version"] !== 1 || !Array.isArray(value["pages"])) {
    return false;
  }
  return value["pages"].every((page) => {
    if (!isRecord(page)) {
      return false;
    }
    const width = page["width"];
    const height = page["height"];
    return (
      isFiniteNumber(width) &&
      isFiniteNumber(height) &&
      width > 0 &&
      height > 0 &&
      Array.isArray(page["lines"]) &&
      page["lines"].every((line) => isOcrLine(line, width, height))
    );
  });
};

const parseInput = (
  input: Uint8Array,
): { payload: DocumentOcrPayload; source: Uint8Array } => {
  if (input.byteLength <= INPUT_HEADER_BYTES) {
    fail("Invalid searchable-PDF worker input");
  }
  const payloadLength = new DataView(
    input.buffer,
    input.byteOffset,
    INPUT_HEADER_BYTES,
  ).getUint32(0);
  const payloadEnd = INPUT_HEADER_BYTES + payloadLength;
  if (
    payloadLength === 0 ||
    payloadLength > LIMITS.documentOcrPayloadMaxBytes ||
    payloadEnd >= input.byteLength ||
    input.byteLength - payloadEnd > FILE_SIZE_LIMIT_BYTES.document
  ) {
    fail("Invalid searchable-PDF payload length");
  }
  const parsed: unknown = JSON.parse(
    new TextDecoder().decode(input.subarray(INPUT_HEADER_BYTES, payloadEnd)),
  );
  if (!isOcrPayload(parsed)) {
    return fail("Invalid searchable-PDF OCR payload");
  }
  return { payload: parsed, source: input.subarray(payloadEnd) };
};

const addTextLayer = async ({
  payload,
  source,
}: {
  payload: DocumentOcrPayload;
  source: Uint8Array;
}): Promise<Uint8Array> => {
  const opened = await openDarklineDocument(source);
  if (opened.isErr()) {
    return opened.error.code === DARKLINE_ENCRYPTED
      ? source
      : fail("Cannot open PDF for OCR");
  }
  const pdf = opened.value;
  const pages: { index: number; page: DocumentOcrPage }[] = [];
  try {
    if (pdf.encrypted) {
      return source;
    }
    if (pdf.pageCount !== payload.pages.length) {
      return fail("OCR page count does not match source PDF");
    }
    for (const [index, page] of payload.pages.entries()) {
      if (!page.lines.some((line) => line.text.trim().length > 0)) {
        continue;
      }
      const native = pdf.pageHasText(index);
      if (native.isErr()) {
        return fail("Cannot check native text for OCR");
      }
      if (!native.value) {
        pages.push({ index, page });
      }
    }
  } finally {
    pdf.close();
  }
  if (pages.length === 0) {
    return source;
  }
  const writable = await openPdfEditor(source, payload.pages.length);
  if (writable.isErr()) {
    return writable.error === "signed" || writable.error === "encrypted"
      ? source
      : fail("Cannot open PDF for OCR editing");
  }
  using editor = writable.value;
  for (const { index, page } of pages) {
    const boxes = new Float64Array(page.lines.length * 4);
    const lines = page.lines.map(
      ({ text, box: [left, top, right, bottom] }, i) => {
        boxes.set(
          [
            left / page.width,
            top / page.height,
            right / page.width,
            bottom / page.height,
          ],
          i * 4,
        );
        return normalizeUnicode(text, "NFC");
      },
    );
    editor.layer(index, lines, boxes);
  }
  return editor.save();
};

try {
  const input = parseInput(new Uint8Array(await Bun.stdin.arrayBuffer()));
  const outputBytes = await addTextLayer(input);
  const output = Buffer.from(outputBytes);
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(output, (error) => {
      if (error) {
        reject(
          new OcrSearchablePdfWorkerError({
            message: "Failed to write searchable PDF output",
            cause: error,
          }),
        );
        return;
      }
      resolve();
    });
  });
} catch (error) {
  const outputError = sanitizeErrorForOutput(error);
  const type = outputError instanceof Error ? outputError.name : "UnknownError";
  process.stderr.write(`ocr-searchable-pdf-worker error: ${type}\n`);
  process.exit(1);
}
