/// <reference lib="webworker" />

import { loadOnce } from "@stll/concurrency/load-once";
import init, { RasterPdf } from "@stll/pdf-engine/editor";
import editorUrl from "@stll/pdf-engine/editor.wasm?url";

import type { RasterPage } from "@/lib/pdf/raster-pdf";

// Dedicated to one export. The caller terminates this worker on every exit.
const getOutput = loadOnce(async () => {
  await init({ module_or_path: editorUrl });
  return new RasterPdf();
});
const write = async (page: RasterPage | null) => {
  const output = await getOutput();
  if (page === null) {
    const bytes = output.finish();
    output.free();
    globalThis.postMessage(bytes, [bytes.buffer]);
    return;
  }
  const { pixels, width, height } = page;
  output.append(
    pixels.width,
    pixels.height,
    width,
    height,
    new Uint8Array(
      pixels.data.buffer,
      pixels.data.byteOffset,
      pixels.data.byteLength,
    ),
  );
  globalThis.postMessage(true, []);
};

globalThis.addEventListener(
  "message",
  (event: MessageEvent<RasterPage | null>) => {
    write(event.data).catch((error: unknown) => {
      globalThis.reportError(error);
      globalThis.postMessage(false, []);
    });
  },
);
