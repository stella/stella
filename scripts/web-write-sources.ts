import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";

import contractPackage from "../packages/api-contract/package.json" with { type: "json" };
import { isMutationQueryCensusSource } from "./mutation-query-census";

const ROOT = path.resolve(import.meta.dir, "..");
const WEB_SOURCES = "apps/web/src/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}";

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf-8");

/** The contract modules, whose constants name some of the auth routes. */
const contractModules = () =>
  new Map(
    Object.entries(contractPackage.exports).map(([name, source]) => {
      const file = path.posix.join("packages/api-contract", source);
      return [
        path.posix.join(contractPackage.name, name),
        { file, text: read(file) },
      ];
    }),
  );

/** The files of the web app `inspectWebWrites` reads. */
export const webWriteSources = () => {
  const files = [...new Bun.Glob(WEB_SOURCES).scanSync({ cwd: ROOT })].toSorted(
    compareCodeUnit,
  );
  return {
    sources: files
      .filter(isMutationQueryCensusSource)
      .map((file) => ({ file, text: read(file) })),
    fixtures: new Map(
      files
        .filter((file) => !isMutationQueryCensusSource(file))
        .map((file) => [file, () => read(file)]),
    ),
    packages: contractModules(),
  };
};
