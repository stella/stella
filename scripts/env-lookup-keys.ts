/**
 * What a TypeScript environment lookup reads, resolved statically for
 * `env:check`: one predicate for every kind of reader. A key is a string
 * literal, or a module-level constant initialized with one (declared in the
 * file or imported by name) that no inner binding shadows; a lookup in a
 * write position (assignment, update, `delete`) reads nothing.
 */
import path from "node:path";

import { ENV_BUILDER_NAMES } from "@stll/env";

import {
  type Node,
  parseSource,
  type Program,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";

const SCRIPT_MODULE_SUFFIXES = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];

/** The repository files an import specifier may name, per the apps' aliases. */
export const importCandidates = (file: string, specifier: string) => {
  let base: string | undefined;
  if (specifier.startsWith(".")) {
    // Packages built for Node import their TypeScript siblings as `.js`.
    base = path.posix
      .join(path.posix.dirname(file), specifier)
      .replace(/\.js$/u, "");
  } else if (specifier.startsWith("@/api/")) {
    base = `apps/api/src/${specifier.slice("@/api/".length)}`;
  } else if (specifier.startsWith("@/")) {
    const app = /^apps\/[^/]+\//u.exec(file)?.[0];
    base = app && `${app}src/${specifier.slice(2)}`;
  }
  return base === undefined
    ? []
    : SCRIPT_MODULE_SUFFIXES.map((suffix) => `${base}${suffix}`);
};

/**
 * Whether a file whose text has no backslash can import `module` per
 * `importCandidates`: the specifier spells the last segment of the path a
 * suffix extends, or reaches that path (or its `.js` twin, which relative
 * imports strip) from inside it as `.` or `..`.
 */
export const mayNameImport = (file: string, text: string, module: string) =>
  SCRIPT_MODULE_SUFFIXES.some((suffix) => {
    if (!module.endsWith(suffix)) {
      return false;
    }
    const base = module.slice(0, module.length - suffix.length);
    const segment = base.split("/").at(-1) ?? "";
    return (
      segment === "" ||
      text.includes(segment) ||
      file.startsWith(`${base}/`) ||
      file.startsWith(`${base}.js/`)
    );
  });

const unwrapped = (node: Node): Node =>
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "ParenthesizedExpression"
    ? unwrapped(node.expression)
    : node;

/** The value of a string literal or of a template with no substitutions. */
const literalString = (node: Node): string | undefined => {
  const value = unwrapped(node);
  if (value.type === "Literal" && typeof value.value === "string") {
    return value.value;
  }
  return value.type === "TemplateLiteral" && value.expressions.length === 0
    ? (value.quasis.at(0)?.value.cooked ?? undefined)
    : undefined;
};

/** Module-level `const NAME = "value"` declarations, exported or not. */
const moduleStringConstants = (program: Program, exportedOnly: boolean) => {
  const constants = new Map<string, string>();
  for (const statement of program.body) {
    let declaration: Node | null = exportedOnly ? null : statement;
    if (statement.type === "ExportNamedDeclaration") {
      declaration = statement.declaration;
    }
    if (
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    ) {
      continue;
    }
    for (const declarator of declaration.declarations) {
      const value =
        declarator.init === null ? undefined : literalString(declarator.init);
      if (declarator.id.type === "Identifier" && value !== undefined) {
        constants.set(declarator.id.name, value);
      }
    }
  }
  return constants;
};

/** Names a binding pattern declares. */
const patternNames = (pattern: Node | null | undefined, names: Set<string>) => {
  if (pattern === null || pattern === undefined) {
    return;
  }
  if (pattern.type === "Identifier") {
    names.add(pattern.name);
  } else if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      patternNames(
        property.type === "Property" ? property.value : property.argument,
        names,
      );
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      patternNames(element, names);
    }
  } else if (pattern.type === "AssignmentPattern") {
    patternNames(pattern.left, names);
  } else if (pattern.type === "RestElement") {
    patternNames(pattern.argument, names);
  } else if (pattern.type === "TSParameterProperty") {
    patternNames(pattern.parameter, names);
  }
};

