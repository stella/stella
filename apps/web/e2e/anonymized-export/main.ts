import { maxOf, minOf, pushEach } from "@stll/collections";
import { createDetached } from "@stll/errors";
import init, { PdfDocument } from "@stll/pdf-engine";
import engineUrl from "@stll/pdf-engine/darkline.wasm?url";
import initEditor, { properties } from "@stll/pdf-engine/editor";
import editorUrl from "@stll/pdf-engine/editor.wasm?url";
import { PdfFixture, pdfStream } from "@stll/pdf-engine/test-fixture";

import { extractPdfAnonymizationText } from "../../src/lib/anonymize/pdf-anonymization-geometry";
import { rasterizeAnonymizedPdf } from "../../src/lib/pdf/anonymized-export";
import {
  AnonymizedExportPagesChangedError,
  UnsupportedAnonymizedExportError,
} from "../../src/lib/pdf/anonymized-export-errors";
import { buildAnonymizedExportMasks } from "../../src/lib/pdf/anonymized-export.logic";
import {
  manualRedactionFromDrag,
  pdfDocumentKey,
} from "../../src/lib/pdf/manual-redaction.logic";
import type {
  ManualRedactionArea,
  ManualRedactionExport,
} from "../../src/lib/pdf/manual-redaction.logic";
import { pageGeometry } from "../../src/lib/pdf/page-geometry.fixture";
import { extractPDFPageSearchTextsInWorker } from "../../src/lib/pdf/pdf-page-text-worker-client";
import type { PDFSearchBox } from "../../src/lib/pdf/pdf-search";
import { toPDFSearchViewportBox } from "../../src/lib/pdf/pdf-search";
import type { RasterPage } from "../../src/lib/pdf/raster-pdf";
import { loadViewer } from "../../src/lib/pdf/viewer-loader";
import type { PDFDocumentProxy } from "../../src/lib/pdf/viewer-loader";
import type { ViewerMessage } from "../../src/lib/pdf/viewer-protocol";
import { mountText } from "../../src/lib/pdf/viewer-text";

const PAGE_WIDTH = 400;
const PAGE_HEIGHT = 160;
const RENDER_SCALE = 2;
const MASK_PADDING_PT = 1;
const PRIVATE_AUTHOR = "Privileged author";
const PRIVATE_TITLE = "Privileged matter title";
const PRIVATE_ATTACHMENT = "Privileged attachment contents";
const PRIVATE_TERMS = ["Secret Person", "secret@example.test"] as const;
// No detection finds this; only the area drawn over it can hide it.
const UNDETECTED_SECRET = "Undetected 4711";
const READER_SCALE = 1.5;

// The harness runs in a browser with every API Darkline needs.
const requireViewer = async () => {
  const loaded = await loadViewer();
  if (loaded.isErr()) {
    throw new TypeError(loaded.error.message);
  }
  return loaded.value;
};

type PagePixelResult = {
  blackMaskPixelRatio: number;
  height: number;
  visualMeanAbsoluteError: number;
  width: number;
};

const inspectPdf = async (bytes: Uint8Array) => {
  await Promise.all([
    init({ module_or_path: engineUrl }),
    initEditor({ module_or_path: editorUrl }),
  ]);
  using pdf = new PdfDocument(bytes);
  const pages = Array.from({ length: pdf.pageCount }, (_, index) => index);
  using info = properties(bytes);
  const { author, title, creator, producer, subject, keywords } = info;
  return {
    hasAttachments: pdf.hasEmbeddedFiles,
    metadata: { author, title, creator, producer, subject, keywords },
    pageCount: pdf.pageCount,
    pageRotations: pages.map((index) => pageGeometry(pdf, index).rotation),
    text: pages
      .map((index) => pdf.text(index))
      .join("\n")
      .trim(),
  };
};

type AnonymizedExportCheck = {
  output: Awaited<ReturnType<typeof inspectPdf>>;
  pixels: PagePixelResult[];
  source: Awaited<ReturnType<typeof inspectPdf>>;
};

