// Names and what they are bound to, for guards that must not mistake a
// parameter for the import or helper that shares its name.
//
// oxc gives a tree without scopes. This binds every value name in one module
// and lists each binding's references; names in type syntax are left out.
import { canonicalModuleId } from "../.oxlint-plugins/module-id.ts";
import {
  isTypeSyntax,
  type Node,
  parentMap,
  type Program,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";

type Identifier = Extract<Node, { type: "Identifier" }>;
type NameNode = Extract<Node, { type: "Identifier" | "JSXIdentifier" }>;
type Origin =
  | { type: "import"; module: string; imported: string }
  /** A `const` with one plain name; `value` is its initializer. */
  | { type: "const"; value: Node }
  | { type: "function"; value: Node }
  /** A parameter, a `let`, a destructured name, a class: no value to follow. */
  | { type: "opaque" };

export type Binding = {
  readonly name: string;
  readonly origin: Origin;
  readonly references: readonly NameNode[];
  readonly reassigned: boolean;
};
type MutableBinding = {
  name: string;
  origin: Origin;
  references: NameNode[];
  reassigned: boolean;
};

export type LexicalModule = {
  readonly parents: ReadonlyMap<Node, Node>;
  readonly bindingOf: (reference: Node) => Binding | undefined;
  readonly topLevel: ReadonlyMap<string, Binding>;
  /** Every binding of another module's export, wherever it is declared. */
  readonly imports: readonly Binding[];
  /** `import(...)` calls whose module is only taken apart by export name. */
  readonly namedImports: ReadonlySet<Node>;
  /** The binding a `const` initializer or a function declaration gives a name. */
  readonly holderOf: (value: Node) => Binding | undefined;
  /** The binding a declaring identifier introduces, a parameter included. */
  readonly declaredBy: (name: Node) => Binding | undefined;
};

const isFunction = (node: Node): boolean =>
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "ArrowFunctionExpression";

const SCOPES: ReadonlySet<Node["type"]> = new Set([
  "Program",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "BlockStatement",
  "StaticBlock",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
  "CatchClause",
  "ClassExpression",
  "TSModuleBlock",
]);

/** The identifiers a pattern binds: `{ a, b: [c] = d, ...e }` binds a, c, e. */
const patternNames = (pattern: Node): Identifier[] => {
  if (pattern.type === "Identifier") {
    return [pattern];
  }
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property) =>
      patternNames(property.type === "RestElement" ? property : property.value),
    );
  }
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element) =>
      element === null ? [] : patternNames(element),
    );
  }
  if (pattern.type === "AssignmentPattern") {
    return patternNames(pattern.left);
  }
  if (pattern.type === "RestElement") {
    return patternNames(pattern.argument);
  }
  return pattern.type === "TSParameterProperty"
    ? patternNames(pattern.parameter)
    : [];
};

type NamedImport = {
  node: Node;
  module: string;
  names: ReadonlyMap<Node, string>;
};

/** `{ a, b: c }` as each bound name and its key; undefined for any other pattern. */
const plainNames = (pattern: Node): Map<Node, string> | undefined => {
  if (pattern.type !== "ObjectPattern") {
    return undefined;
  }
  const names = new Map<Node, string>();
  for (const property of pattern.properties) {
    const key =
      property.type === "Property" ? staticPropertyName(property) : undefined;
    if (
      key === undefined ||
      property.type !== "Property" ||
      property.value.type !== "Identifier"
    ) {
      return undefined;
    }
    names.set(property.value, key);
  }
  return names;
};

/** A pattern that binds exports of `m` by name, as an import declaration does. */
const namedImport = (
  { pattern, imported }: { pattern: Node; imported: Node },
  file: string,
): NamedImport | undefined => {
  const names = plainNames(pattern);
  return names !== undefined &&
    imported.type === "ImportExpression" &&
    imported.source.type === "Literal" &&
    typeof imported.source.value === "string"
    ? {
        node: imported,
        module: canonicalModuleId(imported.source.value, file),
        names,
      }
    : undefined;
};

const isPromiseAll = (node: Node) =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "Promise" &&
  node.callee.property.name === "all";

/**
 * `const { a } = await import("m")`, and each import of
 * `const [{ a }, { b }] = await Promise.all([import("m"), import("n")])`.
 */
const awaitedImports = (
  { pattern, init }: { pattern: Node; init: Node | null },
  file: string,
): NamedImport[] => {
  if (init?.type !== "AwaitExpression") {
    return [];
  }
  const awaited = init.argument;
  const pairs: [Node, Node][] = [];
  if (pattern.type !== "ArrayPattern") {
    pairs.push([pattern, awaited]);
  } else if (awaited.type === "CallExpression" && isPromiseAll(awaited)) {
    const [list] = awaited.arguments;
    const values = list?.type === "ArrayExpression" ? list.elements : [];
    for (const [index, value] of values.entries()) {
      // What follows a spread has no fixed place in the pattern.
      if (value?.type === "SpreadElement") {
        break;
      }
      const element = pattern.elements[index];
      if (value && element) {
        pairs.push([element, value]);
      }
    }
  }
  return pairs.flatMap(
    ([names, imported]) =>
      namedImport({ pattern: names, imported }, file) ?? [],
  );
};

