import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Context, Variable } from "@oxlint/plugins";

import {
  CASE_LAW_DECISION_INPUTS,
  CASE_LAW_DECISION_RESOLUTION_WRITE_EXTRA_COLUMNS,
  isResolutionWritePurpose,
} from "../apps/api/src/db/case-law-decision-trigger-inputs.ts";
import type { AstNode, FilenameContext, ScopeContext } from "./utils.ts";
import {
  canonicalModuleId,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isStringLiteral,
  isTestFile,
  memberPropertyName,
  repoRelativeFilename,
  resolveImport,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

/**
 * Writes the citation graph reads run where the graph can see them.
 *
 * - Decision identifiers, and decision rows (an insert, a delete, or an update
 *   that may set a column resolution reads, from `CASE_LAW_DECISION_INPUTS`),
 *   are written only inside `writeDecisionResolution`
 *   (apps/api/src/lib/case-law/decision-resolution-write.ts), which
 *   invalidates the citations the write answers differently.
 * - Citations, decision aliases and citation arrivals are written only in a
 *   transaction the citation graph admitted
 *   (apps/api/src/lib/case-law/citation-graph-transaction.ts).
 *
 * A write is a Drizzle `.insert/.update/.delete(table)` or a `sql` template
 * whose text inserts into, updates or deletes from one of the tables, by name
 * or by an interpolated schema table. The template's own call site decides:
 * the receiver of the `.execute` it is passed to, or else a parameter of a
 * function around it. An update whose columns cannot be read counts as one
 * that sets them.
 *
 * An admitted transaction is a parameter typed by the owners' transaction
 * types (directly, through a local alias, or as a type parameter's bound),
 * or the parameter of a callback an owner's admission runs.
 */

const RULE_NAME = "case-law-graph-write-owner";
const GRAPH_OWNER = "apps/api/src/lib/case-law/citation-graph-transaction";
const RESOLUTION_OWNER = "apps/api/src/lib/case-law/decision-resolution-write";
const ROW_WRITE_OWNER =
  "apps/api/src/handlers/case-law/ingestion/pipeline/held-decision-attachment";
const REPLAY_WRITE_MODULE = "apps/api/src/lib/case-law/replay-write";
const SCHEMA_MODULE = "apps/api/src/db/schema";

/** What a write needs: any graph admission, or the resolution write. */
type Level = "graph" | "resolution";

const LEVEL_RANK: Record<Level, number> = { graph: 1, resolution: 2 };

const ADMITTED_TYPES: ReadonlyMap<string, { module: string; level: Level }> =
  new Map([
    ["CitationGraphTransaction", { module: GRAPH_OWNER, level: "graph" }],
    [
      "ExclusiveCitationGraphTransaction",
      { module: GRAPH_OWNER, level: "graph" },
    ],
    [
      "DecisionResolutionWriteTransaction",
      { module: RESOLUTION_OWNER, level: "resolution" },
    ],
  ]);

const ADMISSIONS: ReadonlyMap<string, { module: string; level: Level }> =
  new Map([
    ["runCitationGraphTransaction", { module: GRAPH_OWNER, level: "graph" }],
    [
      "runExclusiveCitationGraphTransaction",
      { module: GRAPH_OWNER, level: "graph" },
    ],
    ["queueCitationGraphTransaction", { module: GRAPH_OWNER, level: "graph" }],
    ["tryCitationGraphTransaction", { module: GRAPH_OWNER, level: "graph" }],
    ["admitDecisionRowWrite", { module: ROW_WRITE_OWNER, level: "graph" }],
    [
      "writeDecisionResolution",
      { module: RESOLUTION_OWNER, level: "resolution" },
    ],
  ]);

const DECISIONS = "caseLawDecisions";
const IDENTIFIERS = "caseLawDecisionIdentifiers";
const CITATIONS = "caseLawCitations";

/**
 * Citation columns that label an edge rather than resolve it: neither the
 * resolver nor the citation statistics read them, so an update setting only
 * these needs no graph admission. Every other citation write does, `polarity`
 * among them: the statistics count by it.
 */
const CITATION_LABEL_COLUMNS: ReadonlySet<string> = new Set([
  "polaritySource",
  "polarityClassifierVersion",
  "polarityRuleId",
  "polarityEvidenceWindows",
  "polarityConfidence",
  "doctrinalTreatment",
]);

/** Every write to these tables needs the level. */
const TABLE_LEVELS: ReadonlyMap<string, Level> = new Map([
  [IDENTIFIERS, "resolution"],
  [CITATIONS, "graph"],
  ["caseLawDecisionAliases", "graph"],
  ["caseLawCitationArrivals", "graph"],
]);

const SQL_NAMES: ReadonlyMap<string, string> = new Map([
  [IDENTIFIERS, "case_law_decision_identifiers"],
  ["caseLawCitations", "case_law_citations"],
  ["caseLawDecisionAliases", "case_law_decision_aliases"],
  ["caseLawCitationArrivals", "case_law_citation_arrivals"],
  [DECISIONS, "case_law_decisions"],
]);
const TABLES_BY_SQL_NAME: ReadonlyMap<string, string> = new Map(
  [...SQL_NAMES].map(([table, name]) => [name, table]),
);
/** The schema exports of every table this rule guards. */
const GUARDED_TABLES: ReadonlySet<string> = new Set(SQL_NAMES.keys());

/**
 * Decision columns a write may not set outside the resolution write, which
 * also holds the neighbours' rows a counted input's trigger takes.
 */
const RESOLUTION_COLUMNS: ReadonlySet<string> = new Set([
  ...CASE_LAW_DECISION_RESOLUTION_WRITE_EXTRA_COLUMNS,
  ...CASE_LAW_DECISION_INPUTS.filter((input) =>
    input.purposes.some(isResolutionWritePurpose),
  ).map((input) => input.column),
]);

/**
 * Column sets owned elsewhere that never set a resolution column; each owner
 * asserts that against `CaseLawDecisionResolutionColumn` at compile time.
 */
const NON_RESOLUTION_SETS: ReadonlyMap<string, string> = new Map([
  [
    "TRIMMED_CORPUS_PAYLOAD_COLUMNS",
    "apps/api/src/lib/legal-search/corpus-storage",
  ],
  ["corpusMirrorColumns", "apps/api/src/lib/legal-search/corpus-storage"],
]);

/**
 * Metadata writers that touch only a key resolution never reads; their
 * module asserts that against the resolution inputs at compile time.
 */
const KEY_SCOPED_METADATA_MODULE =
  "apps/api/src/lib/case-law/decision-key-scoped-metadata";
const KEY_SCOPED_METADATA: ReadonlySet<string> = new Set([
  "readOutcomeMetadataSql",
  "clearedReadOutcomeMetadataSql",
  "keptOrSetMetadataKeySql",
]);
const METADATA = "metadata";
const snakeCase = (name: string) =>
  name.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
const RESOLUTION_SQL_COLUMNS: ReadonlySet<string> = new Set(
  [...RESOLUTION_COLUMNS].map(snakeCase),
);

type RuleContext = Context & ScopeContext & FilenameContext;

const programOf = (node: AstNode): AstNode | null => {
  let current: unknown = node;
  while (isAstNode(current) && current.type !== "Program") {
    current = current.parent;
  }
  return isAstNode(current) ? current : null;
};

/** Module paths that hold the case-law graph's writers and readers. */
const CASE_LAW_PATH = /(?:^|[/@])(?:case-law|legal-search)(?:[/-]|$)/u;

const reachingPrograms = new WeakMap<AstNode, boolean>();

/**
 * Whether a module can write the case-law graph: it sits on a case-law or
 * legal-search path, imports from one, or imports a guarded table.
 */
const reachesCaseLawGraph = (filename: string, program: AstNode): boolean => {
  const known = reachingPrograms.get(program);
  if (known !== undefined) {
    return known;
  }
  const body: readonly unknown[] = Array.isArray(program.body)
    ? program.body
    : [];
  const reaches =
    CASE_LAW_PATH.test(filename) ||
    body.some(
      (statement) =>
        isAstNode(statement) &&
        statement.type === "ImportDeclaration" &&
        isAstNode(statement.source) &&
        typeof statement.source.value === "string" &&
        (CASE_LAW_PATH.test(statement.source.value) ||
          (Array.isArray(statement.specifiers) &&
            statement.specifiers.some(
              (specifier: unknown) =>
                isAstNode(specifier) &&
                specifier.type === "ImportSpecifier" &&
                GUARDED_TABLES.has(getPropertyName(specifier.imported) ?? ""),
            ))),
    );
  reachingPrograms.set(program, reaches);
  return reaches;
};

/** The module and exported name a top-level import binds to `local`. */
const importOf = (
  program: AstNode,
  local: string,
): { source: string; imported: string } | null => {
  const body = Array.isArray(program.body) ? program.body : [];
  for (const statement of body) {
    if (
      !isAstNode(statement) ||
      statement.type !== "ImportDeclaration" ||
      !isAstNode(statement.source) ||
      typeof statement.source.value !== "string" ||
      !Array.isArray(statement.specifiers)
    ) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (
        isAstNode(specifier) &&
        specifier.type === "ImportSpecifier" &&
        isIdentifier(specifier.local) &&
        specifier.local.name === local
      ) {
        const imported = getPropertyName(specifier.imported);
        return imported === null
          ? null
          : { source: statement.source.value, imported };
      }
    }
  }
  return null;
};