type ScreenRect = { left: number; top: number; right: number; bottom: number };

type ManualRedactionExportCheck = {
  areaCount: number;
  outputText: string;
  sourceText: string;
  /** Per page: black share of the secret's pixels before and after export. */
  secretBlackRatio: { source: number; output: number }[];
  /** Per drawn area: black share of its pixels in the exported page. */
  areaBlackRatio: number[];
  otherDocumentError: string | null;
  otherPageSizeError: string | null;
};

declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- global Window augmentation requires interface declaration merging
  interface Window {
    readRepeatedMark: () => Promise<number>;
    openPortfolio: () => Promise<string[]>;
    showViewerText: (rotation: 0 | 90 | 180 | 270) => Promise<ScreenRect>;
    runAnonymizedExportCheck: () => Promise<AnonymizedExportCheck>;
    runUnsupportedExportCheck: () => Promise<readonly number[]>;
    runBlackoutCheck: typeof checkBlackout;
    runExportLimitCheck: (options: {
      pageCount: number;
      pageSize: number;
    }) => Promise<string | null>;
    showManualRedactionPages: () => Promise<ScreenRect[]>;
    runManualRedactionExportCheck: () => Promise<ManualRedactionExportCheck>;
  }
}

const paddedBox = ({ x, y, width, height }: PDFSearchBox): PDFSearchBox => ({
  x: x - MASK_PADDING_PT,
  y: y - MASK_PADDING_PT,
  width: width + MASK_PADDING_PT * 2,
  height: height + MASK_PADDING_PT * 2,
});

const renderPage = async (
  pdfDocument: PDFDocumentProxy,
  pageNumber: number,
) => {
  const page = await pdfDocument.getPage(pageNumber);
  const viewport = page.getViewport({ scale: RENDER_SCALE });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext("2d");
  if (!context) {
    throw new TypeError("Expected a 2D canvas context");
  }
  await page.render({ canvas, viewport }).promise;
  return { canvas, context, page, viewport };
};

const readPixel = (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
): [number, number, number, number] => {
  const pixel = context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
  return [pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0, pixel[3] ?? 0];
};

