/**
 * The key a TypeScript environment lookup names, resolved statically for
 * `env:check`: a string literal, or a constant whose initializer is one,
 * declared in the file or imported by name from a repository module.
 */
import path from "node:path";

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

/**
 * `const NAME = "value"` declarations. A name declared twice is left out, so a
 * shadowing binding cannot lend its value to the other.
 */
const stringConstants = (root: Node) => {
  const constants = new Map<string, string | null>();
  walk(root, (node, ancestors) => {
    const declaration = ancestors.at(-1);
    if (
      node.type !== "VariableDeclarator" ||
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const" ||
      node.id.type !== "Identifier"
    ) {
      return;
    }
    const value = node.init === null ? undefined : literalString(node.init);
    const { name } = node.id;
    constants.set(name, constants.has(name) ? null : (value ?? null));
  });
  return constants;
};

/** Top-level `export const NAME = "value"` declarations. */
const exportedStringConstants = (program: Program) => {
  const constants = new Map<string, string>();
  for (const statement of program.body) {
    if (
      statement.type !== "ExportNamedDeclaration" ||
      statement.declaration?.type !== "VariableDeclaration" ||
      statement.declaration.kind !== "const"
    ) {
      continue;
    }
    for (const declarator of statement.declaration.declarations) {
      const value =
        declarator.init === null ? undefined : literalString(declarator.init);
      if (declarator.id.type === "Identifier" && value !== undefined) {
        constants.set(declarator.id.name, value);
      }
    }
  }
  return constants;
};

export type KeyResolver = (node: Node) => string | undefined;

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
  const local = stringConstants(program);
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
    for (const candidate of importCandidates(file, binding.specifier)) {
      const text = sources.get(candidate);
      if (text !== undefined) {
        return exportedStringConstants(
          parseSource(candidate, text).program,
        ).get(binding.name);
      }
    }
    return undefined;
  };
  return (node) => {
    const literal = literalString(node);
    if (literal !== undefined || node.type !== "Identifier") {
      return literal;
    }
    return local.has(node.name)
      ? (local.get(node.name) ?? undefined)
      : importedValue(node.name);
  };
};

type MemberKeyOptions = { node: Node; resolveKey: KeyResolver };

/** The key a member expression names: `.KEY`, `["KEY"]` or `[CONSTANT]`. */
export const memberKey = ({ node, resolveKey }: MemberKeyOptions) => {
  if (node.type !== "MemberExpression") {
    return undefined;
  }
  if (node.computed) {
    return resolveKey(node.property);
  }
  return node.property.type === "Identifier" ? node.property.name : undefined;
};

/** The key a destructuring property names: `{ KEY }` or `{ [CONSTANT]: x }`. */
export const patternKey = ({ node, resolveKey }: MemberKeyOptions) => {
  if (node.type !== "Property") {
    return undefined;
  }
  return node.computed ? resolveKey(node.key) : staticPropertyName(node);
};