const topLevelTypeAlias = (program: AstNode, name: string): AstNode | null => {
  const body = Array.isArray(program.body) ? program.body : [];
  for (const statement of body) {
    const declaration =
      isAstNode(statement) && statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (
      isAstNode(declaration) &&
      declaration.type === "TSTypeAliasDeclaration" &&
      isIdentifier(declaration.id) &&
      declaration.id.name === name
    ) {
      return declaration;
    }
  }
  return null;
};

/** The bound of the type parameter `name` in scope at `node`. */
const typeParameterBound = (node: AstNode, name: string): AstNode | null => {
  let current: unknown = node;
  while (isAstNode(current)) {
    const parameters = isAstNode(current.typeParameters)
      ? current.typeParameters.params
      : null;
    if (Array.isArray(parameters)) {
      for (const parameter of parameters) {
        if (
          isAstNode(parameter) &&
          isIdentifier(parameter.name) &&
          parameter.name.name === name
        ) {
          return isAstNode(parameter.constraint) ? parameter.constraint : null;
        }
      }
    }
    current = current.parent;
  }
  return null;
};

const MAX_TYPE_DEPTH = 6;

const higher = (left: Level | null, right: Level | null): Level | null => {
  if (left === null) {
    return right;
  }
  if (right === null) {
    return left;
  }
  return LEVEL_RANK[left] >= LEVEL_RANK[right] ? left : right;
};

type TypeSite = {
  /** The repo-relative file the annotation is in. */
  importer: string;
  program: AstNode;
  /** The node whose enclosing type parameters are in scope. */
  scope: AstNode;
};