window.runAnonymizedExportCheck = async () => {
  const source = new PdfFixture();
  source.addAttachment(
    "privileged.txt",
    new TextEncoder().encode(PRIVATE_ATTACHMENT),
  );
  for (const rotation of [0, 90] as const) {
    const page = source.addPage({ width: PAGE_WIDTH, height: PAGE_HEIGHT });
    page.setRotation(rotation);
    page.drawText("Public clause: Secret Person, retained wording.", {
      x: 20,
      y: 100,
      size: 14,
    });
    page.drawText("Contact: secret@example.test", { x: 20, y: 60, size: 14 });
    page.operators("0.1 0.75 0.2 rg");
    page.drawText("PUBLIC", {
      x: 330,
      y: 20,
      size: 8,
    });
  }

  const input = source.bytes(
    `<< /Author (${PRIVATE_AUTHOR}) /Title (${PRIVATE_TITLE}) >>`,
  );
  const parsedSource = await inspectPdf(input);
  const extraction = await extractPdfAnonymizationText(input);
  const masks = buildAnonymizedExportMasks({
    extraction,
    terms: PRIVATE_TERMS,
  }).unwrap();
  const outputBytes = (
    await rasterizeAnonymizedPdf({
      buffer: Uint8Array.from(input).buffer,
      masks,
      manualRedaction: null,
    })
  ).unwrap();
  const output = await inspectPdf(outputBytes);

  const viewer = await requireViewer();
  const sourceLoadingTask = viewer.createReader()({ data: input.slice() });
  const outputLoadingTask = viewer.createReader()({
    data: outputBytes.slice(),
  });
  const [sourceDocument, outputDocument] = await Promise.all([
    sourceLoadingTask.promise,
    outputLoadingTask.promise,
  ]);
  const pixels: PagePixelResult[] = [];
  try {
    for (
      let pageNumber = 1;
      pageNumber <= outputDocument.numPages;
      pageNumber += 1
    ) {
      const [sourceRender, outputRender] = await Promise.all([
        renderPage(sourceDocument, pageNumber),
        renderPage(outputDocument, pageNumber),
      ]);
      const maskRects = (masks.get(pageNumber - 1) ?? []).map((box) => {
        const rect = toPDFSearchViewportBox(
          paddedBox(box),
          sourceRender.viewport,
        );
        if (!rect) {
          throw new TypeError("Expected a redaction mask viewport rectangle");
        }
        return rect;
      });

      for (const rect of maskRects) {
        sourceRender.context.fillStyle = "#000000";
        sourceRender.context.fillRect(
          rect.left,
          rect.top,
          rect.width,
          rect.height,
        );
      }

      const expected = sourceRender.context.getImageData(
        0,
        0,
        sourceRender.canvas.width,
        sourceRender.canvas.height,
      ).data;
      const actual = outputRender.context.getImageData(
        0,
        0,
        outputRender.canvas.width,
        outputRender.canvas.height,
      ).data;
      let totalDifference = 0;
      for (let index = 0; index < actual.length; index += 1) {
        totalDifference += Math.abs(
          (actual[index] ?? 0) - (expected[index] ?? 0),
        );
      }

      let blackPixels = 0;
      let maskPixels = 0;
      for (const rect of maskRects) {
        const left = Math.ceil(rect.left + 1);
        const top = Math.ceil(rect.top + 1);
        const right = Math.floor(rect.left + rect.width - 1);
        const bottom = Math.floor(rect.top + rect.height - 1);
        for (let y = top; y < bottom; y += 1) {
          for (let x = left; x < right; x += 1) {
            const [red, green, blue, alpha] = readPixel(
              outputRender.context,
              x,
              y,
            );
            maskPixels += 1;
            if (red < 8 && green < 8 && blue < 8 && alpha === 255) {
              blackPixels += 1;
            }
          }
        }
      }

      pixels.push({
        blackMaskPixelRatio: blackPixels / maskPixels,
        height: outputRender.canvas.height,
        visualMeanAbsoluteError: totalDifference / actual.length,
        width: outputRender.canvas.width,
      });
    }
  } finally {
    await Promise.all([
      sourceLoadingTask.destroy(),
      outputLoadingTask.destroy(),
    ]);
  }

  return { output, pixels, source: parsedSource };
};

const mixedFile = () => {
  const pdf = new PdfFixture();
  for (const content of ["text", "image", "path", "text", "path"] as const) {
    const page = pdf.addPage({ width: PAGE_WIDTH, height: PAGE_HEIGHT });
    page.drawText("Extractable public text", { x: 20, y: 100, size: 14 });
    page.drawText("Secret Person", { x: 20, y: 55, size: 14 });
    if (content === "text") {
      continue;
    }
    if (content === "path") {
      page.setRotation(90);
      page.drawRectangle({
        x: 20,
        y: 20,
        width: 80,
        height: 20,
      });
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 40;
      const context = canvas.getContext("2d");
      if (!context) {
        throw new TypeError("Expected canvas context");
      }
      context.fillText("Sensitive raster text", 5, 20);
      const pixels = context.getImageData(0, 0, 160, 40).data;
      let grayscale = "";
      for (let offset = 3; offset < pixels.length; offset += 4) {
        grayscale += String.fromCodePoint(255 - (pixels[offset] ?? 0));
      }
      const image = pdfStream(
        grayscale,
        "/Type /XObject /Subtype /Image /Width 160 /Height 40 /ColorSpace /DeviceGray /BitsPerComponent 8",
      );
      page.drawImage(image, { x: 20, y: 20, width: 160, height: 40 });
    }
  }
  return Uint8Array.from(pdf.bytes()).buffer;
};

