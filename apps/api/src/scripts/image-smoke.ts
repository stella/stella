/**
 * Runtime-asset smoke for the API image.
 *
 * The container loads several runtimes and external assets lazily: the native
 * anonymization engine and the QuickJS sandbox WASM from bundle sidecars,
 * compiled YARA rules, worker bundles with their sidecars, OCR models, and the
 * OCR PDF font. apps/api/Dockerfile bundles this entry like the server and
 * runs it in a throwaway stage on top of the runner filesystem; a missing or
 * unloadable dependency fails the image build.
 *
 * Self-contained on purpose: no env module, no DB client. Each probe drives
 * the real loader, and every runtime worker is spawned for real on a sample
 * input (image-smoke-workers.ts).
 */

import { panic } from "better-result";
import path from "node:path";

import {
  isNativeAnonymizeBinding,
  loadNativeAnonymizeBinding,
} from "@stll/anonymize";
import { validateIco } from "@stll/business-registries/ares";
import { buildScreeningIndex, DEFAULT_CUTOFF, screen } from "@stll/sanctions";
import { TextSearch } from "@stll/text-search";

import { yaraRuleFileCount, yaraScanner } from "@/api/lib/file-scan/yara";
import {
  boldStampFonts,
  loadStampFontLicenses,
  loadStampFonts,
} from "@/api/lib/files/pdf-signing/stamp-font";
import { layoutStampRow } from "@/api/lib/files/pdf-signing/stamp-layout";
import { stampTextCheck } from "@/api/lib/files/pdf-signing/stamp-text";
import { newQuickJsAsyncContext } from "@/api/lib/quickjs-runtime";
import {
  RUNTIME_WORKER_FILES,
  RUNTIME_WORKER_SIDECAR_FILES,
  runtimeOcrPdfFontPath,
  runtimeWorkerDir,
} from "@/api/lib/runtime-worker-path";
import { checkBundledPublicTemplates } from "@/api/scripts/image-smoke-template-packs";
import { RUNTIME_WORKER_PROBES } from "@/api/scripts/image-smoke-workers";

const probe = async (label: string, run: () => Promise<void> | void) => {
  await run();
  console.log(`image-smoke ok: ${label}`);
};

await probe("bundled template packs", async () => {
  await checkBundledPublicTemplates(process.env["TEMPLATE_PACKS_CONTENT_DIR"]);
});

await probe("quickjs sandbox wasm", async () => {
  const context = await newQuickJsAsyncContext();
  const handle = context.unwrapResult(context.evalCode("6 * 7"));
  const value = context.getNumber(handle);
  handle.dispose();
  context.dispose();
  if (value !== 42) {
    panic(`quickjs evaluated 6 * 7 to ${value}`);
  }
});

await probe("yara rules", async () => {
  if (yaraRuleFileCount === 0) {
    panic("no YARA rule files were compiled; rules directory missing?");
  }
  const matches = await yaraScanner.scan(
    new TextEncoder().encode("image smoke probe"),
  );
  if (!Array.isArray(matches)) {
    panic("yara scan returned no match list");
  }
});

await probe("runtime worker bundles", async () => {
  const workerDir =
    runtimeWorkerDir() ??
    panic("STELLA_WORKER_DIR must be set for the image smoke");
  const expected = [
    ...Object.values(RUNTIME_WORKER_FILES),
    ...RUNTIME_WORKER_SIDECAR_FILES,
  ];
  const missing = (
    await Promise.all(
      expected.map(async (file) =>
        (await Bun.file(path.join(workerDir, file)).exists()) ? null : file,
      ),
    )
  ).filter((file) => file !== null);
  if (missing.length > 0) {
    panic(`runtime worker dir is missing: ${missing.join(", ")}`);
  }
});

await probe("ocr pdf font", async () => {
  const fontPath =
    runtimeOcrPdfFontPath() ??
    panic("STELLA_OCR_PDF_FONT_PATH must be set for the image smoke");
  if (!(await Bun.file(fontPath).exists())) {
    panic(`missing OCR PDF font at ${fontPath}`);
  }
});

// Every runtime worker is spawned for real through the call the API makes,
// with the same stripped environment as a request.
for (const [worker, check] of Object.entries(RUNTIME_WORKER_PROBES)) {
  await probe(`${worker} worker`, check);
}

