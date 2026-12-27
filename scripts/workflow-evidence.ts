import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import apiPackage from "../apps/api/package.json" with { type: "json" };
import { deriveCapabilityId } from "../apps/api/scripts/lib/capability-catalog";
import { webScreens } from "../apps/web/e2e/core/screens";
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
import {
  type ArrowFunctionExpression,
  type AwaitExpression,
  type Node,
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { treeBaseRevision } from "../packages/scripts/src/tree-base-revision";
import { buildImportGraph } from "./api-test-impact";
import { catalogWrites } from "./capability-document";
import { guardEnforcesFile } from "./guard-rollouts";
import { journeyCoverageFailures } from "./journey-coverage";
import { relocateLedgerEntries } from "./ledger-membership";

const catalog = "docs/capability-coverage.md";
const folder = "apps/api/src/tests/workflows";
const helper = "@/api/tests/helpers/write-workflow";
const handlerPrefix = "@/api/handlers/";

export const workflowTest = (id: string, postgres = false) =>
  `${folder}/${id}${postgres ? ".postgres" : ""}.test.ts`;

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

const postgresFixture = (setup: ArrowFunctionExpression) => {
  const url = setup.params.at(1);
  const statements =
    setup.body.type === "BlockStatement" ? setup.body.body : [];
  const statement = statements.at(0);
  if (
    url?.type !== "Identifier" ||
    statements.length !== 1 ||
    statement?.type !== "ExpressionStatement" ||
    statement.expression.type !== "AwaitExpression"
  ) {
    return undefined;
  }
  const call = statement.expression.argument;
  if (call.type !== "CallExpression") {
    return undefined;
  }
  const [database, fixture] = call.arguments;
  return database?.type === "Identifier" &&
    database.name === url.name &&
    fixture?.type === "ArrowFunctionExpression" &&
    fixture.async
    ? fixture
    : undefined;
};

// Recognize direct verifier steps without counting conditional branches or
// callbacks left for later. The runtime verifier still checks completion.
const verificationFlow = (
  node: Node,
  step: AwaitExpression,
): "verified" | "exit" | "continue" => {
  if (node === step) {
    return "verified";
  }
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      const flow = verificationFlow(statement, step);
      if (flow !== "continue") {
        return flow;
      }
    }
    return "continue";
  }
  if (node.type === "TryStatement") {
    const flow = verificationFlow(node.block, step);
    if (flow === "verified" || !node.finalizer) {
      return flow;
    }
    const cleanup = verificationFlow(node.finalizer, step);
    return cleanup === "continue" ? flow : cleanup;
  }
  if (node.type === "ReturnStatement") {
    return node.argument && verificationFlow(node.argument, step) === "verified"
      ? "verified"
      : "exit";
  }
  if (node.type === "ThrowStatement") {
    return "exit";
  }
  if (node.type === "ExpressionStatement") {
    return verificationFlow(node.expression, step);
  }
  if (node.type === "VariableDeclaration") {
    return node.declarations.some(
      ({ init }) => init && verificationFlow(init, step) === "verified",
    )
      ? "verified"
      : "continue";
  }
  if (node.type === "AwaitExpression") {
    return node.argument.type === "CallExpression" &&
      node.argument.arguments.some(
        (arg) =>
          arg.type === "ArrowFunctionExpression" &&
          arg.async &&
          verificationFlow(arg.body, step) === "verified",
      )
      ? "verified"
      : "continue";
  }
  return "continue";
};

const awaitsVerification = (
  setup: ArrowFunctionExpression,
  postgres: boolean,
) => {
  const verify = setup.params.at(0);
  if (verify?.type !== "Identifier") {
    return false;
  }
  // Postgres may only run in the merge queue. Require the verification
  // step here too, leaving proof of completion to the runtime helper.
  const scope = postgres ? postgresFixture(setup) : setup;
  if (!scope) {
    return false;
  }
  const calls: AwaitExpression[] = [];
  let shadowed = 0;
  walk(scope, (node) => {
    if (
      node !== setup &&
      (node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionExpression" ||
        node.type === "FunctionDeclaration") &&
      node.params.some(
        (param) => param.type === "Identifier" && param.name === verify.name,
      )
    ) {
      shadowed++;
    }
    if (
      node.type === "AwaitExpression" &&
      node.argument.type === "CallExpression" &&
      node.argument.callee.type === "Identifier" &&
      node.argument.callee.name === verify.name &&
      node.argument.arguments.length === 1
    ) {
      calls.push(node);
    }
  });
  return (
    shadowed === 0 &&
    calls.length === 1 &&
    calls.every((step) => verificationFlow(scope.body, step) === "verified")
  );
};

const workflowOwner = (register: string, postgres: boolean) => {
  if (postgres) {
    return register === "testPostgresWriteWorkflow" ? helper : undefined;
  }
  switch (register) {
    case "testWriteWorkflow":
      return helper;
    case "testRlsWriteWorkflow":
      return "@/api/tests/helpers/rls-write-workflow";
    default:
      return undefined;
  }
};