const refusedPages = async (buffer: ArrayBuffer) => {
  const result = await rasterizeAnonymizedPdf({
    buffer,
    masks: new Map(),
    manualRedaction: null,
  });
  if (result.isOk() || !UnsupportedAnonymizedExportError.is(result.error)) {
    throw new TypeError("Expected the export to refuse unsupported pages");
  }
  const { pageCount, pageNumbers } = result.error;
  return { pageCount, pageNumbers };
};

window.runUnsupportedExportCheck = async () =>
  (await refusedPages(mixedFile())).pageNumbers;

const checkBlackout = async () => {
  const buffer = mixedFile();
  const confirmedBlackout = await refusedPages(buffer);
  const extraction = await extractPdfAnonymizationText(buffer);
  const masks = buildAnonymizedExportMasks({
    extraction,
    terms: ["Secret Person"],
  }).unwrap();
  const viewer = await requireViewer();
  const source = viewer.createReader()({ data: buffer.slice(0) });
  const documentKey = pdfDocumentKey((await source.promise).fingerprints);
  await source.destroy();
  const area = {
    id: "manual",
    pageIndex: 3,
    left: 0.65,
    top: 0.4,
    right: 0.9,
    bottom: 0.6,
    pageWidth: PAGE_WIDTH,
    pageHeight: PAGE_HEIGHT,
  };
  const options = {
    buffer,
    masks,
    manualRedaction: { documentKey, areas: [area] },
    confirmedBlackout,
  };
  const changed = await rasterizeAnonymizedPdf({
    ...options,
    confirmedBlackout: { ...confirmedBlackout, pageNumbers: [1, 3, 5] },
  });
  const allBlocked = new PdfFixture();
  allBlocked
    .addPage({ width: PAGE_WIDTH, height: PAGE_HEIGHT })
    .drawRectangle({ x: 1, y: 1, width: 80, height: 20 });
  const blockedBuffer = Uint8Array.from(allBlocked.bytes()).buffer;
  const noPages = await rasterizeAnonymizedPdf({
    buffer: blockedBuffer,
    masks: new Map(),
    manualRedaction: null,
    confirmedBlackout: await refusedPages(blockedBuffer),
  });

  // Observe real paints, including paint-then-cover regressions invisible in the bytes.
  const paints: number[] = [];
  const WorkerClass = window.Worker;
  window.Worker = new Proxy(WorkerClass, {
    construct(target, args: ConstructorParameters<typeof Worker>) {
      const worker = Reflect.construct(target, args);
      worker.postMessage = new Proxy(worker.postMessage.bind(worker), {
        apply(
          post,
          receiver,
          params: [ViewerMessage | RasterPage | null, Transferable[]],
        ) {
          const [message] = params;
          if (
            message &&
            "request" in message &&
            message.request.op === "paint"
          ) {
            paints.push(message.request.page + 1);
          }
          Reflect.apply(post, receiver, params);
        },
      });
      return worker;
    },
  });
  const exported = await rasterizeAnonymizedPdf(options).finally(() => {
    window.Worker = WorkerClass;
  });
  const bytes = exported.unwrap();
  const pdf = await inspectPdf(bytes);
  const output = viewer.createReader()({ data: bytes.slice() });
  const pages = [];
  try {
    const doc = await output.promise;
    for (let number = 1; number <= doc.numPages; number += 1) {
      const { canvas, context, viewport } = await renderPage(doc, number);
      const { width, height } = canvas;
      const pixels = context.getImageData(0, 0, width, height).data;
      const allBlack = pixels.every((v, index) =>
        index % 4 === 3 ? v === 255 : v < 8,
      );
      const boxes = masks.get(number - 1) ?? [];
      pages.push({
        width,
        height,
        allBlack,
        mask: boxes.length
          ? blackRatio(context, unionViewportRect(boxes, viewport))
          : 0,
        manual: blackRatio(context, {
          left: 0.65 * width,
          top: 0.4 * height,
          width: 0.25 * width,
          height: 0.2 * height,
        }),
        publicInk: blackRatio(context, {
          left: 35,
          top: 80,
          width: 310,
          height: 65,
        }),
      });
    }
  } finally {
    await output.destroy();
  }
  return {
    pages,
    paints,
    text: pdf.text,
    changed:
      changed.isErr() && AnonymizedExportPagesChangedError.is(changed.error),
    allRefused:
      noPages.isErr() && UnsupportedAnonymizedExportError.is(noPages.error),
  };
};

