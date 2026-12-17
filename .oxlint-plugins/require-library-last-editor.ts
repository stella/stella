// A library item (template, agent skill, style set, playbook, clause) records
// who last changed it in `updated_by`, beside `updated_at`. A write that moves
// one without the other shows a stale person next to a fresh time, so every
// Drizzle `.insert(<table>)` and `.update(<table>)` on these tables must name
// its editor. For agentSkills, the database owns updatedAt on every update
// and the writer supplies updatedBy alone.
//
//   - `.set({ ...libraryEdit(editorId), ... })`, or both `updatedBy` and
//     `updatedAt` in the `.set()` object; an `updatedBy` in the `.values()`
//     object. Directly, through a `const` holding the object literal, or in
//     each element an array or `.map()` builds. Only the `libraryEdit`
//     imported from its owner counts, and a later spread or computed key the
//     rule cannot read may replace it. An editor that can be absent (`null`,
//     `undefined`, `a?.b`, `a && b`, a nullable or optional local) names no
//     one;
//   - an `onConflictDoUpdate({ set })` on such an insert names both too, also
//     when the insert builder is held in a variable and continued there;
//   - a write no person makes (a counter, a derived column, storage cleanup)
//     carries `// last-editor: none - <reason>` in the line comments directly
//     above the write, with a reason of at least three words, and leaves
//     `updatedAt` alone: the time a list shows belongs to the editor beside
//     it;
//   - raw SQL (a `sql` template, a string or a template run through
//     `.execute`, `.query` or `.unsafe`, directly, through a `const`, or as
//     either branch of a conditional) that inserts into or updates these
//     tables, or a table it names through an interpolation the rule cannot
//     trace, cannot show its editor and is reported, unless it is a write no
//     person makes, carries the directive and leaves `updated_at` alone. A
//     table typed as no library table (`nonLibraryTableSql`) is traced.
//
// A query-builder write the rule cannot see through (a payload built
// elsewhere, a table held in a local or a parameter, a builder handed
// elsewhere) is reported: fail closed, then write it where the rule can read
// it. Raw SQL is read only where the call shows its text: a statement a
// helper returns, `sql.raw` or `sql.join` builds, or a wrapper forwards as a
// parameter is not checked, since about two hundred connection wrappers and
// query helpers in the API pass statements that way.
// `apps/api/src/lib/library/last-editor.ts` owns the write helper and the
// read side.

import type { Context } from "@oxlint/plugins";
import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  type AstNode,
  isAstNode,
  isDatabaseWriteCall,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveImport,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const LIBRARY_TABLES: ReadonlySet<string> = new Set([
  "agentSkills",
  "clauses",
  "playbookDefinitions",
  "styleSets",
  "templates",
]);
const SCHEMA_MODULE = (moduleId: string) =>
  moduleId === "apps/api/src/db/schema" ||
  moduleId.startsWith("apps/api/src/db/schema/");
