import { panic, Result } from "better-result";

import {
  DocumentEditor,
  encodedCopy,
  PdfSources,
  PrintInspection,
  properties,
  RasterPdf,
  SignatureField,
  TextPdf,
} from "@stll/pdf-engine/editor";
import {
  createPdfSources,
  initializePdfEditor,
} from "@stll/pdf-engine/page-editor";

import { pdfEngineFailure } from "@/api/lib/files/darkline-document";
import { rawBytesCarrySignature } from "@/api/lib/files/pdf-signatures";

/** Signing and annotation callers enforce the permitted incremental changes. */
export const openSigningEditor = async (source: Uint8Array) => {
  await initializePdfEditor();
  return new DocumentEditor(source);
};

export type SigningEditor = InstanceType<typeof DocumentEditor>;
export type SigningField = InstanceType<typeof SignatureField>;

export const createSignatureField = async () => {
  await initializePdfEditor();
  return new SignatureField();
};

/** Check both prior revisions and the active form before allowing any edit. */
export const openPdfEditor = async (source: Uint8Array, pages?: number) => {
  await initializePdfEditor();
  const opened = Result.try({
    try: () => new DocumentEditor(source, pages),
    catch: (cause) => cause,
  });
  if (opened.isErr()) {
    return opened;
  }
  const editor = opened.value;
  if (rawBytesCarrySignature(source) || editor.protected) {
    editor.free();
    return Result.err("signed");
  }
  return opened;
};

export const createTextPdf = async () => {
  await initializePdfEditor();
  return new TextPdf();
};

/** An opaque white page, sized in PDF points. */
export const blankPagePdf = async (width: number, height: number) => {
  await initializePdfEditor();
  using output = new RasterPdf();
  output.append(1, 1, width, height, new Uint8Array([255, 255, 255, 255]));
  return output.finish();
};

export const readDarklineProperties = async (bytes: Uint8Array) => {
  await initializePdfEditor();
  return properties(bytes);
};

/** Parse once for a set of citations. Only the cited page goes to the model. */
export const openCitationPdf = async (bytes: Uint8Array) => {
  const sources = await createPdfSources();
  let loaded: number | undefined;
  try {
    loaded = sources.source(bytes);
  } finally {
    if (loaded === undefined) {
      sources.free();
    }
  }

  const source = loaded;
  return {
    [Symbol.dispose]: () => sources.free(),
    extractPage: (pageNumber: number) => {
      if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) {
        panic("Invalid PDF citation page");
      }
      const index = pageNumber - 1;
      const [width, height, rotation] = sources.geometry(source, index);
      if (
        width === undefined ||
        height === undefined ||
        rotation === undefined
      ) {
        return panic("Missing PDF page geometry");
      }
      const output = sources.output();
      let saving = false;
      try {
        output.page(
          source,
          index,
          rotation,
          new Float64Array(),
          undefined,
          new Float64Array(),
        );
        saving = true;
        return { width, height, pdfData: output.save() };
      } finally {
        if (!saving) {
          output.free();
        }
      }
    },
  };
};

export type CitationPdf = Awaited<ReturnType<typeof openCitationPdf>>;
/** A transient model input. Never persist it in place of the source file. */
export const labelPdfForModel = async (
  bytes: Uint8Array,
  label: (pageIndex: number) => string,
) => {
  using inputs = await createPdfSources();
  const source = inputs.source(bytes);
  const pageCount = inputs.pageCount(source);
  const labels = Array.from({ length: pageCount }, (_, index) => label(index));
  return { content: inputs.labelPages(source, labels), pageCount };
};

const copyPages = (
  sources: PdfSources,
  pages: Iterable<{ source: number; page: number }>,
): Uint8Array => {
  const output = sources.output();
  let saving = false;
  try {
    for (const { source, page } of pages) {
      output.page(
        source,
        page,
        sources.geometry(source, page)[2] ?? panic("Missing PDF page rotation"),
        new Float64Array(),
        undefined,
        new Float64Array(),
      );
    }
    saving = true;
    return output.save();
  } finally {
    if (!saving) {
      output.free();
    }
  }
};

type RenderedPage = {
  index: number;
  raster: { width: number; height: number; rgba: Uint8Array };
  pointWidth: number;
  pointHeight: number;
  lines: string[];
  /** One box per line, as fractions of the page from its top left. */
  boxes: Float64Array;
};

/**
 * Swaps pages of a PDF for their own rendering with a text layer. The result
 * is a transient model input: it drops signatures and form logic, so never
 * persist or deliver it in place of the source file.
 */
export const openRenderedPages = async () => {
  await initializePdfEditor();
  const rasters = new RasterPdf();
  const pages: Pick<RenderedPage, "index" | "lines" | "boxes">[] = [];
  return {
    [Symbol.dispose]: () => rasters.free(),
    /** Keeps the compressed page, not the pixels. */
    add: ({
      index,
      raster,
      pointWidth,
      pointHeight,
      lines,
      boxes,
    }: RenderedPage) => {
      rasters.append(
        raster.width,
        raster.height,
        pointWidth,
        pointHeight,
        raster.rgba,
      );
      pages.push({ index, lines, boxes });
    },
    replaceIn: (bytes: Uint8Array) =>
      Result.try({
        try: (): Uint8Array => {
          using sources = new PdfSources();
          const original = sources.source(bytes);
          const rendered = sources.source(rasters.finish());
          const replaced = new Map(
            pages.map(({ index }, page) => [index, page]),
          );
          const pageCount = sources.pageCount(original);
          const assembled = copyPages(
            sources,
            Array.from({ length: pageCount }, (_, index) => {
              const page = replaced.get(index);
              return page === undefined
                ? { source: original, page: index }
                : { source: rendered, page };
            }),
          );
          using editor = new DocumentEditor(assembled, pageCount);
          for (const { index, lines, boxes } of pages) {
            if (lines.length > 0) {
              editor.layer(index, lines, boxes);
            }
          }
          return editor.save();
        },
        catch: pdfEngineFailure("replace pages"),
      }),
  };
};

/** For the isolated reader only. Never persist or deliver the inspection copy. */
export const inspectPrintedPdf = async (bytes: Uint8Array) => {
  await initializePdfEditor();
  const inspection = new PrintInspection(bytes);
  try {
    const pages = Array.from({ length: inspection.pageCount }, (_, index) => {
      using page = inspection.page(index);
      return {
        values: page.values,
        boxes: page.boxes,
        incomplete: page.incomplete,
      };
    });
    const flattened = inspection.flattened();
    return {
      pages: pages.map((page, index) => ({
        ...page,
        imagePixels: inspection.imagePixels(index),
      })),
      bytes: flattened ?? bytes,
    };
  } finally {
    inspection.free();
  }
};

export const readFontEncodingCopy = async (
  bytes: Uint8Array,
  pages: number[],
) => {
  await initializePdfEditor();
  return encodedCopy(
    bytes,
    Uint32Array.from(pages, (n) => n - 1),
  );
};