/** The admission a type annotation names, if any. */
const typeLevel = (site: TypeSite, type: unknown, depth = 0): Level | null => {
  const { importer, program, scope } = site;
  if (!isAstNode(type) || depth > MAX_TYPE_DEPTH) {
    return null;
  }
  if (type.type === "TSIntersectionType" && Array.isArray(type.types)) {
    let level: Level | null = null;
    for (const part of type.types) {
      level = higher(level, typeLevel(site, part, depth + 1));
    }
    return level;
  }
  if (type.type !== "TSTypeReference" || !isIdentifier(type.typeName)) {
    return null;
  }
  const name = type.typeName.name;
  const imported = importOf(program, name);
  if (imported !== null) {
    const admitted = ADMITTED_TYPES.get(imported.imported);
    return admitted !== undefined &&
      canonicalModuleId(imported.source, importer) === admitted.module
      ? admitted.level
      : null;
  }
  const alias = topLevelTypeAlias(program, name);
  if (alias !== null) {
    return typeLevel(
      { importer, program, scope: alias },
      alias.typeAnnotation,
      depth + 1,
    );
  }
  const bound = typeParameterBound(scope, name);
  return bound === null ? null : typeLevel(site, bound, depth + 1);
};

/** The admission whose callback `fn` is, if any. */
const admissionLevel = (context: RuleContext, fn: unknown): Level | null => {
  const call = isAstNode(fn) ? fn.parent : null;
  if (
    !isAstNode(call) ||
    call.type !== "CallExpression" ||
    !Array.isArray(call.arguments) ||
    !call.arguments.includes(fn)
  ) {
    return null;
  }
  const imported = resolveImport(context, call.callee);
  const admission =
    imported === null ? undefined : ADMISSIONS.get(imported.imported);
  return admission !== undefined && admission.module === imported?.moduleId
    ? admission.level
    : null;
};

/** The admission a function parameter carries: its type, or its callback. */
const parameterLevel = (
  context: RuleContext,
  program: AstNode,
  parameter: unknown,
  fn: AstNode,
): Level | null => {
  const annotation =
    isAstNode(parameter) && isAstNode(parameter.typeAnnotation)
      ? parameter.typeAnnotation.typeAnnotation
      : null;
  return higher(
    typeLevel(
      { importer: repoRelativeFilename(context), program, scope: fn },
      annotation,
    ),
    admissionLevel(context, fn),
  );
};

/** The admission of a write's receiver: a parameter of an admitted kind. */
const receiverLevel = (
  context: RuleContext,
  program: AstNode,
  receiver: unknown,
): Level | null => {
  const expression = unwrapExpression(receiver);
  if (!isIdentifierReference(expression)) {
    return null;
  }
  const variable = resolveVariable(context, expression);
  const definition = variable?.defs.at(0);
  if (
    variable?.defs.length !== 1 ||
    definition?.type !== "Parameter" ||
    !isAstNode(definition.node)
  ) {
    return null;
  }
  return parameterLevel(context, program, definition.name, definition.node);
};

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

/** The highest admission any parameter of a function around `node` carries. */
const enclosingLevel = (
  context: RuleContext,
  program: AstNode,
  node: AstNode,
): Level | null => {
  let level: Level | null = null;
  let current: unknown = node.parent;
  while (isAstNode(current)) {
    if (FUNCTION_TYPES.has(current.type) && Array.isArray(current.params)) {
      for (const parameter of current.params) {
        level = higher(
          level,
          parameterLevel(context, program, parameter, current),
        );
      }
    }
    current = current.parent;
  }
  return level;
};

/** The object a drizzle `.update(t).set(value)` chain sets, if one follows. */
const updateSetValue = (updateCall: AstNode): unknown => {
  const member = updateCall.parent;
  if (
    !isAstNode(member) ||
    member.type !== "MemberExpression" ||
    memberPropertyName(member) !== "set"
  ) {
    return undefined;
  }
  const call = member.parent;
  return isAstNode(call) &&
    call.type === "CallExpression" &&
    Array.isArray(call.arguments)
    ? call.arguments.at(0)
    : undefined;
};

const MAX_SET_DEPTH = 6;

/** Every `return` argument in `node`, outside functions nested in it. */
const collectReturns = (node: unknown, into: unknown[]): void => {
  if (!isAstNode(node) || FUNCTION_TYPES.has(node.type)) {
    return;
  }
  if (node.type === "ReturnStatement") {
    into.push(node.argument);
    return;
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === "parent") {
      continue;
    }
    for (const item of Array.isArray(child) ? child : [child]) {
      if (isAstNode(item)) {
        collectReturns(item, into);
      }
    }
  }
};

/** Every expression a function may return; null when it is not a function. */
const returnedExpressions = (fn: unknown): unknown[] | null => {
  if (!isAstNode(fn) || !FUNCTION_TYPES.has(fn.type)) {
    return null;
  }
  const body = fn.body;
  if (!isAstNode(body)) {
    return null;
  }
  if (body.type !== "BlockStatement") {
    return [body];
  }
  const returned: unknown[] = [];
  const statements: unknown[] = Array.isArray(body.body) ? body.body : [];
  for (const statement of statements) {
    collectReturns(statement, returned);
  }
  return returned;
};

/** The binding behind an identifier: its stable initializer or function. */
const boundValue = (
  context: RuleContext,
  identifier: Parameters<typeof resolveVariable>[1],
): unknown => {
  const variable = resolveVariable(context, identifier);
  if (variable?.defs.length !== 1) {
    return null;
  }
  const definition = variable.defs.at(0);
  return definition?.type === "FunctionName"
    ? definition.node
    : stableInitializer(variable);
};

/** Wrappers that pass their operand through unchanged. */
const PASS_THROUGH_TYPES: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
]);

/** The outermost pass-through wrapper around `node`, or `node`. */
const passedThrough = (node: AstNode): AstNode => {
  let current = node;
  while (
    isAstNode(current.parent) &&
    PASS_THROUGH_TYPES.has(current.parent.type)
  ) {
    current = current.parent;
  }
  return current;
};

/** `Object.assign`, `Object.defineProperty` and `Object.defineProperties`. */
const OBJECT_MUTATORS: ReadonlySet<string> = new Set([
  "assign",
  "defineProperty",
  "defineProperties",
]);