const STAMP_HELPER = "libraryEdit";
const STAMP_MODULE = "apps/api/src/lib/library/last-editor";
// The library tables by their SQL names, for raw SQL writes.
const LIBRARY_SQL_TABLES: ReadonlySet<string> = new Set([
  "agent_skills",
  "clauses",
  "playbook_definitions",
  "style_sets",
  "templates",
]);
// Each table a raw SQL statement inserts into or updates.
const RAW_SQL_WRITE = /\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?)\s+([\w."]+)/giu;
const RAW_SQL_SLOT = /^__slot_(\d+)__$/u;
// `updated_at` assigned or listed as a written column.
const RAW_SQL_TIME = /\bupdated_at\s*(?:=(?!=)|,|\))/iu;
// The calls that run a raw statement: Drizzle's `execute`, a migration
// connection's `query` / `execute`, postgres.js's `unsafe`.
const RAW_SQL_METHODS: ReadonlySet<string> = new Set([
  "execute",
  "query",
  "unsafe",
]);
const NON_LIBRARY_TABLE_SQL = "nonLibraryTableSql";
const EDITOR_KEY = "updatedBy";
const TIME_KEY = "updatedAt";
type StampKey = typeof EDITOR_KEY | typeof TIME_KEY;
const NONE_DIRECTIVE = /^\s*last-editor:\s*none\s*-\s*(?<reason>\S.*)$/u;
const MIN_REASON_WORDS = 3;
const MAX_RESOLVE_DEPTH = 4;

type RuleContext = Context;

type TableTarget = "library" | "other" | "unresolved";

// Which table a write targets, through aliased and namespace imports. A table
// the rule cannot trace to a module export (a local, a parameter, a call
// result) is unresolved.
const tableTarget = (context: RuleContext, node: unknown): TableTarget => {
  const resolved = resolveImport(context, node);
  if (resolved === null) {
    return "unresolved";
  }
  return SCHEMA_MODULE(resolved.moduleId) &&
    LIBRARY_TABLES.has(resolved.imported)
    ? "library"
    : "other";
};

const propertyKeyName = (property: AstNode): string | null => {
  if (property.computed === true) {
    return null;
  }
  const key = unwrapExpression(property.key);
  if (isIdentifier(key)) {
    return key.name;
  }
  return key?.type === "Literal" && typeof key.value === "string"
    ? key.value
    : null;
};

const stableValue = (context: RuleContext, identifier: AstNode): unknown => {
  if (!isIdentifierReference(identifier)) {
    return null;
  }
  const variable = resolveVariable(context, identifier);
  return variable === null ? null : stableInitializer(variable);
};

type RawSqlStatement = { text: string; slots: unknown[] };

// The static texts a raw statement may run (a string, a template, or a tagged
// `sql` template, directly, through a \`const\`, or as either branch of a
// conditional), each interpolation as `__slot_<n>__`, with the interpolated
// expressions. `null` when any of them cannot be read.
const rawSqlStatements = (
  context: RuleContext,
  node: unknown,
  depth = 0,
): RawSqlStatement[] | null => {
  const statement = unwrapExpression(node);
  if (statement === null || depth > MAX_RESOLVE_DEPTH) {
    return null;
  }
  if (isIdentifier(statement)) {
    return rawSqlStatements(
      context,
      stableValue(context, statement),
      depth + 1,
    );
  }
  if (statement.type === "ConditionalExpression") {
    const consequent = rawSqlStatements(
      context,
      statement.consequent,
      depth + 1,
    );
    const alternate = rawSqlStatements(context, statement.alternate, depth + 1);
    return consequent === null || alternate === null
      ? null
      : [...consequent, ...alternate];
  }
  if (statement.type === "Literal") {
    return typeof statement.value === "string"
      ? [{ text: statement.value, slots: [] }]
      : null;
  }
  const template =
    statement.type === "TaggedTemplateExpression" ? statement.quasi : statement;
  if (
    !isAstNode(template) ||
    template.type !== "TemplateLiteral" ||
    !Array.isArray(template.quasis) ||
    !Array.isArray(template.expressions)
  ) {
    return null;
  }
  const text = template.quasis
    .map((part: unknown, index: number) => {
      const value = isAstNode(part) ? part.value : null;
      const raw =
        typeof value === "object" &&
        value !== null &&
        "raw" in value &&
        typeof value.raw === "string"
          ? value.raw
          : "";
      return index === 0 ? raw : `__slot_${index - 1}__${raw}`;
    })
    .join("");
  return [{ text, slots: template.expressions }];
};

// The table an interpolation names: an imported schema table, a table typed
// as no library table (`nonLibraryTableSql`), or a table name held in a
// string constant. Anything else is unresolved.
const slotTarget = (
  context: RuleContext,
  node: unknown,
  depth = 0,
): TableTarget => {
  const slot = unwrapExpression(node);
  if (slot === null || depth > MAX_RESOLVE_DEPTH) {
    return "unresolved";
  }
  if (slot.type === "CallExpression") {
    const callee = resolveImport(context, slot.callee);
    return callee?.moduleId === STAMP_MODULE &&
      callee.imported === NON_LIBRARY_TABLE_SQL
      ? "other"
      : "unresolved";
  }
  if (slot.type === "Literal" && typeof slot.value === "string") {
    return LIBRARY_SQL_TABLES.has(slot.value) ? "library" : "other";
  }
  if (resolveImport(context, slot) !== null) {
    return tableTarget(context, slot);
  }
  return isIdentifier(slot)
    ? slotTarget(context, stableValue(context, slot), depth + 1)
    : "unresolved";
};

// Which tables a raw write touches: a library table, only others, or one
// neither its text nor its interpolation names. `null` for a statement that
// inserts into and updates nothing.
const rawSqlTarget = (
  context: RuleContext,
  statement: RawSqlStatement,
): TableTarget | null => {
  let target: TableTarget | null = null;
  for (const match of statement.text.matchAll(RAW_SQL_WRITE)) {
    const table = (match[1] ?? "").replaceAll('"', "").split(".").at(-1) ?? "";
    const slot = RAW_SQL_SLOT.exec(table)?.[1];
    const named =
      slot === undefined
        ? LIBRARY_SQL_TABLES.has(table)
          ? "library"
          : "other"
        : slotTarget(context, statement.slots[Number(slot)]);
    if (named === "library") {
      return "library";
    }
    if (named === "unresolved" || target === null) {
      target = named;
    }
  }
  return target;
};

// A call of the real `libraryEdit`, imported from its owner, however it is
// named locally.
const isStampCall = (context: RuleContext, node: unknown): boolean => {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression") {
    return false;
  }
  const resolved = resolveImport(context, call.callee);
  return (
    resolved?.imported === STAMP_HELPER && resolved.moduleId === STAMP_MODULE
  );
};

