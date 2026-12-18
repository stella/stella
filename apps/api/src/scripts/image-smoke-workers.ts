/**
 * A real spawn of every runtime worker the API image ships.
 *
 * `RUNTIME_WORKER_PROBES` is keyed like `RUNTIME_WORKER_FILES`: a worker added
 * there without a probe here does not compile, so a bundle that cannot find
 * its entry, its WASM or a sibling asset fails the image build rather than the
 * first request that spawns it. Each probe goes through the same call the API
 * makes and checks the answer, not only that the process started.
 */

import { PDF } from "@libpdf/core";
import { panic, Result } from "better-result";
import path from "node:path";

import { DATA_BOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  RTF_MIME_TYPE,
} from "@stll/api-contract/mime-types";

import { OCR_LOCAL_MODEL_FILES } from "@/api/lib/document-processing-contract";
import { extractOfficeEvidence } from "@/api/lib/files/extract-office-evidence";
import { generateFileThumbnail } from "@/api/lib/files/file-thumbnail";
import { FULL_PDF_RENDER_BUDGET } from "@/api/lib/files/pdf-render-budget";
import { saveCreatedPdf } from "@/api/lib/files/pdf-signatures";
import {
  PDF_WORKER_OPERATION,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { createOcrSearchablePdf } from "@/api/lib/ocr-searchable-pdf";
import { openRecordingReader } from "@/api/lib/recording-transcription/recording-reader";
import { toneWav } from "@/api/lib/recording-transcription/tone-wav.test-helper";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
  type RuntimeWorkerKey,
} from "@/api/lib/runtime-worker-path";
import { STANDALONE_ATTACHMENT_MODE } from "@/api/lib/search/extraction-worker-attachments";
import { spawnBinaryWorker, spawnWorker } from "@/api/lib/subprocess";
import { checkBundledSanctionsMatcher } from "@/api/scripts/image-smoke-sanctions";
import { checkTypstInvoiceRenderer } from "@/api/scripts/image-smoke-typst";

/** Sample inputs the smoke stage places beside the image; see the Dockerfile. */
export const IMAGE_SMOKE_SAMPLES = {
  document: "/tmp/image-smoke.docx",
  dataBox: "/tmp/image-smoke.zfo",
  workbook: "/tmp/image-smoke.xlsx",
} as const;

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

const blankPagePdf = async (): Promise<Uint8Array> => {
  const document = PDF.create();
  document.addPage({ width: 600, height: 800 });
  return await saveCreatedPdf(document);
};

// RTF needs the native converter; reading an enclosed ZFO member needs YARA.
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
      workerPath: resolveRuntimeWorkerPath({
        outputFile: RUNTIME_WORKER_FILES.extraction,
        sourceDir: import.meta.dir,
        sourceFile: "../lib/search/extraction-worker.ts",
      }),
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

// The local OCR worker exercises the pdfium wasm, the onnxruntime native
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
  const subprocess = Bun.spawn(
    [
      "bun",
      "run",
      resolveRuntimeWorkerPath({
        outputFile: RUNTIME_WORKER_FILES.ocrLocal,
        sourceDir: import.meta.dir,
        sourceFile: "../lib/ocr-local/ocr-local-worker.ts",
      }),
      modelDir,
    ],
    {
      stdin: new Blob([await blankPagePdf()]),
      stdout: "pipe",
      stderr: "pipe",
      // A hung worker must fail the image build, not stall it.
      timeout: 120_000,
    },
  );
  const [output, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  if (exitCode !== 0) {
    panic(`local ocr worker exited with ${exitCode}: ${stderr.trim()}`);
  }
  const parsed: unknown = JSON.parse(output);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("pages" in parsed) ||
    !Array.isArray(parsed.pages) ||
    parsed.pages.length !== 1
  ) {
    panic("local ocr worker returned an unexpected result shape");
  }
};

const checkPdfWorker = async () => {
  const result = await spawnWorker({
    workerPath: pdfWorkerPath(),
    args: [PDF_WORKER_OPERATION.encryption],
    stdin: new Blob([await blankPagePdf()]),
    timeoutMs: 30_000,
  });
  if (result.isErr()) {
    panic("pdf worker failed", result.error);
  }
  if (result.value !== "false") {
    panic("pdf worker misread a plain PDF's encryption");
  }
  // Exercise the fonts and shaper from the shipped worker directory.
  const rendered = await spawnBinaryWorker({
    workerPath: pdfWorkerPath(),
    args: [
      PDF_WORKER_OPERATION.render,
      DOCX_MIME_TYPE,
      JSON.stringify(FULL_PDF_RENDER_BUDGET),
    ],
    stdin: Bun.file(IMAGE_SMOKE_SAMPLES.document),
    maxOutputBytes: LIMITS.fileDerivativePdfMaxBytes,
    timeoutMs: 30_000,
  });
  if (rendered.isErr()) {
    panic("pdf worker could not render a DOCX", rendered.error);
  }
  const pdf = await PDF.load(rendered.value);
  if (!pdf.getPages().at(0)?.extractText().text.includes("Příloha")) {
    panic("pdf worker did not preserve DOCX text");
  }
  // The first-page render loads PDFium's WASM sidecar beside the bundle.
  const thumbnail = await generateFileThumbnail({
    bytes: await blankPagePdf(),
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
    toArrayBuffer(await blankPagePdf()),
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

export const RUNTIME_WORKER_PROBES = {
  extraction: checkExtractionWorker,
  officeEvidence: checkOfficeEvidenceWorker,
  ocrLocal: checkLocalOcrWorker,
  ocrSearchablePdf: checkOcrSearchablePdfWorker,
  pdf: checkPdfWorker,
  recordingReader: checkRecordingReaderWorker,
  sanctionsMatcher: checkBundledSanctionsMatcher,
  typstRenderer: checkTypstInvoiceRenderer,
} as const satisfies Record<RuntimeWorkerKey, () => Promise<void>>;
