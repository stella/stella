import path from "node:path";
import * as ort from "onnxruntime-node";

import {
  parseDecimalToken,
  parseIntegerToken,
} from "@stll/agent-input/numeric-token";
/**
 * Isolated local OCR worker.
 *
 * Runs as a standalone Bun subprocess. Receives the model directory as a
 * CLI argument and a page PNG (a PDF in source checkouts) on stdin. Writes recognized page geometry
 * as JSON to stdout. The parent enforces a hard timeout and revalidates
 * the output shape, so a crashed or misbehaving worker can never corrupt
 * a run.
 *
 * Pages are processed strictly one at a time: render, detect, recognize,
 * release. Combined with the per-run process lifetime this bounds memory
 * regardless of document size; page count and render size are capped
 * before any model runs.
 *
 * Image: bun run ocr-local-worker.ts <modelDir> png <widthPt> <heightPt>
 *   stdin  → page PNG, stdout → JSON page geometry
 * Source: bun run ocr-local-worker.ts <modelDir> [one-based page numbers...]
 *   stdin  → raw PDF bytes
 *   stdout → JSON { pages: [{ width, height, lines: [...] }] }
 *   exit 0 = success, exit 1 = OCR error
 */
import { maxOf } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { readPngPixels } from "@stll/pdf-engine/png-pixels";

import {
  type DocumentOcrLine,
  type DocumentOcrPage,
  OCR_LOCAL_MODEL_FILES,
  OCR_MAX_PAGES,
  OCR_RENDER_MAX_SIDE,
} from "@/api/lib/document-processing-contract";
import { buildOcrPage } from "@/api/lib/document-processing-ocr-result";
import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import {
  buildCtcDecodeTable,
  compareReadingOrder,
  decodeCtc,
  detInputSize,
  extractTextBoxes,
  normalizeDetInput,
  packRecCrop,
  REC_BATCH_SIZE,
  REC_INPUT_HEIGHT,
  REC_MAX_INPUT_WIDTH,
  type TextBox,
} from "@/api/lib/ocr-local/ppocr-pipeline";
import { resizeRgbRegion, rgbaToRgb } from "@/api/lib/ocr-local/rgb-image";
import { writeWorkerStdout } from "@/api/lib/subprocess";

import dictionaryPath from "./latin-v5-dict.txt" with { type: "file" };

/** Render at 300dpi, capped so an oversized page cannot balloon memory. */
const RENDER_TARGET_SCALE = 300 / 72;
const MIN_LINE_CONFIDENCE = 0.05;

const die: (message: string) => never = (message) => {
  process.stderr.write(`ocr-local-worker error: ${message}\n`);
  process.exit(1);
};

const modelDir = process.argv[2] ?? die("model directory argument is required");

const sessionOptions: ort.InferenceSession.SessionOptions = {
  enableCpuMemArena: false,
  enableMemPattern: false,
};
const [detSession, recSession, dictionary] = await Promise.all([
  ort.InferenceSession.create(
    path.join(modelDir, OCR_LOCAL_MODEL_FILES.detection),
    sessionOptions,
  ),
  ort.InferenceSession.create(
    path.join(modelDir, OCR_LOCAL_MODEL_FILES.recognition),
    sessionOptions,
  ),
  Bun.file(dictionaryPath).text(),
]);
const decodeTable = buildCtcDecodeTable(dictionary);

type RenderedPage = {
  data: Uint8Array;
  width: number;
  height: number;
  /** Rendered pixels per PDF point on each axis. */
  scaleX: number;
  scaleY: number;
  pointWidth: number;
  pointHeight: number;
};

const detect = async (page: RenderedPage): Promise<TextBox[]> => {
  const size = detInputSize({ width: page.width, height: page.height });
  const resized = resizeRgbRegion({
    data: page.data,
    width: page.width,
    height: page.height,
    targetWidth: size.width,
    targetHeight: size.height,
  });
  const pixelCount = size.width * size.height;
  const input = normalizeDetInput(resized, pixelCount);
  const output = await detSession.run({
    [detSession.inputNames[0] ?? "x"]: new ort.Tensor("float32", input, [
      1,
      3,
      size.height,
      size.width,
    ]),
  });
  const prob = output[detSession.outputNames[0] ?? ""]?.data;
  if (!(prob instanceof Float32Array)) {
    return die("detection model produced no float output");
  }
  return extractTextBoxes({
    prob,
    probWidth: size.width,
    probHeight: size.height,
    sourceWidth: page.width,
    sourceHeight: page.height,
  });
};