const NULLISH_TYPES: ReadonlySet<string> = new Set([
  "TSNullKeyword",
  "TSUndefinedKeyword",
  "TSVoidKeyword",
  "TSAnyKeyword",
  "TSUnknownKeyword",
]);

// Whether a type annotation admits null or undefined.
const admitsNullish = (annotation: unknown): boolean => {
  const type = unwrapExpression(annotation);
  if (type === null) {
    return false;
  }
  if (type.type === "TSTypeAnnotation") {
    return admitsNullish(type.typeAnnotation);
  }
  if (NULLISH_TYPES.has(type.type)) {
    return true;
  }
  return (
    type.type === "TSUnionType" &&
    Array.isArray(type.types) &&
    type.types.some((member: unknown) => admitsNullish(member))
  );
};

// Whether an optional chain (`a?.b`) leads to the value.
const isOptionalChain = (node: unknown): boolean => {
  let current = unwrapExpression(node);
  while (
    current !== null &&
    (current.type === "MemberExpression" || current.type === "CallExpression")
  ) {
    if (current.optional === true) {
      return true;
    }
    current = unwrapExpression(
      current.type === "MemberExpression" ? current.object : current.callee,
    );
  }
  return false;
};

// Whether a local's declaration lets it hold no one: an optional or nullable
// parameter, a nullable annotation, or an initializer that can be absent.
// Without type information a property read is taken at its word.
const identifierCanBeAbsent = (
  context: RuleContext,
  identifier: AstNode,
  depth: number,
): boolean => {
  if (!isIdentifierReference(identifier)) {
    return false;
  }
  const variable = resolveVariable(context, identifier);
  const definition = variable?.defs.at(0);
  if (variable === null || definition === undefined) {
    return false;
  }
  const declared: unknown = definition.name;
  if (isAstNode(declared)) {
    if (declared.optional === true || admitsNullish(declared.typeAnnotation)) {
      return true;
    }
    const pattern = declared.parent;
    if (isAstNode(pattern) && pattern.type === "AssignmentPattern") {
      return false;
    }
  }
  const initializer = stableInitializer(variable);
  return initializer !== null && canBeAbsent(context, initializer, depth + 1);
};

// `null`, `undefined`, `void x`, an optional chain, a nullable local, `a && b`,
// or a conditional or fallback with such a branch: a value that can name no
// one.
const canBeAbsent = (
  context: RuleContext,
  node: unknown,
  depth = 0,
): boolean => {
  if (isOptionalChain(node)) {
    return true;
  }
  const value = unwrapExpression(node);
  if (value === null || depth > MAX_RESOLVE_DEPTH) {
    return true;
  }
  if (value.type === "Literal") {
    return value.value === null;
  }
  if (isIdentifier(value)) {
    return (
      value.name === "undefined" || identifierCanBeAbsent(context, value, depth)
    );
  }
  if (value.type === "UnaryExpression") {
    return value.operator === "void";
  }
  if (value.type === "ConditionalExpression") {
    return (
      canBeAbsent(context, value.consequent, depth + 1) ||
      canBeAbsent(context, value.alternate, depth + 1)
    );
  }
  if (value.type === "LogicalExpression") {
    // `a && b` yields a falsy `a`; `a || b` and `a ?? b` yield `b` when `a`
    // names no one.
    return (
      value.operator === "&&" || canBeAbsent(context, value.right, depth + 1)
    );
  }
  return false;
};

