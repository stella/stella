import initCompiler, {
  TypstCompilerBuilder,
} from "@myriaddreamin/typst-ts-web-compiler";
import { Worker } from "node:worker_threads";

import { runInvoicePrintWorker } from "@stll/invoicing/print-worker";

import dejaVuPath from "@/api/lib/files/pdf-signing/fonts/DejaVuSans.ttf" with { type: "file" };

import typstWasmPath from "#typst-ts-web-compiler.wasm" with { type: "file" };

await runInvoicePrintWorker({
  fallbackFonts: [dejaVuPath],
  initialize: async () => {
    const bytes = await Bun.file(typstWasmPath).arrayBuffer();
    const { memory } = await initCompiler({ module_or_path: bytes });
    return { memory, builder: new TypstCompilerBuilder() };
  },
  watch: (workerData) => {
    const watchdog = new Worker(Bun.main, { workerData });
    watchdog.unref();
  },
});
