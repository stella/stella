/** Which imports of a repository source name no file, and which of those a generator writes. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { GENERATORS, matchesGeneratedGlob } from "./generated-files.ts";

const ROOT = path.join(import.meta.dirname, "..");
const transpiler = new Bun.Transpiler({ loader: "ts" });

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

/** The imports of a module that resolve to no file, repo-relative. */
export const unresolvedSpecifiers = (file: string): string[] => {
  const absolute = path.join(ROOT, file);
  return transpiler
    .scanImports(readFileSync(absolute, "utf-8"))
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
          ROOT,
          path.resolve(path.dirname(absolute), specifier),
        );
      }
      // The API's path alias.
      return specifier.startsWith(API_ALIAS)
        ? `apps/api/src/${specifier.slice(API_ALIAS.length)}`
        : specifier;
    });
};
