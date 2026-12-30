// Confine each owned capability to the module that owns it.
//
// One data-driven rule replaces the per-capability rules this repository used
// to grow one at a time. Two properties force that shape:
//
//   - `no-restricted-imports` cannot carry these bans. An oxlint override
//     REPLACES a rule's whole configuration instead of merging it, so a
//     per-scope entry silently deletes every restriction a broader scope
//     already installed for the same files.
//   - The owner list is also the documentation. `scripts/ownership.ts` renders
//     `docs/module-ownership.md` from the same table this rule reads, so a
//     capability cannot be enforced in one place and described in another.
//
// Detection boundary: syntax only. An `import` row matches an import source
// that resolves to a listed module: relative, `@/` alias, and extension
// spellings compare by canonical module id, and a subpath of a listed bare
// package (`@tanstack/ai/<subpath>`) is the same package. It matches whether
// the source is imported or re-exported: a facade that re-exports the owner's dependency would hand the
// capability to every consumer without naming it. A row that also lists
// `names` matches only a declaration that binds one of them, or a namespace
// import, a star re-export, and a dynamic import, which reach every export; the
// specifier's other exports stay open, so one package entry point can carry
// an owned capability next to unrelated ones. A dynamic import counts as the
// names it is destructured into (`const { a } = await import("m")`), including
// corresponding slots of an awaited `Promise.all` literal without spreads, or read
// through (`(await import("m")).a`); held in any other shape, the module
// object reaches every export. An import row may apply only under its
// `within` paths and begin with a changed-lines rollout. A `global-member` row matches
// the full member chain `<object>.<path...>` on the global, including the
// optional-chained form and the `window.` / `globalThis.` / `self.` prefixes,
// so a sibling member of the same object (`navigator.clipboard.readText` next
// to `navigator.clipboard.writeText`) is untouched. A `member-call` row matches
// a call of the named method on any receiver, including the optional-chained
// form, a quoted name (`job["getState"]()`) and value-preserving TypeScript
// wrappers, in files under one of its `within` prefixes; the method name alone
// is too common to confine repository-wide. With `on: "organization"` it
// matches only a receiver of that last name (`organization.setActive()`,
// `client.organization.setActive()`). A method taken off its receiver
// first (`const { getState } = job`) is unrecognized, as its name alone does
// not tell whose method it is. A `function-call` row matches a direct
// call of the named identifier in its scoped paths, including optional calls
// and value-preserving TypeScript wrappers. This kind compares identifier names,
// not bindings: renaming the function or its callback binding is unrecognized.
// A `literal-pattern` row matches its
// regular expression against cooked string and template text; constructing
// the value across separate expressions is outside this syntax boundary.
// A `table-column-read` row follows canonical table imports, namespace and
// stable local aliases, and Drizzle aliases. It confines column access,
// destructuring, column-map extraction, and implicit full-row selections.
// Relational reads must explicitly select other columns or exclude the owned
// columns. Dynamic keys and opaque relational projections count conservatively.
// Cross-module local re-exports, mutable aliases and custom query wrappers are
// outside this syntax boundary.
// A `table-column-write` row resolves the table the same way and matches an
// `.update(T).set(...)`, an `.insert(T).values(...)` and an insert's
// `.onConflictDoUpdate({ set })` whose payload names an owned column, as a
// key, a shorthand, or inside a spread or local that resolves to an object
// literal. A builder or conflict option held in a stable local is followed;
// a payload mutated after it is initialised, or built elsewhere and passed in
// opaquely, is not.
// A `table-column-update` row is its form for a column whose first insert is
// free and whose later change is owned: it matches the update and the conflict
// set alone, and counts a payload it cannot resolve as naming the column.
// A `table-delete` row resolves the table the same way and matches a
// `.delete(T)` call on any receiver, or a template interpolating `T` right
// after `DELETE FROM` or `TRUNCATE`. A table spelled in SQL text is a
// `literal-pattern` row's job.

import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  canonicalModuleId,
  type FilenameContext,
  filenameForContext,
  getImportedName,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isMemberAccess,
  isStringLiteral,
  memberPropertyName,
  repoRelativeFilename,
  resolveImport,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  type ScopeContext,
  stableInitializer,
  staticStringValue,
  TRANSPARENT_WRAPPERS,
  unwrapExpression,
} from "./utils.ts";

const GLOBAL_ROOTS = ["window", "globalThis", "self"] as const;
const TABLE_SELECTION_METHODS = new Set([
  "from",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "innerJoinLateral",
  "leftJoinLateral",
  "crossJoin",
  "crossJoinLateral",
]);

type ImportEntry = {
  id: string;
  owner: string;
  paths: readonly string[];
  // Canonical module ids of the listed specifiers.
  modules: readonly string[];
  // `null` confines the whole specifier.
  names: readonly string[] | null;
  // Canonical module ids of subpaths any file may import.
  open: readonly string[];
  within: readonly string[];
  rollout: string | null;
};

type GlobalMemberEntry = {
  id: string;
  owner: string;
  paths: readonly string[];
  object: string;
  // The member path from its outermost property inwards.
  reversedMemberPath: readonly string[];
};

type MemberCallEntry = {
  id: string;
  owner: string;
  paths: readonly string[];
  method: string;
  // `null` matches the method on any receiver.
  on: string | null;
  within: readonly string[];
};

type FunctionCallEntry = {
  id: string;
  owner: string;
  paths: readonly string[];
  name: string;
  within: readonly string[];
};

type LiteralPatternEntry = {
  id: string;
  owner: string;
  paths: readonly string[];
  pattern: RegExp;
  within: readonly string[];
  rollout: string | null;
};

type TableColumnReadEntry = {
  id: string;
  owner: string;
  paths: readonly string[];
  modules: readonly string[];
  table: string;
  columns: readonly string[];
};

type TableColumnWriteEntry = TableColumnReadEntry & {
  /** Whether a payload that resolves to no literal counts as naming a column. */
  opaquePayload: "ignored" | "reported";
  writes: readonly WriteTarget["write"][];
};

type OwnedTable = Pick<TableColumnReadEntry, "table" | "modules">;

type TableDeleteEntry = Omit<TableColumnReadEntry, "columns">;

const stringsFrom = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const allowedPathsFrom = (entry: object, enforcement: object): string[] => {
  const owner = stringsFrom(Reflect.get(entry, "owner"));
  const allowed = Reflect.get(enforcement, "allowed");
  const allowedPaths = Array.isArray(allowed)
    ? allowed
        .map((item) =>
          typeof item === "object" && item !== null
            ? Reflect.get(item, "path")
            : undefined,
        )
        .filter((item): item is string => typeof item === "string")
    : [];
  return [...owner, ...allowedPaths];
};