/**
 * Whether any use of a binding may change the object it holds after its
 * initializer: a member of it assigned, updated or deleted, or the binding
 * passed as the target of `Object.assign`. Its initializer then no longer
 * says what it sets.
 */
const mutatesBoundObject = (variable: Variable): boolean =>
  variable.references.some((reference) => {
    const identifier: unknown = reference.identifier;
    if (!isAstNode(identifier)) {
      return true;
    }
    const use = passedThrough(identifier);
    const parent = use.parent;
    if (!isAstNode(parent)) {
      return false;
    }
    if (parent.type === "MemberExpression" && parent.object === use) {
      let member: AstNode = parent;
      while (
        isAstNode(member.parent) &&
        (PASS_THROUGH_TYPES.has(member.parent.type) ||
          (member.parent.type === "MemberExpression" &&
            member.parent.object === member))
      ) {
        member = member.parent;
      }
      const holder = member.parent;
      return (
        isAstNode(holder) &&
        ((holder.type === "AssignmentExpression" && holder.left === member) ||
          (holder.type === "UpdateExpression" && holder.argument === member) ||
          (holder.type === "UnaryExpression" &&
            holder.operator === "delete" &&
            holder.argument === member))
      );
    }
    if (
      parent.type === "CallExpression" &&
      Array.isArray(parent.arguments) &&
      parent.arguments.at(0) === use
    ) {
      const callee = unwrapExpression(parent.callee);
      return (
        callee?.type === "MemberExpression" &&
        isIdentifier(callee.object) &&
        callee.object.name === "Object" &&
        OBJECT_MUTATORS.has(memberPropertyName(callee) ?? "")
      );
    }
    return false;
  });

/** The binding's value, or null when a later use may change it. */
const unmutatedValue = (
  context: RuleContext,
  identifier: Parameters<typeof resolveVariable>[1],
): unknown => {
  const variable = resolveVariable(context, identifier);
  return variable !== null && mutatesBoundObject(variable)
    ? null
    : boundValue(context, identifier);
};

/** An object literal, directly or through a binding nothing mutates. */
const objectLiteral = (
  context: RuleContext,
  value: unknown,
): AstNode | null => {
  const expression = unwrapExpression(value);
  const object = isIdentifierReference(expression)
    ? unwrapExpression(unmutatedValue(context, expression))
    : expression;
  return object?.type === "ObjectExpression" ? object : null;
};

/**
 * The value of an object literal's property `name`: undefined when it has
 * none, null when a spread or computed key keeps that from being read.
 */
const literalProperty = (
  object: AstNode,
  name: string,
): { value: unknown } | null | undefined => {
  const properties: readonly unknown[] = Array.isArray(object.properties)
    ? object.properties
    : [];
  let found: { value: unknown } | undefined;
  for (const item of properties) {
    if (
      !isAstNode(item) ||
      item.type !== "Property" ||
      item.computed === true
    ) {
      return null;
    }
    if (getPropertyName(item.key) === name) {
      found = { value: item.value };
    }
  }
  return found;
};

/**
 * The column a `replayWrite` plan also sets: its `modifiedAt.column`, a
 * schema table's column. Undefined when the options name none; null when
 * they cannot be read.
 */
const modifiedAtColumn = (
  context: RuleContext,
  options: unknown,
): AstNode | null | undefined => {
  if (unwrapExpression(options) === null) {
    return undefined;
  }
  const object = objectLiteral(context, options);
  const modifiedAt =
    object === null ? null : literalProperty(object, "modifiedAt");
  if (modifiedAt === undefined) {
    return undefined;
  }
  const holder =
    modifiedAt === null ? null : objectLiteral(context, modifiedAt.value);
  const column = holder === null ? null : literalProperty(holder, "column");
  const member =
    column === null || column === undefined
      ? null
      : unwrapExpression(column.value);
  return member?.type === "MemberExpression" &&
    schemaTable(context, member.object) !== null
    ? member
    : null;
};

/** A trusted column set, or a call of a trusted column-set helper. */
const isNonResolutionSet = (
  context: RuleContext,
  expression: AstNode,
): boolean => {
  const named =
    expression.type === "CallExpression" ? expression.callee : expression;
  const imported = resolveImport(context, named);
  return (
    imported !== null &&
    NON_RESOLUTION_SETS.get(imported.imported) === imported.moduleId
  );
};

const allOf = (parts: readonly (AstNode[] | null)[]): AstNode[] | null =>
  parts.some((part) => part === null)
    ? null
    : parts.flatMap((part) => part ?? []);

/**
 * What a decision update may set: object literals, and the schema column a
 * `replayWrite` plan's `modifiedAt` adds, seen through a constant nothing
 * mutates, both arms of a conditional, a `replayWrite(table, values).set`
 * plan and every return of a helper; null when any of them cannot be read.
 */
const setColumns = (
  context: RuleContext,
  value: unknown,
  depth = 0,
): AstNode[] | null => {
  const expression = unwrapExpression(value);
  if (expression === null || depth > MAX_SET_DEPTH) {
    return null;
  }
  if (expression.type === "ObjectExpression") {
    return [expression];
  }
  if (expression.type === "ConditionalExpression") {
    return allOf([
      setColumns(context, expression.consequent, depth + 1),
      setColumns(context, expression.alternate, depth + 1),
    ]);
  }
  if (isNonResolutionSet(context, expression)) {
    return [];
  }
  if (isIdentifierReference(expression)) {
    return setColumns(context, unmutatedValue(context, expression), depth + 1);
  }
  if (
    expression.type === "MemberExpression" &&
    memberPropertyName(expression) === "set"
  ) {
    const receiver = unwrapExpression(expression.object);
    const plan = unwrapExpression(
      isIdentifierReference(receiver)
        ? unmutatedValue(context, receiver)
        : receiver,
    );
    if (
      plan?.type !== "CallExpression" ||
      !Array.isArray(plan.arguments) ||
      resolveImport(context, plan.callee)?.moduleId !== REPLAY_WRITE_MODULE
    ) {
      return null;
    }
    const stamped = modifiedAtColumn(context, plan.arguments.at(2));
    return stamped === null
      ? null
      : allOf([
          setColumns(context, plan.arguments.at(1), depth + 1),
          stamped === undefined ? [] : [stamped],
        ]);
  }
  const callee =
    expression.type === "CallExpression"
      ? unwrapExpression(expression.callee)
      : null;
  if (isIdentifierReference(callee)) {
    const returned = returnedExpressions(boundValue(context, callee));
    return returned === null || returned.length === 0
      ? null
      : allOf(returned.map((item) => setColumns(context, item, depth + 1)));
  }
  return null;
};

