import type { Plugin, Variable } from "@oxlint/plugins";

import {
  type AstNode,
  everyNode,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  type ScopeContext,
  someNode,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

/**
 * A row lock (`.from(table) ... .for("update" | "no key update")`) decides on
 * the rows it returned. A later `update(table)` / `delete(table)` in the same
 * function whose WHERE re-applies the lock's predicate instead of naming those
 * rows also writes every row that started to match after the lock was taken,
 * and that row was never checked. Only such a write is reported: one whose
 * WHERE contains every top-level conjunct of the lock's WHERE (handles of the
 * table resolved, local constants expanded). A write with a WHERE of its own
 * (a sweep of a parent, a key chosen elsewhere, no WHERE at all) is not.
 *
 * The write must be derived from the locked rows: lock through
 * `lockRowsForWrite` (apps/api/src/lib/db/aggregate-lock.ts) and write with
 * `.where(locked.where(...))`, which names the locked ids. A
 * `const locked = await lockRowsForWrite({ table: t, query })` (or another
 * helper in LOCKED_ROWS_HELPERS) is a lock on `t` with the query's filter: a
 * later write to `t` in the function that repeats it must use
 * `locked.where(...)` or pin `locked.ids`.
 *
 * After a plain `.for(...)` lock, the write's WHERE must have a top-level AND
 * conjunct that pins `table.id` (`eq` / `inArray`) and one of:
 * - the pinned ids come from the lock result (or from rows an earlier write
 *   to the table returned after the lock);
 * - an `UPDATE ... FROM` source built from the lock result, joined by
 *   `eq(table.id, ...)`;
 * - the ids are keys chosen elsewhere, not the id set the lock filtered;
 * - the pin is the lock's own single-row key, `eq(table.id, x)` in both.
 * Or the lock is key-shaped (only `eq(table.column, key)` where a key is a
 * variable, not a literal or an enum member, `inArray(table.column, keys)`,
 * and `and` / `or` of those) and the write keeps every one of its conjuncts:
 * every existing row the key names was locked whatever its state.
 * A value from the lock under `or`, `notInArray` or a non-id column does not
 * count: it can widen the write.
 *
 * A row joins a key only by being inserted, which the key's uniqueness or a
 * parent lock governs; this rule is about rows whose state changes into a
 * lock's filter after the lock.
 *
 * A lock that is a serialization fence should lock by key (every row of the
 * parent, whatever its state), so a write that keeps the key and narrows by
 * state passes.
 *
 * Flagged:
 *   const rows = await tx.select().from(t).where(open).for("update");
 *   await tx.update(t).set(done).where(open);
 *
 * Accepted:
 *   const rows = await tx.select().from(t).where(open).for("update");
 *   await tx.update(t).set(done).where(inArray(t.id, rows.map((r) => r.id)));
 *
 * Out of scope, because the rule reads one function at a time and only
 * Drizzle builders: raw SQL locks and raw `tx.execute(sql\`UPDATE ...\`)`
 * writes, lock helpers outside LOCKED_ROWS_HELPERS that return rows to a
 * caller, and writes made by a helper function the locking function calls.
 */

const RULE_NAME = "require-locked-rows-write";
// Owner helpers that lock rows and return `{ rows, ids, where }`, with the
// table they lock: null reads it from the `table` option.
const LOCKED_ROWS_HELPERS = new Map<string, string | null>([
  ["lockRowsForWrite", null],
  ["lockUnbillableRateCandidates", "timeEntries"],
]);
const WRITE_LOCKS = new Set(["update", "no key update"]);
const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);
// Nodes a lock result passes through on its way to a binding.
const RESULT_CARRIERS = new Set([
  "AwaitExpression",
  "ChainExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
]);
// Collection writes that make the receiver carry the argument.
const COLLECTING_METHODS = new Set(["push", "unshift", "add", "set"]);
const ID_PINS = new Set(["eq", "inArray"]);
// Tables whose primary key is not `id`: a pin on this column names one row
// just as `table.id` does elsewhere. Only a column that is the table's whole
// primary key belongs here.
const PRIMARY_KEY_COLUMNS = new Map<string, string>([
  ["workObligations", "entityId"],
]);
// Bound on following local declarations, which can refer to each other.
const MAX_EXPANSION_DEPTH = 4;

