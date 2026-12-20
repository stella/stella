import { eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import type { AstNode } from "./utils.ts";
import {
  everyNode,
  getImportedName,
  getImportLocalName,
  getPropertyName,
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
// Also caught:
// - an assertion into a scoped database type (`SCOPED_DB_TYPES`), named the
//   same way;
// - a cast helper (`CAST_HELPERS`, `asTestRaw`) whose type argument names
//   either kind anywhere in it, since `asTestRaw<{ tx: Transaction }>(deps)`
//   asserts as `as` does.
//
// `asTestRaw` itself accepts neither kind as its whole target, so the
// compiler refuses `asTestRaw(db)` where the type comes from context
// (`apps/api/src/tests/helpers/test-transaction.type-test.ts`).
//
// Not caught, for lack of type information or because existing tests use
// the shape on real transactions:
// - a cast helper re-bound or wrapped (`const raw = asTestRaw`, a generic
//   function that forwards to it), whose calls name another function;
// - the read-transaction picks (`CaseLawPublicReadTransaction`,
//   `LegislationReadTransaction`, ...), which tests assert role
//   transactions into;
// - a transaction inside an object whose type comes from context
//   (`run(asTestRaw({ tx: db }))`), which neither this rule nor the
//   compiler refuses;
// - a type reached through inference (`Parameters<typeof f>[0]`), a type
//   alias imported from another module, and an interface extending a
//   transaction type.
//
// Accepted: assertions to any other type, and `satisfies`, which asserts
// nothing.
//
// Instead: open a real transaction with `transactionScopedDb(db)` or type the
// driver's own with `testTransaction(tx)`; a scripted double goes through
// `transactionDouble(double)` or `scopedDbDouble(script)`. They live in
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

/**
 * The scoped database types: a function that runs its callback in a
 * transaction. A double asserted into one hands the callback whatever it
 * holds, a bare database included.
 */
const SCOPED_DB_TYPES: ReadonlySet<string> = new Set([
  "ScopedDb",
  "IngestionScopedDb",
  "MembershipScopedDb",
]);

/** Every type a cast helper call may not name. */
const CAST_TARGET_TYPES: ReadonlySet<string> = new Set([
  ...TRANSACTION_TYPES,
  ...SCOPED_DB_TYPES,
]);

/** Identity helpers that return their argument as the type argument names. */
const CAST_HELPERS: ReadonlySet<string> = new Set(["asTestRaw"]);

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

/** Whether `node` names one of `types` itself, or the alias to follow. */
const referenceOf = (
  node: AstNode,
  file: FileTypes,
  types: ReadonlySet<string>,
): { named: boolean; alias: string | null } => {
  if (node.type === "TSImportType") {
    const declared = lastSegment(node.qualifier);
    return { named: declared !== null && types.has(declared), alias: null };
  }
  if (node.type !== "TSTypeReference") {
    return { named: false, alias: null };
  }
  // A qualified name reads a namespace: its last segment is the declared
  // name, and no import or local alias applies to it.
  if (isAstNode(node.typeName) && node.typeName.type === "TSQualifiedName") {
    const declared = lastSegment(node.typeName);
    return { named: declared !== null && types.has(declared), alias: null };
  }
  const local = lastSegment(node.typeName);
  return local === null
    ? { named: false, alias: null }
    : { named: types.has(file.imports.get(local) ?? local), alias: local };
};

/** Whether `type` names one of `types` anywhere in it, aliases followed. */
const namesType = (
  type: unknown,
  file: FileTypes,
  types: ReadonlySet<string>,
  seen = new Set<string>(),
): boolean =>
  everyNode(type).some((node) => {
    const { named, alias } = referenceOf(node, file, types);
    if (named) {
      return true;
    }
    const aliased = alias === null ? undefined : file.aliases.get(alias);
    if (alias === null || aliased === undefined || seen.has(alias)) {
      return false;
    }
    seen.add(alias);
    return namesType(aliased, file, types, seen);
  });

/** Whether `callee` is a cast helper, by its imported or member name. */
const isCastHelper = (callee: unknown, file: FileTypes): boolean => {
  if (isIdentifier(callee)) {
    return CAST_HELPERS.has(file.imports.get(callee.name) ?? callee.name);
  }
  if (
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    callee.computed !== false
  ) {
    return false;
  }
  const property = getPropertyName(callee.property);
  return property !== null && CAST_HELPERS.has(property);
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
          assertedScopedDb:
            "Do not assert a value into a scoped database type: the callback gets whatever the double hands it, a bare database included, outside any transaction. Open one with `transactionScopedDb(db)`, or answer each scope with a canned result through `scopedDbDouble(script)` (apps/api/src/tests/helpers/test-transaction.ts).",
          castTransaction:
            "Do not cast a value into a transaction or scoped database type with `asTestRaw`: it asserts as `as` does, so code run on it is outside any transaction, where production never runs it. Open one with `transactionScopedDb(db)`, type the driver's own with `testTransaction(tx)`, pass a scripted double through `transactionDouble(double)`, or answer each scope with a canned result through `scopedDbDouble(script)` (apps/api/src/tests/helpers/test-transaction.ts).",
        },
        schema: [],
      },
      createOnce(context) {
        const file: FileTypes = { imports: new Map(), aliases: new Map() };
        type Assertion = ESTree.TSAsExpression | ESTree.TSTypeAssertion;
        type Candidate =
          Assertion | ESTree.CallExpression | ESTree.TSInstantiationExpression;
        const candidates: Candidate[] = [];
        const collect = (node: Candidate) => {
          candidates.push(node);
        };
        const check = (node: Assertion) => {
          if (namesType(node.typeAnnotation, file, TRANSACTION_TYPES)) {
            context.report({ node, messageId: "assertedTransaction" });
          } else if (namesType(node.typeAnnotation, file, SCOPED_DB_TYPES)) {
            context.report({ node, messageId: "assertedScopedDb" });
          }
        };
        return {
          before() {
            file.imports.clear();
            file.aliases.clear();
            candidates.length = 0;
          },
          ImportSpecifier(node) {
            const imported = getImportedName(node);
            const local = getImportLocalName(node);
            if (imported !== null && local !== null) {
              file.imports.set(local, imported);
            }
          },
          TSTypeAliasDeclaration(node) {
            if (!file.aliases.has(node.id.name)) {
              file.aliases.set(node.id.name, node.typeAnnotation);
            }
          },
          TSAsExpression: collect,
          TSTypeAssertion: collect,
          CallExpression(node) {
            if (
              node.typeArguments !== undefined &&
              node.typeArguments !== null
            ) {
              collect(node);
            }
          },
          TSInstantiationExpression: collect,
          // A cast can precede both its type alias and the helper import.
          "Program:exit"() {
            for (const node of candidates) {
              if (
                node.type === "CallExpression" ||
                node.type === "TSInstantiationExpression"
              ) {
                const callee =
                  node.type === "CallExpression"
                    ? node.callee
                    : node.expression;
                if (
                  isCastHelper(callee, file) &&
                  namesType(node.typeArguments, file, CAST_TARGET_TYPES)
                ) {
                  context.report({ node, messageId: "castTransaction" });
                }
              } else {
                check(node);
              }
            }
          },
        };
      },
    },
  },
});
