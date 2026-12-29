#!/usr/bin/env bun
// Guard: every package an app renders that ships Tailwind class names is
// scanned by that app's Tailwind entry.
//
// Tailwind only generates utilities for class names it finds in scanned
// files, and its automatic detection skips node_modules and anything outside
// the app. A dependency that styles its own markup with utilities (streamdown's
// code blocks, @stll/ui's components) therefore renders unstyled, or half
// styled where a class happens to appear elsewhere in the app, until its files
// are named by an `@source`. Nothing fails: the page just looks broken.
//
// A package ships Tailwind classes when it depends on `tailwind-merge`,
// `tailwindcss` or `@stll/ui`. Every such package reachable from an app's
// dependencies, following only through class-shipping packages, needs an
// `@source` whose path lies inside the package.
//
// Scanning part of a package is not enough either: a scanned component may keep
// its class names in a module beside it. A file that a scanned file imports by
// a relative path has to be scanned too when it holds a utility that no scanned
// file holds.
//
// A stylesheet that turns detection off (`source(none)`) and names its sources
// file by file belongs to a page drawn from exactly those files, not to the
// app, so the app's dependencies are not its own.

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { compile } from "tailwindcss";
import * as v from "valibot";

import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";

const ROOT = path.resolve(import.meta.dir, "..");

const CLASS_SIGNALS = new Set(["tailwind-merge", "tailwindcss", "@stll/ui"]);

// Tailwind's own build and runtime packages depend on `tailwindcss` without
// rendering any markup.
const TAILWIND_TOOLING = new Set([
  "tailwindcss",
  "@tailwindcss/vite",
  "uniwind",
]);

export type TailwindSourceFinding = {
  entry: string;
  dependency: string;
  message: string;
};

const packageJsonSchema = v.object({
  dependencies: v.optional(v.record(v.string(), v.string())),
  peerDependencies: v.optional(v.record(v.string(), v.string())),
});

type PackageJson = v.InferOutput<typeof packageJsonSchema>;

const readPackageJson = (file: string): PackageJson =>
  v.parse(packageJsonSchema, JSON.parse(readFileSync(file, "utf-8")));

const GLOB_CHARACTERS = ["*", "{", "["];

/** The quoted argument of a `<directive> "<argument>"` line, if it is one. */
const directiveArgument = (
  line: string,
  directive: string,
): string | undefined => {
  const trimmed = line.trim();
  if (!trimmed.startsWith(`${directive} `)) {
    return undefined;
  }
  const rest = trimmed.slice(directive.length).trimStart();
  const quote = rest.at(0);
  if (quote !== '"' && quote !== "'") {
    return undefined;
  }
  const end = rest.indexOf(quote, 1);
  return end === -1 ? undefined : rest.slice(1, end);
};

const realpathOrSelf = (file: string): string =>
  existsSync(file) ? realpathSync(file) : file;

/** Node resolution of `name`'s package directory, starting at `fromDir`. */
const resolvePackageDir = (
  name: string,
  fromDir: string,
  root: string,
): string | undefined => {
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", name, "package.json");
    if (existsSync(candidate)) {
      return realpathSync(path.dirname(candidate));
    }
    if (dir === root || dir === path.dirname(dir)) {
      return undefined;
    }
    dir = path.dirname(dir);
  }
};

const shipsClasses = (pkg: PackageJson): boolean =>
  [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ].some((dep) => CLASS_SIGNALS.has(dep));

/** Each `@source`'s path; `@source not "…"` excludes files, so it has none. */
const sourceArguments = (css: string): string[] =>
  css
    .split("\n")
    .map((line) => directiveArgument(line, "@source"))
    .filter((source): source is string => source !== undefined);

/** The absolute directory each `@source` scans, before its first glob. */
export const readSourceRoots = (entryFile: string, css: string): string[] =>
  sourceArguments(css).map((source) => {
    const segments = source.split("/");
    const firstGlob = segments.findIndex((part) =>
      GLOB_CHARACTERS.some((character) => part.includes(character)),
    );
    const staticPart =
      firstGlob === -1 ? segments : segments.slice(0, firstGlob);
    return realpathOrSelf(
      path.resolve(path.dirname(entryFile), staticPart.join("/")),
    );
  });

const isFile = (file: string): boolean =>
  existsSync(file) && statSync(file).isFile();