type LockSite = {
  node: AstNode;
  owner: AstNode;
  table: string;
  where: AstNode | null;
  bindings: Set<Variable>;
  /** Taken by `lockRowsForWrite`, whose `where(...)` is the only filter. */
  helper: boolean;
};

type WriteSite = {
  node: AstNode;
  /** The outermost call of the builder chain, which carries its result. */
  outer: AstNode;
  method: string;
  table: string;
  /** `UPDATE ... FROM` sources. */
  from: AstNode[];
  where: AstNode | null;
  returning: boolean;
};

const parentOf = (node: AstNode): AstNode | null =>
  isAstNode(node.parent) ? node.parent : null;

const argumentsOf = (node: AstNode): unknown[] =>
  Array.isArray(node.arguments) ? node.arguments : [];

const firstArgument = (node: AstNode) => {
  const argument = argumentsOf(node).at(0);
  return isAstNode(argument) ? argument : null;
};

const calledMethod = (call: AstNode) =>
  isAstNode(call.callee) && call.callee.type === "MemberExpression"
    ? memberPropertyName(call.callee)
    : null;

// The method calls of a builder chain, outermost first: called on the `for`
// call of `tx.select().from(t).where(w).for("update")` this yields for,
// where, from, select.
const chainCalls = (call: AstNode): AstNode[] => {
  const calls: AstNode[] = [];
  let current: unknown = call;
  while (isAstNode(current) && current.type === "CallExpression") {
    calls.push(current);
    const callee = current.callee;
    current =
      isAstNode(callee) && callee.type === "MemberExpression"
        ? callee.object
        : null;
  }
  return calls;
};

const chainArgument = (calls: AstNode[], method: string) => {
  const call = calls.find((candidate) => calledMethod(candidate) === method);
  return call ? firstArgument(call) : null;
};

const initializerOf = (context: ScopeContext, node: unknown) => {
  if (!isIdentifierReference(node)) {
    return null;
  }
  const variable = resolveVariable(context, node);
  const declaration = variable?.defs.at(0)?.node;
  return variable && isAstNode(declaration) && isIdentifier(declaration.id)
    ? stableInitializer(variable)
    : null;
};

// The table a handle names, by its schema export: `timeEntries`,
// `schema.timeEntries` and a local alias of either all name `timeEntries`.
const tableName = (
  context: ScopeContext,
  node: AstNode | null,
  depth = 0,
): string | null => {
  if (!node || depth > MAX_EXPANSION_DEPTH) {
    return null;
  }
  if (node.type === "MemberExpression") {
    return node.computed === true ? null : memberPropertyName(node);
  }
  if (!isIdentifier(node)) {
    return null;
  }
  const alias = initializerOf(context, node);
  return alias &&
    (alias.type === "Identifier" || alias.type === "MemberExpression")
    ? tableName(context, alias, depth + 1)
    : node.name;
};

// `table.column` for a table handle named `table`.
const columnOf = (context: ScopeContext, node: unknown, table: string) =>
  isAstNode(node) &&
  node.type === "MemberExpression" &&
  isAstNode(node.object) &&
  tableName(context, node.object) === table
    ? memberPropertyName(node)
    : null;

const enclosingFunction = (node: AstNode): AstNode | null => {
  let current = parentOf(node);
  while (current && !FUNCTION_TYPES.has(current.type)) {
    current = parentOf(current);
  }
  return current;
};

const contains = (outer: AstNode, inner: AstNode) =>
  outer.range[0] <= inner.range[0] && outer.range[1] >= inner.range[1];

// A callback whose whole body is the lock (`(cap) => tx.select()...for(...)`)
// hands the rows to its caller; the decision is made where they are bound.
const returnsOnly = (fn: AstNode, expression: AstNode) => {
  const body = fn.body;
  if (!isAstNode(body)) {
    return false;
  }
  if (body.type !== "BlockStatement") {
    return contains(body, expression);
  }
  const statements = Array.isArray(body.body) ? body.body : [];
  const only = statements.at(0);
  return (
    statements.length === 1 &&
    isAstNode(only) &&
    only.type === "ReturnStatement"
  );
};