/** `import("m").then(({ a }) => ...)`. */
const callbackImport = (
  {
    callback,
    pattern,
    call,
  }: { callback: Node; pattern: Node | undefined; call: Node | undefined },
  file: string,
): NamedImport | undefined =>
  pattern !== undefined &&
  call?.type === "CallExpression" &&
  call.arguments[0] === callback &&
  call.callee.type === "MemberExpression" &&
  !call.callee.computed &&
  call.callee.property.name === "then"
    ? namedImport({ pattern, imported: call.callee.object }, file)
    : undefined;

/** The imports each of whose names still stands for the export it took. */
const intactImports = (
  imports: Iterable<NamedImport>,
  declarations: ReadonlyMap<Node, Binding>,
): Set<Node> =>
  new Set(
    [...imports]
      .filter(({ names }) =>
        [...names.keys()].every(
          (name) => declarations.get(name)?.origin.type === "import",
        ),
      )
      .map(({ node }) => node),
  );

/** Parents whose identifiers are all names, never references. */
const NAMING_PARENTS: ReadonlySet<string> = new Set([
  "ImportSpecifier",
  "ImportDefaultSpecifier",
  "ImportNamespaceSpecifier",
  "ImportAttribute",
  "MetaProperty",
  "LabeledStatement",
  "BreakStatement",
  "ContinueStatement",
  "TSEnumMember",
  "JSXAttribute",
  "JSXNamespacedName",
  "JSXClosingElement",
]);

/** Whether an identifier only names a member, a key or a label. */
const isMereName = (node: Node, parents: ReadonlyMap<Node, Node>): boolean => {
  const parent = parents.get(node);
  if (parent === undefined) {
    return false;
  }
  if (parent.type === "MemberExpression") {
    return parent.property === node && !parent.computed;
  }
  if (parent.type === "JSXMemberExpression") {
    return parent.property === node;
  }
  if (
    parent.type === "Property" ||
    parent.type === "MethodDefinition" ||
    parent.type === "PropertyDefinition" ||
    parent.type === "AccessorProperty"
  ) {
    return parent.key === node && !parent.computed;
  }
  if (parent.type === "ExportSpecifier") {
    // `export { x } from "./y"` names the export of `./y`, not a local.
    const statement = parents.get(parent);
    return (
      parent.local !== node ||
      (statement?.type === "ExportNamedDeclaration" &&
        statement.source !== null)
    );
  }
  // `<div>` names a DOM element, never a binding.
  return (
    NAMING_PARENTS.has(parent.type) ||
    (node.type === "JSXIdentifier" &&
      /^[a-z]/u.test(node.name) &&
      parent.type === "JSXOpeningElement")
  );
};

/** Pattern parts an assignment target may sit in. */
const PATTERN_PARTS: ReadonlySet<string> = new Set([
  "ObjectPattern",
  "ArrayPattern",
  "RestElement",
  "TSNonNullExpression",
  "TSAsExpression",
]);

const isWriteTarget = (node: Node, parents: ReadonlyMap<Node, Node>) => {
  let child = node;
  for (
    let parent = parents.get(child);
    parent !== undefined;
    parent = parents.get(child)
  ) {
    if (parent.type === "UpdateExpression") {
      return true;
    }
    if (
      parent.type === "AssignmentExpression" ||
      parent.type === "ForInStatement" ||
      parent.type === "ForOfStatement"
    ) {
      return parent.left === child;
    }
    const isTarget =
      (parent.type === "AssignmentPattern" && parent.left === child) ||
      (parent.type === "Property" && parent.value === child) ||
      PATTERN_PARTS.has(parent.type);
    if (!isTarget) {
      return false;
    }
    child = parent;
  }
  return false;
};