/** Whether the stylesheet lists the very files its page is drawn from. */
const namesEveryFile = (entryFile: string, css: string): boolean => {
  const statements = css
    .replaceAll(/\/\*[\s\S]*?\*\//gu, "")
    .split(";")
    .map((statement) => statement.trim());
  const sources = statements.filter((statement) =>
    statement.startsWith("@source"),
  );
  return (
    statements.some((statement) =>
      /^@import\s+["']tailwindcss["']\s+source\(none\)$/u.test(statement),
    ) &&
    sources.length > 0 &&
    sources.every((source) => {
      const file = /^@source\s+["']([^"']+)["']$/u.exec(source)?.[1];
      return (
        file !== undefined &&
        isFile(path.resolve(path.dirname(entryFile), file))
      );
    })
  );
};

/** Class-shipping packages the app renders, by name and real directory. */
const classShippingPackages = (
  appDir: string,
  root: string,
): Map<string, string> => {
  const found = new Map<string, string>();
  const visit = (pkg: PackageJson, fromDir: string) => {
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (found.has(name) || TAILWIND_TOOLING.has(name)) {
        continue;
      }
      const dir = resolvePackageDir(name, fromDir, root);
      if (dir === undefined) {
        continue;
      }
      const dependency = readPackageJson(path.join(dir, "package.json"));
      if (!shipsClasses(dependency)) {
        continue;
      }
      found.set(name, dir);
      visit(dependency, dir);
    }
  };
  visit(readPackageJson(path.join(appDir, "package.json")), appDir);
  return found;
};

export const findUnscannedClassPackages = (
  entryFile: string,
  root: string,
): TailwindSourceFinding[] => {
  const css = readFileSync(entryFile, "utf-8");
  if (namesEveryFile(entryFile, css)) {
    return [];
  }
  let appDir = path.dirname(entryFile);
  while (!existsSync(path.join(appDir, "package.json"))) {
    appDir = path.dirname(appDir);
  }
  const sourceRoots = readSourceRoots(entryFile, css);
  const entry = repoRelativePath(root, entryFile);
  return [...classShippingPackages(appDir, root)]
    .filter(
      ([, dir]) => !sourceRoots.some((source) => isPathInside(dir, source)),
    )
    .map(([dependency]) => ({
      entry,
      dependency,
      message: `${dependency} ships Tailwind class names but no @source in ${entry} scans it, so its markup renders unstyled. Add an @source for its compiled or source files.`,
    }));
};

const MODULE = /\.tsx?$/u;

/** Tests and their fixtures: an app renders none of what they import. */
const TEST_MODULE = /\.(?:fixture|spec|test)\.tsx?$/u;

/** The TypeScript files a source names: a file, a folder or a glob. */
const modulesNamed = (cwd: string, source: string): string[] => {
  const target = statSync(path.resolve(cwd, source), { throwIfNoEntry: false });
  const pattern = target?.isDirectory() ? `${source}/**/*` : source;
  return [...new Bun.Glob(pattern).scanSync({ absolute: true, cwd })]
    .map((file) => path.normalize(file))
    .filter((file) => MODULE.test(file));
};

/** What the `@source`s name, less what an `@source not` leaves out. */
const scannedModules = (entryFile: string, css: string): Set<string> => {
  const cwd = path.dirname(entryFile);
  const excluded = css
    .split("\n")
    .map((line) => directiveArgument(line, "@source not"))
    .filter((source) => source !== undefined)
    .flatMap((source) => modulesNamed(cwd, source));
  return new Set(
    sourceArguments(css).flatMap((source) => modulesNamed(cwd, source)),
  ).difference(new Set(excluded));
};

const transpilers = {
  // A generic arrow (`<T>(value: T) => …`) reads as markup under `tsx`.
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** What a specifier leaves out, in the order a bundler tries it. */
const WEB_ENDINGS = ["", ".tsx", ".ts", "/index.tsx", "/index.ts"];

/** Metro takes a platform's own file first. */
const NATIVE_ENDINGS = [
  "",
  ".ios.tsx",
  ".ios.ts",
  ".native.tsx",
  ".native.ts",
  ...WEB_ENDINGS.slice(1),
];

/** The endings of the app a sheet styles; only a phone's imports `uniwind`. */
const moduleEndings = (css: string): readonly string[] =>
  css
    .split("\n")
    .some((line) => directiveArgument(line, "@import") === "uniwind")
    ? NATIVE_ENDINGS
    : WEB_ENDINGS;

/** The modules `file` imports by a relative path, type-only imports aside. */
const relativeImports = (file: string, endings: readonly string[]): string[] =>
  transpilers[file.endsWith(".tsx") ? "tsx" : "ts"]
    .scanImports(readFileSync(file, "utf-8"))
    .filter(({ path: specifier }) => specifier.startsWith("."))
    .flatMap(({ path: specifier }) => {
      const target = path
        .resolve(path.dirname(file), specifier)
        .replace(/\.js$/u, "");
      return endings
        .map((ending) => `${target}${ending}`)
        .filter((candidate) => MODULE.test(candidate) && isFile(candidate))
        .slice(0, 1);
    });

/**
 * What may be a utility. A lone word (`fixed`, `hidden`, `table`) is left out:
 * in a module it is mostly a value, and it would report files without classes.
 */
const classCandidates = (file: string): string[] =>
  readFileSync(file, "utf-8")
    .split(/[\s"'`]+/u)
    .filter((token) => /^-?[a-z][^;=]*[-:]./u.test(token));

const TAILWIND_THEME = readFileSync(
  path.join(ROOT, "node_modules/tailwindcss/theme.css"),
  "utf-8",
);

/** Theme names that become utilities, such as `--font-sans-bold`. */
const THEME_NAME =
  /--(?:animate|color|container|ease|font|leading|radius|shadow|text|tracking)-[\w-]+(?=:)/gu;

/** Tailwind's theme and the names the app's own sheets add to it. */
const utilitiesSheet = (entryFile: string, css: string): string => {
  const own = css
    .split("\n")
    .map((line) => directiveArgument(line, "@import"))
    .filter((name) => name?.startsWith("."))
    .map((name) => path.resolve(path.dirname(entryFile), name ?? ""))
    .filter(isFile)
    .map((file) => readFileSync(file, "utf-8"));
  const names = new Set(
    [css, ...own].flatMap((sheet) => sheet.match(THEME_NAME) ?? []),
  );
  // Only the names count here, so any value does.
  const added = [...names].map((name) => `${name}: red;`).join(" ");
  return `${TAILWIND_THEME}\n@theme { ${added} }\n@tailwind utilities;`;
};

/** The candidates Tailwind draws something for. */
const utilitiesAmong = async (
  sheet: string,
  candidates: Set<string>,
): Promise<string[]> => {
  const compiler = await compile(sheet);
  let drawn = compiler.build([]);
  return [...candidates].filter((candidate) => {
    const before = drawn;
    drawn = compiler.build([candidate]);
    return drawn !== before;
  });
};

/** Files that scanned files import and that hold utilities no scan finds. */
export const findUnscannedClassModules = async (
  entryFile: string,
  root: string,
): Promise<TailwindSourceFinding[]> => {
  const css = readFileSync(entryFile, "utf-8");
  if (namesEveryFile(entryFile, css)) {
    return [];
  }
  const scanned = scannedModules(entryFile, css);
  const known = new Set([...scanned].flatMap(classCandidates));
  const endings = moduleEndings(css);
  // A set also visits what is added while it is walked.
  const reached = new Set(
    [...scanned].filter((file) => !TEST_MODULE.test(file)),
  );
  for (const file of reached) {
    for (const imported of relativeImports(file, endings)) {
      reached.add(imported);
    }
  }
  const entry = repoRelativePath(root, entryFile);
  const sheet = utilitiesSheet(entryFile, css);
  const findings = await Promise.all(
    [...reached]
      .filter((file) => !scanned.has(file))
      .map(async (file) => {
        const missing = await utilitiesAmong(
          sheet,
          new Set(classCandidates(file).filter((name) => !known.has(name))),
        );
        const dependency = repoRelativePath(root, file);
        return missing.length === 0
          ? []
          : [
              {
                entry,
                dependency,
                message: `a scanned file imports it but no @source in ${entry} scans it, so these classes draw nothing unless the app happens to use them too: ${missing.join(" ")}. Add an @source for it.`,
              },
            ];
      }),
  );
  return findings.flat();
};

const tailwindEntries = (root: string): string[] =>
  trackedPaths(root, { pathspecs: ["apps/**/*.css"] })
    .map((file) => path.join(root, file))
    .filter((file) =>
      readFileSync(file, "utf-8")
        .split("\n")
        .some((line) => directiveArgument(line, "@import") === "tailwindcss"),
    );

if (import.meta.main) {
  const entries = tailwindEntries(ROOT);
  const modules = await Promise.all(
    entries.map(async (entry) => await findUnscannedClassModules(entry, ROOT)),
  );
  const findings = [
    ...entries.flatMap((entry) => findUnscannedClassPackages(entry, ROOT)),
    ...modules.flat(),
  ];
  for (const { entry, dependency, message } of findings) {
    process.stderr.write(`${entry}: ${dependency}: ${message}\n`);
  }
  if (findings.length > 0) {
    process.exitCode = 1;
  } else {
    process.stdout.write(
      "Tailwind sources: every class-shipping dependency and module is scanned.\n",
    );
  }
}