// The handle a builder chain starts from: `tx` in `tx.select()...for()`.
const chainRoot = (call: AstNode) => {
  let current: unknown = call;
  while (
    isAstNode(current) &&
    (current.type === "CallExpression" || current.type === "MemberExpression")
  ) {
    current =
      current.type === "CallExpression" ? current.callee : current.object;
  }
  return isIdentifier(current) ? current.name : null;
};

// A callback that receives the transaction (`safeDb((tx) => ...)`) is the
// whole transaction; a write after it runs in another one.
const receivesHandle = (fn: AstNode, handle: string | null) =>
  handle !== null &&
  someNode(fn.params, (node) => valueIdentifier(node) === handle);

// The function that owns the lock result, and the expression whose value
// carries the locked rows inside it.
const lockOwner = (lock: AstNode) => {
  const handle = chainRoot(lock);
  let carrier = lock;
  let owner = enclosingFunction(lock);
  while (
    owner &&
    returnsOnly(owner, carrier) &&
    !receivesHandle(owner, handle)
  ) {
    // Climb out of the callback to the call that receives it
    // (`readBounded({ limit: (cap) => ... })`).
    let receiver = parentOf(owner);
    while (receiver && receiver.type !== "CallExpression") {
      receiver = parentOf(receiver);
    }
    const outer = receiver ? enclosingFunction(receiver) : null;
    if (!receiver || !outer) {
      break;
    }
    carrier = receiver;
    owner = outer;
  }
  return { owner, carrier };
};

// Identifiers that name a value, not a property: `rows` in `rows.id` and in
// `{ ids: rows }`, never `id` or `ids`.
const valueIdentifier = (node: AstNode) => {
  if (node.type !== "Identifier" || typeof node.name !== "string") {
    return null;
  }
  const parent = parentOf(node);
  if (parent?.type.startsWith("TS") && parent.expression !== node) {
    return null;
  }
  const propertyName =
    (parent?.type === "MemberExpression" &&
      parent.property === node &&
      parent.computed !== true) ||
    (parent?.type === "Property" &&
      parent.key === node &&
      parent.computed !== true &&
      parent.shorthand !== true);
  return propertyName ? null : node.name;
};

// Type names and unrelated bindings with the same spelling cannot carry rows.
const bindingOf = (context: ScopeContext, node: unknown) =>
  isIdentifierReference(node) &&
  isAstNode(node) &&
  valueIdentifier(node) !== null
    ? resolveVariable(context, node)
    : null;

const bindingsIn = (context: ScopeContext, roots: unknown) =>
  everyNode(roots)
    .map((node) => bindingOf(context, node))
    .filter((variable) => variable !== null);

const readsAny = (
  context: ScopeContext,
  root: unknown,
  bindings: ReadonlySet<Variable>,
) =>
  someNode(root, (node) => {
    const variable = bindingOf(context, node);
    return variable !== null && bindings.has(variable);
  });

// Bindings that receive the lock result: `const rows = await lock`,
// `const [row] = await lock`, `const row = (await lock).at(0)`,
// `const [row] = ready ? await lock : []`, `rows = await lock`.
const lockBindings = (context: ScopeContext, carrier: AstNode) => {
  let current = carrier;
  let parent = parentOf(current);
  while (
    parent &&
    (RESULT_CARRIERS.has(parent.type) ||
      (parent.type === "MemberExpression" && parent.object === current) ||
      (parent.type === "CallExpression" && parent.callee === current))
  ) {
    current = parent;
    parent = parentOf(current);
  }
  const pattern =
    parent?.type === "VariableDeclarator"
      ? parent.id
      : parent?.type === "AssignmentExpression"
        ? parent.left
        : null;
  return new Set(bindingsIn(context, pattern));
};