const recognize = async (
  page: RenderedPage,
  boxes: TextBox[],
): Promise<DocumentOcrLine[]> => {
  const ratios = boxes.map((box) => (box.x1 - box.x0) / (box.y1 - box.y0));
  const order = ratios
    .map((_, index) => index)
    .toSorted((a, b) => (ratios[a] ?? 0) - (ratios[b] ?? 0));
  const lines: (DocumentOcrLine | null)[] = boxes.map(() => null);

  const itemBatches = chunkItems(order, REC_BATCH_SIZE)[Symbol.iterator]();
  const recognizeBatch = async (): Promise<void> => {
    const nextBatch = itemBatches.next();
    if (nextBatch.done) {
      return;
    }
    const batch = nextBatch.value;
    const maxRatio = maxOf(batch.map((index) => ratios[index] ?? 1));
    const batchWidth = Math.min(
      REC_MAX_INPUT_WIDTH,
      Math.max(1, Math.ceil(REC_INPUT_HEIGHT * maxRatio)),
    );
    const tensor = new Float32Array(
      batch.length * 3 * REC_INPUT_HEIGHT * batchWidth,
    );
    const packBatchCrop = async (bi: number): Promise<void> => {
      if (bi >= batch.length) {
        return;
      }
      const boxIndex = batch[bi] ?? 0;
      const box = boxes[boxIndex];
      if (!box) {
        await packBatchCrop(bi + 1);
        return;
      }
      const cropWidth = Math.min(
        batchWidth,
        Math.max(1, Math.round(REC_INPUT_HEIGHT * (ratios[boxIndex] ?? 1))),
      );
      const crop = resizeRgbRegion({
        data: page.data,
        width: page.width,
        height: page.height,
        left: box.x0,
        top: box.y0,
        regionWidth: box.x1 - box.x0,
        regionHeight: box.y1 - box.y0,
        targetWidth: cropWidth,
        targetHeight: REC_INPUT_HEIGHT,
      });
      packRecCrop({
        batchIndex: bi,
        batchWidth,
        crop,
        cropWidth,
        tensor,
      });
      await packBatchCrop(bi + 1);
    };

    await packBatchCrop(0);
    const output = await recSession.run({
      [recSession.inputNames[0] ?? "x"]: new ort.Tensor("float32", tensor, [
        batch.length,
        3,
        REC_INPUT_HEIGHT,
        batchWidth,
      ]),
    });
    const logits = output[recSession.outputNames[0] ?? ""];
    const data = logits?.data;
    if (!logits || !(data instanceof Float32Array)) {
      die("recognition model produced no float output");
    }
    const [count, steps, classes] = logits.dims;
    if (
      count === undefined ||
      steps === undefined ||
      classes === undefined ||
      count !== batch.length
    ) {
      die("recognition model produced an unexpected shape");
    }
    for (let bi = 0; bi < count; bi += 1) {
      const boxIndex = batch[bi] ?? 0;
      const box = boxes[boxIndex];
      if (!box) {
        continue;
      }
      const decoded = decodeCtc({
        classes,
        data,
        offset: bi * steps * classes,
        steps,
        table: decodeTable,
      });
      const text = decoded.text.trim();
      if (!text || decoded.confidence < MIN_LINE_CONFIDENCE) {
        continue;
      }
      const confidence = Math.min(1, Math.max(0, decoded.confidence));
      lines[boxIndex] = {
        box: [
          box.x0 / page.scaleX,
          box.y0 / page.scaleY,
          box.x1 / page.scaleX,
          box.y1 / page.scaleY,
        ],
        confidence: Number(confidence.toFixed(4)),
        text,
      };
    }
    await recognizeBatch();
  };

  await recognizeBatch();

  const orderedBoxes = boxes
    .map((box, index) => ({ box, line: lines[index] }))
    .filter(
      (entry): entry is { box: TextBox; line: DocumentOcrLine } =>
        entry.line !== null && entry.line !== undefined,
    );
  orderedBoxes.sort((a, b) => compareReadingOrder(a.box, b.box));
  return orderedBoxes.map((entry) => entry.line);
};