/** Whether a decision update may set a resolution column. */
const setsResolutionColumn = (
  context: RuleContext,
  value: unknown,
  depth = 0,
): boolean => {
  const objects = setColumns(context, value, depth);
  if (objects === null) {
    return true;
  }
  return objects.some((object) =>
    objectSetsResolutionColumn(context, object, depth),
  );
};

/**
 * Whether a metadata value comes only from a key-scoped writer, through
 * conditionals, `undefined` (no write) and every return of a local helper.
 */
const isKeyScopedMetadata = (
  context: RuleContext,
  value: unknown,
  depth: number,
): boolean => {
  const expression = unwrapExpression(value);
  if (expression === null || depth > MAX_SET_DEPTH) {
    return false;
  }
  if (expression.type === "Identifier" && expression.name === "undefined") {
    return true;
  }
  if (expression.type === "ConditionalExpression") {
    return (
      isKeyScopedMetadata(context, expression.consequent, depth + 1) &&
      isKeyScopedMetadata(context, expression.alternate, depth + 1)
    );
  }
  if (expression.type !== "CallExpression") {
    return false;
  }
  const imported = resolveImport(context, expression.callee);
  if (imported !== null) {
    return (
      imported.moduleId === KEY_SCOPED_METADATA_MODULE &&
      KEY_SCOPED_METADATA.has(imported.imported)
    );
  }
  const callee = unwrapExpression(expression.callee);
  if (!isIdentifierReference(callee)) {
    return false;
  }
  const returned = returnedExpressions(boundValue(context, callee));
  return (
    returned !== null &&
    returned.length > 0 &&
    returned.every((item) => isKeyScopedMetadata(context, item, depth + 1))
  );
};

/** The column a schema column member names, or null. */
const memberColumn = (node: AstNode): string | null =>
  node.type === "MemberExpression" ? memberPropertyName(node) : null;

const objectSetsResolutionColumn = (
  context: RuleContext,
  object: AstNode,
  depth: number,
): boolean => {
  if (object.type === "MemberExpression") {
    const column = memberColumn(object);
    return column === null || RESOLUTION_COLUMNS.has(column);
  }
  if (!Array.isArray(object.properties)) {
    return true;
  }
  return object.properties.some((property: unknown) => {
    if (isAstNode(property) && property.type === "SpreadElement") {
      return setsResolutionColumn(context, property.argument, depth + 1);
    }
    if (
      !isAstNode(property) ||
      property.type !== "Property" ||
      property.computed === true
    ) {
      return true;
    }
    const key = getPropertyName(property.key);
    if (key === METADATA) {
      return !isKeyScopedMetadata(context, property.value, depth + 1);
    }
    return key === null || RESOLUTION_COLUMNS.has(key);
  });
};

/** Whether a citation update sets label columns only, every key readable. */
const setsOnlyLabelColumns = (
  context: RuleContext,
  value: unknown,
): boolean => {
  const objects = setColumns(context, value);
  return (
    objects !== null &&
    objects.length > 0 &&
    objects.every((object) =>
      object.type === "MemberExpression"
        ? CITATION_LABEL_COLUMNS.has(memberColumn(object) ?? "")
        : Array.isArray(object.properties) &&
          object.properties.every((property: unknown) => {
            if (
              !isAstNode(property) ||
              property.type !== "Property" ||
              property.computed === true
            ) {
              return false;
            }
            const key = getPropertyName(property.key);
            return key !== null && CITATION_LABEL_COLUMNS.has(key);
          }),
    )
  );
};

const isSchemaModule = (moduleId: string) =>
  moduleId === SCHEMA_MODULE || moduleId.startsWith(`${SCHEMA_MODULE}/`);

/** The schema table an expression names, by its Drizzle export. */
const schemaTable = (context: RuleContext, node: unknown): string | null => {
  const table = resolveImport(context, node);
  return table !== null && isSchemaModule(table.moduleId)
    ? table.imported
    : null;
};

/**
 * The level a write of `table` needs, if any: an insert or delete, or an
 * update setting `set` (undefined when no set list follows).
 */
const builderLevel = (
  context: RuleContext,
  method: string,
  table: string,
  set: unknown,
): Level | null => {
  if (
    table === CITATIONS &&
    method === "update" &&
    setsOnlyLabelColumns(context, set)
  ) {
    return null;
  }
  const level = TABLE_LEVELS.get(table);
  if (level !== undefined) {
    return level;
  }
  if (table !== DECISIONS) {
    return null;
  }
  return method !== "update" || setsResolutionColumn(context, set)
    ? "resolution"
    : null;
};

/**
 * The table, method and set values of a `replayRawWrite({ table, values,
 * operation })` call; null when it is not one or names no schema table. An
 * operation other than a readable update counts as an insert.
 */
