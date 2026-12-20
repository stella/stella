import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Context } from "@oxlint/plugins";
import path from "node:path";

import { enclosingScopePath } from "./budget-ledger.ts";
import {
  REPLAY_CLOSURE_ROOTS,
  replayImportClosure,
} from "./case-law-replay-imports.ts";
import { REPLAY_WRITER_REGISTRY } from "./case-law-replay-writer-registry.ts";
import type { ReplayWriterOwner } from "./case-law-replay-writer-registry.ts";
import type { AstNode, ScopeContext } from "./utils.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  memberPropertyName,
  orderedReplayOptions,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
  writeSqlText,
} from "./utils.ts";

const OWNER = "apps/api/src/lib/case-law/replay-write.ts";
type ReplayContext = Context & ScopeContext;
type ReportWrite = (node: unknown) => void;
type PlanBinding = ReturnType<typeof planBinding>;

const FIXTURE =
  ".oxlint-plugins/__fixtures__/no-unguarded-case-law-replay-write.fixture.ts";

let closure: ReadonlySet<string> | undefined;
const fileIsReplayWriter = (filename: string) => {
  if (filename.endsWith(FIXTURE)) {
    return true;
  }
  closure ??= replayImportClosure(path.resolve(import.meta.dirname, ".."));
  return [...closure].some((file) => filename.endsWith(file));
};

const planOwnerCall = (context: ReplayContext, value: unknown) => {
  const expression = unwrapExpression(value);
  if (!isAstNode(expression) || expression.type !== "CallExpression") {
    return false;
  }
  const imported = resolveImportedExpressionForEnforcement(
    context,
    expression.callee,
  );
  return (
    imported?.source === "@/api/lib/case-law/replay-write" &&
    imported.imported === "replayWrite"
  );
};

const planBinding = (context: ReplayContext, value: unknown) => {
  const reference = unwrapExpression(value);
  if (!isIdentifierReference(reference)) {
    return null;
  }
  const variable = resolveVariable(context, reference);
  return variable !== null &&
    planOwnerCall(context, stableInitializer(variable))
    ? variable
    : null;
};

const rawQuery = (
  context: ReplayContext,
  value: unknown,
  seen = new Set<unknown>(),
): AstNode | null => {
  const expression = unwrapExpression(value);
  if (expression === null || seen.has(expression)) {
    return null;
  }
  seen.add(expression);
  if (isIdentifierReference(expression)) {
    const variable = resolveVariable(context, expression);
    return variable === null
      ? expression
      : rawQuery(context, stableInitializer(variable), seen);
  }
  if (
    expression.type === "MemberExpression" &&
    memberPropertyName(expression) === "sql"
  ) {
    return rawQuery(context, expression.object, seen);
  }
  if (
    expression.type === "CallExpression" &&
    isAstNode(expression.callee) &&
    ["sqlToQuery", "raw"].includes(
      memberPropertyName(expression.callee) ?? "",
    ) &&
    Array.isArray(expression.arguments)
  ) {
    return rawQuery(context, expression.arguments.at(0), seen);
  }
  return expression;
};

const rawText = (context: ReplayContext, query: AstNode | null) =>
  writeSqlText(context, query) ?? staticStringValue(query);

/** The text of a `sql.raw(...)` call, which bypasses the tagged template. */
const rawCallText = (context: ReplayContext, value: unknown) => {
  const expression = unwrapExpression(value);
  return isAstNode(expression) &&
    expression.type === "CallExpression" &&
    isAstNode(expression.callee) &&
    memberPropertyName(expression.callee) === "raw" &&
    Array.isArray(expression.arguments)
    ? rawText(context, rawQuery(context, expression.arguments.at(0)))
    : null;
};

const hasGuardedPredicate = (
  context: ReplayContext,
  value: unknown,
  binding: PlanBinding,
): boolean => {
  const expression = unwrapExpression(value);
  if (!isAstNode(expression) || binding === null) {
    return false;
  }
  if (
    expression.type === "MemberExpression" &&
    memberPropertyName(expression) === "setWhere" &&
    planBinding(context, expression.object) === binding
  ) {
    return true;
  }
  if (expression.type === "LogicalExpression" && expression.operator === "??") {
    // `and(...)` is typed as possibly undefined; a fallback that panics keeps
    // the guarded predicate the only one that can reach the statement.
    const fallback = unwrapExpression(expression.right);
    const panicked =
      isAstNode(fallback) && fallback.type === "CallExpression"
        ? resolveImportedExpressionForEnforcement(context, fallback.callee)
        : null;
    return (
      panicked?.source === "better-result" &&
      panicked.imported === "panic" &&
      hasGuardedPredicate(context, expression.left, binding)
    );
  }
  if (
    expression.type !== "CallExpression" ||
    !Array.isArray(expression.arguments)
  ) {
    return false;
  }
  const imported = resolveImportedExpressionForEnforcement(
    context,
    expression.callee,
  );
  return (
    imported?.source === "drizzle-orm" &&
    imported.imported === "and" &&
    expression.arguments.some((argument) =>
      hasGuardedPredicate(context, argument, binding),
    )
  );
};

