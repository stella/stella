import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";

import apiPackage from "../apps/api/package.json" with { type: "json" };
import {
  deriveCapabilityId,
  isWellFormedCapabilityId,
} from "../apps/api/scripts/lib/capability-catalog";
import { CORE_WORKFLOW } from "../apps/web/e2e/core/workflows";
import {
  listCommitBlobs,
  readRevisionFiles,
} from "../packages/scripts/src/git-objects";
import {
  type ArrowFunctionExpression,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { treeBaseRevision } from "../packages/scripts/src/tree-base-revision";
import { guardEnforcesFile } from "./guard-rollouts";

const catalog = "docs/capability-coverage.md";
const folder = "apps/api/src/tests/workflows";
const helper = "@/api/tests/helpers/write-workflow";
const handlerPrefix = "@/api/handlers/";

export const workflowTest = (id: string, postgres = false) =>
  `${folder}/${id}${postgres ? ".postgres" : ""}.test.ts`;

// The checked-in projection is generated and independently checked against
// the mounted handlers. Reject format drift instead of silently losing rows.
export const writeCapabilities = (markdown: string) => {
  const ids = new Set<string>();
  const writes: string[] = [];
  for (const row of markdown.split("\n")) {
    if (row === "## Waived internal handlers") {
      break;
    }
    if (
      !row.startsWith("|") ||
      row.startsWith("| ---") ||
      row.startsWith("| Capability |")
    ) {
      continue;
    }
    const [, name, access] = row.split("|").map((cell) => cell.trim());
    const id = /^`([^`]+)`$/u.exec(name ?? "")?.at(1);
    if (!id || !isWellFormedCapabilityId(id) || ids.has(id)) {
      panic(`Unexpected capability row: ${row}`);
    }
    ids.add(id);
    switch (access) {
      case undefined:
        return panic("Missing capability access");
      case "read":
        break;
      case "write":
      case "write, destructive":
        writes.push(id);
        break;
      default:
        panic(`Unknown capability access: ${access}`);
    }
  }
  if (!writes.length) {
    panic("No write capabilities found");
  }
  return writes;
};

const awaitsVerification = (setup: ArrowFunctionExpression) => {
  const verify = setup.params.at(0);
  if (verify?.type !== "Identifier") {
    return false;
  }
  // Postgres may only run in the merge queue. Require the verification
  // step here too, leaving proof of completion to the runtime helper.
  let calls = 0;
  walk(setup.body, (node) => {
    if (
      node.type === "AwaitExpression" &&
      node.argument.type === "CallExpression" &&
      node.argument.callee.type === "Identifier" &&
      node.argument.callee.name === verify.name &&
      node.argument.arguments.length === 1
    ) {
      calls++;
    }
  });
  return calls === 1;
};

export const registeredWorkflow = (
  id: string,
  file: string,
  source: string,
) => {
  const register =
    file === workflowTest(id, true)
      ? "testPostgresWriteWorkflow"
      : "testWriteWorkflow";
  const { program } = parseSource(file, source);
  const imports = program.body.filter(
    (node) => node.type === "ImportDeclaration",
  );
  const bound = imports.some(
    (node) =>
      node.importKind === "value" &&
      node.source.value === helper &&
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
  if (
    call.type !== "CallExpression" ||
    call.callee.type !== "Identifier" ||
    call.callee.name !== register
  ) {
    return false;
  }
  const [subject, title, setup, gate] = call.arguments;
  // Gated discovery scans raw file text. An escaped literal can have the
  // right runtime value while never being selected by the runner.
  const postgresGate = apiPackage.ciGateTestRunners["test:postgres"].gate;
  if (
    register === "testPostgresWriteWorkflow" &&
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
  return awaitsVerification(setup);
};

type Inventory = {
  previous: ReadonlySet<string>;
  previousFiles: ReadonlySet<string>;
  writes: readonly string[];
  source: (file: string) => string | undefined;
  enforce: (file: string) => boolean;
};

export const missingEvidence = ({
  previous,
  previousFiles,
  writes,
  source,
  enforce,
}: Inventory) => {
  const failures: string[] = [];
  for (const id of writes) {
    const files = [workflowTest(id), workflowTest(id, true)];
    const enrolled =
      previous.has(id) && files.some((file) => previousFiles.has(file));
    const present = files.filter((file) => source(file) !== undefined);
    // Existing gaps may only shrink. Removing a test while retaining the
    // capability must fail even when there are no added lines in the diff.
    if (!enrolled && previous.has(id) && !present.length) {
      continue;
    }
    if (present.length === 0) {
      failures.push(
        `${id}: add ${workflowTest(id)} or ${workflowTest(id, true)}`,
      );
    }
    for (const file of present) {
      if (
        (!enrolled || enforce(file)) &&
        !registeredWorkflow(id, file, source(file) ?? "")
      ) {
        failures.push(
          `${file}: register the matching default handler with the write workflow helper and await its verifier once`,
        );
      }
    }
  }
  return failures;
};

// Compare with the previous contract even when a change removes both
// a scenario and its required evidence. Renaming a title keeps the stable tag.
export const missingBrowserOutcomes = (
  baseSource: string,
  current: readonly string[],
) => {
  const prior = new Set<string>();
  walk(parseSource("workflows.ts", baseSource).program, (node, ancestors) => {
    if (
      node.type !== "Literal" ||
      typeof node.value !== "string" ||
      !ancestors.some(
        (parent) =>
          parent.type === "VariableDeclarator" &&
          parent.id.type === "Identifier" &&
          parent.id.name === "CORE_WORKFLOW",
      )
    ) {
      return;
    }
    prior.add(node.value);
  });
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
  const repository = process.cwd();
  const prior = readRevisionFiles({
    repository,
    revision: base,
    files: [catalog, browser],
    missingObjects: "fetch",
  });
  const registrations = listCommitBlobs({
    repository,
    revision: base,
    paths: [folder],
  });
  if (prior.type === "failed") {
    panic(prior.detail);
  }
  if (registrations.type === "failed") {
    panic(registrations.detail);
  }
  const readBase = (file: string) =>
    new TextDecoder().decode(
      prior.contents.get(file) ?? panic(`Missing ${file} on the base revision`),
    );
  const failures = missingEvidence({
    previous: new Set(writeCapabilities(readBase(catalog))),
    previousFiles: new Set(registrations.blobs.map(({ file }) => file)),
    writes: writeCapabilities(readFileSync(catalog, "utf-8")),
    source: (file) =>
      existsSync(file) ? readFileSync(file, "utf-8") : undefined,
    enforce: (file) => guardEnforcesFile({ guard: "workflow-evidence", file }),
  });
  failures.push(
    ...missingBrowserOutcomes(readBase(browser), Object.values(CORE_WORKFLOW)),
  );
  if (failures.length) {
    panic(`${failures.join("\n")}\nSee conventions-testing, Core workflows.`);
  }
}
