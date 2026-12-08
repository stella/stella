/**
 * The version of an eval in the results table: a hash of the eval's own
 * source, so a change to its scenarios, fixtures or scoring shows as a new
 * version and not as a trend. Paths are relative to `apps/api`, with forward
 * slashes.
 */
import { Result, TaggedError } from "better-result";
import { existsSync, readFileSync, statSync } from "node:fs";
import nodePath from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

/** Where an eval keeps what it measures with. An import that leaves these
 *  folders is product code: the commit identifies it, not the version. */
const COVERED_ROOTS = [
  "evals/",
  "src/tests/fixtures/",
  "src/tests/helpers/",
] as const;

/**
 * Files every eval runs through that hold no scenario, fixture, criterion or
 * scoring rule. They are left out of the hash, so a change to the runner
 * keeps every version. Their imports are still followed: an eval reaches the
 * judge criteria only through `judge-model.ts`.
 */
export const SHARED_RUNNER_FILES = [
  "evals/lib/harness.ts",
  "evals/lib/run-cost.ts",
  "evals/lib/judge.ts",
  "evals/lib/judge-model.ts",
  "evals/lib/judge-generations.ts",
  "evals/lib/org-model-targets.ts",
  "evals/lib/chat-model-targets.ts",
  "evals/lib/model-turn.ts",
] as const;

const API_ALIAS = "@/api/";

/** The text of a file, or null when there is no such file. */
export type EvalSourceReader = (path: string) => string | null;

export const apiSourceReader =
  (apiRoot: string): EvalSourceReader =>
  (relative) => {
    const absolute = nodePath.join(apiRoot, relative);
    return existsSync(absolute) && statSync(absolute).isFile()
      ? readFileSync(absolute, "utf-8")
      : null;
  };

export class EvalVersionError extends TaggedError("EvalVersionError")<{
  message: string;
}> {}

const coveredTarget = (spec: string, importer: string): string | null => {
  let target: string;
  if (spec.startsWith(API_ALIAS)) {
    target = nodePath.posix.join("src", spec.slice(API_ALIAS.length));
  } else if (spec.startsWith(".")) {
    target = nodePath.posix.join(nodePath.posix.dirname(importer), spec);
  } else {
    return null;
  }
  return COVERED_ROOTS.some((root) => target.startsWith(root)) ? target : null;
};

type SourceFile = { path: string; text: string };

/** Other files, such as a JSON fixture, are hashed and import nothing. */
const SCANNED_LOADERS = [
  { extension: ".tsx", loader: "tsx" },
  { extension: ".ts", loader: "ts" },
] as const;

const readImport = (
  target: string,
  read: EvalSourceReader,
): SourceFile | null => {
  for (const path of [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    `${target}/index.ts`,
  ]) {
    const text = read(path);
    if (text !== null) {
      return { path, text };
    }
  }
  return null;
};

const importsOf = ({ path, text }: SourceFile): string[] => {
  const loader = SCANNED_LOADERS.find(({ extension }) =>
    path.endsWith(extension),
  )?.loader;
  return loader === undefined
    ? []
    : new Bun.Transpiler({ loader })
        .scanImports(text)
        .map((found) => found.path);
};

export const evalVersion = (
  entryFile: string,
  read: EvalSourceReader,
): Result<string, EvalVersionError> => {
  const entryText = read(entryFile);
  if (entryText === null) {
    return Result.err(
      new EvalVersionError({ message: `Cannot read ${entryFile}` }),
    );
  }
  const files = new Map<string, string>();
  const pending: SourceFile[] = [{ path: entryFile, text: entryText }];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file.path)) {
      continue;
    }
    files.set(file.path, file.text);
    for (const spec of importsOf(file)) {
      const target = coveredTarget(spec, file.path);
      if (target === null) {
        continue;
      }
      const imported = readImport(target, read);
      if (imported === null) {
        return Result.err(
          new EvalVersionError({
            message: `Cannot read "${spec}", imported by ${file.path}`,
          }),
        );
      }
      pending.push(imported);
    }
  }
  const hashed = [...files]
    .filter(([path]) => !SHARED_RUNNER_FILES.some((runner) => runner === path))
    .toSorted(([left], [right]) => (left < right ? -1 : 1));
  return Result.ok(sha256Hex(JSON.stringify(hashed)).slice(0, 12));
};