export const registeredWorkflow = (
  id: string,
  file: string,
  source: string,
) => {
  const postgres = file === workflowTest(id, true);
  const { program } = parseSource(file, source);
  const imports = program.body.filter(
    (node) => node.type === "ImportDeclaration",
  );
  const subjects = new Set<string>();
  for (const node of imports) {
    const path = node.source.value;
    if (node.importKind !== "value" || !path.startsWith(handlerPrefix)) {
      continue;
    }
    const handlerFile = `${path.replace("@/api/", "apps/api/src/")}.ts`;
    if (
      deriveCapabilityId({ file: handlerFile, exportName: undefined }) !== id
    ) {
      continue;
    }
    for (const spec of node.specifiers) {
      if (spec.type === "ImportDefaultSpecifier") {
        subjects.add(spec.local.name);
      }
    }
  }
  // Restrict the registration module to imports and one unconditional call.
  // Fixtures and additional tests can live in their own modules.
  const statements = program.body.filter(
    (node) => node.type !== "ImportDeclaration",
  );
  const statement = statements.at(0);
  if (statements.length !== 1 || statement?.type !== "ExpressionStatement") {
    return false;
  }
  const call = statement.expression;
  if (call.type !== "CallExpression" || call.callee.type !== "Identifier") {
    return false;
  }
  const register = call.callee.name;
  const owner = workflowOwner(register, postgres);
  if (!owner) {
    return false;
  }
  const bound = imports.some(
    (node) =>
      node.importKind === "value" &&
      node.source.value === owner &&
      node.specifiers.some(
        (spec) =>
          spec.type === "ImportSpecifier" &&
          spec.importKind === "value" &&
          spec.local.name === register &&
          spec.imported.type === "Identifier" &&
          spec.imported.name === register,
      ),
  );
  if (!bound) {
    return false;
  }
  const [subject, title, setup, gate] = call.arguments;
  // Gated discovery scans raw file text. An escaped literal can have the
  // right runtime value while never being selected by the runner.
  const postgresGate = apiPackage.ciGateTestRunners["test:postgres"].gate;
  if (
    postgres &&
    (gate?.type !== "Literal" ||
      gate.value !== postgresGate ||
      !source.includes(postgresGate))
  ) {
    return false;
  }
  if (
    subject?.type !== "Identifier" ||
    !subjects.has(subject.name) ||
    title?.type !== "Literal" ||
    typeof title.value !== "string" ||
    !title.value.trim() ||
    setup?.type !== "ArrowFunctionExpression" ||
    !setup.async
  ) {
    return false;
  }
  return awaitsVerification(setup, postgres);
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

type RetiredBrowserOutcome = { tag: string; reason: string };

// An outcome is retired only together with the feature it proves: every
// screen the base revision registers for it is gone from the app. Once the
// base revision no longer registers a tag, its entry can go.
const RETIRED_BROWSER_OUTCOMES = [
  {
    tag: "@core-workflow-run",
    reason: "The workflows preview was removed with its pages and routes.",
  },
] as const satisfies readonly RetiredBrowserOutcome[];

/** The screens an area file registers for each of its tags. */
const registeredScreens = (source: string) => {
  const tags = new Map<string, string>();
  const screens = new Map<string, string[]>();
  walk(parseSource("workflows.ts", source).program, (node) => {
    if (node.type !== "Property") {
      return;
    }
    const { key, value } = node;
    const name = staticPropertyName(node);
    if (
      name !== undefined &&
      value.type === "Literal" &&
      typeof value.value === "string"
    ) {
      tags.set(name, value.value);
    }
    if (
      key.type !== "MemberExpression" ||
      key.property.type !== "Identifier" ||
      value.type !== "ObjectExpression"
    ) {
      return;
    }
    const covered = value.properties.find(
      (property) =>
        property.type === "Property" &&
        staticPropertyName(property) === "screens",
    );
    if (covered === undefined) {
      return;
    }
    const listed: string[] = [];
    walk(covered, (child) => {
      if (child.type === "Literal" && typeof child.value === "string") {
        listed.push(child.value);
      }
    });
    screens.set(key.property.name, listed);
  });
  return new Map(
    [...screens].flatMap(([name, listed]) => {
      const tag = tags.get(name);
      return tag === undefined ? [] : [[tag, listed] as const];
    }),
  );
};

type MissingBrowserOutcomesOptions = {
  baseSources: readonly string[];
  current: readonly string[];
  retired: readonly RetiredBrowserOutcome[];
  /** The screens the app has now. */
  screens: ReadonlySet<string>;
};

// Compare with the previous contract even when a change removes both
// a scenario and its required evidence. Renaming a title keeps the stable tag.
export const missingBrowserOutcomes = ({
  baseSources,
  current,
  retired,
  screens,
}: MissingBrowserOutcomesOptions) => {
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
  const covered = new Map(
    baseSources.flatMap((baseSource) => [...registeredScreens(baseSource)]),
  );
  const isRetired = (tag: string) => {
    const registered = covered.get(tag) ?? [];
    return (
      retired.some((entry) => entry.tag === tag) &&
      registered.length > 0 &&
      registered.every((screen) => !screens.has(screen))
    );
  };
  return [...prior]
    .filter((tag) => !current.includes(tag) && !isRetired(tag))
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
    paths: [folder, "apps/api/scripts", browserAreas],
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
    folder,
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
    ...missingBrowserOutcomes({
      baseSources: [browser, ...areas].map(readBase),
      current: Object.values(CORE_WORKFLOW),
      retired: RETIRED_BROWSER_OUTCOMES,
      screens: webScreens(),
    }),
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
