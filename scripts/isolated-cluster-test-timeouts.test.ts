import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const CLUSTER_FIXTURE = "withIsolatedPostgresCluster";
const TEST_CALLS = new Set([
  "test",
  "it",
  "beforeAll",
  "beforeEach",
  "afterAll",
  "afterEach",
]);

const calleeRoot = (callee: Node): string | undefined => {
  if (callee.type === "Identifier") {
    return callee.name;
  }
  if (callee.type === "MemberExpression") {
    return calleeRoot(callee.object);
  }
  if (callee.type === "CallExpression") {
    return calleeRoot(callee.callee);
  }
  return undefined;
};

// Whether the code boots a cluster: it calls the fixture itself, or a
// function of this file that does.
const callsFixture = (node: Node, bootingNames: ReadonlySet<string>) => {
  let found = false;
  walk(node, (child) => {
    if (
      child.type === "CallExpression" &&
      child.callee.type === "Identifier" &&
      (child.callee.name === CLUSTER_FIXTURE ||
        bootingNames.has(child.callee.name))
    ) {
      found = true;
    }
  });
  return found;
};

/**
 * Booting a PostgreSQL cluster takes longer than the runner's default
 * per-test timeout on a loaded CI machine, so a test or hook that boots one
 * states its own budget.
 */
const findUnbudgetedClusterTests = (file: string, source: string) => {
  const parsed = parseSource(file, source);
  // A test or hook may pass, or call, a function declared elsewhere in the
  // file. Names are matched file-wide without scopes, so a shadowed name errs
  // towards asking for a timeout. Helpers that call booting helpers count too,
  // so the set grows until no function is added.
  const functions: { name: string; body: Node }[] = [];
  walk(parsed.program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id !== null) {
      functions.push({ name: node.id.name, body: node });
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null &&
      (node.init.type === "ArrowFunctionExpression" ||
        node.init.type === "FunctionExpression")
    ) {
      functions.push({ name: node.id.name, body: node.init });
    }
  });
  const bootingNames = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const { name, body } of functions) {
      if (!bootingNames.has(name) && callsFixture(body, bootingNames)) {
        bootingNames.add(name);
        grew = true;
      }
    }
  }
  const violations: string[] = [];
  walk(parsed.program, (node) => {
    if (node.type !== "CallExpression") {
      return;
    }
    const name = calleeRoot(node.callee);
    if (name === undefined || !TEST_CALLS.has(name)) {
      return;
    }
    const callback = node.arguments.find(
      (argument) =>
        ((argument.type === "ArrowFunctionExpression" ||
          argument.type === "FunctionExpression") &&
          callsFixture(argument, bootingNames)) ||
        (argument.type === "Identifier" && bootingNames.has(argument.name)),
    );
    if (callback === undefined) {
      return;
    }
    const callbackIndex = node.arguments.indexOf(callback);
    if (node.arguments.length <= callbackIndex + 1) {
      violations.push(
        `${file}:${parsed.locate(node.start).line}: a ${name} that calls ${CLUSTER_FIXTURE} passes an explicit timeout with a "// timeout: <reason>" comment`,
      );
    }
  });
  return violations;
};

test("reports a cluster-booting test without its own timeout", () => {
  const source = `
import { test } from "bun:test";
test("bare", async () => {
  await withIsolatedPostgresCluster({}, async () => {});
});
test.skip("budgeted", async () => {
  await withIsolatedPostgresCluster({}, async () => {});
}, 120_000); // timeout: boots a cluster
test("unrelated", async () => {});
`;
  expect(findUnbudgetedClusterTests("fixture.test.ts", source)).toEqual([
    `fixture.test.ts:3: a test that calls ${CLUSTER_FIXTURE} passes an explicit timeout with a "// timeout: <reason>" comment`,
  ]);
});

test("reports teardown hooks and callbacks passed by name", () => {
  const source = `
import { afterAll, afterEach, test } from "bun:test";
const boot = async () => {
  await withIsolatedPostgresCluster({}, async () => {});
};
async function teardown() {
  await withIsolatedPostgresCluster({}, async () => {});
}
const quiet = async () => {};
const viaHelper = async () => {
  await boot();
};
afterAll(async () => {
  await withIsolatedPostgresCluster({}, async () => {});
});
test("by name", boot);
afterEach(teardown);
test("budgeted by name", boot, 120_000); // timeout: boots a cluster
test("quiet by name", quiet);
test("inline through helpers", async () => {
  await viaHelper();
});
`;
  const message = (line: number, name: string) =>
    `fixture.test.ts:${line}: a ${name} that calls ${CLUSTER_FIXTURE} passes an explicit timeout with a "// timeout: <reason>" comment`;
  expect(findUnbudgetedClusterTests("fixture.test.ts", source)).toEqual([
    message(13, "afterAll"),
    message(16, "test"),
    message(17, "afterEach"),
    message(20, "test"),
  ]);
});

test("every API test that boots an isolated cluster states its timeout", async () => {
  const violations: string[] = [];
  for await (const file of new Bun.Glob("apps/api/**/*.test.ts").scan({
    cwd: repositoryRoot,
    onlyFiles: true,
  })) {
    const source = await readFile(path.join(repositoryRoot, file), "utf-8");
    if (!source.includes(CLUSTER_FIXTURE)) {
      continue;
    }
    violations.push(...findUnbudgetedClusterTests(file, source));
  }
  expect(violations).toEqual([]);
});