/** The expression a callback returns, when it is a single one. */
const returnedExpression = (fn: AstNode): unknown => {
  const body = unwrapExpression(fn.body);
  if (body === null) {
    return null;
  }
  if (body.type !== "BlockStatement") {
    return body;
  }
  const statements = Array.isArray(body.body) ? body.body : [];
  const last: unknown = statements.at(-1);
  return isAstNode(last) && last.type === "ReturnStatement"
    ? last.argument
    : null;
};

const mapCallback = (call: AstNode): AstNode | null => {
  const callee = unwrapExpression(call.callee);
  const callback = Array.isArray(call.arguments)
    ? unwrapExpression(call.arguments.at(0))
    : null;
  return callee?.type === "MemberExpression" &&
    memberPropertyName(callee) === "map" &&
    callback !== null &&
    (callback.type === "ArrowFunctionExpression" ||
      callback.type === "FunctionExpression")
    ? callback
    : null;
};

// Whether a `.set()` / `.values()` payload surely writes `key`, with a value
// that names someone for the editor.
const surelyWrites = (
  context: RuleContext,
  node: unknown,
  key: StampKey,
  depth = 0,
): boolean => {
  const payload = unwrapExpression(node);
  if (payload === null || depth > MAX_RESOLVE_DEPTH) {
    return false;
  }
  switch (payload.type) {
    case "ObjectExpression": {
      const properties = Array.isArray(payload.properties)
        ? payload.properties
        : [];
      // The last write of the key wins, as in the object it builds.
      let named = false;
      for (const property of properties) {
        if (!isAstNode(property)) {
          continue;
        }
        if (property.type === "SpreadElement") {
          if (
            isStampCall(context, property.argument) ||
            surelyWrites(context, property.argument, key, depth + 1)
          ) {
            named = true;
          } else if (mayWrite(context, property.argument, key, depth + 1)) {
            // A later spread the rule cannot read may replace the key.
            named = false;
          }
          continue;
        }
        if (property.type === "Property") {
          const name = propertyKeyName(property);
          if (name === key) {
            named = key !== EDITOR_KEY || !canBeAbsent(context, property.value);
          } else if (name === null) {
            // A computed key may be this one.
            named = false;
          }
        }
      }
      return named;
    }
    case "ArrayExpression": {
      const elements = Array.isArray(payload.elements) ? payload.elements : [];
      return (
        elements.length > 0 &&
        elements.every((element: unknown) =>
          surelyWrites(context, element, key, depth + 1),
        )
      );
    }
    case "CallExpression": {
      if (isStampCall(context, payload)) {
        return true;
      }
      const callback = mapCallback(payload);
      return (
        callback !== null &&
        surelyWrites(context, returnedExpression(callback), key, depth + 1)
      );
    }
    case "Identifier":
      return surelyWrites(
        context,
        stableValue(context, payload),
        key,
        depth + 1,
      );
    default:
      return false;
  }
};

// Whether a payload may write `key`: anything the rule cannot read may.
const mayWrite = (
  context: RuleContext,
  node: unknown,
  key: StampKey,
  depth = 0,
): boolean => {
  const payload = unwrapExpression(node);
  if (payload === null || depth > MAX_RESOLVE_DEPTH) {
    return true;
  }
  switch (payload.type) {
    case "ObjectExpression": {
      const properties = Array.isArray(payload.properties)
        ? payload.properties
        : [];
      return properties.some((property: unknown) => {
        if (!isAstNode(property)) {
          return true;
        }
        if (property.type === "SpreadElement") {
          return (
            isStampCall(context, property.argument) ||
            mayWrite(context, property.argument, key, depth + 1)
          );
        }
        const name = propertyKeyName(property);
        return name === null || name === key;
      });
    }
    case "ArrayExpression": {
      const elements = Array.isArray(payload.elements) ? payload.elements : [];
      return elements.some((element: unknown) =>
        mayWrite(context, element, key, depth + 1),
      );
    }
    case "CallExpression": {
      if (isStampCall(context, payload)) {
        return true;
      }
      const callback = mapCallback(payload);
      return (
        callback === null ||
        mayWrite(context, returnedExpression(callback), key, depth + 1)
      );
    }
    case "Identifier":
      return mayWrite(context, stableValue(context, payload), key, depth + 1);
    default:
      return true;
  }
};

