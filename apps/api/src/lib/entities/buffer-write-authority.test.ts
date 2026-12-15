import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  identifierKeyName,
  isKeyValueProperty,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

const apiRoot = path.resolve(import.meta.dir, "../..");

// Post-write callbacks run after the version and entity writers have taken
// their document and matter locks; authority taken there would invert the
// member → assignment → matter order. It belongs in the writer's `authority`.
const POST_WRITE_CALLBACKS = new Set(["afterWrite", "afterCreate"]);
const AUTHORITY_CALL = /Authority|MemberPermission|MemberAccess/u;

const authorityCallsInPostWriteCallbacks = (file: string, source: string) => {
  const { locate, program } = parseSource(file, source);
  const found: string[] = [];
  walk(program, (node, ancestors) => {
    if (
      !isKeyValueProperty(node, ancestors.at(-1)) ||
      !POST_WRITE_CALLBACKS.has(identifierKeyName(node) ?? "")
    ) {
      return undefined;
    }
    walk(node.value, (inner) => {
      if (inner.type !== "CallExpression") {
        return;
      }
      const callee = source.slice(inner.callee.start, inner.callee.end);
      if (AUTHORITY_CALL.test(callee)) {
        found.push(`${file}:${String(locate(inner.start).line)} ${callee}`);
      }
    });
    return "skip-children";
  });
  return found;
};

test("no post-write callback takes authority after the writer's locks", () => {
  const files = [...new Bun.Glob("**/*.ts").scanSync({ cwd: apiRoot })].filter(
    (file) => !file.endsWith(".test.ts") && !file.includes("tests/"),
  );
  expect(files.length).toBeGreaterThan(0);
  expect(
    files.flatMap((file) =>
      authorityCallsInPostWriteCallbacks(
        file,
        readFileSync(path.join(apiRoot, file), "utf-8"),
      ),
    ),
  ).toEqual([]);
});

test("the census sees an authority call inside a post-write callback", () => {
  expect(
    authorityCallsInPostWriteCallbacks(
      "fixture.ts",
      "write({ afterWrite: async (tx) => { await holdCurrentWriteAuthority(tx); } });",
    ),
  ).toEqual(["fixture.ts:1 holdCurrentWriteAuthority"]);
  expect(
    authorityCallsInPostWriteCallbacks(
      "fixture.ts",
      "write({ authority: { authorize: async (tx) => { await holdCurrentWriteAuthority(tx); } }, afterWrite: async () => {} });",
    ),
  ).toEqual([]);
});