window.runBlackoutCheck = checkBlackout;

window.runExportLimitCheck = async ({ pageCount, pageSize }) => {
  const pdf = new PdfFixture();
  for (let index = 0; index < pageCount; index += 1) {
    pdf.addPage({ width: pageSize, height: pageSize });
  }
  const bytes = pdf.bytes();
  const result = await rasterizeAnonymizedPdf({
    buffer: Uint8Array.from(bytes).buffer,
    masks: new Map(),
    manualRedaction: null,
  });
  return result.isErr() ? result.error.message : null;
};

const blackRatio = (
  context: CanvasRenderingContext2D,
  rect: { left: number; top: number; width: number; height: number },
) => {
  // One pixel in from each edge: antialiasing blends the boundary.
  const left = Math.ceil(rect.left + 1);
  const top = Math.ceil(rect.top + 1);
  const right = Math.floor(rect.left + rect.width - 1);
  const bottom = Math.floor(rect.top + rect.height - 1);
  let black = 0;
  let total = 0;
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const [red, green, blue, alpha] = readPixel(context, x, y);
      total += 1;
      if (red < 8 && green < 8 && blue < 8 && alpha === 255) {
        black += 1;
      }
    }
  }
  return black / total;
};

/** The viewport rectangle spanning every glyph box. */
const unionViewportRect = (
  boxes: readonly PDFSearchBox[],
  viewport: Parameters<typeof toPDFSearchViewportBox>[1],
) => {
  const rects = boxes.map((box) => {
    const rect = toPDFSearchViewportBox(box, viewport);
    if (!rect) {
      throw new TypeError("Expected a viewport rectangle");
    }
    return rect;
  });
  const left = minOf(rects.map((rect) => rect.left));
  const top = minOf(rects.map((rect) => rect.top));
  return {
    left,
    top,
    width: maxOf(rects.map((rect) => rect.left + rect.width)) - left,
    height: maxOf(rects.map((rect) => rect.top + rect.height)) - top,
  };
};

const buildManualRedactionSource = () => {
  const source = new PdfFixture();
  for (const rotation of [0, 90] as const) {
    const page = source.addPage({ width: PAGE_WIDTH, height: PAGE_HEIGHT });
    page.setRotation(rotation);
    page.drawText("Public clause, retained wording.", {
      x: 20,
      y: 100,
      size: 14,
    });
    page.drawText(UNDETECTED_SECRET, { x: 20, y: 60, size: 14 });
  }
  return source.bytes();
};

let manualRedactionSource: Uint8Array | null = null;
const drawnAreas: ManualRedactionArea[] = [];

/**
 * Shows the pages as the reader does and takes drags the way its marking
 * surface does, so the test can draw areas with the mouse. Returns where the
 * undetected secret sits on screen, per page.
 */
