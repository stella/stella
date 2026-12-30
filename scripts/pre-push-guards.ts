import { panic } from "better-result";
import path from "node:path";

import { pushEach } from "@stll/collections";

import {
  listCommitBlobs,
  offlineGitIn,
  readBlobBatch,
} from "../packages/scripts/src/git-objects";
import { BASELINE_PATHS } from "./baseline-paths";
import { checkNetworkSteps } from "./check-ci-network-steps";
import {
  coveredBySparseCheckout,
  sparseCheckoutProblems,
  sparseCheckouts,
} from "./sparse-checkout-dependencies";
import {
  compareTransferBaseline,
  findTransferReads,
  isTransferSource,
  parseTransferBaseline,
  transferErrors,
} from "./transfer-read-guard";

const gitHint = (detail: string) =>
  `${detail.trim()}\nCould not read the pushed tree or its base. In a shallow clone, deepen the history first. Then run git fetch origin main and push again.`;

// Use Git objects for the sources and their allowances. Neither unstaged edits
// nor a partially staged fix should change the verdict for a pushed commit.
export const pushedGuardErrors = (root: string): string[] => {
  const git = offlineGitIn(root);
  const text = (args: string[]) => {
    const result = git(args);
    return result.type === "ok"
      ? new TextDecoder().decode(result.output)
      : panic(gitHint(result.detail));
  };
  const head = text(["rev-parse", "HEAD"]).trim();
  const base = text(["merge-base", "origin/main", head]).trim();
  const changed = text([
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    base,
    head,
  ]).split("\0");
  const workflowEdit = changed.some((file) =>
    /^\.github\/(?:workflows|actions|ci-checks)\/|\.sh$/u.test(file),
  );
  const scripts = changed.filter((file) => file.endsWith(".ts"));
  const sources = new Set(changed.filter(isTransferSource));
  if (!workflowEdit && scripts.length === 0 && sources.size === 0) {
    return [];
  }

  const tree = listCommitBlobs({ repository: root, revision: head });
  if (tree.type === "failed") {
    return panic(gitHint(tree.detail));
  }
  const files = new Map(tree.blobs.map((blob) => [blob.file, blob]));
  const cache = new Map<string, string>();
  const load = (paths: Iterable<string>) => {
    const blobs = [...new Set(paths)].flatMap((file) => {
      const blob = files.get(file);
      return blob && !cache.has(file) ? [blob] : [];
    });
    const batch = readBlobBatch(blobs, git);
    if (batch.type === "failed") {
      panic(gitHint(batch.detail));
    }
    const decoder = new TextDecoder();
    for (const [file, contents] of batch.contents) {
      cache.set(file, decoder.decode(contents));
    }
  };
  const read = (file: string) => {
    const blob = files.get(file);
    if (!blob) {
      return null;
    }
    if (blob.kind !== "file") {
      return panic(`Expected a regular file at ${file}`);
    }
    if (!cache.has(file)) {
      load([file]);
    }
    return cache.get(file) ?? panic(gitHint(`Missing blob for ${file}`));
  };
  const errors: string[] = [];
  if (workflowEdit || scripts.length > 0) {
    const glob = (pattern: string) => {
      const matcher = new Bun.Glob(pattern);
      return [...files.keys()].filter((file) => matcher.match(file)).toSorted();
    };
    const inputs = {
      workflows: glob(".github/workflows/*.{yml,yaml}"),
      actions: glob(".github/actions/**/action.{yml,yaml}"),
      scripts: glob("**/*.sh"),
    };
    const yaml = [...inputs.workflows, ...inputs.actions];
    load(yaml);
    const checkouts = sparseCheckouts(yaml, read);
    // The network check reads every tracked shell script. A TypeScript edit
    // matters here when a sparse checkout follows that script's imports.
    const listedScripts = new Set(
      checkouts.flatMap(({ listed }) =>
        listed.filter((file) => file.endsWith(".ts")),
      ),
    );
    if (
      workflowEdit ||
      scripts.some((file) =>
        checkouts.some(({ listed }) => coveredBySparseCheckout(file, listed)),
      )
    ) {
      load([
        ...inputs.scripts,
        ...glob("**/package.json"),
        BASELINE_PATHS.ciNetworkSteps,
        ...listedScripts,
      ]);
      const network = checkNetworkSteps(root, { read, glob }, inputs, base);
      pushEach(errors, network.errors);
      pushEach(errors, sparseCheckoutProblems(checkouts, read));
    }
  }
  if (sources.size > 0) {
    const ledger = BASELINE_PATHS.transferRead;
    load([ledger, ...sources]);
    const baseline = parseTransferBaseline(
      read(ledger) ?? panic(`Missing ${ledger}`),
      ledger,
    );
    const found = [...sources].flatMap((file) =>
      findTransferReads(file, read(file) ?? ""),
    );
    pushEach(
      errors,
      transferErrors(
        compareTransferBaseline(
          found,
          baseline.filter((entry) => sources.has(entry.file)),
        ),
      ),
    );
  }
  return errors;
};

if (import.meta.main) {
  const errors = pushedGuardErrors(path.resolve(import.meta.dirname, ".."));
  for (const error of errors) {
    console.error(error);
  }
  if (errors.length > 0) {
    process.exit(1);
  }
}