await probe("anonymize native engine", () => {
  const binding = loadNativeAnonymizeBinding();
  if (!isNativeAnonymizeBinding(binding)) {
    panic("anonymize native loader returned an unexpected binding shape");
  }
});

await probe("model ingress script bundle", async () => {
  const subprocess = Bun.spawn(["bun", "/app/image-smoke-model-ingress.js"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
    // The guard's observability imports validate base configuration;
    // this probe never opens a database or storage connection.
    env: {
      ...process.env,
      DATABASE_URL: "postgres://smoke:smoke@localhost:5432/smoke",
      S3_ENDPOINT: "http://localhost",
      S3_BUCKET: "smoke",
      S3_REGION: "eu-central-1",
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  if (exitCode !== 0) {
    panic(`model ingress script exited with ${exitCode}: ${stderr.trim()}`);
  }
  if (stdout.trim() !== "image-smoke ok: model ingress guard") {
    panic("model ingress script did not finish its native matcher probe");
  }
});

// Error fingerprints need source positions from the AOT executable and
// the stripped source maps that accompany the JavaScript workers.
// Started without configuration, each fails environment validation; its stack
// must name a source file rather than a bundle offset.
// The case-law runner maps relative to its own package, so its frames read
// /api/src/... rather than /apps/api/src/....
const SOURCE_FRAME = /\/api\/src\/\S+\.ts:\d+:\d+/u;
const LONG_RUNNING_BUNDLES = [
  ["/app/server"],
  ["/app/document-processing-worker.js"],
  ["/app/legal-atlas.js", "run", "case-law-ingest", "__smoke__"],
] as const;
for (const [bundle, ...args] of LONG_RUNNING_BUNDLES) {
  await probe(`${bundle} frames map to source`, async () => {
    const command =
      bundle === "/app/server"
        ? [bundle]
        : ["bun", "--no-env-file", bundle, ...args];
    const subprocess = Bun.spawn(command, {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      env: { PATH: process.env["PATH"] ?? "", HOME: "/tmp" },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);
    const output = `${stdout}\n${stderr}`;
    if (exitCode === 0 || !output.includes("Invalid environment variables")) {
      panic(`${bundle} did not stop at environment validation: ${output}`);
    }
    if (output.includes("Could not decode sourcemap")) {
      panic(`${bundle} could not decode its source map: ${output}`);
    }
    if (!SOURCE_FRAME.test(output)) {
      panic(`${bundle} printed no source-mapped frame: ${output}`);
    }
  });
}

// The image is glibc (Debian); a musl build of a native addon can never load
// here. napi-rs loaders reference both builds, so the bundler ships both
// unless the build marks the musl package external.
await probe("no musl native addons", async () => {
  const musl = await Array.fromAsync(
    new Bun.Glob("**/*musl*.node").scan({ cwd: "/app", onlyFiles: true }),
  );
  if (musl.length > 0) {
    panic(
      `musl native addons ship in the glibc image: ${musl.join(", ")}; mark their packages --external in the bundle build`,
    );
  }
});

// The operator scripts build together and share their code through
// /app/chunk-*.js. A script whose `import.meta.main` block lands in a chunk
// loads, does nothing and exits 0. Started without configuration or
// arguments, every script that loads a shared chunk must reach its own
// environment or argument validation and say so. Chunks import each other, so
// only the non-chunk files that import one are scripts.
const SHARED_CHUNK_PREFIX = "chunk-";
const SHARED_CHUNK_IMPORT = `"/app/${SHARED_CHUNK_PREFIX}`;
await probe("every split script runs its main block", async () => {
  const names = await Array.fromAsync(
    new Bun.Glob("*.js").scan({ cwd: "/app", onlyFiles: true }),
  );
  const scripts: string[] = [];
  for (const name of names.toSorted()) {
    if (
      name.startsWith(SHARED_CHUNK_PREFIX) ||
      name.startsWith("image-smoke")
    ) {
      continue;
    }
    const source = await Bun.file(path.join("/app", name)).text();
    if (source.includes(SHARED_CHUNK_IMPORT)) {
      scripts.push(path.join("/app", name));
    }
  }
  if (scripts.length === 0) {
    panic("no script in /app loads a shared chunk; is the split build gone?");
  }
  for (const script of scripts) {
    const subprocess = Bun.spawn(["bun", "--no-env-file", script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      env: { PATH: process.env["PATH"] ?? "", HOME: "/tmp" },
    });
    const [stdout, stderr] = await Promise.all([
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);
    const output = `${stdout}\n${stderr}`.trim();
    if (subprocess.signalCode !== null) {
      panic(`${script} did not stop within 30 s: ${output}`);
    }
    if (/cannot (?:find|resolve) (?:module|package)/iu.test(output)) {
      panic(`${script} could not load its code: ${output}`);
    }
    if (output === "") {
      panic(
        `${script} exited ${String(subprocess.exitCode)} without output; its main block did not run`,
      );
    }
  }
});

// Literal tenant identifier redaction uses Aho-Corasick; both matching and
// replacement must execute through the native binding in the compiled image.
await probe("text-search native binding", () => {
  const tenantId = "12345678-1234-5678-9abc-123456789abc";
  const search = new TextSearch([tenantId], { allLiteral: true });
  const input = `matter ${tenantId}; tenant ${tenantId}`;
  if (!search.isMatch(input)) {
    panic("text-search did not match a tenant identifier");
  }
  if (
    // oxlint-disable-next-line require-function-replacer/require-function-replacer -- TextSearch takes literal replacement arrays, not String replacement syntax.
    search.replaceAll(input, ["[redacted]"]) !==
    "matter [redacted]; tenant [redacted]"
  ) {
    panic("text-search did not redact every tenant identifier");
  }
});

// Registry adapters validate identifiers through the stdnum native binding,
// which loads lazily on first call; a well-formed IČO proves the addon is
// embedded and callable.
await probe("stdnum native binding", () => {
  if (!validateIco("99000008")) {
    panic("stdnum rejected a well-formed identifier");
  }
});

// Sanctions screening scores near names through the fuzzy-search native
// binding; a one-letter spelling variant only matches through an edit
// distance, which proves the addon is embedded and callable.
await probe("sanctions fuzzy-search binding", () => {
  const index = buildScreeningIndex([
    {
      version: { source: "eu", publishedAt: "2026-09-29", fileId: null },
      entries: [
        {
          source: "eu",
          issuer: "EU",
          sourceId: "image-smoke",
          referenceNumber: null,
          entityType: "person",
          names: [{ name: "Jan Novak", quality: "strong" }],
          birthDates: [],
          nationalities: [],
          identifiers: [],
          addresses: [],
          programme: null,
          legalBasis: null,
          listedOn: null,
          sourceUrl: "https://eur-lex.europa.eu/",
        },
      ],
    },
  ]);
  const result = screen(
    index,
    { name: "Jan Novek" },
    { cutoff: DEFAULT_CUTOFF },
  );
  if (result.isErr() || result.value.possibleMatches.length !== 1) {
    panic("sanctions screening did not match a one-letter name variant");
  }
});

// Visible signature stamps draw with embedded fonts and shape with an
// embedded WebAssembly shaper, all carried by the compiled binary as
// assets, together with the fonts' licences.
await probe("signature stamp fonts and shaper", async () => {
  const fonts = await loadStampFonts();
  if (
    !stampTextCheck(fonts).canDraw("Čř \u0645\u062D\u0645\u062F \u6771\u4EAC")
  ) {
    panic("the stamp fonts cannot draw the scripts they are chosen for");
  }
  const row = layoutStampRow({
    direction: "rtl",
    fonts,
    text: "\u0628\u0628\u0628",
  });
  const glyphs = new Set(
    row.runs.flatMap(({ glyphs: shaped }) =>
      shaped.map(({ glyphId }) => glyphId),
    ),
  );
  if (glyphs.size !== 3) {
    panic("the stamp shaper did not join Arabic letters");
  }
  const bold = layoutStampRow({
    direction: "ltr",
    fonts: boldStampFonts(fonts),
    text: "Č",
  });
  if (bold.runs.some(({ face }) => face.key !== "DejaVuSansBold")) {
    panic("the stamp bold face did not set a Latin name");
  }
  const licenses = await loadStampFontLicenses();
  if (licenses.some((license) => license.length === 0)) {
    panic("a stamp font's licence is missing");
  }
});

console.log("image-smoke ok: all runtime assets loadable");