// Block comments are not SQL: `/* batch */ UPDATE ...` still starts with
// UPDATE. Line comments stay: the static text joins fragments, so a `--` can
// no longer be told from the statement after it.
const withoutSqlComments = (text: string) =>
  text.replaceAll(/\/\*[\s\S]*?\*\//gu, " ");

const rawWriteCandidate = (text: string | null) =>
  text !== null &&
  /(?:^|[;()])\s*UPDATE\b|ON\s+CONFLICT[\s\S]*DO\s+UPDATE/iu.test(
    withoutSqlComments(text),
  );

const containsRawMutation = (
  context: ReplayContext,
  value: unknown,
  seen = new Set<unknown>(),
): boolean => {
  const expression = rawQuery(context, value);
  if (expression === null || seen.has(expression)) {
    return false;
  }
  seen.add(expression);
  if (
    (expression.type === "TaggedTemplateExpression" &&
      rawWriteCandidate(writeSqlText(context, expression))) ||
    rawWriteCandidate(rawCallText(context, value))
  ) {
    return true;
  }
  return Object.entries(expression).some(
    ([key, child]) =>
      key !== "parent" &&
      (Array.isArray(child)
        ? child.some((item) => containsRawMutation(context, item, seen))
        : isAstNode(child) && containsRawMutation(context, child, seen)),
  );
};

const statementBranches = (value: unknown): unknown[] => {
  const expression = unwrapExpression(value);
  if (!isAstNode(expression)) {
    return [value];
  }
  if (expression.type === "ConditionalExpression") {
    return [
      ...statementBranches(expression.consequent),
      ...statementBranches(expression.alternate),
    ];
  }
  if (expression.type === "LogicalExpression") {
    return [
      ...statementBranches(expression.left),
      ...statementBranches(expression.right),
    ];
  }
  return [value];
};

const handleRawWrite = (
  context: ReplayContext,
  node: AstNode,
  report: ReportWrite,
) => {
  const argument = Array.isArray(node.arguments)
    ? node.arguments.at(0)
    : undefined;
  // A conditional can hide its UPDATE branch below the top level, so each
  // branch the statement may take is checked on its own.
  if (
    statementBranches(argument).some((branch) =>
      rawWriteCandidate(rawText(context, rawQuery(context, branch))),
    )
  ) {
    report(node);
  }
};

const updateHasGuard = (
  context: ReplayContext,
  node: AstNode,
  plan: NonNullable<PlanBinding>,
) => {
  let chain = node.parent;
  let predicate: unknown;
  while (
    isAstNode(chain) &&
    !["ExpressionStatement", "VariableDeclaration", "ReturnStatement"].includes(
      chain.type,
    )
  ) {
    if (
      chain.type === "CallExpression" &&
      isAstNode(chain.callee) &&
      getPropertyName(chain.callee.property) === "where" &&
      Array.isArray(chain.arguments)
    ) {
      predicate = chain.arguments.at(0);
    }
    if (
      chain.type === "CallExpression" &&
      isAstNode(chain.callee) &&
      getPropertyName(chain.callee.property) === "set"
    ) {
      return false;
    }
    chain = chain.parent;
  }
  return hasGuardedPredicate(context, predicate, plan);
};

type DrizzleUpdateOptions = {
  context: ReplayContext;
  node: AstNode;
  callee: AstNode;
  method: string;
  report: ReportWrite;
};

const handleDrizzleUpdate = ({
  context,
  node,
  callee,
  method,
  report,
}: DrizzleUpdateOptions) => {
  const argumentsList = Array.isArray(node.arguments) ? node.arguments : [];
  const argument = unwrapExpression(argumentsList.at(0));
  if (method === "set") {
    const receiver = unwrapExpression(callee.object);
    const variable = isIdentifierReference(receiver)
      ? resolveVariable(context, receiver)
      : null;
    const update =
      variable === null
        ? receiver
        : unwrapExpression(stableInitializer(variable));
    if (
      !isAstNode(update) ||
      update.type !== "CallExpression" ||
      !isAstNode(update.callee) ||
      getPropertyName(update.callee.property) !== "update"
    ) {
      return;
    }
    if (
      !isAstNode(argument) ||
      argument.type !== "MemberExpression" ||
      getPropertyName(argument.property) !== "set"
    ) {
      report(node);
      return;
    }
    const plan = planBinding(context, argument.object);
    if (plan !== null && updateHasGuard(context, node, plan)) {
      return;
    }
  } else if (
    isAstNode(argument) &&
    argument.type === "ObjectExpression" &&
    Array.isArray(argument.properties) &&
    conflictUpdateHasGuard(context, argument.properties)
  ) {
    return;
  }
  report(node);
};

const conflictUpdateHasGuard = (
  context: ReplayContext,
  properties: unknown[],
) => {
  const options = orderedReplayOptions({
    properties,
    describe: (property) => {
      if (!isAstNode(property)) {
        return { kind: "unresolved" };
      }
      if (property.type === "SpreadElement") {
        const spread = unwrapExpression(property.argument);
        if (
          planBinding(context, spread) !== null ||
          planOwnerCall(context, spread)
        ) {
          return { kind: "plan" };
        }
        return spread?.type === "ObjectExpression" &&
          Array.isArray(spread.properties)
          ? { kind: "spread", properties: spread.properties }
          : { kind: "unresolved" };
      }
      const key = getPropertyName(property.key);
      return property.type === "Property" &&
        property.computed !== true &&
        property.method !== true &&
        property.kind === "init" &&
        key !== null
        ? { kind: "property", key }
        : { kind: "unresolved" };
    },
  });
  if (options.status === "unsafe") {
    return false;
  }
  if (options.entries.some((entry) => entry.kind === "plan")) {
    return true;
  }
  const set = options.entries.find(
    (entry) => entry.kind === "property" && entry.key === "set",
  )?.node;
  const where = options.entries.find(
    (entry) => entry.kind === "property" && entry.key === "setWhere",
  )?.node;
  const value = isAstNode(set) ? unwrapExpression(set.value) : null;
  return (
    value?.type === "MemberExpression" &&
    memberPropertyName(value) === "set" &&
    isAstNode(where) &&
    hasGuardedPredicate(
      context,
      where.value,
      planBinding(context, value.object),
    )
  );
};

const handleCall = (
  context: ReplayContext,
  input: unknown,
  report: ReportWrite,
) => {
  if (!isAstNode(input)) {
    return;
  }
  const node = input;
  const imported = resolveImportedExpressionForEnforcement(
    context,
    node.callee,
  );
  if (
    imported?.source === "@/api/lib/case-law/replay-write" &&
    imported.imported === "replayRawWrite" &&
    Array.isArray(node.arguments) &&
    containsRawMutation(context, node.arguments.at(0))
  ) {
    report(node);
    return;
  }
  const callee = unwrapExpression(node.callee);
  if (!isAstNode(callee) || callee.type !== "MemberExpression") {
    return;
  }
  const method = getPropertyName(callee.property);
  if (["execute", "query", "unsafe"].includes(method ?? "")) {
    handleRawWrite(context, node, report);
    return;
  }
  if (method === "set" || method === "onConflictDoUpdate") {
    handleDrizzleUpdate({ context, node, callee, method, report });
  }
};

export default eslintCompatPlugin({
  meta: { name: "no-unguarded-case-law-replay-write" },
  rules: {
    "no-unguarded-case-law-replay-write": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: { mode: { enum: ["enforce", "audit"] } },
            additionalProperties: false,
          },
        ],
        messages: {
          unguarded:
            "Derive the replay SET and distinctness predicate together with replayWrite; apply its setWhere in the same mutation.",
        },
      },
      createOnce(context) {
        // Registered writes reported so far in this file, per registry entry.
        const reported = new Map<ReplayWriterOwner, number>();
        const report: ReportWrite = (input) => {
          if (!isAstNode(input)) {
            return;
          }
          // Resolve the import graph only for a potential unguarded write.
          const filename = filenameForContext(context);
          if (!fileIsReplayWriter(filename)) {
            return;
          }
          const node = input;
          const option = context.options.at(0);
          const mode =
            typeof option === "object" && option !== null && "mode" in option
              ? option.mode
              : "enforce";
          const scope = enclosingScopePath(node);
          const owners: readonly ReplayWriterOwner[] = REPLAY_WRITER_REGISTRY;
          const registered = owners.find(
            (owner) => filename.endsWith(owner.file) && owner.owner === scope,
          );
          if (mode !== "audit" && registered !== undefined) {
            // An owner covers the writes it lists; one more is reported.
            const count = (reported.get(registered) ?? 0) + 1;
            reported.set(registered, count);
            if (count <= (registered.sites ?? 1)) {
              return;
            }
          }
          context.report({ node, messageId: "unguarded" });
        };
        return {
          before() {
            reported.clear();
            const filename = filenameForContext(context);
            return (
              filename.endsWith(FIXTURE) ||
              (!filename.endsWith(OWNER) &&
                !filename.endsWith(".test.ts") &&
                REPLAY_CLOSURE_ROOTS.some((root) => filename.includes(root)))
            );
          },
          ReturnStatement(node) {
            const value = unwrapExpression(node.argument);
            if (
              isAstNode(value) &&
              value.type === "ObjectExpression" &&
              Array.isArray(value.properties)
            ) {
              const keys = value.properties.map((property) =>
                isAstNode(property) && property.type === "Property"
                  ? getPropertyName(property.key)
                  : null,
              );
              if (keys.includes("set") && keys.includes("where")) {
                report(node);
              }
            }
          },
          CallExpression(node) {
            handleCall(context, node, report);
          },
        };
      },
    },
  },
});