// ── Main ──────────────────────────────────────────────────

const pageDimension = (token: string | undefined) => {
  const parsed = parseDecimalToken(token, { sign: "unsigned" });
  return parsed.isOk() && parsed.value > 0
    ? parsed.value
    : die("invalid page dimension");
};

try {
  if (process.argv[3] === "png") {
    const pointWidth = pageDimension(process.argv[4]);
    const pointHeight = pageDimension(process.argv[5]);
    const png = new Uint8Array(await Bun.stdin.arrayBuffer());
    if (png.byteLength < 24) {
      die("invalid page dimensions");
    }
    const header = new DataView(png.buffer);
    if (
      header.getUint32(16) > OCR_RENDER_MAX_SIDE ||
      header.getUint32(20) > OCR_RENDER_MAX_SIDE
    ) {
      die("page exceeds render budget");
    }
    const { rgba, width, height } =
      readPngPixels(png) ?? die("invalid page raster");
    const rendered = {
      data: rgbaToRgb({ data: rgba, width, height }),
      width,
      height,
      pointWidth,
      pointHeight,
      scaleX: width / pointWidth,
      scaleY: height / pointHeight,
    };
    const lines = await recognize(rendered, await detect(rendered));
    await writeWorkerStdout(
      JSON.stringify(buildOcrPage({ lines, pointWidth, pointHeight })),
    );
    process.exit(0);
  }
  const pdfBytes = new Uint8Array(await Bun.stdin.arrayBuffer());
  const opened = await openDarklineDocument(pdfBytes);
  const document = opened.isErr()
    ? die(
        `darkline ${opened.error.operation} failed (code ${opened.error.code})`,
      )
    : opened.value;
  const { pageCount } = document;
  const selected = process.argv
    .slice(3)
    .map((token) => parseIntegerToken(token, { sign: "unsigned" }).unwrapOr(0));
  if (
    selected.some(
      (page, i) =>
        page < 1 ||
        page > pageCount ||
        (i > 0 && page <= (selected.at(i - 1) ?? 0)),
    )
  ) {
    die("invalid page selection");
  }
  const count = selected.length || pageCount;
  if (count < 1 || count > OCR_MAX_PAGES) {
    die(`page count ${pageCount} is outside the supported range`);
  }

  const processPage = async (index: number): Promise<DocumentOcrPage> => {
    const size = document.pageSize(index);
    if (size.isErr()) {
      return die(
        `darkline ${size.error.operation} failed (code ${size.error.code})`,
      );
    }
    const { pointHeight, pointWidth } = size.value;
    const scale = Math.min(
      RENDER_TARGET_SCALE,
      OCR_RENDER_MAX_SIDE / Math.max(pointWidth, pointHeight),
    );
    // Whole points first, as the previous renderer sized its bitmaps, so
    // the same page keeps the same bitmap under processor version 3.
    const render = document.renderPage({
      index,
      width: Math.floor(Math.floor(pointWidth) * scale),
      height: Math.floor(Math.floor(pointHeight) * scale),
    });
    if (render.isErr()) {
      return die(
        `darkline ${render.error.operation} failed (code ${render.error.code})`,
      );
    }
    const { rgba, width, height } = render.value;
    const rendered: RenderedPage = {
      data: rgbaToRgb({ data: rgba, width, height }),
      width,
      height,
      scaleX: width / pointWidth,
      scaleY: height / pointHeight,
      pointWidth,
      pointHeight,
    };
    const boxes = await detect(rendered);
    const lines = await recognize(rendered, boxes);
    return buildOcrPage({ lines, pointHeight, pointWidth });
  };

  const pages: (DocumentOcrPage & { pageNumber: number })[] = [];
  const processPages = async (index: number): Promise<void> => {
    if (index >= count) {
      return;
    }
    const pageNumber = selected.at(index) ?? index + 1;
    pages.push({ pageNumber, ...(await processPage(pageNumber - 1)) });
    await processPages(index + 1);
  };
  await processPages(0);
  document.close();

  await writeWorkerStdout(JSON.stringify({ pages }));
  process.exit(0);
} catch (error) {
  // Only the error type reaches stderr: messages could carry recognized
  // document text, which must not enter application logs.
  const type = error instanceof Error ? error.constructor.name : "UnknownError";
  die(type);
}
