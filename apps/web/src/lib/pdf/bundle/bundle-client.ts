import { Result } from "better-result";

import {
  bundleRequestError,
  type PdfBundleReply,
  type PdfBundleRequest,
  validBundleReply,
  validBundleRequest,
} from "./bundle-protocol";

const EXPORT_TIMEOUT_MS = 120_000;

/** Each export owns its worker, including its Wasm heap and cancellation. */
export async function generatePdfBundle(
  request: PdfBundleRequest,
  signal?: AbortSignal,
): Promise<PdfBundleReply> {
  if (signal?.aborted) {
    return { status: "failed", code: "cancelled" };
  }
  if (!validBundleRequest(request)) {
    return { status: "failed", code: "invalid" };
  }
  const code = bundleRequestError(request);
  if (code) {
    return { status: "failed", code };
  }
  return await new Promise((resolve) => {
    let worker: Worker | undefined;
    const finish = (result: PdfBundleReply) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      worker?.terminate();
      resolve(result);
    };
    const cancel = () => finish({ status: "failed", code: "cancelled" });
    const timer = setTimeout(
      () => finish({ status: "failed", code: "timeout" }),
      EXPORT_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", cancel, { once: true });
    const started = Result.try(() => {
      worker = new Worker(
        new URL("../../../workers/pdf-bundle-worker.ts", import.meta.url),
        { type: "module" },
      );
      worker.addEventListener("message", ({ data }: MessageEvent<unknown>) =>
        finish(
          validBundleReply(data) ? data : { status: "failed", code: "failed" },
        ),
      );
      const fail = () => finish({ status: "failed", code: "failed" });
      worker.addEventListener("error", fail);
      worker.addEventListener("messageerror", fail);
      worker.postMessage(request, []);
    });
    if (Result.isError(started)) {
      finish({ status: "failed", code: "failed" });
    }
  });
}
