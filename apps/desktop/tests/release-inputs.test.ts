import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, mergeConfig } from "vite";
import type { Plugin, UserConfig } from "vite";

import { filesOutsideRebuildPaths } from "../../../scripts/desktop-rebuild-paths";
import desktopManifest from "../package.json";
import desktopViteConfig from "../vite.config";

/**
 * A release carries the previous desktop build forward when nothing under
 * `rebuild_paths` in `scripts/detect-desktop-release-changes.sh` changed. The
 * windows bundle workspace code from outside `apps/desktop`, so every
 * workspace file they are built from must fall under one of those paths. The
 * sidecar's files are checked in
 * `packages/agent-engine/scripts/build-sidecar.test.ts`.
 */

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

// Installed packages import no workspace file, so none is read.
const external = (id: string, _importer: unknown, isResolved: boolean) =>
  isResolved && id.split(/[\\/]/u).includes("node_modules");

/**
 * Adds every file a plugin reports while it transforms a module: what Tailwind
 * scans, what a stylesheet or page refers to (inlined or not) and what a
 * worker's own build reads. A build's plugins cannot read that list back, so
 * each report is noted here.
 */
const recordReportedFiles = (plugin: Plugin, files: Set<string>) => {
  const { transform } = plugin;
  if (transform === undefined) {
    return;
  }
  const original =
    typeof transform === "function" ? transform : transform.handler;
  const handler: typeof original = async function handler(...args) {
    const report = this.addWatchFile.bind(this);
    this.addWatchFile = (file) => {
      files.add(file);
      report(file);
    };
    return await original.apply(this, args);
  };
  plugin.transform =
    typeof transform === "function" ? handler : { ...transform, handler };
};

/** Every file a build with this config reads, less the installed packages. */
const bundledFiles = async (config: UserConfig) => {
  const files = new Set<string>();
  const collect: Plugin = {
    name: "collect-bundled-files",
    configResolved({ plugins }) {
      for (const plugin of plugins) {
        recordReportedFiles(plugin, files);
      }
    },
    generateBundle() {
      for (const id of this.getModuleIds()) {
        files.add(id.split("?").at(0) ?? id);
      }
    },
  };
  await build(
    mergeConfig(config, {
      build: {
        minify: false,
        reportCompressedSize: false,
        rolldownOptions: { external },
        write: false,
      },
      configFile: false,
      logLevel: "silent",
      plugins: [collect],
      worker: { rolldownOptions: { external } },
    }),
  );
  // Left out: virtual modules, which are no files, and the folders Tailwind
  // reports as globs, whose files it reports one by one as well.
  return [...files].filter(
    (file) => path.isAbsolute(file) && !file.includes("*"),
  );
};

/** The Vite config and the workspace files it takes build options from. */
const configFiles = async () => {
  const { dependencies, devDependencies } = desktopManifest;
  const built = await Bun.build({
    entrypoints: [path.join(DESKTOP_ROOT, "vite.config.ts")],
    external: Object.entries({ ...dependencies, ...devDependencies }).flatMap(
      ([name, version]) => (version.startsWith("workspace:") ? [] : [name]),
    ),
    metafile: true,
    target: "bun",
  });
  return Object.keys(built.metafile?.inputs ?? {}).map((input) =>
    path.resolve(process.cwd(), input),
  );
};

/** One small window that reaches a file in each way a window can. */
const WINDOW = {
  "dot.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
  "imported.css": ".imported { color: red; }",
  "index.html":
    '<link rel="stylesheet" href="/style.css"><script type="module" src="/main.ts"></script><img alt="" src="/picture.svg">',
  "main.ts":
    'import "./part";\nnew Worker(new URL("./worker.ts", import.meta.url), { type: "module" });',
  "part.ts": "console.log(1);",
  "picture.svg": '<svg xmlns="http://www.w3.org/2000/svg" id="picture"/>',
  "scanned.txt": "flex",
  "style.css":
    '@import "./imported.css";\n@source "./scanned.txt";\n@tailwind utilities;\n.dot { background: url("./dot.svg"); }',
  "worker-part.ts": "export const part = 2;",
  "worker.ts": 'import { part } from "./worker-part";\npostMessage(part);',
} as const;

test("a file is found whichever way it reaches a window", async () => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "stella-release-inputs-")),
  );
  try {
    for (const [name, content] of Object.entries(WINDOW)) {
      writeFileSync(path.join(root, name), content);
    }
    const files = await bundledFiles({
      ...desktopViteConfig,
      build: {
        ...desktopViteConfig.build,
        rolldownOptions: { input: path.join(root, "index.html") },
      },
      root,
    });
    // No rebuild path covers the folder, so each file must be named.
    expect(
      filesOutsideRebuildPaths({ files, rootDir: REPO_ROOT }).map((file) =>
        path.basename(file),
      ),
    ).toEqual(Object.keys(WINDOW).toSorted());
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("a release rebuilds the desktop for every workspace file its windows bundle", async () => {
  const files = await bundledFiles(desktopViteConfig);
  // One file of each kind: a page, a view, a shared component, a font and a
  // file that is only scanned for class names.
  for (const file of [
    "apps/desktop/src/mainview/pdf-sign-dialog.html",
    "apps/desktop/src/mainview/App.tsx",
    "packages/ui/src/components/button.tsx",
    "packages/brand/src/fonts/dm-sans-latin-wght-normal.woff2",
    "packages/decision-reader/src/lead-text.tsx",
  ]) {
    expect(files).toContain(path.join(REPO_ROOT, file));
  }
  expect(filesOutsideRebuildPaths({ files, rootDir: REPO_ROOT })).toEqual([]);
});

test("a release rebuilds the desktop for the build options its windows share", async () => {
  const files = await configFiles();
  expect(files).toContain(
    path.join(REPO_ROOT, "packages/scripts/src/react-compiler-options.ts"),
  );
  expect(filesOutsideRebuildPaths({ files, rootDir: REPO_ROOT })).toEqual([]);
});
