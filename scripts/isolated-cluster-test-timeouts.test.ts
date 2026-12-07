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
const TEST_CALLS = new Set(["test", "it", "beforeAll", "beforeEach"]);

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

const callsFixture = (node: Node) => {
  let found = false;
  walk(node, (child) => {
    if (
      child.type === "CallExpression" &&
      child.callee.type === "Identifier" &&
      child.callee.name === CLUSTER_FIXTURE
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
        argument.type === "ArrowFunctionExpression" ||
        argument.type === "FunctionExpression",
    );
    if (callback === undefined || !callsFixture(callback)) {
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
