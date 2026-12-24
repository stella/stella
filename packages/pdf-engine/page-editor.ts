import { loadOnce } from "@stll/concurrency/load-once";

import { initSync, PdfSources } from "./editor/generated/editor.js";
import editorPath from "./editor/generated/editor_bg.wasm" with { type: "file" };

/** Loads the editor module. Its classes throw until this has resolved. */
export const initializePdfEditor = loadOnce(async () => {
  initSync({ module: await Bun.file(editorPath).arrayBuffer() });
});

/** Caller owns the source set and releases it after assembly. */
export const createPdfSources = async () => {
  await initializePdfEditor();
  return new PdfSources();
};
