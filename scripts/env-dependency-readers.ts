#!/usr/bin/env bun
/**
 * Schema keys that an installed dependency reads from the environment by
 * name, so no stella source looks them up. `env:check` verifies each npm
 * citation against the install and each crate citation against its
 * Cargo.lock pin; run directly, this module also reads the unpacked crate
 * source, which only exists where `cargo fetch` ran. This module imports no
 * packages so a CI job with only Bun can run that mode.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  closingBraces,
  hasTestOnlyAttribute,
  maskRust,
  rustProductionCode,
  testSpans,
} from "./rust-source-mask";

/** `file` is relative to the installed package or unpacked crate root. */
export type DependencyEnvReader =
  | {
      readonly type: "npm";
      readonly package: string;
      readonly version: string;
      readonly file: string;
    }
  | {
      readonly type: "crate";
      readonly crate: string;
      readonly version: string;
      /** The repository Cargo.lock that pins the crate. */
      readonly lockfile: string;
      readonly file: string;
    };

type CrateEnvReader = Extract<DependencyEnvReader, { type: "crate" }>;

export const DEPENDENCY_ENV_READERS = {
  // The desktop's Linux log and local-store directories come from
  // dirs::state_dir().
  XDG_STATE_HOME: {
    type: "crate",
    crate: "dirs",
    version: "7.0.0",
    lockfile: "apps/desktop/src-tauri/Cargo.lock",
    file: "src/lin.rs",
  },
} as const satisfies Record<string, DependencyEnvReader>;

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const CRATES_IO_SOURCE =
  "registry+https://github.com/rust-lang/crates.io-index";

export type RustEnvLookups =
  | { type: "names"; names: readonly string[] }
  | { type: "unparseable"; line: number };

