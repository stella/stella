import { panic } from "better-result";
import { watch } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  buildExtensionManifest,
  EXTENSION_ICONS,
  EXTENSION_OUTPUT_DIRS,
  type ExtensionBuildMode,
  readExtensionVersion,
} from "./manifest";
import { createDeterministicZip } from "./zip";

const APP_ROOT = path.resolve(import.meta.dirname, "..");
const OUTPUT_ROOT = path.join(APP_ROOT, ".output");
const PUBLIC_DIR = path.join(APP_ROOT, "public");
const DESKTOP_ASSETS_DIR = path.resolve(APP_ROOT, "../desktop/assets");

const isBuildMode = (value: string): value is ExtensionBuildMode =>
  value === "development" ||
  value === "e2e" ||
  value === "production" ||
  value === "staging";

type CliOptions = {
  readonly mode: ExtensionBuildMode;
  readonly watch: boolean;
  readonly zip: boolean;
};

const parseArgs = (argv: readonly string[]): CliOptions => {
  let mode: ExtensionBuildMode = "production";
  let watchMode = false;
  let zip = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv.at(i);
    if (arg === undefined) {
      continue;
    }
    if (arg === "--zip") {
      zip = true;
      continue;
    }
    if (arg === "--watch") {
      watchMode = true;
      continue;
    }
    if (arg === "--mode") {
      const next = argv.at(i + 1);
      if (next === undefined || !isBuildMode(next)) {
        panic(`Unknown extension build mode: ${next ?? "(missing)"}`);
      }
      mode = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (!isBuildMode(value)) {
        panic(`Unknown extension build mode: ${value}`);
      }
      mode = value;
      continue;
    }
    panic(`Unknown argument: ${arg}`);
  }

  return { mode, watch: watchMode, zip };
};

const copyPublicTree = async (
  srcDir: string,
  destDir: string,
): Promise<void> => {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyPublicTree(srcPath, destPath);
    } else if (entry.isFile()) {
      await copyFile(srcPath, destPath);
    }
  }
};

type BundleEntryOptions = {
  readonly define: Record<string, string>;
  readonly entry: string;
  readonly format?: "esm" | "iife";
  readonly minify: boolean;
  readonly outFile: string;
};

const bundleEntry = async ({
  define,
  entry,
  format,
  minify,
  outFile,
}: BundleEntryOptions): Promise<void> => {
  const outDir = path.dirname(outFile);
  const outName = path.basename(outFile);
  await mkdir(outDir, { recursive: true });
  const result = await Bun.build({
    define,
    entrypoints: [entry],
    ...(format === undefined ? {} : { format }),
    minify,
    naming: outName,
    outdir: outDir,
    sourcemap: "none",
    target: "browser",
  });
  if (!result.success) {
    const details = result.logs.map((log) => log.message).join("\n");
    panic(`Extension bundle failed for ${entry}:\n${details}`);
  }
};

const transformHtml = async (
  sourcePath: string,
  destPath: string,
  replacements: readonly (readonly [string, string])[],
): Promise<void> => {
  let html = await readFile(sourcePath, "utf-8");
  for (const [from, to] of replacements) {
    if (!html.includes(from)) {
      panic(`Expected ${from} in ${sourcePath}`);
    }
    html = html.replace(from, () => to);
  }
  await writeFile(destPath, html, "utf-8");
};

