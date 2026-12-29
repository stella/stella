import { Result } from "better-result";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { isPathInside, repoRelativePath } from "@stll/portable-path";
import { sha256Hex } from "@stll/sha256/bun";

import { PARSER_VERSION } from "../packages/scripts/src/syntax-tree";
import definitions from "./ratchet-definition-paths.json" with { type: "json" };

const MAX_ENTRIES = 24;
const MAX_BYTES = 4 * 1024 * 1024;
const ENTRY = /^[0-9a-f]{64}\.json$/u;
const root = path.resolve(import.meta.dir, "..");

// The relative import closure has its own completeness test. Also fingerprint
// the actual workspace exports, installed dependencies and native parser Bun
// loaded. A worker can install the same lock in several checkout directories.
const fingerprint = (fallbacks: readonly string[]) => {
  const files = new Set<string>();
  for (const file of Object.keys(createRequire(import.meta.url).cache)) {
    if (!path.isAbsolute(file)) {
      return undefined;
    }
    files.add(file);
  }
  // These are data reads from the measuring checkout even for a base scan:
  // submodule exclusions, package ownership, implicit SET columns and the
  // fallback lists for commits that predate those lists.
  for (const pattern of [
    ...definitions,
    ".gitmodules",
    "package.json",
    "bun.lock",
    "tsconfig.json",
    "bunfig.toml",
    "packages/*/package.json",
    "apps/api/src/db/schema/*.ts",
    ...fallbacks,
  ]) {
    for (const file of new Bun.Glob(pattern).scanSync({
      cwd: root,
      onlyFiles: true,
    })) {
      files.add(path.join(root, file));
    }
  }
  const inputs = [...files]
    .map(
      (file) =>
        [
          isPathInside(root, file) ? repoRelativePath(root, file) : file,
          sha256Hex(readFileSync(file)),
        ] as const,
    )
    .toSorted(([a], [b]) => compareCodeUnit(a, b));
  return sha256Hex(
    JSON.stringify([
      Bun.version,
      Bun.revision,
      process.platform,
      process.arch,
      PARSER_VERSION,
      inputs,
    ]),
  );
};

export const localRatchetInputs = (fallbacks: readonly string[]) => {
  if (process.env["CI"] || process.env["GITHUB_ACTIONS"]) {
    return undefined;
  }
  return Result.try(() => fingerprint(fallbacks)).unwrapOr(undefined);
};

const publish = (directory: string, file: string, contents: string) => {
  if (Buffer.byteLength(contents) > MAX_BYTES) {
    return;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${Bun.randomUUIDv7()}`;
  writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  const entries = readdirSync(directory)
    .filter((name) => ENTRY.test(name))
    .map((name) => path.join(directory, name))
    .map((entry) => ({ entry, time: lstatSync(entry).mtimeMs }))
    .toSorted((a, b) => b.time - a.time);
  for (const { entry } of entries.slice(MAX_ENTRIES)) {
    rmSync(entry, { force: true });
  }
};

type Options<T> = {
  base: string;
  initial: string | undefined;
  inputs: () => string | undefined;
  validate: (raw: unknown) => T | undefined;
  measure: () => T;
};

export const measuredBase = <T>({
  base,
  initial,
  inputs,
  validate,
  measure,
}: Options<T>): T => {
  if (!initial || initial !== inputs()) {
    return measure();
  }
  const home = process.env["XDG_CACHE_HOME"] || path.join(homedir(), ".cache");
  if (!path.isAbsolute(home) || isPathInside(root, home)) {
    return measure();
  }
  const directory = path.join(home, "stella", "ratchet-base");
  const key = sha256Hex(JSON.stringify([base, initial]));
  const file = path.join(directory, `${key}.json`);
  const digest = (body: string) => sha256Hex(`${key}\n${body}`);
  const cached = Result.try(() => {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      return undefined;
    }
    const entry = readFileSync(file, "utf-8");
    const body = entry.slice(65);
    if (!entry.startsWith(`${digest(body)}\n`)) {
      return undefined;
    }
    return { value: validate(JSON.parse(body)) };
  }).unwrapOr(undefined);
  if (cached?.value !== undefined) {
    return cached.value;
  }

  // Only cache I/O is optional. A measurement failure must still fail the run.
  const counted = measure();
  if (initial === inputs()) {
    Result.try(() => {
      const body = JSON.stringify(counted);
      publish(directory, file, `${digest(body)}\n${body}`);
    }).unwrapOr(undefined);
  }
  return counted;
};
