#!/usr/bin/env bun
// Binds the capability shards to the source they were exported from.
//
// The shards under packages/cli/capabilities are derived and ignored by Git, so
// a checkout keeps whatever an earlier export left there. CLI registry codegen
// projects them into committed files (the tool reference, the agent skill);
// shards exported before a merge or an edit would rewrite those files from the
// old source. `--stamp`, run right after every export into the repository's
// shard directory, records a hash of the export's tracked inputs; without it,
// the script refuses unless the inputs still hash to the stamp. The input set
// is the capability-catalog generator's own inputs minus every generator's outputs, which later generators rewrite
// without changing what the export reads; the bytes hashed are the working
// tree's, so an edit, a merge or a deleted handler all change the hash.

import { panic } from "better-result";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { createSha256 } from "@stll/sha256/bun";

import { CI_GENERATED_OUTPUTS } from "../packages/scripts/src/generated-files";
import {
  generatedInputGit,
  generatedInputTreeHash,
} from "../packages/scripts/src/generated-input-identity";
import { generatedFileHash } from "../packages/scripts/src/prepared-generated-sources";
import {
  effectiveGeneratorInputs,
  GENERATORS,
  matchesGeneratedGlob,
} from "./generated-files";

const CATALOG_GENERATOR_ID = "capability-catalog";
const [CATALOG_INPUT_STAMP] = CI_GENERATED_OUTPUTS.capabilityCatalog;

type CatalogInputHashOptions = {
  root: string;
  inputs: readonly string[];
  derivedOutputs: readonly string[];
};

export const catalogInputHash = ({
  root,
  inputs,
  derivedOutputs,
}: CatalogInputHashOptions): string => {
  const unread = new Set(
    generatedInputGit({ root, args: ["ls-files", "-z"], onFailure: panic })
      .split("\0")
      .filter(
        (file) =>
          file !== "" &&
          (!inputs.some((glob) => matchesGeneratedGlob(glob, file)) ||
            derivedOutputs.some((glob) => matchesGeneratedGlob(glob, file))),
      ),
  );
  return generatedInputTreeHash({
    root,
    toolchain: { bun: Bun.version },
    generatedOutputs: "exclude",
    excluded: unread,
    createHasher: createSha256,
    hashFile: generatedFileHash,
    onFailure: panic,
  });
};

// The dynamic read is the plain-text stamp, never repository Markdown.
export const CI_MARKDOWN_READER_INPUTS = [] as const;

export type CatalogFreshness =
  { status: "fresh" } | { status: "unstamped" } | { status: "stale" };

type CatalogFreshnessOptions = CatalogInputHashOptions & { stamp: string };

export const capabilityCatalogFreshness = ({
  stamp,
  ...options
}: CatalogFreshnessOptions): CatalogFreshness => {
  const stampPath = path.join(options.root, stamp);
  if (!existsSync(stampPath)) {
    return { status: "unstamped" };
  }
  return readFileSync(stampPath, "utf-8").trim() === catalogInputHash(options)
    ? { status: "fresh" }
    : { status: "stale" };
};

export const writeCatalogInputStamp = ({
  stamp,
  ...options
}: CatalogFreshnessOptions): void => {
  const stampPath = path.join(options.root, stamp);
  mkdirSync(path.dirname(stampPath), { recursive: true });
  writeFileSync(stampPath, `${catalogInputHash(options)}\n`);
};

const repositoryCatalogOptions = (root: string): CatalogFreshnessOptions => {
  const catalog =
    GENERATORS.find(({ id }) => id === CATALOG_GENERATOR_ID) ??
    panic(`Generator ${CATALOG_GENERATOR_ID} is not registered`);
  return {
    root,
    inputs: effectiveGeneratorInputs(catalog),
    derivedOutputs: GENERATORS.flatMap(({ outputs, cacheOutputs = [] }) => [
      ...outputs,
      ...cacheOutputs,
    ]),
    stamp: CATALOG_INPUT_STAMP,
  };
};

if (import.meta.main) {
  const options = repositoryCatalogOptions(
    path.resolve(import.meta.dirname, ".."),
  );
  if (process.argv.includes("--stamp")) {
    writeCatalogInputStamp(options);
    process.exit(0);
  }
  const freshness = capabilityCatalogFreshness(options);
  switch (freshness.status) {
    case "fresh": {
      break;
    }
    case "unstamped":
    case "stale": {
      process.stderr.write(
        "The capability shards were not exported from the current source. Run `bun --cwd=packages/cli run codegen`, which exports them first.\n",
      );
      process.exitCode = 1;
      break;
    }
    default: {
      freshness satisfies never;
      panic("Unknown capability catalog freshness");
    }
  }
}