// A lock owner can contain several writes. Index local predicates and the
// direction values flow once, then start each write at its own preceding locks.
type ScopeIndex = {
  context: ScopeContext;
  values: Map<Variable, AstNode[]>;
  dependents: Map<Variable, Set<Variable>>;
};
const indexScope = (context: ScopeContext, scope: AstNode) => {
  const values = new Map<Variable, AstNode[]>();
  const dependents = new Map<Variable, Set<Variable>>();
  const collect = (target: AstNode, value: AstNode) => {
    const name = bindingOf(context, target);
    if (!name) {
      return;
    }
    const list = values.get(name);
    if (list) {
      list.push(value);
    } else {
      values.set(name, [value]);
    }
  };
  const connect = (source: unknown, pattern: unknown) => {
    const targets = bindingsIn(context, pattern);
    if (targets.length === 0) {
      return;
    }
    for (const name of bindingsIn(context, source)) {
      let next = dependents.get(name);
      if (!next) {
        next = new Set<Variable>();
        dependents.set(name, next);
      }
      for (const target of targets) {
        next.add(target);
      }
    }
  };
  for (const node of everyNode(scope)) {
    if (node.type === "VariableDeclarator") {
      if (isIdentifier(node.id) && isAstNode(node.init)) {
        collect(node.id, node.init);
      }
      connect(node.init, node.id);
    } else if (
      node.type === "AssignmentExpression" ||
      node.type === "ForOfStatement"
    ) {
      connect(node.right, node.left);
    } else if (
      node.type === "CallExpression" &&
      isAstNode(node.callee) &&
      node.callee.type === "MemberExpression"
    ) {
      const receiver = node.callee.object;
      const collects =
        isIdentifier(receiver) &&
        COLLECTING_METHODS.has(memberPropertyName(node.callee) ?? "");
      if (collects) {
        connect(node.arguments, receiver);
      }
      for (const argument of argumentsOf(node)) {
        if (!isAstNode(argument)) {
          continue;
        }
        if (collects) {
          collect(receiver, argument);
        }
        if (FUNCTION_TYPES.has(argument.type)) {
          connect(receiver, argument.params);
        }
      }
    }
  }
  return { context, values, dependents };
};

const deriveBindings = (
  { dependents }: ScopeIndex,
  seed: ReadonlySet<Variable>,
) => {
  const bindings = new Set(seed);
  // Set iteration visits newly added names once, even for cyclic assignments.
  for (const name of bindings) {
    for (const next of dependents.get(name) ?? []) {
      bindings.add(next);
    }
  }
  return bindings;
};

// The top-level conjuncts of a predicate, following `and(...)`, spreads and
// local predicate variables.
const conjunctsOf = (
  scope: ScopeIndex,
  node: AstNode | null,
  depth = 0,
): AstNode[] => {
  if (!node) {
    return [];
  }
  if (depth > MAX_EXPANSION_DEPTH) {
    return [node];
  }
  if (node.type === "CallExpression" && isIdentifier(node.callee, "and")) {
    return argumentsOf(node)
      .filter(isAstNode)
      .flatMap((argument) => conjunctsOf(scope, argument, depth + 1));
  }
  if (node.type === "SpreadElement" && isAstNode(node.argument)) {
    return conjunctsOf(scope, node.argument, depth + 1);
  }
  if (node.type === "ArrayExpression" && Array.isArray(node.elements)) {
    return node.elements
      .filter(isAstNode)
      .flatMap((element) => conjunctsOf(scope, element, depth + 1));
  }
  if (isIdentifier(node)) {
    const binding = bindingOf(scope.context, node);
    const values = binding ? (scope.values.get(binding) ?? []) : [];
    return values.length === 0
      ? [node]
      : values.flatMap((value) => conjunctsOf(scope, value, depth + 1));
  }
  return [node];
};

// `eq(table.id, x)` / `inArray(table.id, xs)` (or the table's own primary-key
// column from PRIMARY_KEY_COLUMNS), keyed by operator and the source text of
// the value.
const idPin = (
  node: AstNode,
  {
    context,
    table,
    text,
  }: { context: ScopeContext; table: string; text: (node: AstNode) => string },
) => {
  if (
    node.type !== "CallExpression" ||
    !isIdentifier(node.callee) ||
    !ID_PINS.has(node.callee.name)
  ) {
    return null;
  }
  const [column, value] = argumentsOf(node);
  return columnOf(context, column, table) ===
    (PRIMARY_KEY_COLUMNS.get(table) ?? "id") && isAstNode(value)
    ? {
        operator: node.callee.name,
        value,
        key: `${node.callee.name}:${normalized(text(value))}`,
      }
    : null;
};

const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/u;

// Source text compared across the lock and the write, layout ignored.
const normalized = (source: string) =>
  source.replace(/\s+/gu, "").replaceAll(",)", ")");

