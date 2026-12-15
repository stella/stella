import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { getColumns, is } from "drizzle-orm";
import { getTableConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ancestorsOf,
  type CallExpression,
  type IdentifierReference,
  type Node,
  parentMap,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import * as schema from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";

import { dataExportRecordScope } from "./record-scopes";

const parse = (fileName: string) => {
  const sourcePath = path.join(import.meta.dir, fileName);
  const parsed = parseSource(sourcePath, readFileSync(sourcePath, "utf-8"));
  return { ...parsed, parents: parentMap(parsed.program) };
};

const recordsSource = parse("records.ts");
const exportSource = parse("export-source.ts");

const exportedRecordTables = (): Map<string, PgTable> => {
  const identifiers = new Set<string>();
  walk(recordsSource.program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.init?.type === "TSSatisfiesExpression" &&
      node.init.typeAnnotation.type === "TSTypeReference" &&
      node.init.typeAnnotation.typeName.type === "Identifier" &&
      node.init.typeAnnotation.typeName.name === "ColumnMap"
    ) {
      const tableType = node.init.typeAnnotation.typeArguments?.params.at(0);
      if (
        tableType?.type === "TSTypeQuery" &&
        tableType.exprName.type === "Identifier"
      ) {
        identifiers.add(tableType.exprName.name);
      }
    }
  });

  const schemaExports = new Map(Object.entries(schema));
  const tables = new Map<string, PgTable>();
  for (const identifier of identifiers) {
    const value = schemaExports.get(identifier);
    if (value === undefined || !is(value, PgTable)) {
      return panic(
        `Exported record table is missing from schema: ${identifier}`,
      );
    }
    tables.set(identifier, value);
  }
  return tables;
};

type Argument = CallExpression["arguments"][number] | undefined;

const isIdentifierArgument = (
  argument: Argument,
  name?: string,
): argument is IdentifierReference =>
  argument?.type === "Identifier" &&
  (name === undefined || argument.name === name);

const isNullArgument = (argument: Argument) =>
  argument?.type === "Literal" && argument.raw === "null";

const allCallsIn = (root: Node): CallExpression[] => {
  const calls: CallExpression[] = [];
  walk(root, (node) => {
    if (node.type === "CallExpression") {
      calls.push(node);
    }
  });
  return calls;
};

const exportCalls = allCallsIn(exportSource.program);

const callsNamed = (name: string) =>
  exportCalls.filter(
    (call) => call.callee.type === "Identifier" && call.callee.name === name,
  );

const hasTableFromCall = (node: Node, tableName: string): boolean =>
  allCallsIn(node).some(
    (call) =>
      call.callee.type === "MemberExpression" &&
      !call.callee.computed &&
      call.callee.property.type === "Identifier" &&
      call.callee.property.name === "from" &&
      isIdentifierArgument(call.arguments.at(0), tableName),
  );

/** A parameter's own name (`a`, `a = 1`, `...a`); a destructured one has none. */
const parameterName = (parameter: Node): string => {
  let binding = parameter;
  if (binding.type === "AssignmentPattern") {
    binding = binding.left;
  } else if (binding.type === "RestElement") {
    binding = binding.argument;
  }
  return binding.type === "Identifier" ? binding.name : "";
};

const enclosingFunctionBindings = (node: Node) => {
  const bindings: { name: string; parameters: string[] }[] = [];
  for (const ancestor of ancestorsOf(node, exportSource.parents)) {
    if (
      ancestor.type === "VariableDeclarator" &&
      ancestor.id.type === "Identifier" &&
      (ancestor.init?.type === "ArrowFunctionExpression" ||
        ancestor.init?.type === "FunctionExpression")
    ) {
      bindings.push({
        name: ancestor.id.name,
        parameters: ancestor.init.params.map(parameterName),
      });
    }
  }
  return bindings;
};

const scopeNames = (calls: readonly CallExpression[], index: number) => {
  const scopes = new Set<"null-matter" | "matter">();
  for (const call of calls) {
    const argument = call.arguments.at(index);
    if (isNullArgument(argument)) {
      scopes.add("null-matter");
    } else if (isIdentifierArgument(argument)) {
      scopes.add("matter");
    }
  }
  return scopes;
};

