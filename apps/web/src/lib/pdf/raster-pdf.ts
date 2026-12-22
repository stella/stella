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
  const send = async <T>(
    page: RasterPage | null,
    valid: (data: unknown) => data is T,
  ) =>
    await new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener("message", receive);
        worker.removeEventListener("error", fail);
        worker.removeEventListener("messageerror", fail);
      };
      const receive = (event: MessageEvent<unknown>) => {
        cleanup();
        if (valid(event.data)) {
          resolve(event.data);
        } else {
          reject(exportError());
        }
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
      await send(page, (data): data is true => data === true);
    },
    finish: async () =>
      await send(
        null,
        (data): data is Uint8Array =>
          data instanceof Uint8Array && data.byteLength > 0,
      ),
    close: () => worker.terminate(),
  };
};