// A key value names an identity (`orgId`, `target.family`, `keyFor(id)`); a
// literal or an enum member (`"open"`, `STATUS.APPROVED`) names a state a row
// can move into after the lock. A lone constant identifier is a fixed key.
const isKeyValue = (value: unknown): boolean => {
  if (!isAstNode(value) || value.type === "Literal") {
    return false;
  }
  if (value.type === "TemplateLiteral") {
    return Array.isArray(value.expressions) && value.expressions.length > 0;
  }
  if (value.type === "MemberExpression") {
    let root: unknown = value;
    while (isAstNode(root) && root.type === "MemberExpression") {
      root = root.object;
    }
    return !(isIdentifier(root) && CONSTANT_NAME.test(root.name));
  }
  return true;
};

// A list of keys (`ids`, `[...ids]`); a constant list (`OPEN_STATUSES`) is a
// set of states.
const isKeyList = (
  input: unknown,
  actual = unwrapExpression,
  ancestors: readonly AstNode[] = [],
): boolean => {
  const value = actual(input);
  if (isIdentifier(value)) {
    return !CONSTANT_NAME.test(value.name);
  }
  if (value?.type === "ArrayExpression") {
    // Following defaults can return to the same array through a spread.
    if (ancestors.includes(value)) {
      return false;
    }
    const elements = Array.isArray(value.elements) ? value.elements : [];
    return elements.every((element) =>
      isAstNode(element) && element.type === "SpreadElement"
        ? isKeyList(element.argument, actual, [...ancestors, value])
        : isKeyValue(actual(element)),
    );
  }
  return isKeyValue(value);
};

// `...items.map((item) => and(...))` stands for each mapped predicate.
const mappedOperand = (operand: AstNode, arrayInput: boolean): AstNode => {
  const spread = arrayInput
    ? operand
    : operand.type === "SpreadElement" && isAstNode(operand.argument)
      ? operand.argument
      : null;
  const callback =
    spread?.type === "CallExpression" ? firstArgument(spread) : null;
  return spread &&
    calledMethod(spread) === "map" &&
    callback?.type === "ArrowFunctionExpression" &&
    isAstNode(callback.body) &&
    callback.body.type !== "BlockStatement"
    ? callback.body
    : operand;
};

const usesParameterDefault = (
  context: ScopeContext,
  argument: AstNode | null,
) =>
  argument === null ||
  (isIdentifier(argument, "undefined") &&
    !bindingOf(context, argument)?.defs.length);

// A predicate that names rows by identity, never by state: `eq(table.col,
// key)`, `inArray(table.col, keys)`, and `and` / `or` of those. Every existing
// row it names stays locked whatever happens to its state, so no other row can
// move into it after the lock.
const isKeyShaped = (
  {
    scope,
    table,
    ancestors = [],
    parameters,
  }: {
    scope: ScopeIndex;
    table: string;
    ancestors?: readonly AstNode[];
    parameters?: ReadonlyMap<Variable, AstNode> | undefined;
  },
  node: AstNode,
): boolean => {
  const { context } = scope;
  if (
    node.type !== "CallExpression" ||
    !isIdentifier(node.callee) ||
    ancestors.includes(node)
  ) {
    return false;
  }
  const operator = node.callee.name;
  const binding = resolveImportedExpressionForEnforcement(context, node.callee);
  const arrayInput =
    binding?.source === "@/api/db/predicates" &&
    (binding.imported === "anyOf" || binding.imported === "allOf");
  if (operator === "and" || operator === "or" || arrayInput) {
    const operands = argumentsOf(node)
      .filter(isAstNode)
      .map((operand) => mappedOperand(operand, arrayInput));
    return (
      operands.length > 0 &&
      operands.every((operand) =>
        conjunctsOf(scope, operand).every((part) =>
          isKeyShaped(
            { scope, table, ancestors: [...ancestors, node], parameters },
            part,
          ),
        ),
      )
    );
  }
  // A helper's formal parameter may stand for a literal state or a list of
  // states. Carry the actual value through nested helpers by binding identity.
  const actual = (input: unknown, bindings = parameters) => {
    const value = unwrapExpression(input);
    if (!bindings) {
      return value;
    }
    const formal = bindingOf(context, value);
    return formal ? (bindings.get(formal) ?? value) : value;
  };
  if (!ID_PINS.has(operator)) {
    const helper = initializerOf(context, node.callee);
    if (
      helper?.type !== "ArrowFunctionExpression" ||
      !Array.isArray(helper.params) ||
      !isAstNode(helper.body) ||
      helper.body.type === "BlockStatement"
    ) {
      return false;
    }
    const supplied = new Map(parameters);
    const args = argumentsOf(node);
    for (const [index, param] of helper.params.entries()) {
      const defaulted = isAstNode(param) && param.type === "AssignmentPattern";
      const passed = actual(args.at(index));
      // A default can refer to an earlier parameter in this same call.
      const arg =
        defaulted && usesParameterDefault(context, passed)
          ? actual(param.right, supplied)
          : passed;
      if (!arg || arg.type === "SpreadElement") {
        return false;
      }
      const parameter = bindingOf(context, defaulted ? param.left : param);
      if (parameter) {
        supplied.set(parameter, arg);
      } else if (!isIdentifier(arg) && arg.type !== "MemberExpression") {
        // Destructured owners can name a row. A constructed object may carry
        // literal state in any of its fields.
        return false;
      }
    }
    return isKeyShaped(
      {
        scope: indexScope(context, helper),
        table,
        ancestors: [...ancestors, node],
        parameters: supplied,
      },
      helper.body,
    );
  }
  const [column, operand] = argumentsOf(node);
  return (
    columnOf(context, column, table) !== null &&
    (operator === "inArray"
      ? isKeyList(operand, actual)
      : isKeyValue(actual(operand)))
  );
};