const rawReplayWrite = (
  context: RuleContext,
  call: AstNode,
): { table: string; method: string; set: unknown } | null => {
  const imported = resolveImport(context, call.callee);
  if (
    imported?.moduleId !== REPLAY_WRITE_MODULE ||
    imported.imported !== "replayRawWrite" ||
    !Array.isArray(call.arguments)
  ) {
    return null;
  }
  const options = objectLiteral(context, call.arguments.at(0));
  const tableProperty =
    options === null ? null : literalProperty(options, "table");
  const table =
    tableProperty === null || tableProperty === undefined
      ? null
      : schemaTable(context, tableProperty.value);
  if (options === null || table === null) {
    return null;
  }
  const operation = literalProperty(options, "operation");
  const operationObject =
    operation === null || operation === undefined
      ? null
      : objectLiteral(context, operation.value);
  const kind =
    operationObject === null ? null : literalProperty(operationObject, "kind");
  const kindValue =
    kind === null || kind === undefined ? null : unwrapExpression(kind.value);
  const values = literalProperty(options, "values");
  return kindValue?.type === "Literal" && kindValue.value === "update"
    ? {
        table,
        method: "update",
        set: values === null || values === undefined ? undefined : values.value,
      }
    : { table, method: "insert", set: undefined };
};

// --- SQL templates ----------------------------------------------------------

/** A write's head: its verb and the table it writes. */
const SQL_WRITE_HEAD =
  /\b(INSERT\s+INTO|DELETE\s+FROM|UPDATE(?:\s+ONLY)?)\s+(?:"?public"?\.)?"?(\w+|¿)"?/giu;
/** Where a write's body ends: the next write verb, or the end of the text. */
const SQL_WRITE_VERB = /\b(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE)\b/giu;
const SQL_SET = /\bSET\b/iu;
/** A clause that ends a SET list at its own level. */
const SQL_SET_END = /^(?:FROM|WHERE|RETURNING)\b/iu;
/** One SET item's column: `col =`, the column readable as a name. */
const SQL_SET_ITEM = /^\s*"?(\w+)"?\s*=(?!=)/u;
/**
 * An interpolation that is no schema table or column. Not a word, so it never
 * reads as a table or a column name: a SET item it heads cannot be read.
 */
const SQL_PLACEHOLDER = " ? ";
/**
 * A name `sql.raw` or `sql.identifier` computes. Unlike a placeholder (a
 * schema object a caller hands a generic writer, or a fragment), it names a
 * table the text cannot read, so a write to it counts as a guarded one in a
 * module that reaches the case-law graph.
 */
const SQL_UNREAD_NAME = " ¿ ";
/** How a report names a written table the text does not spell. */
const UNREADABLE_TABLE =
  "a table named by a computed sql.raw or sql.identifier";
const SQL_WORD = /\w/u;

/**
 * The text with string literals emptied and comments removed, so neither
 * reads as a write; quoted identifiers stay. One linear scan. A dollar-quoted
 * body stays in, so a write in it still counts.
 */
const withoutLiteralsAndComments = (text: string): string => {
  let kept = "";
  let index = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    const next = text.charAt(index + 1);
    if (character === "'") {
      // An E'...' string also escapes a quote with a backslash.
      const escapes =
        /^[Ee]$/u.test(text.charAt(index - 1)) &&
        !SQL_WORD.test(text.charAt(index - 2));
      index += 1;
      while (index < text.length) {
        if (escapes && text.charAt(index) === "\\") {
          index += 2;
          continue;
        }
        if (text.charAt(index) === "'") {
          if (text.charAt(index + 1) !== "'") {
            index += 1;
            break;
          }
          index += 1;
        }
        index += 1;
      }
      kept += "''";
    } else if (character === '"') {
      const end = text.indexOf('"', index + 1);
      const stop = end === -1 ? text.length : end + 1;
      kept += text.slice(index, stop);
      index = stop;
    } else if (character === "-" && next === "-") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
      kept += " ";
    } else if (character === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
      kept += " ";
    } else {
      kept += character;
      index += 1;
    }
  }
  return kept;
};

/**
 * The columns an UPDATE body's SET list assigns, in order: the list runs from
 * SET to the first FROM, WHERE or RETURNING at its own bracket level (or the
 * bracket that closes it) and splits at that level's commas. Null when any
 * item's column cannot be read, as when an interpolation names it.
 */
const setListColumns = (body: string): string[] | null => {
  const head = SQL_SET.exec(body);
  if (head === null) {
    return null;
  }
  const items: string[] = [];
  let start = head.index + head[0].length;
  let depth = 0;
  let end = body.length;
  for (let index = start; index < body.length; index += 1) {
    const character = body.charAt(index);
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth < 0) {
        end = index;
        break;
      }
    } else if (depth === 0 && character === ",") {
      items.push(body.slice(start, index));
      start = index + 1;
    } else if (
      depth === 0 &&
      !SQL_WORD.test(body.charAt(index - 1)) &&
      SQL_SET_END.test(body.slice(index, index + 10))
    ) {
      end = index;
      break;
    }
  }
  items.push(body.slice(start, end));
  const columns: string[] = [];
  for (const item of items) {
    const column = SQL_SET_ITEM.exec(item)?.at(1);
    if (column === undefined) {
      return null;
    }
    columns.push(column.toLowerCase());
  }
  return columns;
};
/**
 * Each write statement in a SQL text: its verb, table and body up to the next
 * write verb. Two linear scans; one pattern with a lazy body bounded by a
 * lookahead backtracks quadratically on a long template.
 */
const sqlWriteStatements = (
  text: string,
): { verb: string; table: string; body: string }[] => {
  const verbs = [...text.matchAll(SQL_WRITE_VERB)].map(({ index }) => index);
  return [...text.matchAll(SQL_WRITE_HEAD)].map((match) => {
    const start = match.index + match[0].length;
    const end = verbs.find((index) => index >= start) ?? text.length;
    return {
      verb: match[1] ?? "",
      table: match[2] ?? "",
      body: text.slice(start, end),
    };
  });
};

