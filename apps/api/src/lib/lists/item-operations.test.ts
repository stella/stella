import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { LEGAL_LIST_ITEM_OPERATION } from "@stll/api-contract/audit-log";
import {
  type Node,
  type ObjectExpression,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");
const RESOURCE = "AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM";
const CONTRACT = "@stll/api-contract/audit-log";

type ItemOperation =
  | { type: "shared"; name: string }
  | { type: "typed"; name: string }
  | { type: "other"; text: string }
  | { type: "missing" };

/** The operation of each audit record about a list item, by its import. */
const itemOperations = (source: string): ItemOperation[] => {
  const file = parseSource("writer.ts", source);
  const operations: ItemOperation[] = [];
  const contractNames = (exported: string) =>
    new Set(
      file.module.staticImports.flatMap(({ entries, moduleRequest }) =>
        moduleRequest.value === CONTRACT
          ? entries
              .filter(({ importName }) => importName.name === exported)
              .map(({ localName }) => localName.value)
          : [],
      ),
    );
  const owners = contractNames("LEGAL_LIST_ITEM_OPERATION");
  const ownerTypes = contractNames("LegalListItemOperation");
  const text = ({ start, end }: Node) => source.slice(start, end);
  // A writer that passes the operation on declares it, so the compiler holds
  // its callers to the contract.
  const declared = new Map<string, string[]>();
  walk(file.program, (node) => {
    if (node.type === "TSPropertySignature" && node.typeAnnotation) {
      const name = text(node.key);
      declared.set(name, [
        ...(declared.get(name) ?? []),
        text(node.typeAnnotation.typeAnnotation),
      ]);
    }
  });
  const value = (object: ObjectExpression, name: string) => {
    for (const entry of object.properties) {
      if (entry.type === "Property" && text(entry.key) === name) {
        return entry.value;
      }
    }
    return undefined;
  };
  const resolve = (operation: Node | undefined): ItemOperation => {
    if (operation === undefined) {
      return { type: "missing" };
    }
    if (
      operation.type === "MemberExpression" &&
      !operation.computed &&
      operation.object.type === "Identifier" &&
      operation.property.type === "Identifier" &&
      owners.has(operation.object.name) &&
      Object.hasOwn(LEGAL_LIST_ITEM_OPERATION, operation.property.name)
    ) {
      return { type: "shared", name: operation.property.name };
    }
    if (operation.type === "Identifier") {
      const types = declared.get(operation.name) ?? [];
      if (types.length > 0 && types.every((type) => ownerTypes.has(type))) {
        return { type: "typed", name: operation.name };
      }
    }
    return { type: "other", text: text(operation) };
  };
  walk(file.program, (node) => {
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
    operations.push(resolve(operation));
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
      ({ operation }) =>
        operation.type === "other" || operation.type === "missing",
    ),
  ).toEqual([]);
});

test("only a name imported from the contract counts as shared", () => {
  const record = (metadata: string, head = "") =>
    itemOperations(
      `${head}recordAuditEvent(tx, { action: AUDIT_ACTION.UPDATE, resourceType: ${RESOURCE}, resourceId: id${metadata} });`,
    );
  const owned = ", metadata: { operation: Operation.itemUpdated }";
  expect(
    record(
      owned,
      `import { LEGAL_LIST_ITEM_OPERATION as Operation } from "${CONTRACT}";`,
    ),
  ).toEqual([{ type: "shared", name: "itemUpdated" }]);
  expect(
    record(owned, 'const Operation = { itemUpdated: "source_verified" };'),
  ).toEqual([{ type: "other", text: "Operation.itemUpdated" }]);
  expect(record(', metadata: { operation: "source_verified" }')).toEqual([
    { type: "other", text: '"source_verified"' },
  ]);
  expect(record("")).toEqual([{ type: "missing" }]);
});

test("an operation passed on counts only when its type is the contract's", () => {
  const passedOn = (type: string, head = "") =>
    itemOperations(
      `${head}type Args = { operation: ${type} }; const write = ({ operation }: Args) => recordAuditEvent(tx, { action: AUDIT_ACTION.UPDATE, resourceType: ${RESOURCE}, metadata: { operation } });`,
    );
  const contractType = `import type { LegalListItemOperation } from "${CONTRACT}";`;
  expect(passedOn("LegalListItemOperation", contractType)).toEqual([
    { type: "typed", name: "operation" },
  ]);
  expect(passedOn("string", contractType)).toEqual([
    { type: "other", text: "operation" },
  ]);
  expect(passedOn("LegalListItemOperation")).toEqual([
    { type: "other", text: "operation" },
  ]);
});