export const functionNode = (node: Node) =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration"
    ? node
    : undefined;

const declaredNames = (statements: readonly Node[], names: Set<string>) => {
  for (const statement of statements) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        patternNames(declarator.id, names);
      }
    } else if (
      (declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "ClassDeclaration") &&
      declaration.id !== null
    ) {
      names.add(declaration.id.name);
    }
  }
};

const scopeCache = new WeakMap<Node, ReadonlySet<string>>();

/** Names a function, block, loop or catch clause binds for code inside it. */
const scopeBindings = (scope: Node): ReadonlySet<string> => {
  const cached = scopeCache.get(scope);
  if (cached !== undefined) {
    return cached;
  }
  const names = new Set<string>();
  if (
    scope.type === "FunctionDeclaration" ||
    scope.type === "FunctionExpression" ||
    scope.type === "ArrowFunctionExpression"
  ) {
    for (const parameter of scope.params) {
      patternNames(parameter, names);
    }
    if (scope.type === "FunctionExpression" && scope.id !== null) {
      names.add(scope.id.name);
    }
    if (scope.body !== null) {
      // `var` is function-scoped wherever in the body it is declared.
      walk(scope.body, (node) => {
        if (functionNode(node) !== undefined) {
          return "skip-children";
        }
        if (node.type === "VariableDeclaration" && node.kind === "var") {
          declaredNames([node], names);
        }
        return undefined;
      });
    }
  } else if (scope.type === "BlockStatement" || scope.type === "StaticBlock") {
    declaredNames(scope.body, names);
  } else if (scope.type === "ForStatement" && scope.init !== null) {
    declaredNames([scope.init], names);
  } else if (
    scope.type === "ForInStatement" ||
    scope.type === "ForOfStatement"
  ) {
    declaredNames([scope.left], names);
  } else if (scope.type === "CatchClause") {
    patternNames(scope.param, names);
  } else if (scope.type === "SwitchStatement") {
    declaredNames(
      scope.cases.flatMap(({ consequent }) => consequent),
      names,
    );
  }
  scopeCache.set(scope, names);
  return names;
};

/** The innermost of `ancestors` that binds `name` for the code inside it. */
export const bindingScope = (name: string, ancestors: readonly Node[]) =>
  ancestors.findLast((scope) => scopeBindings(scope).has(name));

/** Resolves a key expression, given its ancestors, to the string it names. */
export type KeyResolver = (
  node: Node,
  ancestors: readonly Node[],
) => string | undefined;

/** Exported constants per module, per source set: each module parses once. */
const exportedConstants = new WeakMap<
  ReadonlyMap<string, string>,
  Map<string, ReadonlyMap<string, string>>
>();

type KeyResolverOptions = {
  file: string;
  program: Program;
  /** Repository sources by repository-relative path. */
  sources: ReadonlyMap<string, string>;
};

/** Resolves a lookup key to the string it names, when that is static. */
export const keyResolver = ({
  file,
  program,
  sources,
}: KeyResolverOptions): KeyResolver => {
  const local = moduleStringConstants(program, false);
  const imported = new Map<
    string,
    { readonly specifier: string; readonly name: string }
  >();
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type"
    ) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        specifier.imported.type === "Identifier"
      ) {
        imported.set(specifier.local.name, {
          specifier: statement.source.value,
          name: specifier.imported.name,
        });
      }
    }
  }
  const importedValue = (name: string) => {
    const binding = imported.get(name);
    if (binding === undefined) {
      return undefined;
    }
    const parsed = exportedConstants.get(sources) ?? new Map();
    exportedConstants.set(sources, parsed);
    for (const candidate of importCandidates(file, binding.specifier)) {
      const text = sources.get(candidate);
      if (text === undefined) {
        continue;
      }
      const constants =
        parsed.get(candidate) ??
        moduleStringConstants(parseSource(candidate, text).program, true);
      parsed.set(candidate, constants);
      return constants.get(binding.name);
    }
    return undefined;
  };
  return (node, ancestors) => {
    const literal = literalString(node);
    if (literal !== undefined || node.type !== "Identifier") {
      return literal;
    }
    const { name } = node;
    if (!local.has(name) && !imported.has(name)) {
      return undefined;
    }
    if (bindingScope(name, ancestors) !== undefined) {
      return undefined;
    }
    return local.get(name) ?? importedValue(name);
  };
};