/** The `table-delete` rows: one owned table each, resolved like a column row's. */
const tableDeleteEntriesFrom = (
  entries: readonly unknown[],
): TableDeleteEntry[] =>
  entries.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) {
      return [];
    }
    const id = Reflect.get(entry, "id");
    const enforcement = Reflect.get(entry, "enforcement");
    if (
      typeof id !== "string" ||
      typeof enforcement !== "object" ||
      enforcement === null ||
      Reflect.get(enforcement, "kind") !== "table-delete"
    ) {
      return [];
    }
    const table = Reflect.get(enforcement, "table");
    if (typeof table !== "string") {
      return [];
    }
    const owners = stringsFrom(Reflect.get(entry, "owner"));
    return [
      {
        id,
        owner: owners.join(", "),
        paths: allowedPathsFrom(entry, enforcement),
        modules: stringsFrom(Reflect.get(enforcement, "specifiers")).map(
          (specifier) => canonicalModuleId(specifier, owners.at(0) ?? ""),
        ),
        table,
      },
    ];
  });

type ConfiguredEntries = {
  importEntries: ImportEntry[];
  globalMemberEntries: GlobalMemberEntry[];
  memberCallEntries: MemberCallEntry[];
  functionCallEntries: FunctionCallEntry[];
  literalPatternEntries: LiteralPatternEntry[];
  tableColumnReadEntries: TableColumnReadEntry[];
  tableColumnWriteEntries: TableColumnWriteEntry[];
  tableDeleteEntries: TableDeleteEntry[];
};

const importEnforcementOptions = (enforcement: object) => {
  const names: unknown = Reflect.get(enforcement, "names");
  const rollout: unknown = Reflect.get(enforcement, "rollout");
  return {
    names: names === undefined ? null : stringsFrom(names),
    open: stringsFrom(Reflect.get(enforcement, "open")),
    within: stringsFrom(Reflect.get(enforcement, "within")),
    rollout: typeof rollout === "string" ? rollout : null,
  };
};

const memberCallReceiver = (enforcement: object): string | null => {
  const on: unknown = Reflect.get(enforcement, "on");
  return typeof on === "string" ? on : null;
};

/** The cache key of a rule configured without an options object. */
const NO_OPTIONS = {};

/** What a column write row covers, by its kind; none for another kind. */
const coveredColumnWrites = (
  kind: unknown,
): Pick<TableColumnWriteEntry, "opaquePayload" | "writes"> | null => {
  if (kind === "table-column-write") {
    return { opaquePayload: "ignored", writes: ["insert", "update"] };
  }
  return kind === "table-column-update"
    ? { opaquePayload: "reported", writes: ["update"] }
    : null;
};

const configuredEntries = (context: {
  options?: readonly unknown[];
}): ConfiguredEntries => {
  const importEntries: ImportEntry[] = [];
  const globalMemberEntries: GlobalMemberEntry[] = [];
  const memberCallEntries: MemberCallEntry[] = [];
  const functionCallEntries: FunctionCallEntry[] = [];
  const literalPatternEntries: LiteralPatternEntry[] = [];
  const tableColumnReadEntries: TableColumnReadEntry[] = [];
  const tableColumnWriteEntries: TableColumnWriteEntry[] = [];
  const tableDeleteEntries: TableDeleteEntry[] = [];
  const configured = {
    importEntries,
    globalMemberEntries,
    memberCallEntries,
    functionCallEntries,
    literalPatternEntries,
    tableColumnReadEntries,
    tableColumnWriteEntries,
    tableDeleteEntries,
  };
  const options = context.options?.[0];
  if (typeof options !== "object" || options === null) {
    return configured;
  }
  const entries = Reflect.get(options, "entries");
  if (!Array.isArray(entries)) {
    return configured;
  }
  for (const item of tableDeleteEntriesFrom(entries)) {
    tableDeleteEntries.push(item);
  }

  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const id = Reflect.get(entry, "id");
    const enforcement = Reflect.get(entry, "enforcement");
    if (typeof id !== "string") {
      continue;
    }
    if (typeof enforcement !== "object" || enforcement === null) {
      continue;
    }
    const owners = stringsFrom(Reflect.get(entry, "owner"));
    const owner = owners.join(", ");
    const paths = allowedPathsFrom(entry, enforcement);
    const kind = Reflect.get(enforcement, "kind");

    const coveredWrites = coveredColumnWrites(kind);
    if (kind === "table-column-read" || coveredWrites !== null) {
      const table = Reflect.get(enforcement, "table");
      const columns = stringsFrom(Reflect.get(enforcement, "columns"));
      if (typeof table !== "string" || columns.length === 0) {
        continue;
      }
      const columnEntry = {
        id,
        owner,
        paths,
        modules: stringsFrom(Reflect.get(enforcement, "specifiers")).map(
          (specifier) => canonicalModuleId(specifier, owners.at(0) ?? ""),
        ),
        table,
        columns,
      };
      if (coveredWrites === null) {
        tableColumnReadEntries.push(columnEntry);
      } else {
        tableColumnWriteEntries.push({ ...columnEntry, ...coveredWrites });
      }
      continue;
    }

    if (kind === "literal-pattern") {
      const pattern = Reflect.get(enforcement, "pattern");
      if (typeof pattern !== "string") {
        continue;
      }
      const { within, rollout } = importEnforcementOptions(enforcement);
      literalPatternEntries.push({
        within,
        rollout,
        id,
        owner,
        paths,
        pattern: new RegExp(pattern),
      });
      continue;
    }

    if (kind === "import") {
      // An `@/` specifier names a module of the owner's app, so it resolves
      // against the owner's path.
      const ownerPath = owners.at(0) ?? "";
      importEntries.push({
        id,
        owner,
        paths,
        modules: stringsFrom(Reflect.get(enforcement, "specifiers")).map(
          (specifier) => canonicalModuleId(specifier, ownerPath),
        ),
        ...importEnforcementOptions(enforcement),
      });
      continue;
    }
    if (kind === "global-member") {
      const object = Reflect.get(enforcement, "object");
      const memberPath = stringsFrom(Reflect.get(enforcement, "path"));
      if (typeof object !== "string" || memberPath.length === 0) {
        continue;
      }
      globalMemberEntries.push({
        id,
        owner,
        paths,
        object,
        reversedMemberPath: memberPath.toReversed(),
      });
      continue;
    }
    if (kind === "member-call") {
      const method = Reflect.get(enforcement, "method");
      const within = stringsFrom(Reflect.get(enforcement, "within"));
      if (typeof method !== "string" || within.length === 0) {
        continue;
      }
      memberCallEntries.push({
        id,
        owner,
        paths,
        method,
        on: memberCallReceiver(enforcement),
        within,
      });
      continue;
    }
    if (kind === "function-call") {
      const name = Reflect.get(enforcement, "name");
      const within = stringsFrom(Reflect.get(enforcement, "within"));
      if (typeof name !== "string" || within.length === 0) {
        continue;
      }
      functionCallEntries.push({ id, owner, paths, name, within });
    }
  }

  return configured;
};

