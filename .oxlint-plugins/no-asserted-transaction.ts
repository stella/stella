import { eslintCompatPlugin } from "@oxlint/plugins";

import type { AstNode } from "./utils.ts";
import {
  everyNode,
  getImportedName,
  getImportLocalName,
  isAstNode,
  isIdentifier,
} from "./utils.ts";

// Forbid a test from asserting a value into a database transaction type.
//
// `db as unknown as Transaction` type-checks whatever `db` is, and code that
// takes a transaction then runs on a handle that holds none: a SAVEPOINT
// fails outside a transaction block, `SET LOCAL` and advisory transaction
// locks end with the statement, and a failed write is not rolled back with
// the rest. The test passes, or fails, on a shape production never runs.
//
// Flagged: an `as` or angle-bracket assertion, in a test, whose target type
// names a transaction type (`Transaction`, `CitationGraphTransaction`,
// `ExclusiveCitationGraphTransaction`, `DecisionResolutionWriteTransaction`)
// anywhere in it: directly, through `as unknown as`, inside a union,
// intersection or type argument, through an aliased import, and through a
// local type alias that names one. Fail-closed: any reference to those names
// counts, whatever module it was imported from.
//
// Accepted: assertions to any other type, and `satisfies`, which asserts
// nothing.
//
// Instead: open a real transaction with `transactionScopedDb(db)` or type the
// driver's own with `testTransaction(tx)`; a scripted double goes through
// `transactionDouble(double)`. All three live in
// `apps/api/src/tests/helpers/test-transaction.ts`.

const RULE_NAME = "no-asserted-transaction";

const TRANSACTION_TYPES: ReadonlySet<string> = new Set([
  "Transaction",
  "CitationGraphTransaction",
  "ExclusiveCitationGraphTransaction",
  "DecisionResolutionWriteTransaction",
]);

type FileTypes = {
  /** Local binding name to the name it was imported under. */
  imports: Map<string, string>;
  /** Local type alias name to its declared type. */
  aliases: Map<string, unknown>;
};

const referencedName = (node: AstNode): string | null => {
  if (node.type !== "TSTypeReference") {
    return null;
  }
  let name: unknown = node.typeName;
  // `db.Transaction` through a namespace import names its last segment.
  while (isAstNode(name) && name.type === "TSQualifiedName") {
    name = name.right;
  }
  return isIdentifier(name) ? name.name : null;
};

const namesTransaction = (
  type: unknown,
  file: FileTypes,
  seen: Set<string>,
): boolean =>
  everyNode(type).some((node) => {
    const local = referencedName(node);
    if (local === null) {
      return false;
    }
    if (TRANSACTION_TYPES.has(file.imports.get(local) ?? local)) {
      return true;
    }
    const alias = file.aliases.get(local);
    if (alias === undefined || seen.has(local)) {
      return false;
    }
    seen.add(local);
    return namesTransaction(alias, file, seen);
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
