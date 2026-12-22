import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");

describe("PDF worker runtime artifact", () => {
  test("bundled parent process finds the bundled PDF worker", async () => {
    const testDir = mkdtempSync(path.join(REPO_ROOT, ".tmp-pdf-worker-"));
    const workerDir = path.join(testDir, "workers");
    const parentDir = path.join(testDir, "parent");
    const entrypoint = path.join(testDir, "entrypoint.ts");

    try {
      mkdirSync(workerDir);
      mkdirSync(parentDir);
      const pdf = new PdfFixture();
      pdf.addPage({ size: "a4" }).drawText("isolated PDF text", {
        x: 50,
        y: 700,
        size: 12,
      });
      const pdfPath = path.join(testDir, "source.pdf");
      await Bun.write(pdfPath, pdf.bytes());

      writeFileSync(
        entrypoint,
        `import { isEncryptedPdf } from ${JSON.stringify(path.join(import.meta.dir, "pdf-utils.ts"))};
import { readPdfPages, readPdfTextLines } from ${JSON.stringify(path.join(import.meta.dir, "pdf-text-lines.ts"))};
import { PDF_WORKER_OPERATION, pdfWorkerPath } from ${JSON.stringify(path.join(import.meta.dir, "pdf-worker-protocol.ts"))};
import { spawnBinaryWorker } from ${JSON.stringify(path.join(import.meta.dir, "../subprocess.ts"))};
import { FULL_PDF_RENDER_BUDGET } from ${JSON.stringify(path.join(import.meta.dir, "pdf-render-budget.ts"))};

const result = await isEncryptedPdf({ bytes: new ArrayBuffer(0) });
if (result.status !== "unreadable") {
  throw new Error("Expected empty PDF to fail parsing");
}
if (result.cause.message.includes("Module not found")) {
  throw new Error(result.cause.message);
}
if (!result.cause.message.includes("pdf-worker error")) {
  throw new Error(result.cause.message);
}
const text = await readPdfTextLines(await Bun.file(${JSON.stringify(pdfPath)}).bytes(), 30_000);
if (text.isErr()) {
  throw text.error;
}
if (JSON.stringify(text.value) !== JSON.stringify(["isolated PDF text"])) {
  throw new Error("Bundled PDF worker did not return its text lines");
}
const printed = await readPdfPages(await Bun.file(${JSON.stringify(pdfPath)}).bytes(), 30_000);
if (printed.isErr()) {
  throw printed.error;
}
const page = printed.value.at(0);
if (printed.value.length !== 1 || page?.lines.join("") !== "isolated PDF text" || page.imagePixels !== 0 || page.lacksFilledInText) {
  throw new Error("Bundled PDF worker did not return the printed page");
}
// Rendering loads the fonts and the shaper as assets of the bundle.
const rendered = await spawnBinaryWorker({
  workerPath: pdfWorkerPath(),
  args: [PDF_WORKER_OPERATION.render, "text/plain", JSON.stringify(FULL_PDF_RENDER_BUDGET)],
  stdin: new Blob(["Synthetic text, \u010Desky, \u4E2D\u6587, \u0639\u0631\u0628\u064A"]),
  timeoutMs: 60_000,
  maxOutputBytes: 10_000_000,
});
if (rendered.isErr()) {
  throw rendered.error;
}
if (new TextDecoder().decode(rendered.value.subarray(0, 5)) !== "%PDF-") {
  throw new Error("Bundled PDF worker did not render text as a PDF");
}
`,
      );

      const workerBuild = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "pdf-worker.ts")],
        naming: "pdf-worker.js",
        outdir: workerDir,
        // As the image builds it: assets resolve beside the bundle.
        publicPath: `${workerDir}/`,
        target: "bun",
      });
      expect(workerBuild.success).toBe(true);

      const parentBuild = await Bun.build({
        entrypoints: [entrypoint],
        outdir: parentDir,
        target: "bun",
      });
      expect(parentBuild.success).toBe(true);

      const result = Bun.spawnSync({
        cmd: ["bun", path.join(parentDir, "entrypoint.js")],
        env: {
          PATH: process.env["PATH"] ?? "",
          STELLA_WORKER_DIR: workerDir,
        },
        stderr: "pipe",
        stdout: "pipe",
      });

      expect(result.exitCode).toBe(0);
    } finally {
      rmSync(testDir, { force: true, recursive: true });
    }
  });
});