window.showManualRedactionPages = async () => {
  const input = buildManualRedactionSource();
  manualRedactionSource = input;
  drawnAreas.length = 0;
  const secretBoxes = buildAnonymizedExportMasks({
    extraction: await extractPdfAnonymizationText(input),
    terms: [UNDETECTED_SECRET],
  }).unwrap();
  const viewer = await requireViewer();
  const loadingTask = viewer.createReader()({ data: input.slice() });
  const pdfDocument = await loadingTask.promise;
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:16px;align-items:flex-start;";
  document.body.append(row);
  const rects: ScreenRect[] = [];
  try {
    for (
      let pageNumber = 1;
      pageNumber <= pdfDocument.numPages;
      pageNumber += 1
    ) {
      const page = await pdfDocument.getPage(pageNumber);
      const pageSize = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: READER_SCALE });
      const container = document.createElement("div");
      container.style.cssText = `position:relative;width:${viewport.width}px;height:${viewport.height}px;`;
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;";
      const context = canvas.getContext("2d");
      if (!context) {
        throw new TypeError("Expected a 2D canvas context");
      }
      await page.render({ canvas, viewport }).promise;
      const surface = document.createElement("div");
      surface.style.cssText = "position:absolute;inset:0;touch-action:none;";
      let start: { x: number; y: number } | null = null;
      surface.addEventListener("pointerdown", (event) => {
        surface.setPointerCapture(event.pointerId);
        start = { x: event.clientX, y: event.clientY };
      });
      surface.addEventListener("pointerup", (event) => {
        if (start === null) {
          return;
        }
        const bounds = surface.getBoundingClientRect();
        const region = manualRedactionFromDrag({
          pageIndex: pageNumber - 1,
          start,
          end: { x: event.clientX, y: event.clientY },
          pageRect: {
            left: bounds.left,
            top: bounds.top,
            width: bounds.width,
            height: bounds.height,
          },
        });
        start = null;
        if (region !== null) {
          drawnAreas.push({
            ...region,
            id: `area-${drawnAreas.length}`,
            pageWidth: pageSize.width,
            pageHeight: pageSize.height,
          });
        }
      });
      container.append(canvas, surface);
      row.append(container);

      const bounds = container.getBoundingClientRect();
      const secret = unionViewportRect(
        secretBoxes.get(pageNumber - 1) ?? [],
        viewport,
      );
      rects.push({
        left: bounds.left + secret.left,
        top: bounds.top + secret.top,
        right: bounds.left + secret.left + secret.width,
        bottom: bounds.top + secret.top + secret.height,
      });
    }
  } finally {
    await loadingTask.destroy();
  }
  return rects;
};

window.runManualRedactionExportCheck = async () => {
  const input = manualRedactionSource;
  if (input === null) {
    throw new TypeError("Show the pages before exporting");
  }
  const viewer = await requireViewer();
  const sourceLoadingTask = viewer.createReader()({ data: input.slice() });
  const sourceDocument = await sourceLoadingTask.promise;
  const documentKey = pdfDocumentKey(sourceDocument.fingerprints);
  const areas = [...drawnAreas];
  const exportWith = async (manualRedaction: ManualRedactionExport) =>
    await rasterizeAnonymizedPdf({
      buffer: Uint8Array.from(input).buffer,
      // Detection finds nothing: every black pixel comes from a drawn area.
      masks: new Map(),
      manualRedaction,
    });
  const outputBytes = (await exportWith({ documentKey, areas })).unwrap();
  const otherDocument = await exportWith({ documentKey: "other", areas });
  const otherPageSize = await exportWith({
    documentKey,
    areas: areas.map((area) => ({ ...area, pageWidth: area.pageWidth + 1 })),
  });
  const output = await inspectPdf(outputBytes);
  const source = await inspectPdf(input);
  const secretBoxes = buildAnonymizedExportMasks({
    extraction: await extractPdfAnonymizationText(input),
    terms: [UNDETECTED_SECRET],
  }).unwrap();

  const outputLoadingTask = viewer.createReader()({
    data: outputBytes.slice(),
  });
  const outputDocument = await outputLoadingTask.promise;
  const secretBlackRatio: ManualRedactionExportCheck["secretBlackRatio"] = [];
  const areaBlackRatio: number[] = [];
  try {
    for (
      let pageNumber = 1;
      pageNumber <= outputDocument.numPages;
      pageNumber += 1
    ) {
      const [sourceRender, outputRender] = await Promise.all([
        renderPage(sourceDocument, pageNumber),
        renderPage(outputDocument, pageNumber),
      ]);
      // The output page is the source page as displayed, so the source
      // viewport places the secret on the output canvas too.
      const secret = unionViewportRect(
        secretBoxes.get(pageNumber - 1) ?? [],
        sourceRender.viewport,
      );
      secretBlackRatio.push({
        source: blackRatio(sourceRender.context, secret),
        output: blackRatio(outputRender.context, secret),
      });
      for (const area of areas) {
        if (area.pageIndex !== pageNumber - 1) {
          continue;
        }
        const { width, height } = outputRender.canvas;
        areaBlackRatio.push(
          blackRatio(outputRender.context, {
            left: area.left * width,
            top: area.top * height,
            width: (area.right - area.left) * width,
            height: (area.bottom - area.top) * height,
          }),
        );
      }
    }
  } finally {
    await Promise.all([
      sourceLoadingTask.destroy(),
      outputLoadingTask.destroy(),
    ]);
  }

  return {
    areaCount: areas.length,
    outputText: output.text,
    sourceText: source.text,
    secretBlackRatio,
    areaBlackRatio,
    otherDocumentError: otherDocument.isErr()
      ? otherDocument.error.message
      : null,
    otherPageSizeError: otherPageSize.isErr()
      ? otherPageSize.error.message
      : null,
  };
};

