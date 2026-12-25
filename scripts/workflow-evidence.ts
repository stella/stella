import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { deriveCapabilityId } from "../apps/api/scripts/lib/capability-catalog";
import { CORE_WORKFLOW } from "../apps/web/e2e/core/workflows";
import {
  missingMutationOutcomes,
  parseMutationMatrix,
  readMutationMatrix,
} from "../packages/scripts/src/chat-matrix-scenarios";
import {
  gitIn,
  listCommitBlobs,
  readRevisionFiles,
} from "../packages/scripts/src/git-objects";
import { parseSource, walk } from "../packages/scripts/src/syntax-tree";
import { treeBaseRevision } from "../packages/scripts/src/tree-base-revision";
import { buildImportGraph } from "./api-test-impact";
import { catalogWrites } from "./capability-document";
import { guardEnforcesFile } from "./guard-rollouts";
import { journeyCoverageFailures } from "./journey-coverage";
import { relocateLedgerEntries } from "./ledger-membership";
import {
  registeredWorkflow,
  WORKFLOW_TESTS,
  workflowTest,
} from "./workflow-registration";

const catalog = "docs/capability-coverage.md";

const handlerRoot = "apps/api/src/handlers";
const libraryRoot = "apps/api/src/lib";
const handlerId = (file: string) =>
  deriveCapabilityId({ file, exportName: undefined });

// A write may delegate its whole implementation to a helper. Follow direct
// runtime edges, keeping each changed module separate so evidence for one
// cannot satisfy another with disjoint callers.
const helperConsumers = (
  writes: ReadonlyMap<string, unknown>,
  paths: readonly string[],
) => {
  const changed = new Set(
    paths.filter(
      (file) =>
        (file.startsWith(`${handlerRoot}/`) ||
          file.startsWith(`${libraryRoot}/`)) &&
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts"),
    ),
  );
  const consumers = new Map<string, Set<string>>();
  if (!changed.size) {
    return consumers;
  }
  const handlers = [
    ...new Bun.Glob(`${handlerRoot}/**/*.ts`).scanSync({ onlyFiles: true }),
  ].filter((file) => writes.has(handlerId(file)));
  const graph = buildImportGraph(process.cwd(), handlers, "direct");
  for (const file of handlers) {
    if (graph.failed.has(file)) {
      panic(`Cannot resolve write dependencies in ${file}`);
    }
    for (const dependency of graph.dependencies(file)) {
      if (changed.has(dependency)) {
        const owners = consumers.get(dependency) ?? new Set<string>();
        owners.add(handlerId(file));
        consumers.set(dependency, owners);
      }
    }
  }
  return consumers;
};

const isUpdate = (id: string) => id.endsWith(".update");

// Enroll legacy writes when their handler or access classification changes.
export const workflowScope = (
  base: string,
  head: string,
  paths: readonly string[],
) => {
  const prior = catalogWrites(base);
  const current = catalogWrites(head);
  const touched = new Set(
    paths
      .filter(
        (file) =>
          file.startsWith("apps/api/src/handlers/") && file.endsWith(".ts"),
      )
      .map(handlerId),
  );
  const consumers = helperConsumers(current, paths);
  const required = new Set<string>();
  const requirePostgres = new Set<string>();
  for (const [id, access] of current) {
    if (!touched.has(id) && prior.get(id) === access) {
      continue;
    }
    required.add(id);
    if (access === "write, destructive" || isUpdate(id)) {
      requirePostgres.add(id);
    }
  }
  return {
    previous: new Set(prior.keys()),
    requirePostgres,
    writes: [...current.keys()],
    consumers,
    required,
  };
};

type Inventory = {
  consumers?: ReadonlyMap<string, ReadonlySet<string>>;
  previous: ReadonlySet<string>;
  required: ReadonlySet<string>;
  requirePostgres: ReadonlySet<string>;
  previousFiles: ReadonlySet<string>;
  writes: readonly string[];
  source: (file: string) => string | undefined;
  enforce: (file: string) => boolean;
};

export const missingEvidence = ({
  consumers,
  previous,
  required,
  requirePostgres,
  previousFiles,
  writes,
  source,
  enforce,
}: Inventory) => {
  const failures: string[] = [];
  const affected = new Set(
    [...(consumers?.values() ?? [])].flatMap((owners) => [...owners]),
  );
  const presentWrites = new Set<string>();
  const postgresWrites = new Set<string>();
  for (const id of writes) {
    const files = [workflowTest(id), workflowTest(id, true)];
    const enrolled =
      previous.has(id) && files.some((file) => previousFiles.has(file));
    const present = files.filter((file) => source(file) !== undefined);
    // Existing gaps may only shrink. Removing a test while retaining the
    // capability must fail even when there are no added lines in the diff.
    if (!enrolled && previous.has(id) && !required.has(id) && !present.length) {
      continue;
    }
    const postgres = workflowTest(id, true);
    if (present.includes(postgres)) {
      postgresWrites.add(id);
    } else if (requirePostgres.has(id)) {
      failures.push(`${id}: require Postgres readback in ${postgres}`);
      continue;
    }
    if (present.length === 0) {
      failures.push(
        `${id}: add ${workflowTest(id)} or ${workflowTest(id, true)}`,
      );
    }
    if (present.length) {
      presentWrites.add(id);
    }
    if (
      enrolled &&
      previousFiles.has(postgres) &&
      !present.includes(postgres)
    ) {
      failures.push(`${id}: preserve Postgres readback in ${postgres}`);
    }
    for (const file of present) {
      if (
        (!enrolled || required.has(id) || affected.has(id) || enforce(file)) &&
        !registeredWorkflow(id, file, source(file) ?? "")
      ) {
        failures.push(
          `${file}: register the matching default handler and await its verifier once, directly in the setup or an awaited fixture callback`,
        );
      }
    }
  }
  for (const [file, owners] of consumers ?? []) {
    const updates = [...owners].filter(isUpdate);
    if (updates.length) {
      if (!updates.some((owner) => postgresWrites.has(owner))) {
        failures.push(
          `${file}: require Postgres readback for an importing update: ${updates.toSorted().join(", ")}`,
        );
      }
    } else if (![...owners].some((owner) => presentWrites.has(owner))) {
      failures.push(
        `${file}: add a workflow for an importing write: ${[...owners].toSorted().join(", ")}`,
      );
    }
  }
  return failures;
};

