import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";

import {
  listCommitBlobs,
  offlineGitIn,
  readBlobBatch,
} from "../packages/scripts/src/git-objects";
import { BASELINE_PATHS } from "./baseline-paths";
import { checkNetworkSteps } from "./check-ci-network-steps";
import { formatLintCommand } from "./lint-command";
import {
  OUTBOUND_TRANSPORT_CENSUS,
  type OutboundTransportCensusEntry,
} from "./outbound-transport-census";
import {
  isOutboundProductionModule,
  outboundTransportFileProblems,
  outboundTransportReferences,
} from "./outbound-transport-ownership";
import {
  SCRIPT_TEST_INPUTS_PATH,
  scriptTestDeclarationError,
  scriptTestDeclarationsSchema,
  TEST_GLOB,
} from "./script-test-declarations";
import {
  ciShfmtVersion,
  isShellSource,
  readLocalShfmtVersion,
  SHFMT_FLAGS,
  SOURCE_TOOLS_FILE,
} from "./shell-format";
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

const shellFormat = {
  version: readLocalShfmtVersion,
  report: (message: string) => console.warn(message),
  formatted: (file: string, source: string) =>
    Bun.spawnSync(["shfmt", ...SHFMT_FLAGS, "-d", "--filename", `./${file}`], {
      stdin: new TextEncoder().encode(source),
      stdout: "ignore",
      stderr: "inherit",
    }).exitCode === 0,
};

const checkShell = (
  paths: string[],
  read: (file: string) => string | null,
  shell: typeof shellFormat,
) => {
  if (paths.length === 0) {
    return [];
  }
  const wanted = ciShfmtVersion(read(SOURCE_TOOLS_FILE) ?? "");
  const found = shell.version();
  const repair = (files: string[]) =>
    formatLintCommand([
      "shfmt",
      "-w",
      ...SHFMT_FLAGS,
      ...files.map((file) => `./${file}`),
    ]);
  if (found !== wanted) {
    shell.report(
      `pre-push: skipped shell format (needs shfmt ${wanted}, found ${found ?? "none"}). With that version run ${repair(paths)}`,
    );
    return [];
  }
  const dirty = paths.filter(
    (file) => !shell.formatted(file, read(file) ?? panic(`Missing ${file}`)),
  );
  return dirty.length === 0
    ? []
    : [`Check the shell files with ${repair(dirty)} and commit the result.`];
};

// Use Git objects for the sources and their allowances. Neither unstaged edits
// nor a partially staged fix should change the verdict for a pushed commit.
export const pushedGuardErrors = (
  root: string,
  shell = shellFormat,
  transportCensus: readonly OutboundTransportCensusEntry[] = OUTBOUND_TRANSPORT_CENSUS,
): string[] => {
  const git = offlineGitIn(root);
  const text = (args: string[]) => {
    const result = git(args);
    return result.type === "ok"
      ? new TextDecoder().decode(result.output)
      : panic(gitHint(result.detail));
  };
  const head = text(["rev-parse", "HEAD"]).trim();
  const base = text(["merge-base", "origin/main", head]).trim();
  const pairs = text([
    "diff",
    "--no-renames",
    "--name-status",
    "-z",
    base,
    head,
  ]).split("\0");
  const changed: string[] = [];
  const shellFiles: string[] = [];
  const testGlob = new Bun.Glob(TEST_GLOB);
  let checkDeclarations = false;
  // --no-renames represents a move as a deletion and an addition.
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const status = pairs[i];
    const file = pairs[i + 1] ?? panic("Missing changed path");
    changed.push(file);
    if (status !== "D" && isShellSource(file)) {
      shellFiles.push(file);
    }
    if ((status === "A" || status === "D") && testGlob.match(file)) {
      checkDeclarations = true;
    }
  }
  const workflowEdit = changed.some((file) =>
    /^\.github\/(?:workflows|actions|ci-checks)\/|\.sh$/u.test(file),
  );
  const scripts = changed.filter((file) => file.endsWith(".ts"));
  const sources = new Set(changed.filter(isTransferSource));
  const transportSources = changed.filter((file) =>
    isOutboundProductionModule(file),
  );
  if (
    shellFiles.length === 0 &&
    !workflowEdit &&
    scripts.length === 0 &&
    sources.size === 0 &&
    transportSources.length === 0
  ) {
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
  const errors = checkShell(shellFiles, read, shell);
  if (checkDeclarations) {
    const tests = [...files.keys()].filter(
      (file) => testGlob.match(file) && !file.includes("/node_modules/"),
    );
    const ledger =
      read(SCRIPT_TEST_INPUTS_PATH) ??
      panic(`Missing ${SCRIPT_TEST_INPUTS_PATH}`);
    const error = scriptTestDeclarationError(
      tests,
      v.parse(scriptTestDeclarationsSchema, JSON.parse(ledger)),
    );
    if (error !== undefined) {
      errors.push(error);
    }
  }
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
  // The whole census reads every production source, which only CI does. Here
  // each changed source is held to its own entry.
  if (transportSources.length > 0) {
    load(transportSources);
    const entries = new Map<string, OutboundTransportCensusEntry>(
      transportCensus.map((entry) => [entry.path, entry]),
    );
    const problems = transportSources.flatMap((file) => {
      const source = read(file);
      const entry = entries.get(file);
      if (source === null) {
        return entry === undefined ? [] : [`${file}: stale transport entry`];
      }
      return outboundTransportFileProblems(
        file,
        outboundTransportReferences({ file, text: source }),
        entry,
      );
    });
    if (problems.length > 0) {
      pushEach(errors, problems);
      errors.push(
        "Update scripts/outbound-transport-census.ts, commit it and push again.",
      );
    }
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