window.showViewerText = async (rotation) => {
  const source = new PdfFixture();
  const page = source.addPage({ width: 400, height: 160 });
  page.setRotation(rotation);
  page.drawText("Delivery", { x: 45, y: 90, size: 24 });
  const viewer = await requireViewer();
  const task = viewer.createReader()({ data: source.bytes() });
  const doc = await task.promise;
  const proxy = await doc.getPage(1);
  const viewport = proxy.getViewport({ scale: 1.5 });
  const layer = document.createElement("div");
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  Object.assign(layer.style, {
    position: "absolute",
    left: "0",
    top: "0",
    width: `${viewport.width}px`,
    height: `${viewport.height}px`,
  });
  document.body.style.margin = "0";
  document.body.replaceChildren(canvas, layer);
  await proxy.render({ canvas, viewport }).promise;
  mountText({
    layer,
    lines: await proxy.lines(),
    page: proxy,
    viewport,
    detached: createDetached((error) => {
      throw error;
    }),
  });
  const span = layer.querySelector("span");
  if (!span) {
    throw new TypeError("Missing selectable text");
  }
  const { left, top, right, bottom } = span.getBoundingClientRect();
  return { left, top, right, bottom };
};

window.openPortfolio = async () => {
  const parent = new PdfFixture();
  parent.addPage();
  const child = new PdfFixture();
  child.addPage().drawText("Inside portfolio", { x: 25, y: 120, size: 12 });
  parent.addAttachment("child.PDF", child.bytes());
  parent.addAttachment("notes.txt", new TextEncoder().encode("notes"));
  const viewer = await requireViewer();
  const open = viewer.createReader();
  const task = open({ data: parent.bytes() });
  try {
    const files = await (await task.promise).getAttachments();
    const results: string[] = [];
    for (const { filename, content } of files) {
      const doc = await open({ data: content }).promise;
      const lines = await (await doc.getPage(1)).lines();
      pushEach(results, [filename, ...lines.map((line) => line.text)]);
    }
    return results;
  } finally {
    await task.destroy();
  }
};

window.readRepeatedMark = async () => {
  const source = new PdfFixture();
  const page = source.addPage({ width: 400, height: 260 });
  page.drawText("Delivery", { x: 45, y: 180, size: 14 });
  page.drawText("Delivery", { x: 115, y: 90, size: 14 });
  const bytes = source.bytes();
  const [text] = await extractPDFPageSearchTextsInWorker({
    bytes: Uint8Array.from(bytes).buffer,
    pageNumbers: [1],
    signal: new AbortController().signal,
  });
  const offset = text?.text.lastIndexOf("Delivery") ?? -1;
  return Math.round(text?.boxesByOffset[offset]?.x ?? -1);
};