const isRuntimeEnvObject = (node: Node) => {
  if (
    node.type !== "MemberExpression" ||
    node.computed ||
    node.property.type !== "Identifier" ||
    node.property.name !== "env"
  ) {
    return false;
  }
  const { object } = node;
  if (object.type === "MetaProperty") {
    return object.meta.name === "import" && object.property.name === "meta";
  }
  return (
    object.type === "Identifier" &&
    (object.name === "process" || object.name === "Bun")
  );
};

export const isCreateEnvCall = (node: Node) =>
  node.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  ENV_BUILDER_NAMES.has(node.callee.name);

type EnvObjectsOptions = {
  file: string;
  program: Program;
  /** Modules that build their environment with `createEnv`. */
  envModules: ReadonlySet<string>;
};

/** Whether reading `key` (unknown when undefined) from `node` reads the environment. */
export type EnvReceiver = (node: Node, key: string | undefined) => boolean;

/**
 * Whether an expression is the environment: `process.env`, `Bun.env`,
 * `import.meta.env`, an export of a `createEnv` module imported statically
 * or dynamically, or, inside such a module, its own `createEnv` result. A
 * module-level `const X = { ...env, OWN: value }` whose every spread is the
 * environment is the environment for every known key it does not declare
 * itself.
 */
export const envObjects = ({
  file,
  program,
  envModules,
}: EnvObjectsOptions) => {
  const isEnvModuleSpecifier = (specifier: string) =>
    importCandidates(file, specifier).some((candidate) =>
      envModules.has(candidate),
    );
  const bindings = new Set<string>();
  for (const statement of program.body) {
    if (
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      isEnvModuleSpecifier(statement.source.value)
    ) {
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportNamespaceSpecifier") {
          bindings.add(specifier.local.name);
        }
      }
    }
  }
  walk(program, (node) => {
    if (node.type !== "VariableDeclarator" || node.init === null) {
      return;
    }
    if (
      envModules.has(file) &&
      node.id.type === "Identifier" &&
      isCreateEnvCall(node.init)
    ) {
      bindings.add(node.id.name);
    } else if (
      // `const { env } = await import("@/api/env")`
      node.id.type === "ObjectPattern" &&
      node.init.type === "AwaitExpression" &&
      node.init.argument.type === "ImportExpression" &&
      node.init.argument.source.type === "Literal" &&
      typeof node.init.argument.source.value === "string" &&
      isEnvModuleSpecifier(node.init.argument.source.value)
    ) {
      for (const property of node.id.properties) {
        if (
          property.type === "Property" &&
          property.value.type === "Identifier"
        ) {
          bindings.add(property.value.name);
        }
      }
    }
  });
  const isEnv = (node: Node) =>
    isRuntimeEnvObject(node) ||
    (node.type === "Identifier" && bindings.has(node.name));
  const copies = new Map<string, ReadonlySet<string>>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    ) {
      continue;
    }
    for (const { id, init } of declaration.declarations) {
      const object = init === null ? undefined : unwrapped(init);
      if (id.type !== "Identifier" || object?.type !== "ObjectExpression") {
        continue;
      }
      const own = object.properties.map((property) =>
        property.type === "Property" ? staticPropertyName(property) : "",
      );
      const spreads = object.properties.filter(
        (property) => property.type === "SpreadElement",
      );
      // Another spread or a computed own key could shadow any variable.
      if (
        spreads.length > 0 &&
        spreads.every(({ argument }) => isEnv(argument)) &&
        !own.includes(undefined)
      ) {
        copies.set(id.name, new Set(own.filter((key) => key !== undefined)));
      }
    }
  }
  const receiver: EnvReceiver = (node, key) => {
    const own = node.type === "Identifier" ? copies.get(node.name) : undefined;
    return (
      isEnv(node) || (own !== undefined && key !== undefined && !own.has(key))
    );
  };
  return receiver;
};