const writeSite = (context: ScopeContext, call: AstNode): WriteSite | null => {
  const method = calledMethod(call);
  if (method !== "update" && method !== "delete") {
    return null;
  }
  const table = tableName(context, firstArgument(call));
  if (!table) {
    return null;
  }
  // Walk outward along the builder: update(t).set(v).from(s).where(w).
  const from: AstNode[] = [];
  let where: AstNode | null = null;
  let returning = false;
  let current = call;
  let parent = parentOf(current);
  while (parent?.type === "MemberExpression" && parent.object === current) {
    const outer = parentOf(parent);
    if (!outer || outer.type !== "CallExpression" || outer.callee !== parent) {
      break;
    }
    const step = memberPropertyName(parent);
    const argument = firstArgument(outer);
    if (step === "where" && argument) {
      where = argument;
    } else if (step === "from" && argument) {
      from.push(argument);
    } else if (step === "returning") {
      returning = true;
    }
    current = outer;
    parent = parentOf(current);
  }
  return { node: call, outer: current, method, table, from, where, returning };
};

// `lockRowsForWrite({ table: t, query })` locks rows of `t`; its result is
// the lock result.
const ownerLockSite = (
  context: ScopeContext,
  node: AstNode,
): LockSite | null => {
  if (!isIdentifier(node.callee)) {
    return null;
  }
  const fixedTable = LOCKED_ROWS_HELPERS.get(node.callee.name);
  if (fixedTable === undefined) {
    return null;
  }
  const options = firstArgument(node);
  const properties =
    options?.type === "ObjectExpression" && Array.isArray(options.properties)
      ? options.properties.filter(isAstNode)
      : [];
  const tableProperty = properties.find(
    (property) =>
      property.type === "Property" &&
      isIdentifier(property.key, "table") &&
      property.computed !== true,
  );
  const table =
    fixedTable ??
    tableName(
      context,
      isAstNode(tableProperty?.value) ? tableProperty.value : null,
    );
  if (!table) {
    return null;
  }
  // The helper's filter: the WHERE of its `query`, or the condition a
  // fixed-table helper takes after the transaction.
  const queryProperty = properties.find(
    (property) =>
      property.type === "Property" &&
      isIdentifier(property.key, "query") &&
      property.computed !== true,
  );
  const conditionArgument = argumentsOf(node).at(1);
  const where =
    fixedTable === null
      ? isAstNode(queryProperty?.value)
        ? chainArgument(chainCalls(queryProperty.value), "where")
        : null
      : isAstNode(conditionArgument)
        ? conditionArgument
        : null;
  const { owner, carrier } = lockOwner(node);
  return owner
    ? {
        node,
        owner,
        table,
        where,
        bindings: lockBindings(context, carrier),
        helper: true,
      }
    : null;
};