const CITATION_LABEL_SQL_COLUMNS: ReadonlySet<string> = new Set(
  [...CITATION_LABEL_COLUMNS].map(snakeCase),
);

/**
 * The level a SQL text's writes need, and the tables it writes. Literals and
 * comments are read as nothing; an UPDATE whose SET list cannot be read
 * counts as setting every column, as a builder update does.
 */
const sqlWrites = (
  text: string,
  reachesGraph: boolean,
): { level: Level; table: string }[] =>
  sqlWriteStatements(withoutLiteralsAndComments(text)).flatMap((statement) => {
    // A computed name could be any guarded table.
    if (statement.table === SQL_UNREAD_NAME.trim()) {
      return reachesGraph
        ? [{ level: "resolution" as const, table: UNREADABLE_TABLE }]
        : [];
    }
    const table = TABLES_BY_SQL_NAME.get(statement.table.toLowerCase());
    if (table === undefined) {
      return [];
    }
    const update = /^UPDATE/iu.test(statement.verb);
    const assigned = update ? setListColumns(statement.body) : null;
    if (
      table === CITATIONS &&
      assigned !== null &&
      assigned.length > 0 &&
      assigned.every((column) => CITATION_LABEL_SQL_COLUMNS.has(column))
    ) {
      return [];
    }
    const level = TABLE_LEVELS.get(table);
    if (level !== undefined) {
      return [{ level, table }];
    }
    return assigned === null ||
      assigned.length === 0 ||
      assigned.some((column) => RESOLUTION_SQL_COLUMNS.has(column))
      ? [{ level: "resolution" as const, table }]
      : [];
  });

/**
 * A template's text with each interpolated schema table spelled by its SQL
 * name and each column of one by its snake-cased name; anything else reads
 * as a placeholder.
 */
const templateText = (context: RuleContext, template: AstNode): string => {
  const quasi = template.quasi;
  if (!isAstNode(quasi) || !Array.isArray(quasi.quasis)) {
    return "";
  }
  const expressions: readonly unknown[] = Array.isArray(quasi.expressions)
    ? quasi.expressions
    : [];
  return quasi.quasis
    .map((element: unknown, index: number) => {
      const value = isAstNode(element) ? element.value : null;
      // The cooked text is what the tag hands Postgres; the raw text stands
      // in where an escape leaves none.
      const raw =
        typeof value === "object" && value !== null
          ? "cooked" in value && typeof value.cooked === "string"
            ? value.cooked
            : "raw" in value && typeof value.raw === "string"
              ? value.raw
              : ""
          : "";
      if (index >= expressions.length) {
        return raw;
      }
      const expression = unwrapExpression(expressions[index]);
      const table = schemaTable(context, expression);
      if (table !== null) {
        return `${raw} ${SQL_NAMES.get(table) ?? table} `;
      }
      if (
        expression?.type === "MemberExpression" &&
        schemaTable(context, expression.object) !== null
      ) {
        const column = memberPropertyName(expression);
        return column === null
          ? `${raw}${SQL_PLACEHOLDER}`
          : `${raw} ${snakeCase(column)} `;
      }
      const spelled =
        expression === null ? null : sqlNameCall(context, expression);
      return spelled === null
        ? `${raw}${SQL_PLACEHOLDER}`
        : `${raw} ${spelled} `;
    })
    .join("");
};

const isSqlTag = (context: RuleContext, tag: unknown): boolean => {
  const imported = resolveImport(context, tag);
  return (
    imported?.imported === "sql" &&
    (imported.moduleId === "drizzle-orm" ||
      imported.moduleId.startsWith("drizzle-orm/"))
  );
};