/** Whether `node` is assigned, updated or deleted rather than read. */
const isWriteTarget = (node: Node, ancestors: readonly Node[]) => {
  const parent = ancestors.at(-1);
  if (
    parent?.type === "AssignmentExpression" ||
    parent?.type === "AssignmentPattern" ||
    parent?.type === "ForInStatement" ||
    parent?.type === "ForOfStatement"
  ) {
    return parent.left === node;
  }
  if (parent?.type === "Property") {
    return parent.value === node && ancestors.at(-2)?.type === "ObjectPattern";
  }
  return (
    parent?.type === "UpdateExpression" ||
    parent?.type === "ArrayPattern" ||
    parent?.type === "RestElement" ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")
  );
};

/** What a destructuring pattern reads its entries from, when it is static. */
const patternSource = (pattern: Node, ancestors: readonly Node[]) => {
  const parent = ancestors.at(-1);
  if (parent?.type === "VariableDeclarator" && parent.id === pattern) {
    return parent.init ?? undefined;
  }
  if (
    (parent?.type === "AssignmentExpression" ||
      parent?.type === "AssignmentPattern") &&
    parent.left === pattern
  ) {
    return parent.right;
  }
  return undefined;
};

export type Lookup = {
  /** What the key is read from; absent for a destructured parameter. */
  readonly receiver: Node | undefined;
  /** The key expression of a computed lookup or `.get()` call. */
  readonly keyNode: Node | undefined;
  readonly key: string | undefined;
  /** The ancestors of `keyNode`, for resolving names in its scope. */
  readonly ancestors: readonly Node[];
};

type LookupsOptions = {
  root: Node;
  resolveKey: KeyResolver;
  /** Keeps only lookups whose receiver passes; then a receiver is required. */
  receiver?: EnvReceiver;
};

/**
 * Every read lookup inside `root`: `<expr>.KEY`, `<expr>[KEY]`,
 * `<expr>.get(KEY)` and destructured entries. A key declared in an object
 * literal, a type or a comment, and a lookup in a write position, read
 * nothing.
 */
export const lookupsIn = ({ root, resolveKey, receiver }: LookupsOptions) => {
  const found: Lookup[] = [];
  type AddOptions = {
    from: Node | undefined;
    keyNode?: Node | undefined;
    name?: string | undefined;
    ancestors: readonly Node[];
  };
  const add = ({ from, keyNode, name, ancestors }: AddOptions) => {
    const key = name ?? (keyNode && resolveKey(keyNode, ancestors));
    if (
      receiver !== undefined &&
      (from === undefined || !receiver(from, key))
    ) {
      return;
    }
    found.push({ receiver: from, keyNode, key, ancestors: [...ancestors] });
  };
  walk(root, (node, ancestors) => {
    const inside = [...ancestors, node];
    if (node.type === "MemberExpression") {
      if (isWriteTarget(node, ancestors)) {
        return;
      }
      if (node.computed) {
        add({ from: node.object, keyNode: node.property, ancestors: inside });
      } else if (node.property.type === "Identifier") {
        add({ from: node.object, name: node.property.name, ancestors });
      }
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      node.callee.property.name === "get"
    ) {
      const argument = node.arguments.at(0);
      if (argument !== undefined && argument.type !== "SpreadElement") {
        add({ from: node.callee.object, keyNode: argument, ancestors: inside });
      }
    } else if (node.type === "ObjectPattern") {
      const from = patternSource(node, ancestors);
      for (const property of node.properties) {
        if (property.type !== "Property") {
          continue;
        }
        if (property.computed) {
          add({ from, keyNode: property.key, ancestors: inside });
        } else {
          add({ from, name: staticPropertyName(property), ancestors });
        }
      }
    }
  });
  return found;
};

