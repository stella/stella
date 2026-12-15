import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  type Node,
  parseSource,
  type TSTypeAliasDeclaration,
  walk,
} from "@stll/scripts/src/syntax-tree";

const fieldMapName =
  /(?:SOURCE_FIELDS|SOURCE_FIELD_DISPOSITIONS|AT_RIS_(?:COMMON|BRANCH|DOCUMENT)_FIELDS|(?:CLUSTER|DOCKET|COURT|OPINION|CITATION|PERSON)_FIELDS)$/u;

const contractIssues = (source: string) => {
  const { program } = parseSource("adapter.ts", source);
  const text = (node: Node) => source.slice(node.start, node.end);
  const issues: string[] = [];
  const maps = new Set<string>();
  const aliases = new Map<string, TSTypeAliasDeclaration>();
  const publisherTypes: TSTypeAliasDeclaration[] = [];
  walk(program, (node) => {
    if (node.type === "TSTypeAliasDeclaration") {
      aliases.set(node.id.name, node);
      if (node.id.name.endsWith("PublisherRecord")) {
        publisherTypes.push(node);
      }
    }
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      !node.init
    ) {
      return;
    }
    const name = node.id.name;
    let expression = node.init;
    const constraint =
      expression.type === "TSSatisfiesExpression"
        ? expression.typeAnnotation
        : undefined;
    while (
      expression.type === "TSAsExpression" ||
      expression.type === "TSSatisfiesExpression" ||
      expression.type === "ParenthesizedExpression"
    ) {
      expression = expression.expression;
    }
    if (!fieldMapName.test(name) || expression.type !== "ObjectExpression") {
      return;
    }
    maps.add(name);
    if (
      constraint?.type !== "TSTypeReference" ||
      text(constraint.typeName) !== "Record" ||
      constraint.typeArguments?.params.length !== 2
    ) {
      issues.push(
        `${name}: requires satisfies Record over its publisher record`,
      );
      return;
    }
    const keys = constraint.typeArguments.params.at(0);
    if (
      !keys ||
      (!(keys.type === "TSTypeOperator" && keys.operator === "keyof") &&
        !(
          keys.type === "TSTypeReference" &&
          text(keys.typeName) === "SourceRecordPaths"
        ))
    ) {
      issues.push(
        `${name}: mapping keys must derive from the publisher record`,
      );
    }
  });
  for (const declaration of publisherTypes) {
    const visited = new Set<string>();
    const check = (root: Node) => {
      walk(root, (node) => {
        if (node.type === "TSTypeQuery" && maps.has(text(node.exprName))) {
          issues.push(
            `${declaration.id.name}: publisher schema cannot derive from its disposition map`,
          );
        }
        if (node.type === "TSTypeReference") {
          const name = text(node.typeName);
          const alias = aliases.get(name);
          if (alias && !visited.has(name)) {
            visited.add(name);
            check(alias.typeAnnotation);
          }
        }
      });
    };
    check(declaration.typeAnnotation);
  }
  return issues;
};

test("publisher inventories cannot widen their exhaustive mappings or derive schemas from maps", () => {
  const files = readdirSync(import.meta.dirname, {
    recursive: true,
    encoding: "utf-8",
  });
  const issues = files
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .flatMap((file) =>
      contractIssues(
        readFileSync(path.join(import.meta.dirname, file), "utf-8"),
      ).map((issue) => `${file}: ${issue}`),
    );
  expect(issues).toEqual([]);
});

test("removing, widening, or making a mapping circular fails the publisher contract guard", () => {
  const mapped = `type TestPublisherRecord = { id: unknown };
const TEST_SOURCE_FIELDS = {
  id: { disposition: "stored", target: { type: "identity" } },
} as const satisfies Record<keyof TestPublisherRecord, SourceFieldDisposition>;`;
  expect(contractIssues(mapped)).toEqual([]);
  expect(
    contractIssues(
      mapped.replace(
        " satisfies Record<keyof TestPublisherRecord, SourceFieldDisposition>",
        "",
      ),
    ),
  ).toEqual([
    "TEST_SOURCE_FIELDS: requires satisfies Record over its publisher record",
  ]);
  expect(
    contractIssues(mapped.replace("keyof TestPublisherRecord", "string")),
  ).toEqual([
    "TEST_SOURCE_FIELDS: mapping keys must derive from the publisher record",
  ]);
  expect(
    contractIssues(
      mapped.replace(
        "{ id: unknown }",
        "Record<keyof typeof TEST_SOURCE_FIELDS, unknown>",
      ),
    ),
  ).toEqual([
    "TestPublisherRecord: publisher schema cannot derive from its disposition map",
  ]);
  expect(
    contractIssues(
      `type Field = keyof typeof TEST_SOURCE_FIELDS;\n${mapped.replace("{ id: unknown }", "Record<Field, unknown>")}`,
    ),
  ).toEqual([
    "TestPublisherRecord: publisher schema cannot derive from its disposition map",
  ]);
});
