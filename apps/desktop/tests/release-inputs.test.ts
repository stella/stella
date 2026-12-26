import tailwindcss from "@tailwindcss/vite";
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, mergeConfig } from "vite";
import type { Plugin, PluginOption, UserConfig } from "vite";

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

type FileReporter = { addWatchFile: (file: string) => void };

const isFileReporter = (context: unknown): context is FileReporter =>
  typeof context === "object" &&
  context !== null &&
  "addWatchFile" in context &&
  typeof context.addWatchFile === "function";

/**
 * Adds every file a plugin reports: what Tailwind scans, what a stylesheet
 * refers to and what a worker's own build reads. A
 * build's plugins cannot read that list back, so each report is noted here.
 * Every function the plugin carries is covered, whichever hook it is.
 */
const recordReportedFiles = (plugin: Plugin, files: Set<string>) => {
  // One context can serve many calls; it is prepared once.
  const prepared = new WeakSet<FileReporter>();
  const recording = (hook: unknown) =>
    typeof hook === "function"
      ? function record(this: unknown, ...args: unknown[]): unknown {
          if (isFileReporter(this) && !prepared.has(this)) {
            prepared.add(this);
            const report = this.addWatchFile.bind(this);
            this.addWatchFile = (file) => {
              files.add(file);
              report(file);
            };
          }
          return Reflect.apply(hook, this, args);
        }
      : null;
  for (const name of Object.keys(plugin)) {
    const hook: unknown = Reflect.get(plugin, name);
    const direct = recording(hook);
    if (direct !== null) {
      Reflect.set(plugin, name, direct);
    } else if (typeof hook === "object" && hook !== null && "handler" in hook) {
      const handler = recording(hook.handler);
      if (handler !== null) {
        Reflect.set(plugin, name, { ...hook, handler });
      }
    }
  }
};

/** Copies, so that recording one build leaves the config's plugins as they are. */
const copyPlugins = async (option: PluginOption): Promise<Plugin[]> => {
  const plugin = await option;
  if (Array.isArray(plugin)) {
    return (await Promise.all(plugin.map(copyPlugins))).flat();
  }
  return plugin ? [{ ...plugin }] : [];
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
    generateBundle(_options, bundle) {
      for (const id of this.getModuleIds()) {
        files.add(id.split("?").at(0) ?? id);
      }
      for (const output of Object.values(bundle)) {
        if (output.type === "asset") {
          for (const original of output.originalFileNames) {
            files.add(path.resolve(config.root ?? "", original));
          }
        }
      }
    },
  };
  await build(
    mergeConfig(
      { ...config, plugins: await copyPlugins(config.plugins) },
      {
        build: {
          // No plugin reports an image that a page inlines; an emitted one names
          // its file.
          assetsInlineLimit: 0,
          minify: false,
          reportCompressedSize: false,
          rolldownOptions: { external },
          write: false,
        },
        configFile: false,
        logLevel: "silent",
        plugins: [collect],
        worker: { rolldownOptions: { external } },
      },
    ),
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

/**
 * One small window that reaches a file in each way a window can. Tailwind scans
 * only the named file, or it would report the whole folder.
 */
const WINDOW = {
  "dot.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
  "imported.css": ".imported { color: red; }",
  "index.html":
    '<link rel="stylesheet" href="/style.css"><script type="module" src="/main.ts"></script><img alt="" src="/picture.svg">',
  "loaded-worker-part.ts": "export const loaded = 3;",
  "loaded-worker.ts":
    'import { loaded } from "./loaded-worker-part";\npostMessage(loaded);',
  "main.ts":
    'import "./part";\nimport LoadedWorker from "./loaded-worker?worker";\nnew LoadedWorker();\nnew Worker(new URL("./worker.ts", import.meta.url), { type: "module" });',
  "part.ts": "console.log(1);",
  "picture.svg": '<svg xmlns="http://www.w3.org/2000/svg" id="picture"/>',
  "reported-at-start.txt": "",
  "reported-on-load.txt": "",
  "reported-on-resolve.txt": "",
  "scanned.txt": "flex",
  "style.css":
    '@import "./imported.css";\n@source "./scanned.txt";\n@tailwind utilities source(none);\n.dot { background: url("./dot.svg"); }',
  "worker-part.ts": "export const part = 2;",
  "worker.ts": 'import { part } from "./worker-part";\npostMessage(part);',
} as const;

const BUILD_TIMEOUT_MS = 30_000;

/** Reports a file from each other kind of hook, before Vite's own plugins. */
const reportFromOtherHooks = (root: string): Plugin => ({
  enforce: "pre",
  buildStart() {
    this.addWatchFile(path.join(root, "reported-at-start.txt"));
  },
  load: {
    handler() {
      this.addWatchFile(path.join(root, "reported-on-load.txt"));
    },
  },
  name: "report-from-other-hooks",
  resolveId() {
    this.addWatchFile(path.join(root, "reported-on-resolve.txt"));
  },
});

// timeout: runs a real Vite build.
test(
  "a file is found whichever way it reaches a window",
  async () => {
    const root = realpathSync(
      mkdtempSync(path.join(tmpdir(), "stella-release-inputs-")),
    );
    try {
      for (const [name, content] of Object.entries(WINDOW)) {
        writeFileSync(path.join(root, name), content);
      }
      const files = await bundledFiles({
        plugins: [tailwindcss(), reportFromOtherHooks(root)],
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
  },
  BUILD_TIMEOUT_MS,
);

// timeout: bundles every window; 1 s idle, 9 s on a busy machine.
test(
  "a release rebuilds the desktop for every workspace file its windows bundle",
  async () => {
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
  },
  BUILD_TIMEOUT_MS,
);

test("a release rebuilds the desktop for the build options its windows share", async () => {
  const files = await configFiles();
  expect(files).toContain(
    path.join(REPO_ROOT, "packages/scripts/src/react-compiler-options.ts"),
  );
  expect(filesOutsideRebuildPaths({ files, rootDir: REPO_ROOT })).toEqual([]);
});