// A listed path is either a file (matched as a filename suffix, so the same
// entry works from any working directory) or a directory prefix ending in "/".
const coversFile = (allowedPath: string, filename: string): boolean =>
  allowedPath.endsWith("/")
    ? filename.includes(allowedPath)
    : filename.endsWith(allowedPath);

const enforcesBinding = (
  context: Context,
  node: NonNullable<Parameters<Context["report"]>[0]["node"]>,
  rollout: string,
): boolean => {
  const file = filenameForContext(context);
  const first = context.sourceCode.getLocFromIndex(node.range[0]).line;
  const last = context.sourceCode.getLocFromIndex(node.range[1] - 1).line;
  for (let line = first; line <= last; line += 1) {
    if (guardEnforcesLine({ guard: rollout, file, line })) {
      return true;
    }
  }
  return false;
};

// A canonical id that is still a bare package specifier (not a repository
// path) owns its subpaths too. A listed source file must be spelled as its
// repository path (`packages/<name>/src/<file>`): relative imports resolve to
// that path, and a shorter spelling would read as a bare package no relative
// import can reach.
const isBarePackage = (moduleId: string): boolean =>
  !moduleId.startsWith("apps/") &&
  !moduleId.startsWith("packages/") &&
  !moduleId.startsWith(".");

const isOwnedModule = (
  modules: readonly string[],
  sourceModuleId: string,
): boolean =>
  modules.some(
    (moduleId) =>
      sourceModuleId === moduleId ||
      (isBarePackage(moduleId) && sourceModuleId.startsWith(`${moduleId}/`)),
  );

// The name a specifier takes from the module: `imported` on an import,
// `local` on a re-export (`export { local as exported } from "..."`).
const sourceBindingName = (specifier: AstNode): string | null => {
  if (specifier.type === "ExportSpecifier") {
    return isIdentifier(specifier.local)
      ? specifier.local.name
      : isStringLiteral(specifier.local)
        ? specifier.local.value
        : null;
  }
  return getImportedName(specifier);
};

// A declaration binds an owned name when it takes it by name from the module,
// or takes the namespace, through which every export is reachable. A default
// import is not one of the listed bindings.
const bindsOwnedName = (
  specifiers: unknown,
  names: readonly string[],
): boolean =>
  Array.isArray(specifiers) &&
  specifiers.some((specifier) => {
    if (!isAstNode(specifier)) {
      return false;
    }
    if (specifier.type === "ImportNamespaceSpecifier") {
      return true;
    }
    const name = sourceBindingName(specifier);
    return name !== null && names.includes(name);
  });

type ParallelImportBindingOptions = {
  array: AstNode;
  imported: AstNode;
  context: ScopeContext;
};

const parallelImportBinding = ({
  array,
  imported,
  context,
}: ParallelImportBindingOptions) => {
  const call = array.parent;
  if (
    !Array.isArray(array.elements) ||
    array.elements.some(
      (element) => isAstNode(element) && element.type === "SpreadElement",
    ) ||
    !isAstNode(call) ||
    call.type !== "CallExpression" ||
    !isMemberAccess(call.callee, "Promise", "all") ||
    !Array.isArray(call.arguments) ||
    call.arguments.length !== 1 ||
    call.arguments.at(0) !== array
  ) {
    return null;
  }
  if (!isAstNode(call.callee) || !isIdentifierReference(call.callee.object)) {
    return null;
  }
  const promise = resolveVariable(context, call.callee.object);
  if (promise !== null && promise.defs.length > 0) {
    return null;
  }
  const awaited = call.parent;
  if (!isAstNode(awaited) || awaited.type !== "AwaitExpression") {
    return null;
  }
  const declaration = awaited.parent;
  if (
    !isAstNode(declaration) ||
    declaration.type !== "VariableDeclarator" ||
    declaration.init !== awaited ||
    !isAstNode(declaration.id) ||
    declaration.id.type !== "ArrayPattern" ||
    !Array.isArray(declaration.id.elements)
  ) {
    return null;
  }
  const slot = array.elements.indexOf(imported);
  return slot === -1 ? null : declaration.id.elements.at(slot);
};

// The export names a dynamic import is destructured into or read through, or
// null when the module object is held in a shape that reaches every export
// (bound whole, passed on, a rest element or a computed key).
const dynamicImportNames = (
  node: unknown,
  context: ScopeContext,
): readonly string[] | null => {
  if (!isAstNode(node)) {
    return null;
  }
  let current = node;
  let parent = isAstNode(current.parent) ? current.parent : null;
  while (
    parent !== null &&
    (parent.type === "AwaitExpression" || TRANSPARENT_WRAPPERS.has(parent.type))
  ) {
    current = parent;
    parent = isAstNode(current.parent) ? current.parent : null;
  }
  if (parent === null) {
    return null;
  }
  if (parent.type === "MemberExpression" && parent.object === current) {
    const name = memberPropertyName(parent);
    return name === null ? null : [name];
  }
  const binding =
    parent.type === "ArrayExpression"
      ? parallelImportBinding({ array: parent, imported: current, context })
      : parent.type === "VariableDeclarator" && parent.init === current
        ? parent.id
        : null;
  if (
    !isAstNode(binding) ||
    binding.type !== "ObjectPattern" ||
    !Array.isArray(binding.properties)
  ) {
    return null;
  }
  const names: string[] = [];
  for (const property of binding.properties) {
    if (
      !isAstNode(property) ||
      property.type !== "Property" ||
      (property.computed === true && !isStringLiteral(property.key))
    ) {
      return null;
    }
    const name = getPropertyName(property.key);
    if (name === null) {
      return null;
    }
    names.push(name);
  }
  return names;
};

const isGlobalObject = (node: unknown, object: string): boolean =>
  isIdentifier(node, object) ||
  GLOBAL_ROOTS.some((root) => isMemberAccess(node, root, object));

// One step of a member chain: `<something>.<segment>`, spelled with a dot.
const isMemberStep = (
  node: unknown,
  segment: string,
): node is AstNode & { object: unknown } =>
  isAstNode(node) &&
  node.type === "MemberExpression" &&
  node.computed === false &&
  isIdentifier(node.property, segment);

// `<something>.<method>` or `<something>["<method>"]`, where `on` names the
// last segment of the receiver.
const isMethodNamed = (
  node: unknown,
  { method, on }: Pick<MemberCallEntry, "method" | "on">,
): boolean => {
  if (
    !isAstNode(node) ||
    node.type !== "MemberExpression" ||
    memberPropertyName(node) !== method
  ) {
    return false;
  }
  const receiver = unwrapExpression(node.object);
  return (
    on === null ||
    isIdentifier(receiver, on) ||
    memberPropertyName(receiver) === on
  );
};