type ChainCall = { method: string; args: unknown[] };
type Chain = { calls: ChainCall[]; escapes: boolean };

// The builder calls chained onto `start`: `.set(...)`, `.values(...)`,
// `.onConflictDoUpdate(...)`, `.where(...)`, ... A builder held in a `const`
// is followed through each use of it; one handed anywhere else escapes.
const chainFrom = (context: RuleContext, start: AstNode, depth = 0): Chain => {
  const calls: ChainCall[] = [];
  let current: AstNode = start;
  for (;;) {
    const member = current.parent;
    if (
      isAstNode(member) &&
      member.type === "MemberExpression" &&
      member.object === current
    ) {
      const call = member.parent;
      const method = memberPropertyName(member);
      if (
        !isAstNode(call) ||
        call.type !== "CallExpression" ||
        call.callee !== member ||
        method === null
      ) {
        return { calls, escapes: false };
      }
      calls.push({
        method,
        args: Array.isArray(call.arguments) ? call.arguments : [],
      });
      current = call;
      continue;
    }
    const declarator = current.parent;
    if (
      !isAstNode(declarator) ||
      declarator.type !== "VariableDeclarator" ||
      declarator.init !== current
    ) {
      return { calls, escapes: false };
    }
    const variable = isIdentifierReference(declarator.id)
      ? resolveVariable(context, declarator.id)
      : null;
    if (depth > MAX_RESOLVE_DEPTH || variable === null) {
      return { calls, escapes: true };
    }
    let escapes = false;
    for (const reference of variable.references) {
      if (reference.init) {
        continue;
      }
      const identifier: unknown = reference.identifier;
      const use = isAstNode(identifier) ? identifier.parent : null;
      if (
        reference.isWrite() ||
        !isAstNode(identifier) ||
        !isAstNode(use) ||
        use.type !== "MemberExpression" ||
        use.object !== identifier
      ) {
        escapes = true;
        continue;
      }
      const continued = chainFrom(context, identifier, depth + 1);
      calls.push(...continued.calls);
      escapes ||= continued.escapes;
    }
    return { calls, escapes };
  }
};

const conflictSet = (args: unknown[]): unknown => {
  const config = unwrapExpression(args.at(0));
  if (
    config?.type !== "ObjectExpression" ||
    !Array.isArray(config.properties)
  ) {
    return null;
  }
  for (const property of config.properties) {
    if (
      isAstNode(property) &&
      property.type === "Property" &&
      propertyKeyName(property) === "set"
    ) {
      return property.value;
    }
  }
  return null;
};

type Payload = { node: unknown; keys: readonly StampKey[] };

// The payloads a write stores: its `.values()` or `.set()`, and the `set` of
// each `onConflictDoUpdate`. Null when the builder escapes the rule's view.
const writePayloads = (
  context: RuleContext,
  method: string,
  write: AstNode,
): Payload[] | null => {
  const chain = chainFrom(context, write);
  if (chain.escapes) {
    return null;
  }
  const payloadMethod = method === "insert" ? "values" : "set";
  const payload = chain.calls.find((call) => call.method === payloadMethod);
  if (payload === undefined) {
    return null;
  }
  return [
    {
      node: payload.args.at(0),
      keys: method === "insert" ? [EDITOR_KEY] : [EDITOR_KEY, TIME_KEY],
    },
    ...chain.calls
      .filter((call) => call.method === "onConflictDoUpdate")
      .map((call) => ({
        node: conflictSet(call.args),
        keys: [EDITOR_KEY, TIME_KEY] as const,
      })),
  ];
};