const scopedQueryCalls = (tableName: string) =>
  callsNamed("dataExportRecordScope").filter(
    (call) =>
      isIdentifierArgument(call.arguments.at(0), tableName) &&
      [...ancestorsOf(call, exportSource.parents)].some(
        (ancestor) =>
          ancestor.type === "VariableDeclarator" &&
          ancestor.init !== null &&
          hasTableFromCall(ancestor.init, tableName),
      ),
  );

const scopesFromReaderQueries = (tableName: string) => {
  const scopes = new Set<"null-matter" | "matter">();
  for (const helperCall of scopedQueryCalls(tableName)) {
    const scopeArgument = helperCall.arguments.at(1);
    if (isNullArgument(scopeArgument)) {
      scopes.add("null-matter");
      continue;
    }
    if (!isIdentifierArgument(scopeArgument)) {
      continue;
    }
    scopes.add("matter");

    const bindings = enclosingFunctionBindings(helperCall);
    for (const binding of bindings) {
      const parameterIndex = binding.parameters.indexOf(scopeArgument.name);
      if (parameterIndex === -1) {
        continue;
      }
      for (const scope of scopeNames(
        callsNamed(binding.name),
        parameterIndex,
      )) {
        scopes.add(scope);
      }
    }
  }
  return scopes;
};

const nullableWorkspaceRecordTables = () =>
  [...exportedRecordTables()].flatMap(([name, table]) => {
    const workspaceColumn = Object.values(getColumns(table)).find(
      (column) => column.name === "workspace_id",
    );
    return workspaceColumn === undefined || workspaceColumn.notNull
      ? []
      : [{ name, table }];
  });

const columnSql = (table: PgTable, workspaceId: SafeId<"workspace"> | null) =>
  new PgDialect().sqlToQuery(dataExportRecordScope(table, workspaceId));

describe("data export record scope coverage", () => {
  test("every nullable exported workspace table is read in both scopes", () => {
    const candidates = nullableWorkspaceRecordTables();
    const scopesByTable = new Map<string, ReadonlySet<string>>();
    for (const { name } of candidates) {
      scopesByTable.set(name, scopesFromReaderQueries(name));
    }

    expect(candidates.length).toBeGreaterThan(0);
    for (const { name } of candidates) {
      const scopes = scopesByTable.get(name);
      expect(scopes, `${name} reader scope`).toBeDefined();
      expect(
        scopes === undefined ? undefined : [...scopes].toSorted(),
        `${name} must read every workspace scope`,
      ).toEqual(["matter", "null-matter"]);
    }
  });

  test("invoice children inherit both scopes through the invoice foreign key", () => {
    const invoiceLines = schema.invoiceLines;
    const parent = schema.invoices;
    const source = exportSource.sourceText;
    expect(source).toContain("readInvoiceRecords(reader, null)");
    expect(source).toContain("readInvoiceRecords(reader, workspaceId)");
    expect(source).toContain("inArray(invoiceLines.invoiceId, invoiceIds)");
    expect(source).not.toContain("invoiceLines.workspaceId");
    expect(
      getTableConfig(invoiceLines).foreignKeys.some(
        (foreignKey) =>
          getTableConfig(foreignKey.reference().foreignTable).name ===
          getTableConfig(parent).name,
      ),
    ).toBe(true);
  });

  test("the shared predicate reflects nullable and required workspace parents", () => {
    const nullableTable = schema.invoices;
    const requiredTable = schema.workspaceContacts;
    const nullMatter = columnSql(nullableTable, null);
    expect(nullMatter.sql).toContain('"workspace_id" is null');
    const workspaceId = brandPersistedWorkspaceId(
      "00000000-0000-4000-8000-000000000001",
    );
    const matter = columnSql(nullableTable, workspaceId);
    expect(matter.sql).toContain('"workspace_id" = $1');
    expect(matter.params).toEqual([workspaceId]);
    expect(() => dataExportRecordScope(requiredTable, null)).toThrow(
      "null-matter scope requires a nullable column",
    );
    expect(() => dataExportRecordScope(schema.contacts, null)).toThrow(
      "requires a workspace_id column",
    );
  });
});
