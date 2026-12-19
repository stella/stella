import { panic } from "better-result";

import { initSync, PdfSources, properties } from "@stll/pdf-engine/editor";
import editorPath from "@stll/pdf-engine/editor.wasm" with { type: "file" };

let initialized = false;

const initialize = async () => {
  if (!initialized) {
    initSync({ module: await Bun.file(editorPath).arrayBuffer() });
    initialized = true;
  }
};

export const readDarklineProperties = async (bytes: Uint8Array) => {
  await initialize();
  return properties(bytes);
};

/** Parse once for a set of citations. Only the cited page goes to the model. */
export const openCitationPdf = async (bytes: Uint8Array) => {
  await initialize();
  const sources = new PdfSources();
  let source: number;
  try {
    source = sources.source(bytes);
  } catch (error) {
    sources.free();
    throw error;
  }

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
      try {
        output.page(
          source,
          index,
          rotation,
          new Float64Array(),
          undefined,
          new Float64Array(),
        );
      } catch (error) {
        output.free();
        throw error;
      }
      return { width, height, pdfData: output.save() };
    },
  };
};

export type CitationPdf = Awaited<ReturnType<typeof openCitationPdf>>;
