// expect-error-fixture
export const fixture = String.raw`
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";

import wasmPath from "#typst-ts-web-compiler.wasm" with { type: "file" };

// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const rendererPath = fileURLToPath(new URL("worker.ts", import.meta.url));
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const watchdog = new Worker(new URL("watchdog.ts", import.meta.url));
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const wasm = Bun.file(new URL(import.meta.resolve("pkg/wasm")));
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const dictionary = Bun.file(path.join(import.meta.dir, "dict.txt"));
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const rules = path.join(import.meta.dirname, "yara");
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const legacy = path.join(__dirname, "fonts");
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const installed = require.resolve("pkg/package.json");
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const laundered = { sourceDir: import.meta.dir };
// expect-error: no-source-relative-runtime-path/no-source-relative-runtime-path
const { url: destructured } = import.meta;

// expect-clean: no-source-relative-runtime-path/no-source-relative-runtime-path
const workerPath = resolveRuntimeWorkerPath({ outputFile: RUNTIME_WORKER_FILES.pdf, sourceDir: import.meta.dir, sourceFile: "pdf-worker.ts" });
// expect-clean: no-source-relative-runtime-path/no-source-relative-runtime-path
const asset = Bun.file(wasmPath);
// expect-clean: no-source-relative-runtime-path/no-source-relative-runtime-path
const self = new Worker(Bun.main);
// expect-clean: no-source-relative-runtime-path/no-source-relative-runtime-path
const entry = import.meta.main;
`;