// Compare with the previous contract even when a change removes both
// a scenario and its required evidence. Renaming a title keeps the stable tag.
export const missingBrowserOutcomes = (
  baseSources: readonly string[],
  current: readonly string[],
) => {
  const prior = new Set<string>();
  for (const baseSource of baseSources) {
    walk(parseSource("workflows.ts", baseSource).program, (node) => {
      if (
        node.type === "Literal" &&
        typeof node.value === "string" &&
        /^@core-./u.test(node.value)
      ) {
        prior.add(node.value);
      }
    });
  }
  if (!prior.size) {
    panic("No core browser outcomes in the base revision");
  }
  return [...prior]
    .filter((tag) => !current.includes(tag))
    .map((tag) => `Restore browser outcome ${tag}`);
};

if (import.meta.main) {
  const index = Bun.argv.indexOf("--base");
  const baseRef =
    (index === -1 ? undefined : Bun.argv.at(index + 1)) ||
    process.env["RATCHET_BASE_REF"];
  const base = treeBaseRevision({ repoRoot: process.cwd(), baseRef });
  const browser = "apps/web/e2e/core/workflows.ts";
  const browserAreas = "apps/web/e2e/core/areas";
  const repository = process.cwd();
  // Discover the base matrices independently of the current runner. Removing
  // a matrix and its registration together must not lower the floor.
  const registrations = listCommitBlobs({
    repository,
    revision: base,
    paths: [WORKFLOW_TESTS, "apps/api/scripts", browserAreas],
  });
  if (registrations.type === "failed") {
    panic(registrations.detail);
  }
  const matrices = registrations.blobs
    .map(({ file }) => file)
    .filter((file) =>
      /^apps\/api\/scripts\/[^/]+-mutation-matrix\.json$/u.test(file),
    );
  const areas = registrations.blobs
    .map(({ file }) => file)
    .filter((file) => file.startsWith(`${browserAreas}/`));
  const prior = readRevisionFiles({
    repository,
    revision: base,
    files: [catalog, browser, ...areas, ...matrices],
    missingObjects: "fetch",
  });
  if (prior.type === "failed") {
    panic(prior.detail);
  }
  const readBase = (file: string) =>
    new TextDecoder().decode(
      prior.contents.get(file) ?? panic(`Missing ${file} on the base revision`),
    );
  const diff = gitIn(repository)([
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    base,
    "--",
    handlerRoot,
    libraryRoot,
    WORKFLOW_TESTS,
  ]);
  if (diff.type === "failed") {
    panic(diff.detail);
  }
  const paths = new TextDecoder()
    .decode(diff.output)
    .split("\0")
    .filter(Boolean);
  // File-level enforcement includes deletion-only changes. Use the same
  // revision for registrations, handler classification and rollout scope.
  const changedLines = new Map(paths.map((file) => [file, new Set<number>()]));
  const failures = missingEvidence({
    ...workflowScope(readBase(catalog), readFileSync(catalog, "utf-8"), paths),
    previousFiles: new Set(registrations.blobs.map(({ file }) => file)),
    source: (file) =>
      existsSync(file) ? readFileSync(file, "utf-8") : undefined,
    enforce: (file) =>
      guardEnforcesFile({ guard: "workflow-evidence", file, changedLines }),
  });
  for (const item of [
    ...missingBrowserOutcomes(
      [browser, ...areas].map(readBase),
      Object.values(CORE_WORKFLOW),
    ),
    ...missingMutationOutcomes(
      matrices.flatMap((file) => parseMutationMatrix(file, readBase(file))),
      readMutationMatrix(),
      (file) => {
        const target = nodePath.posix.join("apps/api", file);
        if (existsSync(target)) {
          return true;
        }
        // Only a proposed retirement pays for rename detection.
        const [relocated] = relocateLedgerEntries({
          baseCommit: base,
          repoRoot: repository,
          entries: [target],
          current: [],
        });
        return relocated !== target;
      },
    ),
  ]) {
    failures.push(item);
  }
  for (const item of journeyCoverageFailures(repository, base)) {
    failures.push(item);
  }
  if (failures.length) {
    panic(`${failures.join("\n")}\nSee conventions-testing, Core workflows.`);
  }
}
