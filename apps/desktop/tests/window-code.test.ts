import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

const DESKTOP_ROOT = path.join(import.meta.dir, "..");
const ENTRY_MODULE = "src/mainview/main.tsx";
const SOURCE_SUFFIXES = [".tsx", ".ts", "/index.tsx", "/index.ts"] as const;

const scan = async (modulePath: string) =>
  new Bun.Transpiler({
    loader: modulePath.endsWith(".tsx") ? "tsx" : "ts",
  }).scanImports(await Bun.file(path.join(DESKTOP_ROOT, modulePath)).text());

/** The app module `specifier` names in `importer`; none for a package. */
const appModule = (importer: string, specifier: string) => {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const target = path.posix.join(path.posix.dirname(importer), specifier);
  const suffix = SOURCE_SUFFIXES.find((candidate) =>
    existsSync(path.join(DESKTOP_ROOT, `${target}${candidate}`)),
  );
  return suffix === undefined ? null : `${target}${suffix}`;
};

/** The app modules `entry` loads before it renders, itself included. */
const loadedAtStart = async (entry: string) => {
  const loaded = new Set([entry]);
  // A set visits what is added while it is walked.
  for (const modulePath of loaded) {
    for (const { kind, path: specifier } of await scan(modulePath)) {
      const target =
        kind === "import-statement" ? appModule(modulePath, specifier) : null;
      if (target !== null) {
        loaded.add(target);
      }
    }
  }
  return loaded;
};

// Every window starts from the one entry, so a screen it loads at start is
// code every other window loads for nothing.
test("the shared entry loads no window's screen at start", async () => {
  const screens = (await scan(ENTRY_MODULE)).flatMap(({ kind, path: name }) => {
    const target =
      kind === "dynamic-import" ? appModule(ENTRY_MODULE, name) : null;
    return target === null ? [] : [target];
  });
  expect(screens).toContain("src/mainview/App.tsx");
  expect(screens).toContain("src/clipboard/ClipboardApp.tsx");

  const loaded = await loadedAtStart(ENTRY_MODULE);
  expect(loaded).toContain("src/i18n/index.tsx");
  expect(screens.filter((screen) => loaded.has(screen))).toEqual([]);
  // A screen no longer imported on demand would be missing from the list.
  expect([...loaded].filter((module) => module.endsWith("App.tsx"))).toEqual(
    [],
  );
});

// React keeps a screen back for 300 ms once it has shown a `Suspense`
// fallback, so the entry loads the screen and only then renders it.
test("the shared entry shows a screen as soon as its code is there", async () => {
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the delay shows only in a painted window, after a slow load
  const source = await Bun.file(path.join(DESKTOP_ROOT, ENTRY_MODULE)).text();
  expect(source).not.toMatch(/<Suspense|\blazy\(/u);
});