type HelperParameter = {
  readonly position: number;
  /** The property an object parameter passes the key in, when it does. */
  readonly property: string | undefined;
};

/** Where `reader` takes the key it binds to `name`: `(name)` or `({ name })`. */
const keyParameter = (
  reader: NonNullable<ReturnType<typeof functionNode>>,
  name: string,
): HelperParameter | undefined => {
  for (const [position, parameter] of reader.params.entries()) {
    if (parameter.type === "Identifier" && parameter.name === name) {
      return { position, property: undefined };
    }
    const entry =
      parameter.type === "ObjectPattern"
        ? parameter.properties.find(
            (property) =>
              property.type === "Property" &&
              !property.computed &&
              property.value.type === "Identifier" &&
              property.value.name === name,
          )
        : undefined;
    const property =
      entry?.type === "Property" ? staticPropertyName(entry) : undefined;
    if (property !== undefined) {
      return { position, property };
    }
  }
  return undefined;
};

/** The argument a call hands `parameter`. */
const helperArgument = (call: Node, parameter: HelperParameter) => {
  const argument =
    call.type === "CallExpression"
      ? call.arguments.at(parameter.position)
      : undefined;
  if (parameter.property === undefined || argument === undefined) {
    return argument;
  }
  if (argument.type !== "ObjectExpression") {
    return undefined;
  }
  const entry = argument.properties.find(
    (property) =>
      property.type === "Property" &&
      staticPropertyName(property) === parameter.property,
  );
  return entry?.type === "Property" ? entry.value : undefined;
};

type HelperCallKeysOptions = {
  root: Node;
  /** Lookups in `root` on the environment. */
  lookups: readonly Lookup[];
  resolveKey: KeyResolver;
};

/**
 * Keys handed to a named function that looks its parameter up:
 * `const read = (name) => process.env[name]; read("KEY");`, also through
 * an object parameter (`read({ name: "KEY" })`).
 */
export const helperCallKeys = ({
  root,
  lookups,
  resolveKey,
}: HelperCallKeysOptions) => {
  const helpers = new Map<string, HelperParameter>();
  for (const { keyNode, key, ancestors } of lookups) {
    const index = ancestors.findLastIndex(
      (node) => functionNode(node) !== undefined,
    );
    const helper = index === -1 ? undefined : ancestors.at(index);
    const reader = helper && functionNode(helper);
    if (
      key !== undefined ||
      keyNode?.type !== "Identifier" ||
      reader === undefined
    ) {
      continue;
    }
    const declarator = ancestors.at(index - 1);
    let name: string | undefined;
    if (reader.type === "FunctionDeclaration") {
      name = reader.id?.name;
    } else if (
      declarator?.type === "VariableDeclarator" &&
      declarator.id.type === "Identifier"
    ) {
      name = declarator.id.name;
    }
    const parameter = keyParameter(reader, keyNode.name);
    if (name !== undefined && parameter !== undefined) {
      helpers.set(name, parameter);
    }
  }
  const keys: string[] = [];
  walk(root, (node, ancestors) => {
    const parameter =
      node.type === "CallExpression" && node.callee.type === "Identifier"
        ? helpers.get(node.callee.name)
        : undefined;
    const argument = parameter && helperArgument(node, parameter);
    const key = argument && resolveKey(argument, [...ancestors, node]);
    if (key !== undefined) {
      keys.push(key);
    }
  });
  return keys;
};