const lockSite = (context: ScopeContext, node: AstNode): LockSite | null => {
  const strength = staticStringValue(argumentsOf(node).at(0));
  if (strength === null || !WRITE_LOCKS.has(strength)) {
    return null;
  }
  const calls = chainCalls(node);
  const table = tableName(context, chainArgument(calls, "from"));
  if (!table) {
    return null;
  }
  const { owner, carrier } = lockOwner(node);
  return owner
    ? {
        node,
        owner,
        table,
        where: chainArgument(calls, "where"),
        bindings: lockBindings(context, carrier),
        helper: false,
      }
    : null;
};

// `locked.where(...)` on a binding of the helper's result, or the destructured
// `where(...)` of `const { where } = await lockRowsForWrite(...)`.
const isLockedWhere = (
  context: ScopeContext,
  where: AstNode | null,
  bindings: ReadonlySet<Variable>,
) => {
  if (where?.type !== "CallExpression" || !isAstNode(where.callee)) {
    return false;
  }
  const callee = where.callee;
  const target = bindingOf(
    context,
    calledMethod(where) === "where" ? callee.object : callee,
  );
  return target !== null && bindings.has(target);
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          rederived:
            "This {{method}} on {{table}} follows a row lock on it but re-derives its WHERE, so it also writes rows that only matched after the lock. Lock with lockRowsForWrite and write with .where(locked.where()), or restrict the WHERE to the locked rows.",
        },
      },
      createOnce(context) {
        const locks: LockSite[] = [];
        const writes: WriteSite[] = [];
        const indexes = new Map<AstNode, ScopeIndex>();
        const scopeFor = (owner: AstNode) => {
          const known = indexes.get(owner);
          if (known) {
            return known;
          }
          const index = indexScope(context, owner);
          indexes.set(owner, index);
          return index;
        };
        const text = (node: AstNode) =>
          context.sourceCode.text.slice(node.range[0], node.range[1]);
        // The write re-applies the lock's own filter: every top-level
        // conjunct of the lock's WHERE also appears in the write's. A write
        // whose WHERE is its own (a sweep of a parent, a key chosen
        // elsewhere, no WHERE at all) says nothing about the locked rows.
        // A conjunct's source with every handle of `table` (an alias, a
        // schema member) spelled as the table, so `eq(entries.status, x)`
        // and `eq(timeEntries.status, x)` compare equal.
        const filterText = (node: AstNode, table: string) => {
          const handles = everyNode(node)
            .filter(
              (member) =>
                member.type === "MemberExpression" &&
                isAstNode(member.object) &&
                columnOf(context, member, table) !== null,
            )
            .flatMap((member) =>
              isAstNode(member.object) ? [member.object.range] : [],
            )
            .toSorted((left, right) => left[0] - right[0]);
          let source = "";
          let cursor = node.range[0];
          for (const [start, end] of handles) {
            source += context.sourceCode.text.slice(cursor, start) + table;
            cursor = end;
          }
          source += context.sourceCode.text.slice(cursor, node.range[1]);
          return normalized(source);
        };
        const repeatsFilter = (write: WriteSite, lock: LockSite) => {
          const scope = scopeFor(lock.owner);
          const lockConjuncts = conjunctsOf(scope, lock.where);
          if (lockConjuncts.length === 0) {
            return false;
          }
          // Anywhere in the write's WHERE, so `or(<locked ids>, <filter>)`
          // repeats it too.
          const writeFilters = new Set(
            conjunctsOf(scope, write.where)
              .flatMap((node) => everyNode(node))
              .flatMap((node) => {
                // A lock result names the lock, not a filter of the write.
                const binding = bindingOf(context, node);
                return binding &&
                  !locks.some(({ bindings }) => bindings.has(binding))
                  ? conjunctsOf(scope, node).flatMap((value) =>
                      everyNode(value),
                    )
                  : [node];
              })
              .map((node) => filterText(node, write.table)),
          );
          return lockConjuncts.every((node) =>
            writeFilters.has(filterText(node, lock.table)),
          );
        };
        const pinned = (write: WriteSite, preceding: LockSite[]) => {
          const owner = preceding.at(0)?.owner;
          if (!owner) {
            return true;
          }
          // After the helper, the write's whole WHERE is `locked.where(...)`:
          // wrapping it (`or(locked.where(), x)`) would widen it again.
          const helperLocks = preceding.filter(({ helper }) => helper);
          if (
            helperLocks.some((lock) =>
              isLockedWhere(context, write.where, lock.bindings),
            )
          ) {
            return true;
          }
          const seed = new Set<Variable>();
          for (const lock of preceding) {
            for (const name of lock.bindings) {
              seed.add(name);
            }
          }
          // Rows an earlier write to the same table returned after the lock
          // are a subset of what that write reached, so they count as locked.
          for (const earlier of writes) {
            if (
              earlier.returning &&
              earlier.table === write.table &&
              earlier.node.range[1] < write.node.range[0] &&
              preceding.some(
                (lock) =>
                  lock.node.range[1] < earlier.node.range[0] &&
                  contains(lock.owner, earlier.node),
              )
            ) {
              for (const name of lockBindings(context, earlier.outer)) {
                seed.add(name);
              }
            }
          }
          const scope = scopeFor(owner);
          const derived = deriveBindings(scope, seed);
          // Only top-level AND conjuncts narrow the write; anything under
          // `or`, `not` or `notInArray` can widen it.
          const conjuncts = conjunctsOf(scope, write.where);
          const pins = conjuncts.flatMap(
            (node) => idPin(node, { context, table: write.table, text }) ?? [],
          );
          // `eq` / `inArray(table.id, <from the locked rows>)`.
          if (pins.some(({ value }) => readsAny(context, value, derived))) {
            return true;
          }
          // `UPDATE ... FROM (<locked rows>) WHERE table.id = source.id`.
          if (
            readsAny(context, write.from, derived) &&
            pins.some(({ operator }) => operator === "eq")
          ) {
            return true;
          }
          const writeConjuncts = new Set(
            conjuncts.map((node) => normalized(text(node))),
          );
          return preceding.some((lock) => {
            const lockScope = scopeFor(lock.owner);
            const lockConjuncts = conjunctsOf(lockScope, lock.where);
            const lockPins = lockConjuncts.flatMap(
              (node) => idPin(node, { context, table: lock.table, text }) ?? [],
            );
            // A key-shaped lock holds every existing row it names, so a write
            // that keeps all of its conjuncts reaches only locked rows,
            // whatever it adds to narrow them.
            const keepsKeyLock =
              lockConjuncts.length > 0 &&
              lockConjuncts.every(
                (node) =>
                  isKeyShaped({ scope: lockScope, table: lock.table }, node) &&
                  writeConjuncts.has(normalized(text(node))),
              );
            // One row by primary key: the lock read exactly that row.
            const keepsRowKey = lockPins.some(
              (lockPin) =>
                lockPin.operator === "eq" &&
                pins.some(({ key }) => key === lockPin.key),
            );
            // Rows named by ids chosen elsewhere (`inArray(t.id, dependents)`)
            // cannot move into the set. Ids the lock itself filtered by state
            // can: that is the re-derived write this rule exists for.
            const namesOtherIds = pins.some(
              (pin) =>
                (pin.operator === "inArray"
                  ? isKeyList(pin.value)
                  : isKeyValue(pin.value)) &&
                lockPins.every(({ key }) => key !== pin.key),
            );
            return keepsKeyLock || keepsRowKey || namesOtherIds;
          });
        };
        return {
          before() {
            locks.length = 0;
            writes.length = 0;
            indexes.clear();
          },
          CallExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            if (calledMethod(node) === "for") {
              const lock = lockSite(context, node);
              if (lock) {
                locks.push(lock);
              }
              return;
            }
            const ownerLock = ownerLockSite(context, node);
            if (ownerLock) {
              locks.push(ownerLock);
              return;
            }
            const write = writeSite(context, node);
            if (write) {
              writes.push(write);
            }
          },
          "Program:exit"() {
            for (const write of writes) {
              const preceding = locks.filter(
                (lock) =>
                  lock.table === write.table &&
                  lock.node.range[1] < write.node.range[0] &&
                  contains(lock.owner, write.node),
              );
              if (
                !preceding.some((lock) => repeatsFilter(write, lock)) ||
                pinned(write, preceding)
              ) {
                continue;
              }
              context.report({
                node: write.node,
                messageId: "rederived",
                data: { method: write.method, table: write.table },
              });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
