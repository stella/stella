import { panic, Result } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { STRUCTURE_FIDELITY_RULES } from "@stll/case-law-parsers/structure-fidelity";
import { sha256Hex } from "@stll/sha256/bun";

const STRUCTURE_FIDELITY_FINDING_KINDS = [
  ...Object.values(STRUCTURE_FIDELITY_RULES),
  "ast-missing",
] as const;

const findingSchema = v.object({
  rule: v.picklist(STRUCTURE_FIDELITY_FINDING_KINDS),
  anchorId: v.string(),
  excerpt: v.string(),
});

export const structureFidelityBaselineSchema = v.object({
  comment: v.string(),
  findings: v.record(v.string(), v.record(v.string(), v.array(findingSchema))),
});

export type StructureFidelityCensus = v.InferOutput<
  typeof structureFidelityBaselineSchema
>["findings"];

export const STRUCTURE_FIDELITY_BASELINE_PATH =
  "apps/api/src/handlers/case-law/ingestion/parsers/structure-fidelity-baseline.json";

// A finding is its fixture, rule and text, counted. The anchor stays in the
// baseline to locate it but is not identity: anchors follow how ingestion
// mints them, and a new minting scheme must not read as new findings.
const countsOf = (census: StructureFidelityCensus) => {
  const counts = new Map<string, number>();
  for (const [adapter, fixtures] of Object.entries(census)) {
    for (const [fixture, findings] of Object.entries(fixtures)) {
      for (const { rule, excerpt } of findings) {
        const identity = JSON.stringify([adapter, fixture, rule, excerpt]);
        counts.set(identity, (counts.get(identity) ?? 0) + 1);
      }
    }
  }
  return counts;
};

type StructureFidelityDriftOptions = {
  actual: StructureFidelityCensus;
  expected: StructureFidelityCensus;
};

export const structureFidelityDrift = ({
  actual,
  expected,
}: StructureFidelityDriftOptions) => {
  const now = countsOf(actual);
  const before = countsOf(expected);
  const added: string[] = [];
  const stale: string[] = [];
  for (const key of new Set([...now.keys(), ...before.keys()])) {
    const current = now.get(key) ?? 0;
    const previous = before.get(key) ?? 0;
    if (current > previous) {
      added.push(`${key}: ${previous} -> ${current}`);
    } else if (current < previous) {
      stale.push(`${key}: ${previous} -> ${current}`);
    }
  }
  return { added, stale };
};