export const buildExtension = async ({
  mode,
  zip,
}: {
  readonly mode: ExtensionBuildMode;
  readonly zip: boolean;
}): Promise<{ readonly outDir: string; readonly zipPath?: string }> => {
  const rawOrigins = process.env["STELLA_EXTENSION_ORIGINS"];
  const version = readExtensionVersion();
  const manifest = buildExtensionManifest({ mode, rawOrigins, version });
  const outDir = path.join(OUTPUT_ROOT, EXTENSION_OUTPUT_DIRS[mode]);
  const minify = mode !== "development";

  const define: Record<string, string> = {
    __STELLA_BUILD_MODE__: JSON.stringify(mode),
    __STELLA_EXTENSION_ORIGINS__:
      rawOrigins === undefined ? "undefined" : JSON.stringify(rawOrigins),
  };

  await rm(outDir, { force: true, recursive: true });
  await mkdir(outDir, { recursive: true });

  await Promise.all([
    bundleEntry({
      define,
      entry: path.join(APP_ROOT, "src/entrypoints/background.ts"),
      format: "iife",
      minify,
      outFile: path.join(outDir, "background.js"),
    }),
    bundleEntry({
      define,
      entry: path.join(APP_ROOT, "src/entrypoints/bridge.content.ts"),
      format: "iife",
      minify,
      outFile: path.join(outDir, "content-scripts/bridge.js"),
    }),
    bundleEntry({
      define,
      entry: path.join(APP_ROOT, "src/entrypoints/popup/main.ts"),
      format: "esm",
      minify,
      outFile: path.join(outDir, "popup.js"),
    }),
    bundleEntry({
      define,
      entry: path.join(APP_ROOT, "src/entrypoints/popup/style.css"),
      minify,
      outFile: path.join(outDir, "popup.css"),
    }),
    bundleEntry({
      define,
      entry: path.join(APP_ROOT, "src/entrypoints/offscreen/main.ts"),
      format: "esm",
      minify,
      outFile: path.join(outDir, "offscreen.js"),
    }),
  ]);

  await Promise.all([
    transformHtml(
      path.join(APP_ROOT, "src/entrypoints/popup/index.html"),
      path.join(outDir, "popup.html"),
      [
        ['href="./style.css"', 'href="./popup.css"'],
        ['src="./main.ts"', 'src="./popup.js"'],
      ],
    ),
    transformHtml(
      path.join(APP_ROOT, "src/entrypoints/offscreen/index.html"),
      path.join(outDir, "offscreen.html"),
      [['src="./main.ts"', 'src="./offscreen.js"']],
    ),
    copyPublicTree(PUBLIC_DIR, outDir),
  ]);

  await mkdir(path.join(outDir, "icon"), { recursive: true });
  await Promise.all(
    Object.entries(EXTENSION_ICONS).map(async ([size, relativeDest]) => {
      await copyFile(
        path.join(DESKTOP_ASSETS_DIR, `icon-${size}.png`),
        path.join(outDir, relativeDest),
      );
    }),
  );

  const serializedManifest =
    mode === "production"
      ? JSON.stringify(manifest)
      : JSON.stringify(manifest, null, 2);
  await writeFile(
    path.join(outDir, "manifest.json"),
    serializedManifest,
    "utf-8",
  );

  if (!zip) {
    return { outDir };
  }

  const zipPath = path.join(
    OUTPUT_ROOT,
    `stella-extension-chrome-${version.chromeVersion}.zip`,
  );
  const archive = await createDeterministicZip(outDir);
  await writeFile(zipPath, archive);
  return { outDir, zipPath };
};

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  const runOnce = async () => {
    const result = await buildExtension({
      mode: options.mode,
      zip: options.zip,
    });
    const summary =
      result.zipPath === undefined
        ? result.outDir
        : `${result.outDir} -> ${result.zipPath}`;
    console.log(`Built extension (${options.mode}): ${summary}`);
  };

  await runOnce();

  if (options.watch) {
    let pending: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let rerun = false;

    const trigger = () => {
      if (pending !== null) {
        clearTimeout(pending);
      }
      pending = setTimeout(() => {
        pending = null;
        if (running) {
          rerun = true;
          return;
        }
        running = true;
        runOnce()
          .catch((error: unknown) => {
            console.error("Extension rebuild failed:", error);
          })
          .finally(() => {
            running = false;
            if (rerun) {
              rerun = false;
              trigger();
            }
          });
      }, 100);
    };

    const watchers = [
      watch(path.join(APP_ROOT, "src"), { recursive: true }, trigger),
      watch(PUBLIC_DIR, { recursive: true }, trigger),
    ];
    process.on("SIGINT", () => {
      for (const watcher of watchers) {
        watcher.close();
      }
      process.exit(0);
    });
  }
}
