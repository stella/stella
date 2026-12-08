#!/usr/bin/env bun
// Binds the capability shards to the source they were exported from.
//
// The shards under packages/cli/capabilities are derived and ignored by Git, so
// a checkout keeps whatever an earlier export left there. CLI registry codegen
// projects them into committed files (the tool reference, the agent skill);
// shards exported before a merge or an edit would rewrite those files from the
// old source. `--export` is the one way to export into the repository's shard
// directory: it hashes the export's tracked inputs before the export runs and
// stamps that hash with a digest of the shards it wrote, so an edit made while
// the export runs leaves the stamp behind the tree. Without a flag, the script
// refuses the shards unless both still match. The input set is the
// capability-catalog generator's own inputs minus every generator's outputs,
// which later generators rewrite without changing what the export reads; the
// bytes hashed are the working tree's, so an edit, a merge or a deleted
// handler (staged or not) all change the hash, and so does a shard edited,
// removed or restored without the export. A source archive or image stage
// has no Git index to inventory the inputs from: there the stamp records
// nothing and the check reports that it cannot compare.

import { panic } from "better-result";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { createSha256 } from "@stll/sha256/bun";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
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
const CATALOG_SHARDS = "packages/cli/capabilities";
const CATALOG_EXPORT = [
  "bun",
  "apps/api/scripts/export-capability-catalog.ts",
  "--catalog-only",
];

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

// The dynamic reads are the plain-text stamp and the shard directory's JSON.
export const CI_MARKDOWN_READER_INPUTS = ["packages/cli/capabilities/**"];

export type CatalogFreshness =
  | { status: "fresh" }
  | { status: "unstamped" }
  | { status: "stale" }
  | { status: "unversioned" };

const hasGitIndex = (root: string) => existsSync(path.join(root, ".git"));

type CatalogFreshnessOptions = CatalogInputHashOptions & {
  stamp: string;
  /** The shard directory, relative to the root. */
  shards: string;
};

const shardDigest = (root: string, shards: string) => {
  const directory = path.join(root, shards);
  const hash = createSha256();
  const files = existsSync(directory)
    ? [...new Bun.Glob("**/*").scanSync({ cwd: directory, onlyFiles: true })]
    : [];
  for (const file of files.toSorted()) {
    hash.update(
      JSON.stringify([
        file,
        generatedFileHash(readFileSync(path.join(directory, file))),
      ]),
    );
  }
  return hash.digest("hex");
};

const catalogStamp = ({ shards, ...options }: CatalogFreshnessOptions) =>
  `${catalogInputHash(options)} ${shardDigest(options.root, shards)}`;

export const capabilityCatalogFreshness = ({
  stamp,
  ...options
}: CatalogFreshnessOptions): CatalogFreshness => {
  if (!hasGitIndex(options.root)) {
    return { status: "unversioned" };
  }
  const stampPath = path.join(options.root, stamp);
  if (!existsSync(stampPath)) {
    return { status: "unstamped" };
  }
  return readFileSync(stampPath, "utf-8").trim() ===
    catalogStamp({ stamp, ...options })
    ? { status: "fresh" }
    : { status: "stale" };
};

type CatalogExportOutcome =
  | { status: "stamped" }
  | { status: "unversioned" }
  | { status: "failed"; exitCode: number };

/**
 * Runs the export and stamps its shards with the inputs hashed before it ran:
 * an input edited while the export reads the tree then no longer matches the
 * working tree, and the check refuses the shards.
 */
export const exportCatalogAndStamp = (
  options: CatalogFreshnessOptions,
  runExport: () => number,
): CatalogExportOutcome => {
  const inputHash = hasGitIndex(options.root)
    ? catalogInputHash(options)
    : null;
  const exitCode = runExport();
  if (exitCode !== 0) {
    return { status: "failed", exitCode };
  }
  if (inputHash === null) {
    return { status: "unversioned" };
  }
  const stampPath = path.join(options.root, options.stamp);
  mkdirSync(path.dirname(stampPath), { recursive: true });
  writeFileSync(
    stampPath,
    `${inputHash} ${shardDigest(options.root, options.shards)}\n`,
  );
  return { status: "stamped" };
};

const UNVERSIONED_NOTE =
  "capability-catalog-freshness: no Git index in this tree (source archive or image stage); the shards are not compared with their inputs.\n";

const repositoryCatalogOptions = (root: string): CatalogFreshnessOptions => {
  const catalog =
    GENERATORS.find(({ id }) => id === CATALOG_GENERATOR_ID) ??
    panic(`Generator ${CATALOG_GENERATOR_ID} is not registered`);
  if (!catalog.outputs.includes(`${CATALOG_SHARDS}/**`)) {
    panic(
      `Generator ${CATALOG_GENERATOR_ID} no longer writes ${CATALOG_SHARDS}`,
    );
  }
  return {
    root,
    inputs: effectiveGeneratorInputs(catalog),
    derivedOutputs: GENERATORS.flatMap(({ outputs, cacheOutputs = [] }) => [
      ...outputs,
      ...cacheOutputs,
    ]),
    stamp: CATALOG_INPUT_STAMP,
    shards: CATALOG_SHARDS,
  };
};

if (import.meta.main) {
  const options = repositoryCatalogOptions(
    path.resolve(import.meta.dirname, ".."),
  );
  if (process.argv.includes("--export")) {
    const outcome = exportCatalogAndStamp(options, () =>
      childExitStatus(
        Bun.spawnSync(CATALOG_EXPORT, {
          cwd: options.root,
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
    );
    switch (outcome.status) {
      case "stamped": {
        break;
      }
      case "unversioned": {
        process.stderr.write(UNVERSIONED_NOTE);
        break;
      }
      case "failed": {
        process.exit(outcome.exitCode);
        break;
      }
      default: {
        outcome satisfies never;
        panic("Unknown capability catalog export outcome");
      }
    }
    process.exit(0);
  }
  const freshness = capabilityCatalogFreshness(options);
  switch (freshness.status) {
    case "fresh": {
      break;
    }
    case "unversioned": {
      process.stderr.write(UNVERSIONED_NOTE);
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
