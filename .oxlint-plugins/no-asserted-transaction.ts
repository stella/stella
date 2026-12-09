import { eslintCompatPlugin } from "@oxlint/plugins";

import type { AstNode } from "./utils.ts";
import {
  everyNode,
  getImportedName,
  getImportLocalName,
  isAstNode,
  isIdentifier,
} from "./utils.ts";

// Forbid a test from asserting a value into a database write transaction
// type.
//
// `db as unknown as Transaction` type-checks whatever `db` is, and code that
// takes a transaction then runs on a handle that holds none: a SAVEPOINT
// fails outside a transaction block, `SET LOCAL` and advisory transaction
// locks end with the statement, and a failed write is not rolled back with
// the rest. The test passes, or fails, on a shape production never runs.
//
// Caught: an `as` or angle-bracket assertion, in a test, whose target type
// names one of `TRANSACTION_TYPES` anywhere in it: directly, through
// `as unknown as`, inside a union, intersection or type argument, through a
// namespace (`root.Transaction`), an `import("...").Transaction` type, an
// aliased import, or a local type alias that names one. The names count
// whatever module they come from.
//
// Not caught, for lack of type information or because existing tests use
// the shape on real transactions:
// - `asTestRaw<Transaction>(value)`, which asserts as `as` does;
// - the read-transaction picks (`CaseLawPublicReadTransaction`,
//   `LegislationReadTransaction`, ...), which tests assert role
//   transactions into;
// - a type reached through inference (`Parameters<typeof f>[0]`), a type
//   alias imported from another module, and an interface extending a
//   transaction type.
//
// Accepted: assertions to any other type, and `satisfies`, which asserts
// nothing.
//
// Instead: open a real transaction with `transactionScopedDb(db)` or type the
// driver's own with `testTransaction(tx)`; a scripted double goes through
// `transactionDouble(double)`. All three live in
// `apps/api/src/tests/helpers/test-transaction.ts`.

const RULE_NAME = "no-asserted-transaction";

/** The write transaction types, by declared name. */
const TRANSACTION_TYPES: ReadonlySet<string> = new Set([
  "Transaction",
  "TransactionOf",
  "PgTransaction",
  "TestDatabaseTransaction",
  "CitationGraphTransaction",
  "ExclusiveCitationGraphTransaction",
  "DecisionResolutionWriteTransaction",
  "CaseLawRemovalTransaction",
]);

type FileTypes = {
  /** Local binding name to the name it was imported under. */
  imports: Map<string, string>;
  /** Local type alias name to its declared type. */
  aliases: Map<string, unknown>;
};

/** The last segment of `A`, `ns.A`, or `ns.inner.A`. */
const lastSegment = (name: unknown): string | null => {
  let current = name;
  while (isAstNode(current) && current.type === "TSQualifiedName") {
    current = current.right;
  }
  return isIdentifier(current) ? current.name : null;
};

/** Whether `node` names a transaction type itself, or the alias to follow. */
const referenceOf = (
  node: AstNode,
  file: FileTypes,
): { transaction: boolean; alias: string | null } => {
  if (node.type === "TSImportType") {
    const declared = lastSegment(node.qualifier);
    return {
      transaction: declared !== null && TRANSACTION_TYPES.has(declared),
      alias: null,
    };
  }
  if (node.type !== "TSTypeReference") {
    return { transaction: false, alias: null };
  }
  // A qualified name reads a namespace: its last segment is the declared
  // name, and no import or local alias applies to it.
  if (isAstNode(node.typeName) && node.typeName.type === "TSQualifiedName") {
    const declared = lastSegment(node.typeName);
    return {
      transaction: declared !== null && TRANSACTION_TYPES.has(declared),
      alias: null,
    };
  }
  const local = lastSegment(node.typeName);
  return local === null
    ? { transaction: false, alias: null }
    : {
        transaction: TRANSACTION_TYPES.has(file.imports.get(local) ?? local),
        alias: local,
      };
};

const namesTransaction = (
  type: unknown,
  file: FileTypes,
  seen: Set<string>,
): boolean =>
  everyNode(type).some((node) => {
    const { transaction, alias } = referenceOf(node, file);
    if (transaction) {
      return true;
    }
    const aliased = alias === null ? undefined : file.aliases.get(alias);
    if (alias === null || aliased === undefined || seen.has(alias)) {
      return false;
    }
    seen.add(alias);
    return namesTransaction(aliased, file, seen);
  });

const fileTypesOf = (program: unknown): FileTypes => {
  const file: FileTypes = { imports: new Map(), aliases: new Map() };
  for (const node of everyNode(program)) {
    if (node.type === "ImportSpecifier") {
      const imported = getImportedName(node);
      const local = getImportLocalName(node);
      if (imported !== null && local !== null) {
        file.imports.set(local, imported);
      }
    } else if (
      node.type === "TSTypeAliasDeclaration" &&
      isIdentifier(node.id)
    ) {
      file.aliases.set(node.id.name, node.typeAnnotation);
    }
  }
  return file;
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          assertedTransaction:
            "Do not assert a value into a transaction type: code run on it is outside any transaction, where production never runs it. Open one with `transactionScopedDb(db)`, type the driver's own with `testTransaction(tx)`, or pass a scripted double through `transactionDouble(double)` (apps/api/src/tests/helpers/test-transaction.ts).",
        },
        schema: [],
      },
      createOnce(context) {
        let file: FileTypes = { imports: new Map(), aliases: new Map() };
        const check = (node: unknown) => {
          if (
            isAstNode(node) &&
            namesTransaction(node.typeAnnotation, file, new Set())
          ) {
            context.report({ node, messageId: "assertedTransaction" });
          }
        };
        return {
          Program(program) {
            file = fileTypesOf(program);
          },
          TSAsExpression: check,
          TSTypeAssertion: check,
        };
      },
    },
  },
});