export const bindModule = (program: Program, file: string): LexicalModule => {
  const parents = parentMap(program);
  const scopes = new Map<Node, Map<string, MutableBinding>>();
  const declarations = new Map<Node, MutableBinding>();
  const scopeOf = (node: Node, accept: (scope: Node) => boolean): Node => {
    let current = parents.get(node);
    while (current !== undefined && !accept(current)) {
      current = parents.get(current);
    }
    return current ?? program;
  };
  const nearest = (node: Node) =>
    scopeOf(node, (scope) => SCOPES.has(scope.type));
  const nearestFunction = (node: Node) => scopeOf(node, isFunction);
  const declare = (scope: Node, name: Identifier, origin: Origin) => {
    const names = scopes.get(scope) ?? new Map<string, MutableBinding>();
    scopes.set(scope, names);
    const existing = names.get(name.name);
    if (existing === undefined) {
      const binding = {
        name: name.name,
        origin,
        references: [],
        reassigned: false,
      };
      names.set(name.name, binding);
      declarations.set(name, binding);
      return;
    }
    declarations.set(name, existing);
    // Function overload signatures share one implementation. Any other
    // second declaration leaves no single value to follow.
    if (existing.origin.type !== "function" || origin.type !== "function") {
      existing.origin = { type: "opaque" };
    } else if (origin.value.type === "FunctionDeclaration") {
      existing.origin = origin;
    }
  };

  const namedImports = new Map<Node, NamedImport>();
  const originOf = (
    name: Identifier,
    from: NamedImport | undefined,
  ): Origin => {
    const imported = from?.names.get(name);
    if (from === undefined || imported === undefined) {
      return { type: "opaque" };
    }
    namedImports.set(from.node, from);
    return { type: "import", module: from.module, imported };
  };

  const declareImports = (
    node: Extract<Node, { type: "ImportDeclaration" }>,
  ) => {
    const module = canonicalModuleId(node.source.value, file);
    for (const specifier of node.specifiers) {
      let imported = "default";
      if (specifier.type === "ImportNamespaceSpecifier") {
        imported = "*";
      } else if (specifier.type === "ImportSpecifier") {
        imported =
          specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : specifier.imported.value;
      }
      declare(program, specifier.local, { type: "import", module, imported });
    }
  };
  const declareLocals = (node: Node) => {
    if (node.type === "VariableDeclaration") {
      const scope = node.kind === "var" ? nearestFunction(node) : nearest(node);
      for (const { id, init } of node.declarations) {
        const plain = id.type === "Identifier" && node.kind === "const";
        // An exported pattern hands the export on under a name not tracked.
        const from =
          node.kind === "const" &&
          parents.get(node)?.type !== "ExportNamedDeclaration"
            ? awaitedImports({ pattern: id, init }, file)
            : [];
        for (const name of patternNames(id)) {
          declare(
            scope,
            name,
            plain && init
              ? { type: "const", value: init }
              : originOf(
                  name,
                  from.find(({ names }) => names.has(name)),
                ),
          );
        }
      }
    }
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "TSDeclareFunction") &&
      node.id
    ) {
      declare(nearest(node), node.id, { type: "function", value: node });
    }
    if (node.type === "FunctionExpression" && node.id) {
      declare(node, node.id, { type: "function", value: node });
    }
    if (node.type === "ClassDeclaration" && node.id) {
      declare(nearest(node), node.id, { type: "opaque" });
    }
    if (node.type === "ClassExpression" && node.id) {
      declare(node, node.id, { type: "opaque" });
    }
    if (
      (node.type === "TSEnumDeclaration" ||
        node.type === "TSModuleDeclaration") &&
      node.id.type === "Identifier"
    ) {
      declare(nearest(node), node.id, { type: "opaque" });
    }
  };
  const declareParameters = (node: Node) => {
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      const from = callbackImport(
        { callback: node, pattern: node.params.at(0), call: parents.get(node) },
        file,
      );
      for (const name of node.params.flatMap(patternNames)) {
        // A parameter may share the function's own name; it then shadows it.
        scopes.get(node)?.delete(name.name);
        declare(node, name, originOf(name, from));
      }
    }
    if (node.type === "CatchClause" && node.param) {
      for (const name of patternNames(node.param)) {
        declare(node, name, { type: "opaque" });
      }
    }
  };

  const references: NameNode[] = [];
  walk(program, (node) => {
    if (
      isTypeSyntax(node, undefined) ||
      node.type === "TSInterfaceDeclaration" ||
      node.type === "TSTypeParameterDeclaration"
    ) {
      return "skip-children";
    }
    if (node.type === "ImportDeclaration") {
      declareImports(node);
      return "skip-children";
    }
    declareLocals(node);
    declareParameters(node);
    if (
      (node.type === "Identifier" || node.type === "JSXIdentifier") &&
      !isMereName(node, parents)
    ) {
      references.push(node);
    }
    return undefined;
  });

  const resolved = new Map<Node, MutableBinding>();
  for (const reference of references) {
    if (declarations.has(reference)) {
      continue;
    }
    for (
      let scope: Node | undefined = reference;
      scope !== undefined;
      scope = parents.get(scope)
    ) {
      const binding = scopes.get(scope)?.get(reference.name);
      if (binding !== undefined) {
        binding.references.push(reference);
        binding.reassigned ||= isWriteTarget(reference, parents);
        resolved.set(reference, binding);
        break;
      }
    }
  }
  const holders = new Map<Node, Binding>();
  for (const names of scopes.values()) {
    for (const binding of names.values()) {
      if (
        binding.origin.type === "const" ||
        binding.origin.type === "function"
      ) {
        holders.set(binding.origin.value, binding);
      }
    }
  }
  return {
    parents,
    imports: [...scopes.values()].flatMap((names) =>
      [...names.values()].filter(({ origin }) => origin.type === "import"),
    ),
    namedImports: intactImports(namedImports.values(), declarations),
    declaredBy: (name) => declarations.get(name),
    holderOf: (value) => holders.get(value),
    bindingOf: (reference) => resolved.get(reference),
    topLevel: scopes.get(program) ?? new Map(),
  };
};
