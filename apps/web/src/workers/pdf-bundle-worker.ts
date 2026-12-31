/// <reference lib="webworker" />
import { fetchWithTimeout } from "@stll/fetch";
import init from "@stll/pdf-engine/content";
import wasmUrl from "@stll/pdf-engine/content.wasm?url";

import {
  bundleRequestError,
  type PdfBundleReply,
  validBundleRequest,
} from "@/lib/pdf/bundle/bundle-protocol";
import { buildPdfBundle } from "@/lib/pdf/bundle/generate-bundle";
import { loadContentFont } from "@/lib/pdf/content-font-loader";

async function generate(data: unknown): Promise<PdfBundleReply> {
  if (!validBundleRequest(data)) {
    return { status: "failed", code: "invalid" };
  }
  const code = bundleRequestError(data);
  if (code) {
    return { status: "failed", code };
  }
  const wasm = await fetchWithTimeout(wasmUrl, {
    timeout: { type: "total", ms: 30_000 },
  });
  if (!wasm.ok) {
    return { status: "failed", code: "failed" };
  }
  await init({ module_or_path: wasm });
  const fonts: { text: string; bold: boolean }[] = [];
  if (data.numbering.type === "bates") {
    fonts.push({ text: data.numbering.prefix, bold: false });
  }
  if (data.type === "bundle") {
    if (data.cover) {
      fonts.push(
        { text: data.title, bold: true },
        { text: data.title, bold: false },
        { text: data.subtitle, bold: false },
      );
    }
    if (data.index) {
      fonts.push(
        { text: data.indexTitle, bold: true },
        { text: data.indexTitle, bold: false },
      );
      for (const source of data.sources) {
        fonts.push(
          { text: source.group, bold: true },
          { text: source.group, bold: false },
          { text: source.title, bold: false },
          { text: source.label, bold: false },
        );
      }
    }
  }
  const installed = new Set<string>();
  for (const { text, bold } of fonts) {
    if (!(await loadContentFont(text, bold, installed))) {
      return { status: "failed", code: "failed" };
    }
  }
  return buildPdfBundle(data);
}
globalThis.addEventListener(
  "message",
  ({ data }: MessageEvent<unknown>) => {
    generate(data)
      .then((result) => {
        globalThis.postMessage(
          result,
          result.status === "ready" ? [result.bytes.buffer] : [],
        );
        return undefined;
      })
      .catch((error: unknown) => {
        globalThis.reportError(error);
        globalThis.postMessage(
          { status: "failed", code: "failed" } satisfies PdfBundleReply,
          [],
        );
      });
  },
  { once: true },
);
