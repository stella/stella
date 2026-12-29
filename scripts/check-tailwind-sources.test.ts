import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  findUnscannedClassModules,
  findUnscannedClassPackages,
} from "./check-tailwind-sources.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const writeJson = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

// A repo with one app that renders `markdown-ui` (ships utilities through
// tailwind-merge), which in turn renders `nested-ui`; `date-lib` ships none.
const makeRepo = (
  css: string,
  detection = "",
): { root: string; entry: string } => {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "tailwind-sources-")),
  );
  roots.push(root);
  writeJson(path.join(root, "apps/web/package.json"), {
    dependencies: { "date-lib": "1", "markdown-ui": "1", tailwindcss: "4" },
  });
  writeJson(path.join(root, "node_modules/date-lib/package.json"), {});
  writeJson(path.join(root, "node_modules/tailwindcss/package.json"), {});
  writeJson(path.join(root, "node_modules/markdown-ui/package.json"), {
    dependencies: { "nested-ui": "1", "tailwind-merge": "3" },
  });
  writeJson(path.join(root, "node_modules/nested-ui/package.json"), {
    peerDependencies: { tailwindcss: "4" },
  });
  const button = path.join(root, "node_modules/markdown-ui/dist/button.js");
  mkdirSync(path.dirname(button), { recursive: true });
  writeFileSync(button, "");
  const entry = path.join(root, "apps/web/src/app.css");
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, `@import "tailwindcss"${detection};\n${css}`);
  return { root, entry };
};

const unscanned = (css: string, detection?: string): string[] => {
  const { root, entry } = makeRepo(css, detection);
  return findUnscannedClassPackages(entry, root).map(
    (finding) => finding.dependency,
  );
};

test("reports class-shipping dependencies, direct and nested, with no @source", () => {
  expect(unscanned("")).toEqual(["markdown-ui", "nested-ui"]);
});

test("accepts an @source glob inside each package", () => {
  expect(
    unscanned(
      [
        `@source "../../../node_modules/markdown-ui/dist/**/*.js";`,
        `@source "../../../node_modules/nested-ui";`,
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("an @source elsewhere or an excluding @source does not count", () => {
  expect(
    unscanned(
      [
        `@source "../../../node_modules/markdown-ui-extra/**/*.js";`,
        `@source not "../../../node_modules/nested-ui/**";`,
        `@source "../../../node_modules/nested-ui/dist/**/*.js";`,
      ].join("\n"),
    ),
  ).toEqual(["markdown-ui"]);
});

const BUTTON = "../../../node_modules/markdown-ui/dist/button.js";

test("a sheet that names every file it is drawn from answers for those alone", () => {
  expect(unscanned(`@source "${BUTTON}";`, " source(none)")).toEqual([]);
});

test.each([
  ["detection left on", "", `@source "${BUTTON}";`],
  ["no file named", " source(none)", ""],
  ["a folder", " source(none)", `@source "../../../node_modules/markdown-ui";`],
  ["a missing file", " source(none)", `@source "${BUTTON}.map";`],
  [
    "a glob beside a file",
    " source(none)",
    `@source "${BUTTON}"; @source "../../../node_modules/markdown-ui/**/*.js";`,
  ],
  ["a commented-out detection", "; /* source(none) */", `@source "${BUTTON}";`],
])("%s still answers for the whole app", (_case, detection, css) => {
  expect(unscanned(css, detection)).toContain("nested-ui");
});

// A component whose classes live in `button.classes.ts`, beside a type-only
// import and a module that draws nothing.
const unscannedModules = async (css: string) => {
  const { root, entry } = makeRepo(`@theme { --color-brand: #000; }\n${css}`);
  const files = {
    "button.view.tsx": [
      'import { box } from "./button.classes";',
      'import type { Look } from "./look";',
      'import { rows } from "./rows.js";',
      'export const view = <div className="p-2" data-look={rows satisfies Look} />;',
    ],
    "button.classes.ts": [
      'export const box = "p-2 border-2 bg-brand active:opacity-80";',
    ],
    "button.test.tsx": ['import { box } from "./button.classes";'],
    "look.ts": ['export type Look = "size-12" | number;'],
    "rows.ts": ['export const rows = "not-a-class".length;'],
  };
  const dir = path.join(root, "packages/ui/src");
  mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), lines.join("\n"));
  }
  return await findUnscannedClassModules(entry, root);
};

test("what only a test imports needs no @source", async () => {
  expect(
    await unscannedModules('@source "../../../packages/ui/src/*.test.tsx";'),
  ).toEqual([]);
});

const VIEWS = '@source "../../../packages/ui/src/*.view.tsx";';

test("reports a module of classes that a scanned component imports", async () => {
  const findings = await unscannedModules(VIEWS);
  expect(findings.map(({ dependency }) => dependency)).toEqual([
    "packages/ui/src/button.classes.ts",
  ]);
  expect(findings.at(0)?.message).toContain(
    ": border-2 bg-brand active:opacity-80.",
  );
});

test.each([
  [
    "its own @source",
    `${VIEWS}\n@source "../../../packages/ui/src/*.classes.ts";`,
  ],
  ["its folder", '@source "../../../packages/ui/src";'],
])("a module of classes is scanned by %s", async (_case, css) => {
  expect(await unscannedModules(css)).toEqual([]);
});

// `box.view.tsx` imports `./tokens`; `files` says what that can resolve to.
const modulesReached = async (css: string, files: Record<string, string>) => {
  const { root, entry } = makeRepo(css);
  const dir = path.join(root, "packages/ui/src");
  const all = { "box.view.tsx": 'import { box } from "./tokens";', ...files };
  for (const [name, contents] of Object.entries(all)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  const findings = await findUnscannedClassModules(entry, root);
  return findings.map(({ dependency }) =>
    dependency.replace("packages/ui/src/", ""),
  );
};

test.each([
  [
    "a folder's TSX index",
    VIEWS,
    { "tokens/index.tsx": '"border-2"' },
    ["tokens/index.tsx"],
  ],
  [
    "the web's file in a web app",
    VIEWS,
    { "tokens.ts": '"border-2"', "tokens.native.ts": '""' },
    ["tokens.ts"],
  ],
  [
    "the phone's file in a phone app",
    `@import "uniwind";\n${VIEWS}`,
    { "tokens.ts": '""', "tokens.native.ts": '"border-2"' },
    ["tokens.native.ts"],
  ],
  [
    "a file that @source not leaves out",
    '@source "../../../packages/ui/src";\n@source not "../../../packages/ui/src/tokens.ts";',
    { "tokens.ts": '"border-2"' },
    ["tokens.ts"],
  ],
  [
    "a font the app's theme names",
    `@theme { --font-brand: "Brand"; }\n${VIEWS}`,
    { "tokens.ts": '"font-brand"' },
    ["tokens.ts"],
  ],
  ["no lone word", VIEWS, { "tokens.ts": '"fixed"' }, []],
])("reports %s", async (_case, css, files, expected) => {
  expect(await modulesReached(css, files)).toEqual(expected);
});
