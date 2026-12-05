import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";

// A database test that asserts a value lies after "now" must read "now" from
// the clock the code under test used. Reading the wall clock again inside the
// matcher compares against a later instant than the one the value was set
// from, so the assertion fails whenever the run is slow enough. Pin a fixture
// clock and compare against it instead.

const root = path.resolve(import.meta.dir, "..");
const AFTER_MATCHERS = new Set(["toBeGreaterThan", "toBeGreaterThanOrEqual"]);

type Violation = { readonly file: string; readonly line: number };

const memberName = (node: Node): string | undefined =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.property.type === "Identifier"
    ? node.property.name
    : undefined;

const isIdentifier = (node: Node, name: string): boolean =>
  node.type === "Identifier" && node.name === name;

/** `Date.now()`, `performance.now()`, `new Date()`, or any `Temporal.Now` read. */
const isWallClockRead = (node: Node): boolean => {
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === "now" &&
    (isIdentifier(node.callee.object, "Date") ||
      isIdentifier(node.callee.object, "performance"))
  ) {
    return true;
  }
  if (
    node.type === "NewExpression" &&
    isIdentifier(node.callee, "Date") &&
    node.arguments.length === 0
  ) {
    return true;
  }
  return (
    node.type === "MemberExpression" &&
    memberName(node) === "Now" &&
    isIdentifier(node.object, "Temporal")
  );
};

const readsWallClock = (argument: Node): boolean => {
  let found = false;
  walk(argument, (node) => {
    if (found || isWallClockRead(node)) {
      found = true;
      return "skip-children";
    }
    return undefined;
  });
  return found;
};

export const laterWallClockAssertions = (
  file: string,
  source: string,
): Violation[] => {
  const parsed = parseSource(file, source);
  const violations: Violation[] = [];
  walk(parsed.program, (node) => {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "MemberExpression"
    ) {
      return;
    }
    const matcher = memberName(node.callee);
    if (
      matcher !== undefined &&
      AFTER_MATCHERS.has(matcher) &&
      node.arguments.some((argument) => readsWallClock(argument))
    ) {
      violations.push({ file, line: parsed.locate(node.start).line });
    }
  });
  return violations;
};

const trackedPostgresTests = (): string[] => {
  const result = Bun.spawnSync(
    ["git", "ls-files", "--", "*.postgres.test.ts"],
    { cwd: root },
  );
  if (!result.success) {
    throw new TypeError("Cannot enumerate tracked database tests");
  }
  return result.stdout.toString().trim().split("\n").filter(Boolean);
};

describe("database tests compare instants against their own clock", () => {
  test("a later wall-clock read on the right of an after-matcher is found", () => {
    const source = [
      'import { expect } from "bun:test";',
      "declare const cooldownUntil: number;",
      "declare const pinned: number;",
      "expect(cooldownUntil).toBeGreaterThan(",
      "  Temporal.Now.instant().epochMilliseconds,",
      ");",
      "expect(cooldownUntil).toBeGreaterThanOrEqual(Date.now());",
      "expect(new Date(cooldownUntil)).toBeGreaterThan(new Date());",
      "expect(cooldownUntil).toBeGreaterThan(performance.now() + 1);",
      "expect(cooldownUntil).toBeGreaterThan(pinned);",
      "expect(cooldownUntil).toBeLessThan(Date.now());",
      "expect(cooldownUntil).toBeGreaterThan(new Date(pinned).getTime());",
    ].join("\n");
    expect(
      laterWallClockAssertions("fixture.postgres.test.ts", source).map(
        ({ line }) => line,
      ),
    ).toEqual([4, 7, 8, 9]);
  });

  test("no database test compares against a later wall-clock read", () => {
    const files = trackedPostgresTests();
    expect(files.length).toBeGreaterThan(0);
    expect(
      files.flatMap((file) =>
        laterWallClockAssertions(
          file,
          readFileSync(path.join(root, file), "utf-8"),
        ),
      ),
    ).toEqual([]);
  });
});