// Walk the member chain from its outermost property inwards: the node under
// test must spell every listed segment, in order, over the global object.
// Optional chaining changes only the `optional` flag, so the same walk covers
// `navigator?.clipboard?.writeText`.
const isOwnedMemberPath = (
  node: unknown,
  object: string,
  reversedMemberPath: readonly string[],
): boolean => {
  let current: unknown = node;
  // Iterate the values, not the indices: an indexed read is `string |
  // undefined` under the plugins project's strict index access and plain
  // `string` under the lint's program, so either the guard or the compiler
  // has to be wrong about it.
  for (const segment of reversedMemberPath) {
    if (!isMemberStep(current, segment)) {
      return false;
    }
    current = current.object;
  }
  return isGlobalObject(current, object);
};

type TableReadOptions = {
  context: ScopeContext & FilenameContext;
  entry: TableColumnReadEntry;
  value: unknown;
  seen?: Set<unknown>;
};

const isOwnedTable = ({
  context,
  entry,
  value,
  seen = new Set<unknown>(),
}: Omit<TableReadOptions, "entry"> & { entry: OwnedTable }): boolean => {
  const node = unwrapExpression(value);
  if (node === null || seen.has(node)) {
    return false;
  }
  seen.add(node);
  const imported = resolveImport(context, node);
  if (
    imported?.imported === entry.table &&
    entry.modules.includes(imported.moduleId)
  ) {
    return true;
  }
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    return (
      variable !== null &&
      isOwnedTable({
        context,
        entry,
        value: stableInitializer(variable),
        seen,
      })
    );
  }
  if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) {
    return false;
  }
  const callee = resolveImport(context, node.callee);
  return (
    callee?.imported === "alias" &&
    isOwnedModule(["drizzle-orm"], callee.moduleId) &&
    isOwnedTable({ context, entry, value: node.arguments.at(0), seen })
  );
};

const stableValue = (
  context: ScopeContext,
  value: unknown,
  seen = new Set<unknown>(),
): AstNode | null => {
  const node = unwrapExpression(value);
  if (node === null || seen.has(node)) {
    return null;
  }
  seen.add(node);
  if (!isIdentifierReference(node)) {
    return node;
  }
  const variable = resolveVariable(context, node);
  return variable === null
    ? null
    : stableValue(context, stableInitializer(variable), seen);
};

type PropertyLookup =
  { kind: "absent" } | { kind: "unknown" } | { kind: "value"; node: AstNode };

// Absent and unknown stay distinct through nested spreads: an unresolved
// spread may override what came before it, an absent property cannot.
const lookupObjectProperty = (
  context: ScopeContext,
  node: unknown,
  name: string,
): PropertyLookup => {
  if (
    !isAstNode(node) ||
    node.type !== "ObjectExpression" ||
    !Array.isArray(node.properties)
  ) {
    return { kind: "unknown" };
  }
  let result: PropertyLookup = { kind: "absent" };
  for (const property of node.properties) {
    if (!isAstNode(property)) {
      return { kind: "unknown" };
    }
    if (property.type === "SpreadElement") {
      const spreadValue = stableValue(context, property.argument);
      if (spreadValue === null) {
        result = { kind: "unknown" };
        continue;
      }
      const inherited = lookupObjectProperty(context, spreadValue, name);
      if (inherited.kind !== "absent") {
        result = inherited;
      }
      continue;
    }
    if (property.type !== "Property") {
      return { kind: "unknown" };
    }
    const key = property.computed
      ? staticStringValue(property.key)
      : getPropertyName(property.key);
    if (key === null) {
      return { kind: "unknown" };
    }
    if (key === name) {
      result = isAstNode(property.value)
        ? { kind: "value", node: property.value }
        : { kind: "unknown" };
    }
  }
  return result;
};

const objectProperty = (
  context: ScopeContext,
  node: unknown,
  name: string,
): AstNode | null => {
  const found = lookupObjectProperty(context, node, name);
  return found.kind === "value" ? found.node : null;
};

const relationSelectsOwnedColumns = ({
  context,
  entry,
  value,
}: TableReadOptions): boolean => {
  const options = stableValue(context, value);
  const columns = stableValue(
    context,
    objectProperty(context, options, "columns"),
  );
  if (
    columns?.type !== "ObjectExpression" ||
    !Array.isArray(columns.properties)
  ) {
    return true;
  }
  const decisions = new Map<string, boolean>();
  for (const property of columns.properties) {
    if (!isAstNode(property) || property.type !== "Property") {
      return true;
    }
    const key = property.computed
      ? staticStringValue(property.key)
      : getPropertyName(property.key);
    const decision = stableValue(context, property.value);
    if (
      key === null ||
      decision?.type !== "Literal" ||
      typeof decision.value !== "boolean"
    ) {
      return true;
    }
    decisions.set(key, decision.value);
  }
  if (entry.columns.some((column) => decisions.get(column) === true)) {
    return true;
  }
  return (
    ![...decisions.values()].includes(true) &&
    entry.columns.some((column) => decisions.get(column) !== false)
  );
};

const isOwnedRelation = ({
  context,
  entry,
  value,
}: TableReadOptions): boolean => {
  const node = stableValue(context, value);
  if (
    node?.type !== "MemberExpression" ||
    memberPropertyName(node) !== entry.table
  ) {
    return false;
  }
  const query = unwrapExpression(node.object);
  return (
    query?.type === "MemberExpression" && memberPropertyName(query) === "query"
  );
};

const nestedRelationSelectsOwnedColumns = ({
  context,
  entry,
  value,
  seen = new Set<unknown>(),
}: TableReadOptions): boolean => {
  const options = stableValue(context, value);
  if (options === null || seen.has(options)) {
    return false;
  }
  seen.add(options);
  const relationsSelectOwnedColumns = (withValue: unknown): boolean => {
    if (!isAstNode(withValue)) {
      return false;
    }
    const relations = stableValue(context, withValue);
    // A relation selection the rule cannot see may name the owned relation;
    // an imported one is left to the census, which checks it where written.
    if (
      relations?.type !== "ObjectExpression" ||
      !Array.isArray(relations.properties)
    ) {
      return !isImportedValue(context, withValue);
    }
    return relations.properties.some((property) => {
      // A spread inside `with` is followed when it resolves; an unresolved
      // one could carry the owned relation, so it fails closed.
      if (isAstNode(property) && property.type === "SpreadElement") {
        const spread = stableValue(context, property.argument);
        if (spread?.type === "ObjectExpression") {
          return relationsSelectOwnedColumns(spread);
        }
        return !isImportedValue(context, property.argument);
      }
      if (!isAstNode(property) || property.type !== "Property") {
        return false;
      }
      const key = property.computed
        ? staticStringValue(property.key)
        : getPropertyName(property.key);
      const selection = stableValue(context, property.value);
      if (selection?.type === "Literal" && selection.value === false) {
        return false;
      }
      // An unresolved relation name may be the owned one, so it is checked
      // as the owned relation.
      return key === null || key === entry.table
        ? relationSelectsOwnedColumns({ context, entry, value: selection })
        : nestedRelationSelectsOwnedColumns({
            context,
            entry,
            value: selection,
            seen,
          });
    });
  };
  // Every `with` that may take effect counts: an unresolved later spread does
  // not prove an earlier owned selection was overridden.
  const found = withCandidates(context, options);
  return found.unknown || found.candidates.some(relationsSelectOwnedColumns);
};

