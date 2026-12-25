/** Which imports of a repository source name no file, and which of those a generator writes. */
import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { GENERATORS, matchesGeneratedGlob } from "./generated-files.ts";

const ROOT = path.join(import.meta.dirname, "..");
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

const DERIVED_OUTPUTS = GENERATORS.filter(
  ({ outputKind }) => outputKind === "derived",
).flatMap(({ outputs }) => outputs);

export const isDerivedOutput = (target: string) =>
  DERIVED_OUTPUTS.some((glob) =>
    [".ts", ".tsx", ".js", ".json", ""].some((extension) =>
      matchesGeneratedGlob(glob, `${target}${extension}`),
    ),
  );

const API_ALIAS = "@/api/";

/** What a source imports; one that does not parse is named. */
const scanImports = (file: string, text: string) => {
  const loader = /\.[jt]sx$/u.test(file) ? "tsx" : "ts";
  const imports = Result.try(() => transpilers[loader].scanImports(text));
  return Result.isError(imports)
    ? panic(`Cannot parse ${file}`, imports.error)
    : imports.value;
};

/** The imports of a module that resolve to no file, repo-relative. */
export const unresolvedSpecifiers = (file: string, root = ROOT): string[] => {
  const absolute = path.join(root, file);
  return scanImports(file, readFileSync(absolute, "utf-8"))
    .map(({ path: specifier }) => specifier)
    .filter((specifier) => {
      try {
        Bun.resolveSync(specifier, path.dirname(absolute));
        return false;
      } catch {
        return true;
      }
    })
    .map((specifier) => {
      if (specifier.startsWith(".")) {
        return repoRelativePath(
          root,
          path.resolve(path.dirname(absolute), specifier),
        );
      }
      // The API's path alias.
      return specifier.startsWith(API_ALIAS)
        ? `apps/api/src/${specifier.slice(API_ALIAS.length)}`
        : specifier;
    });
};