const RUST_ENV_LOOKUP_PATTERN =
  /\b(?:env\s*::\s*var(?:_os)?\s*\(|(?:option_)?env\s*!\s*\()/gu;
const RUST_ENV_NAME_ARGUMENT_PATTERN = /^\s*"([A-Z][A-Z0-9_]*)"/u;
const RUST_IDENTIFIER_ARGUMENT_PATTERN = /^\s*([A-Za-z_]\w*)\s*\)/u;
// Literals are blanked in production code, so a constant's initializer is
// read from the source text after the `=`.
const RUST_STR_CONSTANT_PATTERN =
  /\b(?:const|static)\s+([A-Z][A-Z0-9_]*)\s*:\s*&(?:'static\s+)?str\s*=/gu;
const RUST_KEY_INITIALIZER_PATTERN = /^\s*"([A-Z][A-Z0-9_]*)"\s*;/u;
const RUST_STR_PARAMETER_FN_PATTERN =
  /\bfn\s+([a-z_][a-z0-9_]*)\s*\(\s*([a-z_][a-z0-9_]*)\s*:\s*&(?:'\w+\s+)?str\s*\)[^{;]*\{/gu;
const RUST_FN_PATTERN = /\bfn\s[^{;]*\{/gu;
const RUST_USE_PATTERN = /\buse\b([^;]*);/gu;
const RUST_CHILD_MODULE_PATTERN = /\bmod\s+([a-z_][a-z0-9_]*)\b/gu;

/** Where a Rust file sits in its crate, and the helpers that crate declares. */
export type RustLookupScope = {
  /** This file's module path, `crate::a::b`. */
  readonly module: string;
  /** Helper functions by path within this file's crate, `crate::a::name`. */
  readonly helpers: ReadonlySet<string>;
};

type RustSource = {
  readonly code: string;
  readonly text: string;
  readonly braces: ReadonlyMap<number, number>;
};

/** The `{ ... }` spans of functions around `offset`, innermost last. */
const enclosingFunctions = ({ code, braces }: RustSource, offset: number) =>
  [...code.matchAll(RUST_FN_PATTERN)].flatMap((match) => {
    const open = match.index + match[0].length - 1;
    const close = braces.get(open);
    return close !== undefined && open < offset && offset < close
      ? [{ header: match.index }]
      : [];
  });

/** Module-level `const NAME: &str = "KEY";` in production code. */
const rustStrConstants = (source: RustSource) => {
  const constants = new Map<string, string>();
  for (const match of source.code.matchAll(RUST_STR_CONSTANT_PATTERN)) {
    const value = RUST_KEY_INITIALIZER_PATTERN.exec(
      source.text.slice(match.index + match[0].length),
    )?.[1];
    const inBlock = [...source.braces].some(
      ([open, close]) => open < match.index && match.index < close,
    );
    if (match[1] !== undefined && value !== undefined && !inBlock) {
      constants.set(match[1], value);
    }
  }
  return constants;
};

/** Whether the function around `offset` binds `name` before it. */
const isShadowed = (source: RustSource, offset: number, name: string) => {
  const header = enclosingFunctions(source, offset).at(-1)?.header;
  return (
    header !== undefined &&
    new RegExp(
      String.raw`\blet\s+[^=;]*\b${name}\b|\b(?:const|static|for)\s+(?:mut\s+)?${name}\b|[(,]\s*(?:mut\s+)?${name}\s*:|\|[^|\n]*\b${name}\b[^|\n]*\|`,
      "u",
    ).test(source.code.slice(header, offset))
  );
};

/** `crate::a::b` with leading `self` and `super` segments resolved. */
const absolutePath = (segments: readonly string[], module: string) => {
  let base = module.split("::");
  let rest = [...segments];
  if (rest[0] === "crate") {
    return rest.join("::");
  }
  if (rest[0] === "self") {
    rest = rest.slice(1);
  }
  while (rest[0] === "super") {
    base = base.slice(0, -1);
    rest = rest.slice(1);
  }
  return [...base, ...rest].join("::");
};

/** Top-level comma-separated items of a `use` tree. */
const splitUseTree = (tree: string) => {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index <= tree.length; index += 1) {
    const character = tree[index];
    if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
    } else if ((character === "," && depth === 0) || character === undefined) {
      items.push(tree.slice(start, index));
      start = index + 1;
    }
  }
  return items.filter((item) => item.trim() !== "");
};

type UseTreeOptions = {
  tree: string;
  prefix: readonly string[];
  module: string;
  uses: Map<string, string>;
};

/** `a :: b ::` as `["a", "b"]`. */
const pathSegments = (text: string) =>
  text
    .split("::")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");

const addUseTree = ({ tree, prefix, module, uses }: UseTreeOptions) => {
  for (const item of splitUseTree(tree)) {
    const open = item.indexOf("{");
    if (open !== -1) {
      addUseTree({
        tree: item.slice(open + 1, item.lastIndexOf("}")),
        prefix: [...prefix, ...pathSegments(item.slice(0, open))],
        module,
        uses,
      });
      continue;
    }
    const [target = "", alias] = item
      .trim()
      .split(" as ")
      .map((part) => part.trim());
    const segments =
      target === "self" ? prefix : [...prefix, ...pathSegments(target)];
    const first = segments.at(0);
    const last = segments.at(-1);
    if (
      (first === "crate" || first === "self" || first === "super") &&
      last !== undefined &&
      last !== "*"
    ) {
      uses.set(alias ?? last, absolutePath(segments, module));
    }
  }
};

/** Local names `use` declarations bring in from this crate, by path. */
const rustUses = (code: string, module: string) => {
  const uses = new Map<string, string>();
  for (const match of code.matchAll(RUST_USE_PATTERN)) {
    addUseTree({
      tree: (match[1] ?? "").replace(/\s+/gu, " "),
      prefix: [],
      module,
      uses,
    });
  }
  return uses;
};

type HelperPathOptions = {
  /** The call's path segments, `["local_store", "name"]`. */
  call: readonly string[];
  code: string;
  module: string;
  uses: ReadonlyMap<string, string>;
};

/** The crate path a call `a::b::name(` refers to, when it resolves. */
const helperPath = ({ call, code, module, uses }: HelperPathOptions) => {
  const [first, ...rest] = call;
  if (first === undefined) {
    return undefined;
  }
  if (first === "crate" || first === "self" || first === "super") {
    return absolutePath(call, module);
  }
  const imported = uses.get(first);
  if (imported !== undefined) {
    return [imported, ...rest].join("::");
  }
  const childModule = [...code.matchAll(RUST_CHILD_MODULE_PATTERN)].some(
    (match) => match[1] === first,
  );
  return rest.length === 0 || childModule
    ? `${module}::${call.join("::")}`
    : undefined;
};

/**
 * Functions whose one `&str` parameter names the variable they look up with
 * `env::var` or `env::var_os`, outside comments and test items.
 */
export const findRustEnvHelpers = (text: string): RustEnvLookups => {
  const production = rustProductionCode(text);
  if (production.type === "unparseable") {
    return production;
  }
  const { code } = production;
  const braces = closingBraces(code);
  const names = [...code.matchAll(RUST_STR_PARAMETER_FN_PATTERN)].flatMap(
    (match) => {
      const [header, name, parameter] = match;
      const open = match.index + header.length - 1;
      const close = braces.get(open);
      if (
        name === undefined ||
        parameter === undefined ||
        close === undefined
      ) {
        return [];
      }
      return new RegExp(
        String.raw`\benv\s*::\s*var(?:_os)?\s*\(\s*${parameter}\s*\)`,
        "u",
      ).test(code.slice(open, close))
        ? [name]
        : [];
    },
  );
  return { type: "names", names };
};

/**
 * Names Rust code looks up with `env::var`, `env::var_os`, `env!`,
 * `option_env!` or a helper of its crate (see {@link findRustEnvHelpers})
 * reached by its own module, a `use` or a `crate::`, `self::` or `super::`
 * path, outside comments and test items. The key is a literal, or a
 * module-level `&str` constant initialized with one that the calling
 * function does not shadow.
 */
/** A crate root with no helpers: only the `env` lookups themselves count. */
const NO_HELPERS: RustLookupScope = { module: "crate", helpers: new Set() };

export const findRustEnvLookups = (
  text: string,
  scope = NO_HELPERS,
): RustEnvLookups => {
  const production = rustProductionCode(text);
  if (production.type === "unparseable") {
    return production;
  }
  const { code } = production;
  const source = { code, text, braces: closingBraces(code) };
  const constants = rustStrConstants(source);
  const uses = rustUses(code, scope.module);
  const helperNames = new Set(
    [...scope.helpers].map((helper) => helper.split("::").at(-1)),
  );
  const helperCall =
    helperNames.size === 0
      ? undefined
      : new RegExp(
          String.raw`(?<![.\w:])((?:[A-Za-z_]\w*\s*::\s*)*)(${[...helperNames].join("|")})\s*\(`,
          "gu",
        );
  const calls = [
    ...code.matchAll(RUST_ENV_LOOKUP_PATTERN),
    ...(helperCall === undefined ? [] : code.matchAll(helperCall)).filter(
      (match) => {
        const resolved = helperPath({
          call: [
            ...(match[1] ?? "").split("::").map((segment) => segment.trim()),
            match[2] ?? "",
          ].filter((segment) => segment !== ""),
          code,
          module: scope.module,
          uses,
        });
        return resolved !== undefined && scope.helpers.has(resolved);
      },
    ),
  ];
  const names = calls.flatMap((match) => {
    const offset = match.index + match[0].length;
    const literal = RUST_ENV_NAME_ARGUMENT_PATTERN.exec(
      text.slice(offset),
    )?.[1];
    const identifier = RUST_IDENTIFIER_ARGUMENT_PATTERN.exec(
      code.slice(offset),
    )?.[1];
    const name =
      literal ??
      (identifier === undefined || isShadowed(source, offset, identifier)
        ? undefined
        : constants.get(identifier));
    return name === undefined ? [] : [name];
  });
  return { type: "names", names };
};

const RUST_SOURCE_ROOT = "/src/";
const RUST_MODULE_DECLARATION_PATTERN =
  /((?:#\s*\[[^\]]*\]\s*)*)(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gu;
const RUST_PATH_ATTRIBUTE_PATTERN = /#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]/u;

/** A Rust file's crate source root and module path, `crate::a::b`. */
export const rustModuleOf = (file: string) => {
  const root = file.indexOf(RUST_SOURCE_ROOT);
  if (root === -1) {
    return undefined;
  }
  const crate = file.slice(0, root + RUST_SOURCE_ROOT.length);
  const segments = file.slice(crate.length).replace(/\.rs$/u, "").split("/");
  const last = segments.at(-1);
  if (
    last === "mod" ||
    (segments.length === 1 && (last === "lib" || last === "main"))
  ) {
    segments.pop();
  }
  return { crate, module: ["crate", ...segments].join("::") };
};

export type RustTestOnlyFiles =
  | { type: "files"; files: ReadonlySet<string> }
  | { type: "unparseable"; file: string; line: number };

/**
 * Rust files compiled only for tests: every module declaration that
 * includes them is test-only (`#[cfg(test)] mod tests;`, also with
 * `#[path]`), or sits in a file that is.
 */
export const rustTestOnlyFiles = (
  sources: ReadonlyMap<string, string>,
): RustTestOnlyFiles => {
  const includes = new Map<string, { parent: string; test: boolean }[]>();
  for (const [file, text] of sources) {
    if (!file.endsWith(".rs")) {
      continue;
    }
    const { code } = maskRust(text);
    const tests = testSpans({ code, integrationTest: false });
    if (tests.type === "unparseable") {
      return { type: "unparseable", file, line: tests.line };
    }
    const directory = path.posix.dirname(file);
    const stem = path.posix.basename(file, ".rs");
    const moduleDirectory = ["lib", "main", "mod"].includes(stem)
      ? directory
      : `${directory}/${stem}`;
    for (const match of code.matchAll(RUST_MODULE_DECLARATION_PATTERN)) {
      const attributes = text.slice(
        match.index,
        match.index + (match[1]?.length ?? 0),
      );
      const explicit = RUST_PATH_ATTRIBUTE_PATTERN.exec(attributes)?.[1];
      const name = match[2] ?? "";
      const children =
        explicit === undefined
          ? [
              `${moduleDirectory}/${name}.rs`,
              `${moduleDirectory}/${name}/mod.rs`,
            ]
          : [path.posix.join(directory, explicit)];
      const test =
        hasTestOnlyAttribute(match[1] ?? "") ||
        tests.spans.some(
          ({ start, end }) => match.index >= start && match.index < end,
        );
      for (const child of children.filter((candidate) =>
        sources.has(candidate),
      )) {
        includes.set(child, [
          ...(includes.get(child) ?? []),
          { parent: file, test },
        ]);
      }
    }
  }
  const files = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [child, parents] of includes) {
      if (
        !files.has(child) &&
        parents.every(({ parent, test }) => test || files.has(parent))
      ) {
        files.add(child);
        changed = true;
      }
    }
  }
  return { type: "files", files };
};

export const isInside = (parent: string, child: string) =>
  child.startsWith(`${parent}${path.sep}`);

type CrateCitationOptions = {
  name: string;
  reader: CrateEnvReader;
  root: string;
};

/** Why the cited Cargo.lock does not pin the crate from crates.io, if it does not. */
export const cratePinFailure = ({
  name,
  reader,
  root,
}: CrateCitationOptions) => {
  const lockfile = path.join(root, reader.lockfile);
  const locked =
    existsSync(lockfile) &&
    readFileSync(lockfile, "utf-8")
      .split("[[package]]")
      .some(
        (entry) =>
          entry.includes(`\nname = "${reader.crate}"\n`) &&
          entry.includes(`\nversion = "${reader.version}"\n`) &&
          entry.includes(`\nsource = "${CRATES_IO_SOURCE}"\n`),
      );
  return locked
    ? undefined
    : `${name}: DEPENDENCY_ENV_READERS cites ${reader.crate}@${reader.version}, which ${reader.lockfile} does not lock from crates.io.`;
};

type CrateSourceFailureOptions = CrateCitationOptions & {
  cargoRegistrySource: string;
};

const crateSourceFailure = ({
  cargoRegistrySource,
  name,
  reader,
  root,
}: CrateSourceFailureOptions) => {
  const pinFailure = cratePinFailure({ name, reader, root });
  if (pinFailure !== undefined) {
    return pinFailure;
  }
  const cited = `${reader.crate}@${reader.version}`;
  const crateRoot = path.join(
    cargoRegistrySource,
    `${reader.crate}-${reader.version}`,
  );
  if (!existsSync(crateRoot)) {
    const manifest = path.posix.join(
      path.posix.dirname(reader.lockfile),
      "Cargo.toml",
    );
    return `${name}: the source of ${cited} is not at ${crateRoot}; run cargo fetch --locked --manifest-path ${manifest}.`;
  }
  const file = path.join(crateRoot, reader.file);
  if (!existsSync(file)) {
    return `${name}: ${cited} has no ${reader.file}.`;
  }
  const resolved = realpathSync(file);
  if (!isInside(realpathSync(crateRoot), resolved)) {
    return `${name}: ${cited} ${reader.file} resolves outside the crate.`;
  }
  const lookups = findRustEnvLookups(readFileSync(resolved, "utf-8"));
  if (lookups.type === "unparseable") {
    return `${name}: ${cited} ${reader.file} has a test item at line ${lookups.line} the scanner cannot parse.`;
  }
  return lookups.names.includes(name)
    ? undefined
    : `${name}: ${cited} ${reader.file} does not look it up.`;
};

type CrateSourceFailuresOptions = {
  cargoRegistrySource: string;
  readers: Readonly<Record<string, DependencyEnvReader>>;
  root: string;
};

/** Crate citations checked against their unpacked sources. */
export const crateSourceFailures = ({
  cargoRegistrySource,
  readers,
  root,
}: CrateSourceFailuresOptions) =>
  Object.entries(readers).flatMap(([name, reader]) => {
    if (reader.type !== "crate") {
      return [];
    }
    const failure = crateSourceFailure({
      cargoRegistrySource,
      name,
      reader,
      root,
    });
    return failure === undefined ? [] : [failure];
  });

/**
 * Where `cargo fetch` unpacks crates.io sources: the one location this mode
 * reads. A checkout without it fails rather than passing unverified.
 */
const cargoRegistrySource = () =>
  path.join(
    process.env["CARGO_HOME"] ?? path.join(homedir(), ".cargo"),
    "registry",
    "src",
    "index.crates.io-1949cf8c6b5b557f",
  );

if (import.meta.main) {
  const failures = crateSourceFailures({
    cargoRegistrySource: cargoRegistrySource(),
    readers: DEPENDENCY_ENV_READERS,
    root: REPO_ROOT,
  });
  for (const failure of failures) {
    console.error(failure);
  }
  if (failures.length === 0) {
    console.log("Every cited crate source looks its key up.");
  } else {
    process.exitCode = 1;
  }
}
