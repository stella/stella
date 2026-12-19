import { ClientOperationError } from "@/lib/errors/client";

export type RasterPage = {
  pixels: ImageData;
  width: number;
  height: number;
};

const exportError = () =>
  new ClientOperationError({
    action: "anonymized-export",
    message: "The browser could not encode the masked PDF",
  });

/** Await each page before rendering the next to bound the number of live bitmaps. */
export const createRasterWriter = () => {
  const worker = new Worker(
    new URL("../../workers/raster-pdf-worker.ts", import.meta.url),
    { type: "module" },
  );
  const send = async (page: RasterPage | null) =>
    await new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener("message", receive);
        worker.removeEventListener("error", fail);
        worker.removeEventListener("messageerror", fail);
      };
      const receive = (event: MessageEvent<unknown>) => {
        cleanup();
        resolve(event.data);
      };
      const fail = () => {
        cleanup();
        reject(exportError());
      };
      worker.addEventListener("message", receive);
      worker.addEventListener("error", fail);
      worker.addEventListener("messageerror", fail);
      worker.postMessage(page, page === null ? [] : [page.pixels.data.buffer]);
    });
  return {
    append: async (page: RasterPage) => {
      if ((await send(page)) !== true) {
        throw exportError();
      }
    },
    finish: async () => {
      const output = await send(null);
      if (!(output instanceof Uint8Array) || output.byteLength === 0) {
        throw exportError();
      }
      return output;
    },
    close: () => worker.terminate(),
  };
};