const git = (repositoryRoot: string, args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd: repositoryRoot });
  if (result.exitCode !== 0) {
    return panic(
      `Cannot read structure-fidelity history: ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString().trim();
};

type ReadCommittedBaselineOptions = {
  repositoryRoot: string;
  revision: string;
};

const readCommittedStructureFidelityBaseline = ({
  repositoryRoot,
  revision,
}: ReadCommittedBaselineOptions) => {
  const baselinePath = STRUCTURE_FIDELITY_BASELINE_PATH;
  if (
    git(repositoryRoot, [
      "ls-tree",
      "--name-only",
      revision,
      "--",
      baselinePath,
    ]) === ""
  ) {
    return null;
  }
  return v.parse(
    structureFidelityBaselineSchema,
    JSON.parse(git(repositoryRoot, ["show", `${revision}:${baselinePath}`])),
  );
};

const INGESTION_PATH = "apps/api/src/handlers/case-law/ingestion";
const FIXTURE_ROOTS = [
  `${INGESTION_PATH}/parsers/__fixtures__`,
  `${INGESTION_PATH}/adapters/__fixtures__`,
] as const;

/** A census row read from one recorded file, which its label opens with. */
const RECORDED_DOCUMENT_LABEL =
  /^(?<file>[^\s[\]+]+) \(recorded (?:portal )?document; census metadata\)$/u;

type NewFixtureOptions = { repositoryRoot: string; baseRevision: string };

const GZIP_MAGIC = [0x1f, 0x8b] as const;

/**
 * The hash of what a fixture records: its bytes as served, whether or not the
 * directory stores them compressed. A compressed file that does not open is
 * hashed as it is.
 */
const contentHashOf = (bytes: Uint8Array<ArrayBuffer>): string => {
  if (!GZIP_MAGIC.every((byte, index) => bytes[index] === byte)) {
    return sha256Hex(bytes);
  }
  return sha256Hex(Result.try(() => Bun.gunzipSync(bytes)).unwrapOr(bytes));
};

type ReadBlobsOptions = {
  repositoryRoot: string;
  blobs: ReadonlySet<string>;
};

/** The content hash of every given blob, read through one git process. */
const contentHashesOf = ({
  repositoryRoot,
  blobs,
}: ReadBlobsOptions): ReadonlySet<string> => {
  const result = Bun.spawnSync(["git", "cat-file", "--batch"], {
    cwd: repositoryRoot,
    stdin: new TextEncoder().encode([...blobs, ""].join("\n")),
  });
  if (result.exitCode !== 0) {
    return panic(
      `Cannot read structure-fidelity fixtures: ${result.stderr.toString()}`,
    );
  }
  const output = new Uint8Array(result.stdout);
  const hashes = new Set<string>();
  let offset = 0;
  // Each object is `<id> blob <size>`, a line break, its bytes, a line break.
  for (const blob of blobs) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header = new TextDecoder().decode(output.slice(offset, headerEnd));
    const [id, type, length = ""] = header.split(" ");
    const size = parseIntegerToken(length).unwrapOr(undefined);
    if (id !== blob || type !== "blob" || size === undefined) {
      return panic(`Cannot read structure-fidelity fixture ${blob}: ${header}`);
    }
    const start = headerEnd + 1;
    hashes.add(contentHashOf(output.slice(start, start + size)));
    offset = start + size + 1;
  }
  return hashes;
};

/**
 * Whether a census row reads a fixture file the base revision does not have.
 * A file counts as new only by a name and by a content the base has nowhere
 * among its fixtures, so a page renamed, moved, compressed again or recaptured
 * under its name stays an existing one. A row that names no single file is
 * never new.
 */
const newFixtureReader = ({
  repositoryRoot,
  baseRevision,
}: NewFixtureOptions) => {
  const names = new Set<string>();
  const blobs = new Set<string>();
  let contents: ReadonlySet<string> | undefined;
  const tree = git(repositoryRoot, [
    "ls-tree",
    "-r",
    "-z",
    baseRevision,
    "--",
    INGESTION_PATH,
  ]);
  for (const entry of tree.split("\0")) {
    const [meta = "", file] = entry.split("\t");
    const blob = meta.split(" ").at(2);
    if (file?.includes("/__fixtures__/") && blob !== undefined) {
      names.add(path.basename(file));
      blobs.add(blob);
    }
  }
  return (label: string): boolean => {
    const file = RECORDED_DOCUMENT_LABEL.exec(label)?.groups?.["file"];
    if (file === undefined || names.has(path.basename(file))) {
      return false;
    }
    const recorded = FIXTURE_ROOTS.map((root) =>
      path.join(repositoryRoot, root, file),
    ).filter((candidate) => existsSync(candidate));
    const [only] = recorded;
    if (only === undefined || recorded.length > 1) {
      return false;
    }
    // Read only where a page has a new name, and then once.
    contents ??= contentHashesOf({ repositoryRoot, blobs });
    return !contents.has(contentHashOf(new Uint8Array(readFileSync(only))));
  };
};

type WithoutNewFixturesOptions = NewFixtureOptions & {
  findings: StructureFidelityCensus;
};

/** The findings of the pages the base revision has, which may only shrink. */
const findingsOfExistingFixtures = ({
  findings,
  ...options
}: WithoutNewFixturesOptions): StructureFidelityCensus => {
  const isNew = newFixtureReader(options);
  return Object.fromEntries(
    Object.entries(findings).map(([adapter, fixtures]) => [
      adapter,
      Object.fromEntries(
        Object.entries(fixtures).filter(([label]) => !isNew(label)),
      ),
    ]),
  );
};

type CheckBaselineGrowthOptions = {
  repositoryRoot: string;
  revision: string;
  findings: StructureFidelityCensus;
};

const assertStructureFidelityBaselineShrinks = ({
  repositoryRoot,
  revision,
  findings,
}: CheckBaselineGrowthOptions) => {
  const committed = readCommittedStructureFidelityBaseline({
    repositoryRoot,
    revision,
  });
  if (committed === null) {
    return;
  }
  const { added } = structureFidelityDrift({
    actual: findings,
    expected: committed.findings,
  });
  if (added.length > 0) {
    panic(
      `Structure-fidelity baseline cannot grow against ${revision}:\n${added.join("\n")}`,
    );
  }
};

type CheckBaselineHistoryOptions = {
  repositoryRoot: string;
  baseRevision?: string;
  findings: StructureFidelityCensus;
};

/**
 * HEAD protects edits before commit; the merge base protects committed
 * rewrites. A page recorded since the merge base brings its first findings,
 * each listed in the baseline like any other; the pages the merge base has
 * only lose theirs.
 */
export const assertStructureFidelityBaselineHistory = ({
  repositoryRoot,
  baseRevision = process.env["BASE_SHA"],
  findings,
}: CheckBaselineHistoryOptions) => {
  const revision = git(
    repositoryRoot,
    baseRevision
      ? ["rev-parse", "--verify", `${baseRevision}^{commit}`]
      : ["merge-base", "HEAD", "origin/main"],
  );
  const existing = findingsOfExistingFixtures({
    repositoryRoot,
    baseRevision: revision,
    findings,
  });
  for (const compared of ["HEAD", revision]) {
    assertStructureFidelityBaselineShrinks({
      repositoryRoot,
      findings: existing,
      revision: compared,
    });
  }
};
