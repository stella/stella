import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  type Node,
  type ObjectExpression,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");
const RESOURCE = "AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM";
const OWNER = /^LEGAL_LIST_ITEM_OPERATION\.\w+$/u;

/** The operation of each audit record about a list item, as it is written. */
const itemOperations = (source: string): (string | null)[] => {
  const operations: (string | null)[] = [];
  const text = ({ start, end }: Node) => source.slice(start, end);
  const value = (object: ObjectExpression, name: string) => {
    for (const entry of object.properties) {
      if (entry.type === "Property" && text(entry.key) === name) {
        return entry.value;
      }
    }
    return undefined;
  };
  walk(parseSource("writer.ts", source).program, (node) => {
    if (node.type !== "ObjectExpression") {
      return;
    }
    const resource = value(node, "resourceType");
    if (
      resource === undefined ||
      text(resource) !== RESOURCE ||
      value(node, "action") === undefined
    ) {
      return;
    }
    const metadata = value(node, "metadata");
    const operation =
      metadata?.type === "ObjectExpression"
        ? value(metadata, "operation")
        : undefined;
    operations.push(operation === undefined ? null : text(operation));
  });
  return operations;
};

test("every audit record about a list item takes its operation from the contract", () => {
  const written = [...new Bun.Glob("**/*.ts").scanSync(SOURCE_ROOT)]
    .filter((file) => !file.endsWith(".test.ts"))
    .flatMap((file) => {
      const source = readFileSync(path.join(SOURCE_ROOT, file), "utf-8");
      return source.includes(RESOURCE)
        ? itemOperations(source).map((operation) => ({ file, operation }))
        : [];
    });
  expect(written.length).toBeGreaterThan(0);
  expect(
    written.filter(
      ({ operation }) => operation === null || !OWNER.test(operation),
    ),
  ).toEqual([]);
});

test("an operation written as a word or left out is found", () => {
  const record = (metadata: string) =>
    itemOperations(
      `recordAuditEvent(tx, { action: AUDIT_ACTION.UPDATE, resourceType: ${RESOURCE}, resourceId: id${metadata} });`,
    );
  expect(record(', metadata: { operation: "source_verified" }')).toEqual([
    '"source_verified"',
  ]);
  expect(record("")).toEqual([null]);
});
