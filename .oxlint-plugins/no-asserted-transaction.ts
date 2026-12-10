import { eslintCompatPlugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import {
  everyNode,
  filenameForContext,
  getImportedName,
  getImportLocalName,
  getPropertyName,
  isAstNode,
  isFileIn,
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
// Also caught, on changed lines only under the `no-asserted-transaction-call`
// rollout (scripts/guard-rollouts), so existing sites pass until edited:
// - a call to a cast helper (`CAST_HELPERS`, `asTestRaw`) whose type
//   argument names a transaction or a scoped database type
//   (`SCOPED_DB_TYPES`) the same way, since `asTestRaw<Transaction>(db)`
//   asserts as `as` does;
// - a cast helper call with no type argument: `asTestRaw(db)` takes its
//   type from context, so it stands a database in for a transaction where
//   no syntax shows it;
// - an assertion into a scoped database type.
// The helper module that owns the sanctioned transaction helpers is the one
// place a cast helper call is allowed.
//
// Not caught, for lack of type information or because existing tests use
// the shape on real transactions:
// - a cast helper re-bound or wrapped (`const raw = asTestRaw`, a generic
//   function that forwards to it), whose calls name another function;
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

/** The module that owns the sanctioned transaction helpers. */
const TRANSACTION_HELPER_MODULE =
  "apps/api/src/tests/helpers/test-transaction.ts";

/** The rollout that scopes cast helper calls to changed lines. */
const CAST_HELPER_GUARD = "no-asserted-transaction-call";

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
          assertedScopedDb:
            "Do not assert a value into a scoped database type: the callback gets whatever the double hands it, a bare database included, outside any transaction. Open one with `transactionScopedDb(db)`, or answer each scope with a canned result through `scopedDbDouble(script)` (apps/api/src/tests/helpers/test-transaction.ts).",
          castTransaction:
            "Do not cast a value into a transaction or scoped database type with `asTestRaw`: it asserts as `as` does, so code run on it is outside any transaction, where production never runs it. Open one with `transactionScopedDb(db)`, type the driver's own with `testTransaction(tx)`, pass a scripted double through `transactionDouble(double)`, or answer each scope with a canned result through `scopedDbDouble(script)` (apps/api/src/tests/helpers/test-transaction.ts).",
          untypedCast:
            "Write the target type argument of `asTestRaw`: without it the type comes from context, so the call can stand a bare database in for a transaction where no rule sees it. A transaction or scoped database goes through `transactionScopedDb(db)`, `testTransaction(tx)`, `transactionDouble(double)` or `scopedDbDouble(script)` (apps/api/src/tests/helpers/test-transaction.ts).",
        },
        schema: [],
      },
      createOnce(context) {
        let file: FileTypes = { imports: new Map(), aliases: new Map() };
        /** Reports `node` on a line its rollout enforces. */
        const reportGuarded = (
          node: AstNode,
          messageId: "assertedScopedDb" | "castTransaction" | "untypedCast",
        ) => {
          const [start] = node.range;
          if (
            guardEnforcesLine({
              guard: CAST_HELPER_GUARD,
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(start).line,
            })
          ) {
            context.report({ node, messageId });
          }
        };
        const check = (node: unknown) => {
          if (!isAstNode(node)) {
            return;
          }
          if (namesType(node.typeAnnotation, file, TRANSACTION_TYPES)) {
            context.report({ node, messageId: "assertedTransaction" });
          } else if (namesType(node.typeAnnotation, file, SCOPED_DB_TYPES)) {
            reportGuarded(node, "assertedScopedDb");
          }
        };
        // `asTestRaw<Transaction>(value)`, `asTestRaw<Transaction>`, and
        // `asTestRaw(value)`, whose target type no rule can read.
        const checkCast = (node: unknown, callee: unknown) => {
          if (
            !isAstNode(node) ||
            !isCastHelper(callee, file) ||
            isFileIn(context, [TRANSACTION_HELPER_MODULE])
          ) {
            return;
          }
          if (node.typeArguments === null || node.typeArguments === undefined) {
            reportGuarded(node, "untypedCast");
          } else if (namesType(node.typeArguments, file, CAST_TARGET_TYPES)) {
            reportGuarded(node, "castTransaction");
          }
        };
        return {
          Program(program) {
            file = fileTypesOf(program);
          },
          TSAsExpression: check,
          TSTypeAssertion: check,
          CallExpression(node) {
            checkCast(node, node.callee);
          },
          TSInstantiationExpression(node) {
            checkCast(node, node.expression);
          },
        };
      },
    },
  },
});
