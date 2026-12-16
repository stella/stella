#!/usr/bin/env bun
// An online migration entry is `finalized` only once the promoted release
// carries it unchanged, and a finalized index never becomes pending again (see
// online-migration-lifecycle.ts). Reads the entry modules, the promoted release
// from the publication manifest, that release's tag from git and, with
// `--base <ref>`, the entry registry here and where the branch left the base.
// `generate-online-migration-entries.ts --check` proves the registry is fresh.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ledgerMergeBase, readFileAtCommit } from "./ledger-membership";
import {
  ENTRY_REGISTRY_FILE,
  parseEntryRegistry,
} from "./online-migration-entry-registry";
import {
  lapsedExemptions,
  lifecycleFindings,
  lifecycleRegressions,
} from "./online-migration-lifecycle";
import type { LifecycleEntry } from "./online-migration-lifecycle";
import { readableReleaseTag } from "./release-tag";
import { resolvePromotedRelease } from "./resolve-promoted-release";

const ENTRY_DIRECTORY = "apps/api/src/db/online-migration-entries";
const MANIFEST = "apps/landing/src/data/changelog-release-dates.json";
const EXEMPTIONS = "scripts/online-migration-lifecycle-exemptions.json";

const git = (args: string[]) =>
  Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });

const fail = (message: string): never => {
  process.stderr.write(`online migration lifecycle: ${message}\n`);
  process.exit(1);
};

const release = resolvePromotedRelease(
  JSON.parse(readFileSync(MANIFEST, "utf-8")),
).match({
  ok: (tag) => tag,
  err: (error) => fail(error.message),
});

const tagRef = readableReleaseTag(release).match({
  ok: (ref) => ref,
  err: fail,
});

const entries: LifecycleEntry[] = readdirSync(ENTRY_DIRECTORY)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
  .toSorted()
  .map((file) => {
    const entryPath = path.posix.join(ENTRY_DIRECTORY, file);
    return { path: entryPath, text: readFileSync(entryPath, "utf-8") };
  });

const parsedExemptions: unknown = JSON.parse(readFileSync(EXEMPTIONS, "utf-8"));
const exemptionEntries: unknown =
  typeof parsedExemptions === "object" &&
  parsedExemptions !== null &&
  "entries" in parsedExemptions
    ? parsedExemptions.entries
    : undefined;
if (typeof exemptionEntries !== "object" || exemptionEntries === null) {
  fail(`${EXEMPTIONS} must hold an "entries" object`);
}
const exemptions: Record<string, string> = Object.fromEntries(
  Object.entries(exemptionEntries ?? {}).map(([entry, reason]) => [
    entry,
    typeof reason === "string" ? reason : "",
  ]),
);

const readAtRelease = (entryPath: string) => {
  const shown = git(["show", `${tagRef}:${entryPath}`]);
  return shown.exitCode === 0 ? shown.stdout.toString() : undefined;
};

// `--write` drops the exemptions the promoted release has made unnecessary,
// the one finding a rewrite settles without a person, then checks the rest.
const pruneLapsed = (all: Record<string, string>) => {
  const lapsed = new Set(
    lapsedExemptions({ entries, readAtRelease, exemptions: all }),
  );
  if (lapsed.size === 0) {
    return all;
  }
  const kept = Object.fromEntries(
    Object.entries(all).filter(([entry]) => !lapsed.has(entry)),
  );
  writeFileSync(EXEMPTIONS, `${JSON.stringify({ entries: kept }, null, 2)}\n`);
  for (const entry of lapsed) {
    process.stdout.write(
      `online migration lifecycle: ${release} carries ${entry}; removed its exemption\n`,
    );
  }
  return kept;
};

const regressionsSince = (baseRef: string): string[] => {
  const repoRoot = process.cwd();
  const mergeBase = ledgerMergeBase({ repoRoot, baseRef });
  const base = readFileAtCommit({
    repoRoot,
    commit: mergeBase,
    file: ENTRY_REGISTRY_FILE,
  });
  // A merge base from before the registry recorded nothing to compare with.
  return base === null
    ? []
    : lifecycleRegressions({
        base: parseEntryRegistry(base, `${mergeBase}:${ENTRY_REGISTRY_FILE}`),
        head: parseEntryRegistry(
          readFileSync(ENTRY_REGISTRY_FILE, "utf-8"),
          ENTRY_REGISTRY_FILE,
        ),
      });
};

const baseFlag = process.argv.indexOf("--base");
const baseRef = baseFlag === -1 ? undefined : process.argv[baseFlag + 1];
if (baseFlag !== -1 && baseRef === undefined) {
  fail("--base takes a ref");
}

const findings = [
  ...lifecycleFindings({
    entries,
    release,
    exemptions: process.argv.includes("--write")
      ? pruneLapsed(exemptions)
      : exemptions,
    readAtRelease,
  }),
  ...(baseRef === undefined ? [] : regressionsSince(baseRef)),
];
if (findings.length > 0) {
  fail(`\n  ${findings.join("\n  ")}`);
}
process.stdout.write(
  `online migration lifecycle: ${String(entries.length)} entries agree with ${release}\n`,
);