// A value imported from another module cannot be resolved here; the matter
// access census checks every relation selection where it is written. An
// unresolved local (a parameter, a computed value) fails closed instead.
const isImportedValue = (context: ScopeContext, value: unknown): boolean => {
  let base = unwrapExpression(value);
  while (base?.type === "MemberExpression") {
    base = unwrapExpression(base.object);
  }
  return resolveImportedExpressionForEnforcement(context, base) !== null;
};

// An unresolved spread or computed key may set `with` to anything, so it is
// unknown and the read fails closed.
const withCandidates = (
  context: ScopeContext,
  options: unknown,
  seen = new Set<unknown>(),
): { candidates: AstNode[]; unknown: boolean } => {
  if (
    !isAstNode(options) ||
    options.type !== "ObjectExpression" ||
    !Array.isArray(options.properties) ||
    seen.has(options)
  ) {
    return { candidates: [], unknown: false };
  }
  seen.add(options);
  const candidates: AstNode[] = [];
  let unknown = false;
  for (const property of options.properties) {
    if (!isAstNode(property)) {
      unknown = true;
      continue;
    }
    if (property.type === "SpreadElement") {
      const spread = stableValue(context, property.argument);
      if (spread?.type !== "ObjectExpression") {
        unknown ||= !isImportedValue(context, property.argument);
        continue;
      }
      const inherited = withCandidates(context, spread, seen);
      for (const item of inherited.candidates) {
        candidates.push(item);
      }
      unknown ||= inherited.unknown;
      continue;
    }
    if (property.type !== "Property") {
      unknown = true;
      continue;
    }
    const key = property.computed
      ? staticStringValue(property.key)
      : getPropertyName(property.key);
    if (key === null) {
      unknown = true;
    } else if (key === "with" && isAstNode(property.value)) {
      candidates.push(property.value);
    }
  }
  return { candidates, unknown };
};

const patternReadsOwnedColumns = (
  pattern: unknown,
  columns: readonly string[],
): boolean => {
  if (
    !isAstNode(pattern) ||
    pattern.type !== "ObjectPattern" ||
    !Array.isArray(pattern.properties)
  ) {
    return false;
  }
  return pattern.properties.some((property) => {
    if (!isAstNode(property) || property.type !== "Property") {
      return true;
    }
    const key = property.computed
      ? staticStringValue(property.key)
      : getPropertyName(property.key);
    return key === null || columns.includes(key);
  });
};

// Find the originating select/insert/update in a fluent query chain.
const chainCall = (
  value: unknown,
  methods: readonly string[],
): AstNode | null => {
  let node = unwrapExpression(value);
  while (node?.type === "CallExpression") {
    const callee = unwrapExpression(node.callee);
    if (callee?.type !== "MemberExpression") {
      return null;
    }
    const method = memberPropertyName(callee);
    if (method !== null && methods.includes(method)) {
      return node;
    }
    node = unwrapExpression(callee.object);
  }
  return null;
};

const isImplicitOwnedRead = ({
  context,
  entry,
  value,
}: TableReadOptions): boolean => {
  const call = unwrapExpression(value);
  if (call?.type !== "CallExpression" || !Array.isArray(call.arguments)) {
    return false;
  }
  const callee = unwrapExpression(call.callee);
  if (callee?.type !== "MemberExpression") {
    return false;
  }
  const method = memberPropertyName(callee);
  if (method === "findFirst" || method === "findMany") {
    return (
      (isOwnedRelation({ context, entry, value: callee.object }) &&
        relationSelectsOwnedColumns({
          context,
          entry,
          value: call.arguments.at(0),
        })) ||
      nestedRelationSelectsOwnedColumns({
        context,
        entry,
        value: call.arguments.at(0),
      })
    );
  }
  if (
    method !== null &&
    TABLE_SELECTION_METHODS.has(method) &&
    isOwnedTable({ context, entry, value: call.arguments.at(0) })
  ) {
    const select = chainCall(callee.object, [
      "select",
      "selectDistinct",
      "selectDistinctOn",
    ]);
    if (select === null || !Array.isArray(select.arguments)) {
      return false;
    }
    const selectionMethod = isAstNode(select.callee)
      ? memberPropertyName(select.callee)
      : null;
    return (
      select.arguments.at(selectionMethod === "selectDistinctOn" ? 1 : 0) ===
      undefined
    );
  }
  if (method !== "returning" || call.arguments.length !== 0) {
    return false;
  }
  const mutation = chainCall(callee.object, ["insert", "update", "delete"]);
  return (
    mutation !== null &&
    Array.isArray(mutation.arguments) &&
    isOwnedTable({ context, entry, value: mutation.arguments.at(0) })
  );
};

const isOwnedColumnRead = ({
  context,
  entry,
  value,
}: TableReadOptions): boolean => {
  const node = unwrapExpression(value);
  if (node === null) {
    return false;
  }
  switch (node.type) {
    case "CallExpression": {
      if (!Array.isArray(node.arguments)) {
        return false;
      }
      const callee = resolveImport(context, node.callee);
      const extractsColumns =
        callee?.imported === "getTableColumns" &&
        isOwnedModule(["drizzle-orm"], callee.moduleId) &&
        isOwnedTable({ context, entry, value: node.arguments.at(0) });
      return (
        extractsColumns || isImplicitOwnedRead({ context, entry, value: node })
      );
    }
    case "MemberExpression": {
      const property = memberPropertyName(node);
      return (
        (property === null || entry.columns.includes(property)) &&
        isOwnedTable({ context, entry, value: node.object })
      );
    }
    case "VariableDeclarator":
      return (
        patternReadsOwnedColumns(node.id, entry.columns) &&
        isOwnedTable({ context, entry, value: node.init })
      );
    case "AssignmentExpression":
      return (
        patternReadsOwnedColumns(node.left, entry.columns) &&
        isOwnedTable({ context, entry, value: node.right })
      );
    case "SpreadElement":
      return isOwnedTable({ context, entry, value: node.argument });
    default:
      return false;
  }
};

