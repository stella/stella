/**
 * A real spawn of every runtime worker the API image ships.
 *
 * `RUNTIME_WORKER_PROBES` is keyed like `RUNTIME_WORKER_FILES`: a worker added
 * there without a probe here does not compile, so a bundle that cannot find
 * its entry, its WASM or a sibling asset fails the image build rather than the
 * first request that spawns it. Each probe goes through the same call the API
 * makes and checks the answer, not only that the process started.
 */

import { panic, Result } from "better-result";
import path from "node:path";

import { DATA_BOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import { PDF_MIME_TYPE, RTF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { markedPdf, PDF_MARKINGS } from "@stll/pdf-engine/test-fixture";

import { DEFAULT_SANDBOX_LIMITS } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import { buildHostBridgePrelude } from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox-prelude";
import { runScriptProcess } from "@/api/handlers/chat/tools/execute/sandbox/script-process";
import { OCR_LOCAL_MODEL_FILES } from "@/api/lib/document-processing-contract";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { createDocxLightWorkerHost } from "@/api/lib/file-scan/docx-parser-host";
import { readDarklinePages } from "@/api/lib/files/darkline";
import {
  blankPagePdf,
  labelPdfForModel,
} from "@/api/lib/files/darkline-page-editor";
import { extractOfficeEvidence } from "@/api/lib/files/extract-office-evidence";
import { generateFileThumbnail } from "@/api/lib/files/file-thumbnail";
import { readPdfTextLines } from "@/api/lib/files/pdf-text-lines";
import {
  PDF_WORKER_OPERATION,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { recognizeNativePages } from "@/api/lib/ocr-local/native-pages";
import { createOcrSearchablePdf } from "@/api/lib/ocr-searchable-pdf";
import { openRecordingReader } from "@/api/lib/recording-transcription/recording-reader";
import { toneWav } from "@/api/lib/recording-transcription/tone-wav.test-helper";
import {
  RUNTIME_WORKER_FILES,
  runtimeWorkerDir,
  type RuntimeWorkerKey,
} from "@/api/lib/runtime-worker-path";
import { STANDALONE_ATTACHMENT_MODE } from "@/api/lib/search/extraction-worker-attachments";
import { spawnWorker } from "@/api/lib/subprocess";
import { checkDocumentMaskWorker } from "@/api/scripts/image-smoke-document-mask";
import { checkBundledSanctionsMatcher } from "@/api/scripts/image-smoke-sanctions";
import { checkTypstInvoiceRenderer } from "@/api/scripts/image-smoke-typst";

/** Sample inputs the smoke stage places beside the image; see the Dockerfile. */
export const IMAGE_SMOKE_SAMPLES = {
  dataBox: "/tmp/image-smoke.zfo",
  workbook: "/tmp/image-smoke.xlsx",
} as const;

const workerDir = () =>
  runtimeWorkerDir() ??
  panic("STELLA_WORKER_DIR must be set for the image smoke");

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

const samplePage = async () => await blankPagePdf(600, 800);

// RTF needs the native converter; reading an enclosed ZFO member needs file signatures.
const checkExtractionWorker = async () => {
  for (const { args, stdin, expected } of [
    {
      args: [RTF_MIME_TYPE],
      stdin: new Blob(["{\\rtf1\\ansi image smoke anydoc\\par}"]),
      expected: "image smoke anydoc",
    },
    {
      args: [DATA_BOX_FILE_FORMAT.mimeType, "8192", STANDALONE_ATTACHMENT_MODE],
      stdin: Bun.file(IMAGE_SMOKE_SAMPLES.dataBox),
      expected: "Synthetic instructions.",
    },
  ]) {
    const result = await spawnWorker({
      workerPath: path.join(workerDir(), RUNTIME_WORKER_FILES.extraction),
      args,
      stdin,
      timeoutMs: 30_000,
    });
    if (result.isErr()) {
      panic(result.error.message);
    }
    if (!result.value.includes(expected)) {
      panic("The bundled extraction worker did not read the sample");
    }
  }
};

// The local OCR worker exercises the native renderer, the onnxruntime native
// binding at its bundle-relative location, and the pinned models, exactly as
// a document-processing run would.
const checkLocalOcrWorker = async () => {
  const modelDir =
    process.env["DOCUMENT_OCR_MODEL_DIR"] ??
    panic("DOCUMENT_OCR_MODEL_DIR must be set for the image smoke");
  const missingModels = (
    await Promise.all(
      Object.values(OCR_LOCAL_MODEL_FILES).map(async (file) =>
        (await Bun.file(path.join(modelDir, file)).exists()) ? null : file,
      ),
    )
  ).filter((file) => file !== null);
  if (missingModels.length > 0) {
    panic(`missing OCR models: ${missingModels.join(", ")}`);
  }
  const result = await recognizeNativePages({
    source: new Blob([await samplePage()]),
    modelDir,
    signal: AbortSignal.timeout(120_000),
  });
  if (result.isErr() || result.value.length !== 1) {
    panic("local OCR worker did not read the sample");
  }
};

/** The CLI is a published build: page text is what the page draws. */
const checkNativePdfText = async () => {
  const drawn = "Drawn text";
  for (const marking of PDF_MARKINGS) {
    const pdf = markedPdf({ drawn, property: "Property", marking });
    const pages = await readDarklinePages({
      stdin: new Blob([pdf]),
      timeoutMs: 30_000,
    });
    if (pages.isErr()) {
      panic("The native PDF reader did not read the sample", pages.error);
    }
    if (pages.value.join("\n").trim() !== drawn) {
      panic("The native PDF reader's text differs from the drawn page");
    }
  }
};

const checkPdfWorker = async () => {
  await checkNativePdfText();
  const result = await spawnWorker({
    workerPath: pdfWorkerPath(),
    args: [PDF_WORKER_OPERATION.encryption],
    stdin: new Blob([await samplePage()]),
    timeoutMs: 30_000,
  });
  if (result.isErr()) {
    panic("pdf worker failed", result.error);
  }
  if (result.value !== "false") {
    panic("pdf worker misread a plain PDF's encryption");
  }
  const probe = "NativePdfProbe";
  const sample = await labelPdfForModel(await samplePage(), () => probe);
  const lines = await readPdfTextLines(sample.content, 30_000);
  if (lines.isErr() || !lines.value.some((line) => line.includes(probe))) {
    panic("PDF text worker did not read the sample");
  }
  const thumbnail = await generateFileThumbnail({
    bytes: await samplePage(),
    mimeType: PDF_MIME_TYPE,
  });
  if (thumbnail.isErr() || thumbnail.value === null) {
    panic("pdf worker drew no first-page thumbnail", thumbnail);
  }
};

const checkOfficeEvidenceWorker = async () => {
  const result = await extractOfficeEvidence(
    await Bun.file(IMAGE_SMOKE_SAMPLES.workbook).arrayBuffer(),
    "xlsx",
  );
  if (result.isErr()) {
    panic("office evidence worker failed", result.error);
  }
  if (
    result.value.status !== "available" ||
    result.value.payload.blocks.length === 0
  ) {
    panic("office evidence worker read no blocks from the sample workbook");
  }
};

// Lays a text layer over a page with the shipped OCR PDF font.
const checkOcrSearchablePdfWorker = async () => {
  const result = await createOcrSearchablePdf(
    toArrayBuffer(await samplePage()),
    {
      version: 1,
      pages: [
        {
          width: 1200,
          height: 1600,
          lines: [
            {
              box: [80, 160, 680, 240],
              confidence: 0.99,
              text: "Příliš žluťoučký kůň",
            },
          ],
        },
      ],
    },
  );
  if (result.isErr()) {
    panic("searchable PDF worker failed", result.error);
  }
  if (new TextDecoder().decode(result.value.subarray(0, 5)) !== "%PDF-") {
    panic("searchable PDF worker returned bytes that are not a PDF");
  }
};

// A worker thread that decodes audio through its WASM sidecar.
const checkRecordingReaderWorker = async () => {
  const opened = await openRecordingReader({
    bytes: toArrayBuffer(toneWav(5)),
    extension: "wav",
  });
  if (Result.isError(opened)) {
    if (typeof opened.error === "string") {
      panic(`recording reader refused the sample: ${opened.error}`);
    }
    panic("recording reader worker failed", opened.error);
  }
  try {
    if (opened.value.durationMs !== 5000) {
      panic(
        `recording reader measured ${String(opened.value.durationMs)} ms of 5000`,
      );
    }
    const piece = await opened.value.next();
    if (Result.isError(piece) || piece.value === null) {
      panic("recording reader decoded no piece of the sample");
    }
  } finally {
    await opened.value.close();
  }
};

// A script that calls the API and answers, then an endless one.
const checkChatScriptWorker = async () => {
  const run = async (body: string, maxDurationMs: number) =>
    await runScriptProcess({
      script: `${buildHostBridgePrelude()}\n(async () => { ${body} })()`,
      registry: {
        echo: { execute: async ({ input }) => await Promise.resolve(input) },
      },
      limits: { ...DEFAULT_SANDBOX_LIMITS, maxDurationMs },
      nameGuide: undefined,
      signal: undefined,
    });
  const answered = await run(
    "return (await read.echo({ value: 6 })).value * 7;",
    DEFAULT_SANDBOX_LIMITS.maxDurationMs,
  );
  if (answered.isErr()) {
    panic("chat script worker failed", answered.error);
  }
  if (answered.value.value !== 42) {
    panic("chat script worker did not answer 6 * 7");
  }
  const ended = await run("while (true) {}", 500);
  if (ended.isOk() || ended.error.reason !== "timeout") {
    panic("chat script worker outlived its time limit");
  }
};

const checkDocxParserWorker = async (): Promise<void> => {
  const docxBytes = new Uint8Array(
    await createTemplateBuffer({ type: "stella" }),
  );
  const ab = docxBytes.buffer.slice(
    docxBytes.byteOffset,
    docxBytes.byteOffset + docxBytes.byteLength,
  );
  const host = createDocxLightWorkerHost();
  try {
    const extracted = await host.execute({
      op: "extractDocxText",
      bytes: ab,
      priority: "interactive",
    });
    if (Result.isError(extracted)) {
      panic("docx parser worker failed smoke probe", extracted.error);
    }
    if (!Array.isArray(extracted.value.paragraphs)) {
      panic("docx parser worker did not return paragraphs");
    }
  } finally {
    host.shutdown();
  }
};

export const RUNTIME_WORKER_PROBES = {
  chatScript: checkChatScriptWorker,
  documentMask: checkDocumentMaskWorker,
  docxParser: checkDocxParserWorker,
  extraction: checkExtractionWorker,
  officeEvidence: checkOfficeEvidenceWorker,
  ocrLocal: checkLocalOcrWorker,
  ocrSearchablePdf: checkOcrSearchablePdfWorker,
  pdf: checkPdfWorker,
  recordingReader: checkRecordingReaderWorker,
  sanctionsMatcher: checkBundledSanctionsMatcher,
  typstRenderer: checkTypstInvoiceRenderer,
} as const satisfies Record<RuntimeWorkerKey, () => Promise<void>>;