/** A string a literal, a constant or a template without holes spells. */
const constantString = (
  context: RuleContext,
  value: unknown,
): string | null => {
  const expression = unwrapExpression(value);
  if (isStringLiteral(expression)) {
    return expression.value;
  }
  if (isIdentifierReference(expression)) {
    const bound = boundValue(context, expression);
    return isIdentifierReference(unwrapExpression(bound))
      ? null
      : constantString(context, bound);
  }
  if (
    expression?.type === "TemplateLiteral" &&
    Array.isArray(expression.expressions) &&
    expression.expressions.length === 0 &&
    Array.isArray(expression.quasis)
  ) {
    const quasi: unknown = expression.quasis.at(0);
    const cooked =
      isAstNode(quasi) &&
      typeof quasi.value === "object" &&
      quasi.value !== null &&
      "cooked" in quasi.value
        ? quasi.value.cooked
        : null;
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
};

/**
 * The SQL a `sql.raw(…)` or `sql.identifier(…)` call spells: its constant
 * name, or `SQL_UNREAD_NAME` when the name is computed; null for any other
 * expression.
 */
const sqlNameCall = (
  context: RuleContext,
  expression: AstNode,
): string | null => {
  if (
    expression.type !== "CallExpression" ||
    !Array.isArray(expression.arguments)
  ) {
    return null;
  }
  const callee = unwrapExpression(expression.callee);
  if (
    callee?.type !== "MemberExpression" ||
    !isSqlTag(context, callee.object)
  ) {
    return null;
  }
  const method = memberPropertyName(callee);
  if (method !== "raw" && method !== "identifier") {
    return null;
  }
  const name =
    expression.arguments.length === 1
      ? constantString(context, expression.arguments.at(0))
      : null;
  if (name === null) {
    return SQL_UNREAD_NAME.trim();
  }
  return method === "raw" ? name : `"${name.replaceAll('"', '""')}"`;
};

/** The `.execute(value)` receiver `value` is passed to directly. */
const executeReceiver = (value: AstNode): unknown => {
  const argument = passedThrough(value);
  const call = argument.parent;
  if (
    !isAstNode(call) ||
    call.type !== "CallExpression" ||
    !Array.isArray(call.arguments) ||
    call.arguments.at(0) !== argument
  ) {
    return undefined;
  }
  const callee = unwrapExpression(call.callee);
  return callee?.type === "MemberExpression" &&
    memberPropertyName(callee) === "execute"
    ? callee.object
    : undefined;
};

/**
 * The admission a template's writes run under: the receiver it is executed
 * on, or, for a constant, the lowest of its uses (each `.execute` receiver
 * it is passed to, and a function around it for any other use); else a
 * parameter of a function around it.
 */
const templateLevel = (
  context: RuleContext,
  program: AstNode,
  template: AstNode,
): Level | null => {
  const around = () =>
    higher(
      enclosingLevel(context, program, template),
      repoRelativeFilename(context) === GRAPH_SQL_OWNER ? "graph" : null,
    );
  const receiver = executeReceiver(template);
  if (receiver !== undefined) {
    return receiverLevel(context, program, receiver);
  }
  const declarator = passedThrough(template).parent;
  if (
    !isAstNode(declarator) ||
    declarator.type !== "VariableDeclarator" ||
    !isIdentifierReference(declarator.id)
  ) {
    return around();
  }
  const variable = resolveVariable(context, declarator.id);
  const uses = (variable?.references ?? []).filter(
    (reference) => !reference.init,
  );
  if (uses.length === 0) {
    return around();
  }
  let lowest: Level | null = null;
  for (const [index, use] of uses.entries()) {
    const identifier: unknown = use.identifier;
    const usedOn = isAstNode(identifier)
      ? executeReceiver(identifier)
      : undefined;
    const level =
      usedOn === undefined ? around() : receiverLevel(context, program, usedOn);
    if (level === null) {
      return null;
    }
    lowest =
      index === 0 || lowest === null
        ? level
        : LEVEL_RANK[level] < LEVEL_RANK[lowest]
          ? level
          : lowest;
  }
  return lowest;
};

const satisfies = (held: Level | null, needed: Level): boolean =>
  held !== null && LEVEL_RANK[held] >= LEVEL_RANK[needed];

const neededLevel = (writes: readonly { level: Level }[]): Level | null => {
  let level: Level | null = null;
  for (const write of writes) {
    level = higher(level, write.level);
  }
  return level;
};

/**
 * The resolver's own module builds its graph statements as SQL values that
 * only its executors run, each of which takes a `CitationGraphTransaction`.
 * A graph write in a template there needs no admission of its own; a
 * resolution write still does.
 */
const GRAPH_SQL_OWNER = "apps/api/src/lib/case-law/citation-resolution.ts";
// The rule's regression fixture, linted like a product file.
const FIXTURE =
  ".oxlint-plugins/__fixtures__/case-law-graph-write-owner.fixture.ts";

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          graph:
            "Write {{table}} in a transaction the citation graph admitted: take a CitationGraphTransaction parameter or run inside runCitationGraphTransaction (citation-graph-transaction.ts).",
          resolution:
            "Write {{table}} inside writeDecisionResolution (decision-resolution-write.ts), which invalidates the citations the write answers differently: take a DecisionResolutionWriteTransaction parameter or write in its callback.",
        },
        schema: [],
      },
      createOnce(context) {
        const ruleContext: RuleContext = context;
        const report = (
          node: AstNode,
          needed: Level,
          tables: readonly string[],
        ) => {
          context.report({
            node,
            messageId: needed,
            data: { table: [...new Set(tables)].join(", ") },
          });
        };
        return {
          before() {
            const filename = filenameForContext(context);
            return (
              filename.endsWith(FIXTURE) ||
              ((filename.includes("apps/api/") ||
                filename.includes("/scripts/") ||
                filename.startsWith("scripts/")) &&
                !filename.includes(".oxlint-plugins/") &&
                !isTestFile(filename))
            );
          },
          CallExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            const raw = rawReplayWrite(ruleContext, node);
            if (raw !== null) {
              const needed = builderLevel(
                ruleContext,
                raw.method,
                raw.table,
                raw.set,
              );
              const program = programOf(node);
              // Its executor is handed a connection; the transaction it
              // runs in is a parameter of a function around it.
              if (
                needed !== null &&
                program !== null &&
                !satisfies(enclosingLevel(ruleContext, program, node), needed)
              ) {
                report(node, needed, [raw.table]);
              }
              return;
            }
            const callee = unwrapExpression(node.callee);
            if (
              callee?.type !== "MemberExpression" ||
              !Array.isArray(node.arguments)
            ) {
              return;
            }
            const method = memberPropertyName(callee);
            if (
              method !== "insert" &&
              method !== "update" &&
              method !== "delete"
            ) {
              return;
            }
            const table = schemaTable(ruleContext, node.arguments.at(0));
            const program = programOf(node);
            const needed =
              table === null
                ? null
                : builderLevel(
                    ruleContext,
                    method,
                    table,
                    updateSetValue(node),
                  );
            if (
              needed === null ||
              table === null ||
              program === null ||
              satisfies(
                receiverLevel(ruleContext, program, callee.object),
                needed,
              )
            ) {
              return;
            }
            report(node, needed, [table]);
          },
          TaggedTemplateExpression(node) {
            if (!isAstNode(node) || !isSqlTag(ruleContext, node.tag)) {
              return;
            }
            const program = programOf(node);
            const writes = sqlWrites(
              templateText(ruleContext, node),
              program !== null &&
                reachesCaseLawGraph(filenameForContext(context), program),
            );
            const needed = neededLevel(writes);
            if (needed === null || program === null) {
              return;
            }
            if (satisfies(templateLevel(ruleContext, program, node), needed)) {
              return;
            }
            report(
              node,
              needed,
              writes.map(({ table }) => table),
            );
          },
        };
      },
    },
  },
});
