import { panic } from "better-result";
import path from "node:path";

const WORKER_DIR_ENV = "STELLA_WORKER_DIR";
const OCR_PDF_FONT_PATH_ENV = "STELLA_OCR_PDF_FONT_PATH";
const YARA_RULES_DIR_ENV = "STELLA_YARA_RULES_DIR";

// Bundled worker entrypoints the API spawns at runtime. In the container
// image they live in STELLA_WORKER_DIR (built by apps/api/Dockerfile); in dev
// each call site falls back to its co-located source file. Call sites name
// their bundle through this map (`RuntimeWorkerFile` narrows the parameter),
// so the image smoke probe (scripts/image-smoke.ts) verifies exactly the set
// the runtime can load.
export const RUNTIME_WORKER_FILES = {
  extraction: "extraction-worker.js",
  officeEvidence: "office-evidence-worker.js",
  ocrLocal: "ocr-local-worker.js",
  ocrSearchablePdf: "ocr-searchable-pdf-worker.js",
  pdf: "pdf-worker.js",
  recordingReader: "recording-reader-worker.js",
  sanctionsMatcher: "sanctions-matcher-worker.js",
  typstRenderer: "typst-renderer-worker.js",
} as const;

export type RuntimeWorkerKey = keyof typeof RUNTIME_WORKER_FILES;

export type RuntimeWorkerFile =
  (typeof RUNTIME_WORKER_FILES)[keyof typeof RUNTIME_WORKER_FILES];

// Sidecar assets the worker bundles load relative to their own location;
// apps/api/Dockerfile copies them into the same runtime worker directory.
export const RUNTIME_WORKER_SIDECAR_FILES = [
  "heic_decoder_bg.wasm",
  "pdfium.wasm",
  "pptx_parser_bg.wasm",
  "pst_reader_bg.wasm",
  "recording_bg.wasm",
  "xlsx_parser_bg.wasm",
] as const;

/**
 * Native lookups the bundled workers perform at runtime through paths the
 * bundler cannot rewrite: bundle-relative directory walks. The Dockerfile
 * ships each entry into the runner filesystem, and the image-layout test
 * reproduces the same layout with Bun's install cache disabled — so a newly
 * introduced hidden lookup fails a local test run before it can fail an image
 * build.
 */
type RuntimeWorkerPlatform = {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
};

export const runtimeWorkerNativeLookups = ({
  platform,
  arch,
}: RuntimeWorkerPlatform) => ({
  /** node_modules paths shipped as siblings of the workers directory. */
  siblingDirs: [
    {
      source: `onnxruntime-node/bin/napi-v6/${platform}/${arch}`,
      target: `bin/napi-v6/${platform}/${arch}`,
    },
  ],
});

export const RUNTIME_WORKER_NATIVE_LOOKUPS = runtimeWorkerNativeLookups({
  platform: process.platform,
  arch: process.arch,
});

const physicalRuntimePath = (value: string | undefined): string | undefined => {
  if (!value) {
    return value;
  }
  const resolved = path.resolve(value);
  if (resolved === "/$bunfs" || resolved.startsWith("/$bunfs/")) {
    panic("External runtime assets must use a physical filesystem path");
  }
  return resolved;
};

export const runtimeWorkerDir = (): string | undefined =>
  physicalRuntimePath(process.env[WORKER_DIR_ENV]);

export const runtimeOcrPdfFontPath = (): string | undefined =>
  physicalRuntimePath(process.env[OCR_PDF_FONT_PATH_ENV]);

export const runtimeYaraRulesDir = (): string | undefined =>
  physicalRuntimePath(process.env[YARA_RULES_DIR_ENV]);

/**
 * Where a runtime path lives in a source checkout: the caller's
 * `import.meta.dir` and a path relative to it. Only this module turns one into
 * a path, and only when the image's environment names none, so no other
 * module reads its own source location at runtime (lint rule
 * `no-source-relative-runtime-path`).
 */
type SourceCheckoutPath = {
  sourceDir: string;
  sourceFile: string;
};

export const resolveRuntimeWorkerPath = ({
  outputFile,
  sourceDir,
  sourceFile,
}: SourceCheckoutPath & {
  outputFile: RuntimeWorkerFile;
}): string => {
  const workerDir = runtimeWorkerDir();
  if (workerDir) {
    return path.resolve(workerDir, outputFile);
  }

  return path.resolve(sourceDir, sourceFile);
};

export const resolveOcrPdfFontPath = ({
  sourceDir,
  sourceFile,
}: SourceCheckoutPath): string =>
  runtimeOcrPdfFontPath() || path.resolve(sourceDir, sourceFile);

export const resolveYaraRulesDir = ({
  sourceDir,
  sourceFile,
}: SourceCheckoutPath): string =>
  runtimeYaraRulesDir() || path.resolve(sourceDir, sourceFile);
