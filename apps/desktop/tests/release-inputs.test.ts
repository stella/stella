import { expect, test } from "bun:test";
import path from "node:path";
import { build, mergeConfig } from "vite";
import type { Plugin } from "vite";

import { filesOutsideRebuildPaths } from "../../../scripts/desktop-rebuild-paths";
import desktopManifest from "../package.json";
import desktopViteConfig from "../vite.config";

/**
 * A release carries the previous desktop build forward when nothing under
 * `rebuild_paths` in `scripts/detect-desktop-release-changes.sh` changed. The
 * windows bundle workspace code from outside `apps/desktop`, so every
 * workspace file they are built from must fall under one of those paths. The
 * files Tailwind scans are checked in `desktop-styles.test.ts`, the sidecar's
 * in `packages/agent-engine/scripts/build-sidecar.test.ts`.
 */

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const isInstalled = (file: string) =>
  file.split(/[\\/]/u).includes("node_modules");

/** Every file the windows' own bundler reads, less the installed packages. */
const windowFiles = async () => {
  const files = new Set<string>();
  const collect: Plugin = {
    name: "collect-window-files",
    generateBundle(_options, bundle) {
      for (const id of this.getModuleIds()) {
        const file = id.split("?").at(0) ?? id;
        // Virtual modules (the inline scripts' proxies, helpers) are no files.
        if (path.isAbsolute(file)) {
          files.add(file);
        }
      }
      for (const output of Object.values(bundle)) {
        if (output.type === "asset") {
          for (const original of output.originalFileNames) {
            files.add(path.resolve(desktopViteConfig.root ?? "", original));
          }
        }
      }
    },
  };
  await build(
    mergeConfig(desktopViteConfig, {
      build: {
        minify: false,
        reportCompressedSize: false,
        rolldownOptions: {
          // Installed packages import no workspace file, so none is read.
          external: (id: string, _importer: unknown, isResolved: boolean) =>
            isResolved && isInstalled(id),
        },
        write: false,
      },
      configFile: false,
      logLevel: "silent",
      plugins: [collect],
    }),
  );
  return files;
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

test("a release rebuilds the desktop for every workspace file its windows bundle", async () => {
  const files = await windowFiles();
  // One file of each kind: a page, a view, a shared component and a font.
  for (const file of [
    "apps/desktop/src/mainview/pdf-sign-dialog.html",
    "apps/desktop/src/mainview/App.tsx",
    "packages/ui/src/components/button.tsx",
    "packages/brand/src/fonts/dm-sans-latin-wght-normal.woff2",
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
