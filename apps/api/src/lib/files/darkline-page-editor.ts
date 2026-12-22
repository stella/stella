import { panic, Result } from "better-result";

import { loadOnce } from "@stll/concurrency/load-once";
import {
  DocumentEditor,
  encodedCopy,
  initSync,
  PdfSources,
  PrintInspection,
  properties,
  RasterPdf,
  SignatureField,
  TextPdf,
} from "@stll/pdf-engine/editor";
import editorPath from "@stll/pdf-engine/editor.wasm" with { type: "file" };

import { rawBytesCarrySignature } from "@/api/lib/files/pdf-signatures";

const initialize = loadOnce(async () => {
  initSync({ module: await Bun.file(editorPath).arrayBuffer() });
});

/** Caller owns the source set and releases it after assembly. */
export const createPdfSources = async () => {
  await initialize();
  return new PdfSources();
};

/** Signing and annotation callers enforce the permitted incremental changes. */
export const openSigningEditor = async (source: Uint8Array) => {
  await initialize();
  return new DocumentEditor(source);
};

export type SigningEditor = InstanceType<typeof DocumentEditor>;
export type SigningField = InstanceType<typeof SignatureField>;

export const createSignatureField = async () => {
  await initialize();
  return new SignatureField();
};

/** Check both prior revisions and the active form before allowing any edit. */
export const openPdfEditor = async (source: Uint8Array, pages?: number) => {
  await initialize();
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
  await initialize();
  return new TextPdf();
};

/** An opaque white page, sized in PDF points. */
export const blankPagePdf = async (width: number, height: number) => {
  await initialize();
  using output = new RasterPdf();
  output.append(1, 1, width, height, new Uint8Array([255, 255, 255, 255]));
  return output.finish();
};

export const readDarklineProperties = async (bytes: Uint8Array) => {
  await initialize();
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

/** For the isolated reader only. Never persist or deliver the inspection copy. */
export const inspectPrintedPdf = async (bytes: Uint8Array) => {
  await initialize();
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
  await initialize();
  return encodedCopy(
    bytes,
    Uint32Array.from(pages, (n) => n - 1),
  );
};