/** The receiver call of a chained method call, with the receiver's method name. A builder held in a stable local resolves to the call that made it. */
const chainedReceiver = (
  context: ScopeContext,
  call: AstNode,
): {
  method: string | null;
  receiver: AstNode;
  receiverMethod: string | null;
} | null => {
  if (call.type !== "CallExpression" || !Array.isArray(call.arguments)) {
    return null;
  }
  const callee = unwrapExpression(call.callee);
  if (callee?.type !== "MemberExpression") {
    return null;
  }
  const receiver = stableValue(context, callee.object);
  if (
    receiver?.type !== "CallExpression" ||
    !Array.isArray(receiver.arguments)
  ) {
    return null;
  }
  const receiverCallee = unwrapExpression(receiver.callee);
  return {
    method: memberPropertyName(callee),
    receiver,
    receiverMethod:
      receiverCallee?.type === "MemberExpression"
        ? memberPropertyName(receiverCallee)
        : null,
  };
};

/** The values an object literal, resolved through stable locals and spreads, holds under `name`. */
const objectPropertyValues = (
  context: ScopeContext,
  value: unknown,
  name: string,
  seen = new Set<unknown>(),
): unknown[] => {
  const node = stableValue(context, value);
  if (
    node?.type !== "ObjectExpression" ||
    !Array.isArray(node.properties) ||
    seen.has(node)
  ) {
    return [];
  }
  seen.add(node);
  return node.properties.flatMap((property: unknown) => {
    if (!isAstNode(property)) {
      return [];
    }
    if (property.type === "SpreadElement") {
      return objectPropertyValues(context, property.argument, name, seen);
    }
    if (property.type !== "Property") {
      return [];
    }
    const key = property.computed
      ? staticStringValue(property.key)
      : getPropertyName(property.key);
    return key === name ? [property.value] : [];
  });
};

/** The `set` payloads of an insert's `.onConflictDoUpdate(...)`, with the insert's table argument. */
const conflictSetTarget = (
  context: ScopeContext,
  call: AstNode,
  values: AstNode,
): { table: unknown; payload: unknown } | null => {
  const insert = chainedReceiver(context, values);
  if (
    insert?.receiverMethod !== "insert" ||
    !Array.isArray(insert.receiver.arguments) ||
    call.type !== "CallExpression" ||
    !Array.isArray(call.arguments)
  ) {
    return null;
  }
  // A conflict update always sets something: an option that shows no `set`
  // is a payload that does not resolve.
  const sets = objectPropertyValues(context, call.arguments.at(0), "set");
  return {
    table: insert.receiver.arguments.at(0),
    payload: sets.length === 0 ? null : sets,
  };
};

type WriteTarget = {
  payload: unknown;
  table: unknown;
  /** A first insert, or a change of a row that may be there already. */
  write: "insert" | "update";
};

/** The table argument and payload of an insert, update or conflict set. */
const writeTarget = (
  context: ScopeContext,
  call: AstNode,
): WriteTarget | null => {
  const chain = chainedReceiver(context, call);
  if (
    chain === null ||
    call.type !== "CallExpression" ||
    !Array.isArray(call.arguments) ||
    !Array.isArray(chain.receiver.arguments)
  ) {
    return null;
  }
  if (
    (chain.method === "set" && chain.receiverMethod === "update") ||
    (chain.method === "values" && chain.receiverMethod === "insert")
  ) {
    return {
      table: chain.receiver.arguments.at(0),
      payload: call.arguments.at(0),
      write: chain.method === "set" ? "update" : "insert",
    };
  }
  const conflict =
    chain.method === "onConflictDoUpdate" && chain.receiverMethod === "values"
      ? conflictSetTarget(context, call, chain.receiver)
      : null;
  return conflict === null ? null : { ...conflict, write: "update" };
};

/** The payloads a conditional expression may be; none for another node. */
const payloadBranches = (node: AstNode): readonly unknown[] | null => {
  if (node.type === "ConditionalExpression") {
    return [node.consequent, node.alternate];
  }
  if (node.type !== "LogicalExpression") {
    return null;
  }
  // The left side of `&&` is spread only when falsy, which adds nothing.
  return node.operator === "&&" ? [node.right] : [node.left, node.right];
};

/** Whether a write payload, as far as it resolves to literals, names one of `columns`. */
const payloadNamesColumn = (
  context: ScopeContext,
  value: unknown,
  {
    columns,
    opaquePayload,
  }: Pick<TableColumnWriteEntry, "columns" | "opaquePayload">,
  seen = new Set<unknown>(),
): boolean => {
  if (Array.isArray(value)) {
    return value.some((item: unknown) =>
      payloadNamesColumn(context, item, { columns, opaquePayload }, seen),
    );
  }
  const node = stableValue(context, value);
  if (node === null) {
    return opaquePayload === "reported";
  }
  if (seen.has(node)) {
    return false;
  }
  seen.add(node);
  if (node.type === "ArrayExpression" && Array.isArray(node.elements)) {
    return node.elements.some((element: unknown) =>
      payloadNamesColumn(
        context,
        isAstNode(element) && element.type === "SpreadElement"
          ? element.argument
          : element,
        { columns, opaquePayload },
        seen,
      ),
    );
  }
  // The value of `flag && { … }` or `flag ? { … } : { … }` is a branch.
  const branches = payloadBranches(node);
  if (branches !== null) {
    return branches.some((branch) =>
      payloadNamesColumn(context, branch, { columns, opaquePayload }, seen),
    );
  }
  if (node.type !== "ObjectExpression" || !Array.isArray(node.properties)) {
    return opaquePayload === "reported";
  }
  return node.properties.some((property: unknown) => {
    if (!isAstNode(property)) {
      return false;
    }
    if (property.type === "SpreadElement") {
      return payloadNamesColumn(
        context,
        property.argument,
        { columns, opaquePayload },
        seen,
      );
    }
    if (property.type !== "Property") {
      return false;
    }
    const key = property.computed
      ? staticStringValue(property.key)
      : getPropertyName(property.key);
    return key === null ? opaquePayload === "reported" : columns.includes(key);
  });
};

/** Reports a write naming an owned column of an owned table. */
const createColumnWriteReporter =
  (context: Context, activeEntries: () => readonly TableColumnWriteEntry[]) =>
  (node: NonNullable<Parameters<typeof context.report>[0]["node"]>) => {
    const entries = activeEntries();
    if (entries.length === 0) {
      return;
    }
    const target = isAstNode(node) ? writeTarget(context, node) : null;
    if (target === null) {
      return;
    }
    for (const entry of entries) {
      if (
        entry.writes.includes(target.write) &&
        isOwnedTable({ context, entry, value: target.table }) &&
        payloadNamesColumn(context, target.payload, entry)
      ) {
        context.report({
          node,
          messageId: "unownedUse",
          data: { id: entry.id, owner: entry.owner },
        });
      }
    }
  };

/** SQL text that ends where a deleted or truncated table's name goes. */
const SQL_DELETE_TARGET =
  /(?:\bdelete\s+from|\btruncate(?:\s+table)?)(?:\s+only)?\s*$/iu;