export default eslintCompatPlugin({
  meta: { name: "require-library-last-editor" },
  rules: {
    "require-library-last-editor": {
      meta: {
        type: "problem",
        messages: {
          missingEditor:
            "A write to a library table records who made it: spread " +
            "`libraryEdit(editorId)` (lib/library/last-editor.ts) into the " +
            "`.set()` and any `onConflictDoUpdate` set, or set `updatedBy` " +
            "in the `.values()`. A write no person makes carries " +
            "`// last-editor: none - <reason>` on the line above it.",
          excusedMovesTime:
            "A write no person makes leaves `updatedAt` alone: a list shows " +
            "that time beside the last editor. Drop `updatedAt` from it, or " +
            "name the person with `libraryEdit(editorId)`.",
          unresolvedTable:
            "This write's table is not an imported schema table, so the " +
            "rule cannot tell whether it is a library table that must name " +
            "its editor. Write to the imported table directly.",
          rawLibraryWrite:
            "Raw SQL cannot show who made a write to a library table: write " +
            "through the query builder with `libraryEdit(editorId)`. A write " +
            "no person makes carries `// last-editor: none - <reason>` on " +
            "the line above it and leaves `updated_at` alone.",
        },
      },
      createOnce(context) {
        let noneLines = new Set<number>();
        let commentLines = new Set<number>();
        // The directive sits in the run of line comments directly above the
        // write, beside other annotations such as `// audit: skip`.
        const excused = (line: number) => {
          for (let above = line - 1; commentLines.has(above); above -= 1) {
            if (noneLines.has(above)) {
              return true;
            }
          }
          return false;
        };
        return {
          before() {
            noneLines = new Set();
            commentLines = new Set();
          },
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type !== "Line") {
                continue;
              }
              commentLines.add(
                context.sourceCode.getLocFromIndex(comment.range[0]).line,
              );
              const reason = NONE_DIRECTIVE.exec(comment.value)?.groups?.reason;
              const words = (reason ?? "")
                .split(/\s+/u)
                .filter((word) => /\p{L}/u.test(word));
              if (words.length >= MIN_REASON_WORDS) {
                noneLines.add(
                  context.sourceCode.getLocFromIndex(comment.range[0]).line,
                );
              }
            }
          },
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            const method =
              callee?.type === "MemberExpression"
                ? memberPropertyName(callee)
                : null;
            if (
              method !== null &&
              RAW_SQL_METHODS.has(method) &&
              isAstNode(node)
            ) {
              const statements = rawSqlStatements(
                context,
                node.arguments.at(0),
              );
              if (statements === null) {
                return;
              }
              const targets = statements.map((statement) =>
                rawSqlTarget(context, statement),
              );
              const target = targets.includes("library")
                ? "library"
                : targets.includes("unresolved")
                  ? "unresolved"
                  : null;
              if (target === null) {
                return;
              }
              const line = context.sourceCode.getLocFromIndex(
                node.range[0],
              ).line;
              // An excused write may name its table through anything: it
              // names no editor, so it only has to leave `updated_at` alone.
              if (!excused(line)) {
                context.report({
                  node,
                  messageId:
                    target === "unresolved"
                      ? "unresolvedTable"
                      : "rawLibraryWrite",
                });
              } else if (
                statements.some((statement) =>
                  RAW_SQL_TIME.test(statement.text),
                )
              ) {
                context.report({ node, messageId: "excusedMovesTime" });
              }
              return;
            }
            if (
              (method !== "insert" && method !== "update") ||
              !isAstNode(node) ||
              !isDatabaseWriteCall(context, node)
            ) {
              return;
            }
            const target = tableTarget(context, node.arguments.at(0));
            if (target === "other") {
              return;
            }
            if (target === "unresolved") {
              context.report({ node, messageId: "unresolvedTable" });
              return;
            }
            // The agent_skills BEFORE UPDATE trigger supplies the time for
            // every update. The caller still has to identify the editor.
            const databaseTime =
              resolveImport(context, node.arguments.at(0))?.imported ===
              "agentSkills";
            const payloads = writePayloads(context, method, node);
            const line = context.sourceCode.getLocFromIndex(node.range[0]).line;
            if (excused(line)) {
              if (
                payloads === null ||
                payloads.some((payload) =>
                  mayWrite(context, payload.node, TIME_KEY),
                )
              ) {
                context.report({ node, messageId: "excusedMovesTime" });
              }
              return;
            }
            if (
              payloads === null ||
              !payloads.every((payload) =>
                payload.keys.every(
                  (key) =>
                    (databaseTime && key === TIME_KEY) ||
                    surelyWrites(context, payload.node, key),
                ),
              )
            ) {
              context.report({ node, messageId: "missingEditor" });
            }
          },
        };
      },
    },
  },
});