const TRUNCATE_LIST_CHAR = /[\w\s.",]/u;
const TRUNCATE_KEYWORD = /(?:^|\W)truncate\s/u;

/**
 * SQL text that ends at a later entry of a `TRUNCATE` list, which may carry
 * its own `ONLY`: the trailing run of names, quotes, dots, commas and spaces
 * ends in a comma and holds the `truncate` keyword. Linear on purpose.
 */
const endsInTruncateList = (text: string): boolean => {
  let list = text.toLowerCase().trimEnd();
  if (/\sonly$/u.test(list)) {
    list = list.slice(0, -"only".length).trimEnd();
  }
  if (!list.endsWith(",")) {
    return false;
  }
  let start = list.length;
  while (start > 0 && TRUNCATE_LIST_CHAR.test(list.charAt(start - 1))) {
    start -= 1;
  }
  return TRUNCATE_KEYWORD.test(list.slice(start));
};

/** What an interpolation reads as when a template is matched as text. */
const TEMPLATE_PLACEHOLDER = "x";

/**
 * The text of each part of a template as its tag receives it: the cooked
 * value, so an escaped newline reads as a newline, or the raw one when an
 * invalid escape leaves no cooked value.
 */
const templateTexts = (quasis: readonly unknown[]): readonly string[] =>
  quasis.map((quasi) => {
    const value: unknown = isAstNode(quasi)
      ? Reflect.get(quasi, "value")
      : null;
    if (typeof value !== "object" || value === null) {
      return "";
    }
    const cooked: unknown = Reflect.get(value, "cooked");
    if (typeof cooked === "string") {
      return cooked;
    }
    const raw: unknown = Reflect.get(value, "raw");
    return typeof raw === "string" ? raw : "";
  });

/**
 * The tables a node deletes from: `.delete(T)` or `["delete"](T)`, or a
 * template that interpolates `T` right after `DELETE FROM` or `TRUNCATE`.
 */
const deletedTables = (node: unknown): readonly unknown[] => {
  if (!isAstNode(node)) {
    return [];
  }
  if (node.type === "CallExpression" && Array.isArray(node.arguments)) {
    const callee = unwrapExpression(node.callee);
    return isAstNode(callee) &&
      callee.type === "MemberExpression" &&
      memberPropertyName(callee) === "delete"
      ? [node.arguments.at(0)]
      : [];
  }
  if (
    node.type !== "TemplateLiteral" ||
    !Array.isArray(node.quasis) ||
    !Array.isArray(node.expressions)
  ) {
    return [];
  }
  const expressions: readonly unknown[] = node.expressions;
  const texts = templateTexts(node.quasis);
  // Earlier interpolations read as the placeholder.
  return expressions.filter((_, index) => {
    const prefix = texts.slice(0, index + 1).join(TEMPLATE_PLACEHOLDER);
    return SQL_DELETE_TARGET.test(prefix) || endsInTruncateList(prefix);
  });
};

/**
 * The literal patterns a template matches only whole, as a TRUNCATE list that
 * names the table after an interpolated one does: each interpolation reads as
 * the placeholder. A pattern one part matches alone is that part's report.
 */
const patternsSpanningTemplate = (
  node: unknown,
  entries: readonly LiteralPatternEntry[],
): readonly LiteralPatternEntry[] => {
  const quasis: unknown =
    isAstNode(node) && node.type === "TemplateLiteral"
      ? Reflect.get(node, "quasis")
      : null;
  if (!Array.isArray(quasis) || quasis.length < 2) {
    return [];
  }
  const texts = templateTexts(quasis);
  const whole = texts.join(TEMPLATE_PLACEHOLDER);
  return entries.filter(
    ({ pattern }) =>
      pattern.test(whole) && !texts.some((text) => pattern.test(text)),
  );
};

/**
 * Reports a delete of an owned table. Any receiver's `.delete(T)` counts:
 * a `Set` or `Map` holding the table object itself would be reported too, a
 * trade for following every database handle however it is named. A template
 * is also matched whole against the literal patterns, the SQL spelling.
 */
const createTableDeleteReporter =
  (
    context: Context,
    activeEntries: () => readonly TableDeleteEntry[],
    activePatterns: () => readonly LiteralPatternEntry[],
  ) =>
  (node: NonNullable<Parameters<typeof context.report>[0]["node"]>) => {
    for (const table of deletedTables(node)) {
      for (const entry of activeEntries()) {
        if (isOwnedTable({ context, entry, value: table })) {
          context.report({
            node,
            messageId: "unownedUse",
            data: { id: entry.id, owner: entry.owner },
          });
        }
      }
    }
    for (const entry of patternsSpanningTemplate(node, activePatterns())) {
      if (
        entry.rollout !== null &&
        !enforcesBinding(context, node, entry.rollout)
      ) {
        continue;
      }
      context.report({
        node,
        messageId: "unownedUse",
        data: { id: entry.id, owner: entry.owner },
      });
    }
  };

const createColumnReadReporter =
  (context: Context, entries: () => readonly TableColumnReadEntry[]) =>
  (node: NonNullable<Parameters<typeof context.report>[0]["node"]>) => {
    for (const entry of entries()) {
      if (!isOwnedColumnRead({ context, entry, value: node })) {
        continue;
      }
      context.report({
        node,
        messageId: "unownedUse",
        data: { id: entry.id, owner: entry.owner },
      });
    }
  };

const createBindingReporter =
  (
    context: Context,
    activeFile: () => { entries: readonly ImportEntry[]; importerPath: string },
  ) =>
  (
    node: NonNullable<Parameters<Context["report"]>[0]["node"]>,
    source: unknown,
    takesOwnedName: ((names: readonly string[]) => boolean) | null,
  ) => {
    if (typeof source !== "string") {
      return;
    }
    const { entries, importerPath } = activeFile();
    const sourceModuleId = canonicalModuleId(source, importerPath);
    for (const entry of entries) {
      if (
        !isOwnedModule(entry.modules, sourceModuleId) ||
        entry.open.includes(sourceModuleId)
      ) {
        continue;
      }
      // A star re-export or whole dynamic import reaches every named export.
      if (
        entry.names !== null &&
        takesOwnedName !== null &&
        !takesOwnedName(entry.names)
      ) {
        continue;
      }
      if (
        entry.rollout !== null &&
        !enforcesBinding(context, node, entry.rollout)
      ) {
        continue;
      }
      context.report({
        node,
        messageId: "unownedUse",
        data: { id: entry.id, owner: entry.owner },
      });
    }
  };

export default {
  meta: { name: "confine-owner" },
  rules: {
    "confine-owner": {
      meta: {
        type: "problem",
        messages: {
          unownedUse:
            "`{{id}}` is owned by {{owner}}. Go through the owner, or add this file to that entry's `allowed` list with a reason in scripts/ownership/<id>.ts.",
        },
        schema: [
          {
            type: "object",
            properties: { entries: { type: "array" } },
            additionalProperties: false,
          },
        ],
      },
      createOnce(context) {
        // One rule instance serves every configuration scope, and scopes give
        // it different entries (the Git path list alone on test files), so the
        // parsed table is kept per options object rather than once.
        const configuredByOptions = new WeakMap<object, ConfiguredEntries>();
        let activeImports: readonly ImportEntry[] = [];
        let activeGlobalMembers: readonly GlobalMemberEntry[] = [];
        let importerPath = "";
        let activeMemberCalls: readonly MemberCallEntry[] = [];
        let activeFunctionCalls: readonly FunctionCallEntry[] = [];
        let activeLiteralPatterns: readonly LiteralPatternEntry[] = [];
        let activeTableColumnReads: readonly TableColumnReadEntry[] = [];
        let activeTableColumnWrites: readonly TableColumnWriteEntry[] = [];
        let activeTableDeletes: readonly TableDeleteEntry[] = [];
        const reportOwnedTableDelete = createTableDeleteReporter(
          context,
          () => activeTableDeletes,
          () => activeLiteralPatterns,
        );
        const reportOwnedColumnWrite = createColumnWriteReporter(
          context,
          () => activeTableColumnWrites,
        );

        const reportOwnedBinding = createBindingReporter(context, () => ({
          entries: activeImports,
          importerPath,
        }));

        const reportOwnedLiteral = (
          node: NonNullable<Parameters<typeof context.report>[0]["node"]>,
          text: unknown,
        ) => {
          if (typeof text !== "string") {
            return;
          }
          for (const entry of activeLiteralPatterns) {
            if (
              entry.pattern.test(text) &&
              (entry.rollout === null ||
                enforcesBinding(context, node, entry.rollout))
            ) {
              context.report({
                node,
                messageId: "unownedUse",
                data: { id: entry.id, owner: entry.owner },
              });
            }
          }
        };

        const reportOwnedColumnRead = createColumnReadReporter(
          context,
          () => activeTableColumnReads,
        );

        return {
          before() {
            const filename = filenameForContext(context);
            importerPath = repoRelativeFilename(context);
            const options = context.options.at(0);
            const key =
              typeof options === "object" && options !== null
                ? options
                : NO_OPTIONS;
            const configured =
              configuredByOptions.get(key) ?? configuredEntries(context);
            configuredByOptions.set(key, configured);
            const {
              importEntries,
              globalMemberEntries,
              memberCallEntries,
              functionCallEntries,
              literalPatternEntries,
              tableColumnReadEntries,
              tableColumnWriteEntries,
              tableDeleteEntries,
            } = configured;
            const applies = (entry: { paths: readonly string[] }) =>
              !entry.paths.some((allowedPath) =>
                coversFile(allowedPath, filename),
              );

            activeImports = importEntries.filter(
              (entry) =>
                applies(entry) &&
                (entry.within.length === 0 ||
                  entry.within.some((prefix) => coversFile(prefix, filename))),
            );
            activeGlobalMembers = globalMemberEntries.filter(applies);
            activeLiteralPatterns = literalPatternEntries.filter(
              (entry) =>
                applies(entry) &&
                (entry.within.length === 0 ||
                  entry.within.some((prefix) => coversFile(prefix, filename))),
            );
            activeTableColumnReads = tableColumnReadEntries.filter(applies);
            activeTableColumnWrites = tableColumnWriteEntries.filter(applies);
            activeTableDeletes = tableDeleteEntries.filter(applies);
            activeMemberCalls = memberCallEntries.filter(
              (entry) =>
                applies(entry) &&
                entry.within.some((prefix) => coversFile(prefix, filename)),
            );
            activeFunctionCalls = functionCallEntries.filter(
              (entry) =>
                applies(entry) &&
                entry.within.some((prefix) => coversFile(prefix, filename)),
            );
            return (
              activeImports.length > 0 ||
              activeGlobalMembers.length > 0 ||
              activeMemberCalls.length > 0 ||
              activeFunctionCalls.length > 0 ||
              activeLiteralPatterns.length > 0 ||
              activeTableColumnReads.length > 0 ||
              activeTableColumnWrites.length > 0 ||
              activeTableDeletes.length > 0
            );
          },
          ImportDeclaration(node) {
            reportOwnedBinding(node, node.source.value, (names) =>
              bindsOwnedName(node.specifiers, names),
            );
          },
          Literal(node) {
            reportOwnedLiteral(node, node.value);
          },
          TemplateElement(node) {
            reportOwnedLiteral(node, node.value.cooked ?? node.value.raw);
          },
          TemplateLiteral: reportOwnedTableDelete,
          // `export { x } from "..."`; a re-export of a local binding has no
          // source and is out of scope.
          ExportNamedDeclaration(node) {
            if (!isAstNode(node.source) || !isStringLiteral(node.source)) {
              return;
            }
            reportOwnedBinding(node, node.source.value, (names) =>
              bindsOwnedName(node.specifiers, names),
            );
          },
          // `export * from "..."` reaches every export, like a namespace import.
          ExportAllDeclaration(node) {
            if (!isAstNode(node.source) || !isStringLiteral(node.source)) {
              return;
            }
            reportOwnedBinding(node, node.source.value, null);
          },
          ImportExpression(node) {
            if (!isAstNode(node.source) || !isStringLiteral(node.source)) {
              return;
            }
            const taken = dynamicImportNames(node, context);
            reportOwnedBinding(
              node,
              node.source.value,
              taken === null
                ? null
                : (names) => taken.some((name) => names.includes(name)),
            );
          },
          CallExpression(node) {
            reportOwnedColumnRead(node);
            reportOwnedColumnWrite(node);
            reportOwnedTableDelete(node);
            const callee = unwrapExpression(node.callee);
            for (const entry of activeMemberCalls) {
              if (isMethodNamed(callee, entry)) {
                context.report({
                  node,
                  messageId: "unownedUse",
                  data: { id: entry.id, owner: entry.owner },
                });
              }
            }
            for (const entry of activeFunctionCalls) {
              if (isIdentifier(callee, entry.name)) {
                context.report({
                  node,
                  messageId: "unownedUse",
                  data: { id: entry.id, owner: entry.owner },
                });
              }
            }
          },
          MemberExpression(node) {
            reportOwnedColumnRead(node);
            if (node.computed) {
              return;
            }
            for (const entry of activeGlobalMembers) {
              if (
                isOwnedMemberPath(node, entry.object, entry.reversedMemberPath)
              ) {
                context.report({
                  node,
                  messageId: "unownedUse",
                  data: { id: entry.id, owner: entry.owner },
                });
              }
            }
          },
          VariableDeclarator: reportOwnedColumnRead,
          AssignmentExpression: reportOwnedColumnRead,
          SpreadElement: reportOwnedColumnRead,
        };
      },
    },
  },
} satisfies Plugin;
