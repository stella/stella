import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";

import {
  type ExportNamedDeclaration,
  type ImportDeclaration,
  isTypeSyntax,
  type Node,
  type ParsedSource,
  parseSource,
  staticPropertyName,
  type VariableDeclaration,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";

/**
 * Which waits a request handler can reach, read from source.
 *
 * Starting at a handler's default export, the census follows every name it
 * uses to the declaration of that name, across modules, and collects each
 * time limit set on the way whose length the source states.
 */

const WAIT_PROPERTIES: ReadonlySet<string> = new Set([
  "timeoutMs",
  "deadlineMs",
  "totalTimeoutMs",
]);
const DECLARATION_PROPERTY = "requestTimeoutMs";
const MAX_CONSTANT_DEPTH = 8;

type Expression = {
  readonly file: string;
  readonly node: Node;
  /** The one argument of the function whose body this is. */
  readonly argument?: { readonly name: string; readonly value: number };
};
type Reference = { readonly file: string; readonly name: string };
type Declaration = {
  readonly initializer: Node | undefined;
  readonly names: ReadonlySet<string>;
  readonly waits: readonly Node[];
  readonly declaredTimeouts: readonly Node[];
};
type Module = {
  readonly source: ParsedSource;
  readonly declarations: ReadonlyMap<string, Declaration>;
  readonly imports: ReadonlyMap<string, Reference>;
};

export type RequestWait = {
  /** `<path under the source root>#<limit as written>`. */
  readonly site: string;
  readonly file: string;
  readonly ms: number;
};

type HandlerWaits = {
  readonly waits: readonly RequestWait[];
  /** The handler's own `requestTimeoutMs`, where it declares one. */
  readonly declaredMs: number | undefined;
};

const readDeclaration = (
  root: Node,
  initializer: Node | undefined,
): Declaration => {
  const names = new Set<string>();
  const waits: Node[] = [];
  const declaredTimeouts: Node[] = [];
  walk(root, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (isTypeSyntax(node, parent)) {
      return "skip-children";
    }
    if (node.type === "Identifier") {
      const isMember =
        parent?.type === "MemberExpression" &&
        parent.property === node &&
        !parent.computed;
      const isKey =
        parent?.type === "Property" &&
        parent.key === node &&
        !parent.computed &&
        !parent.shorthand;
      if (!isMember && !isKey) {
        names.add(node.name);
      }
      return undefined;
    }
    if (node.type === "Property" && parent?.type === "ObjectExpression") {
      const name = staticPropertyName(node);
      if (name === DECLARATION_PROPERTY) {
        declaredTimeouts.push(node.value);
      } else if (name !== undefined && WAIT_PROPERTIES.has(name)) {
        waits.push(node.value);
      } else if (name === "timeout" && node.value.type === "ObjectExpression") {
        const ms = node.value.properties.find(
          (entry) =>
            entry.type === "Property" && staticPropertyName(entry) === "ms",
        );
        if (ms?.type === "Property") {
          waits.push(ms.value);
        }
      }
      return undefined;
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      node.callee.object.type === "Identifier" &&
      node.callee.object.name === "AbortSignal" &&
      node.callee.property.type === "Identifier" &&
      node.callee.property.name === "timeout"
    ) {
      const limit = node.arguments.at(0);
      if (limit !== undefined) {
        waits.push(limit);
      }
    }
    return undefined;
  });
  return { initializer, names, waits, declaredTimeouts };
};

type ResolveModule = (specifier: string) => string | undefined;

type ModuleNames = {
  readonly declarations: Map<string, Declaration>;
  readonly imports: Map<string, Reference>;
};

const readImport = (
  statement: ImportDeclaration,
  target: string,
  { imports }: ModuleNames,
) => {
  if (statement.importKind === "type") {
    return;
  }
  for (const specifier of statement.specifiers) {
    if (specifier.type === "ImportDefaultSpecifier") {
      imports.set(specifier.local.name, { file: target, name: "default" });
    } else if (
      specifier.type === "ImportSpecifier" &&
      specifier.importKind !== "type" &&
      specifier.imported.type === "Identifier"
    ) {
      imports.set(specifier.local.name, {
        file: target,
        name: specifier.imported.name,
      });
    }
  }
};

/** `export { a as b }`, here or from another module. */
const readExportList = (
  { specifiers }: ExportNamedDeclaration,
  { file, target }: { file: string; target: string },
  { imports }: ModuleNames,
) => {
  for (const { exported, local } of specifiers) {
    if (
      exported.type === "Identifier" &&
      local.type === "Identifier" &&
      (target !== file || exported.name !== local.name)
    ) {
      imports.set(exported.name, { file: target, name: local.name });
    }
  }
};

const readVariables = (
  { declarations: variables }: VariableDeclaration,
  { declarations }: ModuleNames,
) => {
  for (const { id, init } of variables) {
    if (init === null) {
      continue;
    }
    const read = readDeclaration(init, init);
    if (id.type === "Identifier") {
      declarations.set(id.name, read);
    } else if (id.type === "ObjectPattern") {
      for (const entry of id.properties) {
        if (entry.type === "Property" && entry.value.type === "Identifier") {
          declarations.set(entry.value.name, {
            ...read,
            initializer: undefined,
          });
        }
      }
    }
  }
};

const readModule = (file: string, resolveModule: ResolveModule): Module => {
  const source = parseSource(file, readFileSync(file, "utf-8"));
  const names: ModuleNames = { declarations: new Map(), imports: new Map() };
  for (const statement of source.program.body) {
    if (statement.type === "ImportDeclaration") {
      const target = resolveModule(statement.source.value);
      if (target !== undefined) {
        readImport(statement, target, names);
      }
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration") {
      names.declarations.set(
        "default",
        readDeclaration(statement.declaration, undefined),
      );
      continue;
    }
    if (
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration === null
    ) {
      const target =
        statement.source === null
          ? file
          : resolveModule(statement.source.value);
      if (target !== undefined) {
        readExportList(statement, { file, target }, names);
      }
      continue;
    }
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "VariableDeclaration") {
      readVariables(declaration, names);
    } else if (
      (declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "ClassDeclaration") &&
      declaration.id !== null
    ) {
      names.declarations.set(
        declaration.id.name,
        readDeclaration(declaration, undefined),
      );
    }
  }
  return { source, ...names };
};

const calculate = (operator: string, left: number, right: number) => {
  switch (operator) {
    case "*":
      return left * right;
    case "+":
      return left + right;
    case "-":
      return left - right;
    case "/":
      return left / right;
    default:
      return undefined;
  }
};

type SourceTree = {
  readonly root: string;
  /** The import prefix that names the root. */
  readonly alias: string;
};

const createModules = ({ root, alias }: SourceTree) => {
  const modules = new Map<string, Module>();

  const resolveModule = (from: string, specifier: string) => {
    let base: string | undefined;
    if (specifier.startsWith(alias)) {
      base = path.join(root, specifier.slice(alias.length));
    } else if (specifier.startsWith(".")) {
      base = path.resolve(path.dirname(from), specifier);
    }
    return base === undefined
      ? undefined
      : [base, `${base}.ts`, `${base}.tsx`].find(
          (file) => /\.tsx?$/u.test(file) && existsSync(file),
        );
  };

  const load = (file: string): Module => {
    const known = modules.get(file);
    if (known !== undefined) {
      return known;
    }
    const read = readModule(file, (specifier) =>
      resolveModule(file, specifier),
    );
    modules.set(file, read);
    return read;
  };

  /** Where a name used in `file` is declared, if it is one of the tree's own. */
  const locate = (reference: Reference): Reference | undefined => {
    let current = reference;
    const seen = new Set<string>();
    for (;;) {
      const key = `${current.file}#${current.name}`;
      if (seen.has(key)) {
        return undefined;
      }
      seen.add(key);
      const { declarations, imports } = load(current.file);
      if (declarations.has(current.name)) {
        return current;
      }
      const next = imports.get(current.name);
      if (next === undefined) {
        return undefined;
      }
      current = next;
    }
  };

  const declarationOf = ({ file, name }: Reference): Declaration =>
    load(file).declarations.get(name) ??
    panic(`${file} does not declare ${name}`);

  return { load, locate, declarationOf };
};

type Modules = ReturnType<typeof createModules>;

const createLimitReader = ({ locate, declarationOf }: Modules) => {
  /**
   * The value of a limit stated as numbers, named constants and calls of a
   * one-line function over them, else none.
   */
  const evaluate = (
    { file, node, argument }: Expression,
    depth = 0,
  ): number | undefined => {
    if (depth > MAX_CONSTANT_DEPTH) {
      return undefined;
    }
    if (node.type === "Literal") {
      return typeof node.value === "number" ? node.value : undefined;
    }
    const scope = { file, ...(argument === undefined ? {} : { argument }) };
    if (node.type === "BinaryExpression") {
      const left = evaluate({ ...scope, node: node.left }, depth + 1);
      const right = evaluate({ ...scope, node: node.right }, depth + 1);
      if (left === undefined || right === undefined) {
        return undefined;
      }
      return calculate(node.operator, left, right);
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      const target = locate({ file, name: node.callee.name });
      const callee =
        target === undefined ? undefined : declarationOf(target).initializer;
      const [given, ...others] = node.arguments;
      if (
        target === undefined ||
        callee?.type !== "ArrowFunctionExpression" ||
        given === undefined ||
        others.length > 0
      ) {
        return undefined;
      }
      const parameter = callee.params.at(0);
      const value = evaluate({ ...scope, node: given }, depth + 1);
      return parameter?.type !== "Identifier" || value === undefined
        ? undefined
        : evaluate(
            {
              file: target.file,
              node: callee.body,
              argument: { name: parameter.name, value },
            },
            depth + 1,
          );
    }
    if (node.type === "Identifier") {
      if (node.name === argument?.name) {
        return argument.value;
      }
      const target = locate({ file, name: node.name });
      const initializer =
        target === undefined ? undefined : declarationOf(target).initializer;
      return target === undefined || initializer === undefined
        ? undefined
        : evaluate({ file: target.file, node: initializer }, depth + 1);
    }
    return undefined;
  };

  return evaluate;
};

/** Reads the handlers of one source tree. */
export const createRequestWaitCensus = ({
  stopAt,
  ...tree
}: SourceTree & {
  /** Modules under these paths are not followed. */
  readonly stopAt: readonly string[];
}) => {
  const modules = createModules(tree);
  const { load, locate, declarationOf } = modules;
  const evaluate = createLimitReader(modules);
  const relative = (file: string) => repoRelativePath(tree.root, file);

  /** A declaration with what it waits for; its uses are found when asked. */
  type Reached = {
    readonly file: string;
    readonly waits: readonly RequestWait[];
    readonly declaredTimeouts: () => readonly number[];
    readonly uses: () => readonly Reached[];
  };
  const reachable = new Map<string, Reached>();
  const reach = (reference: Reference): Reached | undefined => {
    const target = locate(reference);
    if (target === undefined) {
      return undefined;
    }
    const file = relative(target.file);
    if (stopAt.some((stop) => file.startsWith(stop))) {
      return undefined;
    }
    const key = `${file}#${target.name}`;
    const known = reachable.get(key);
    if (known !== undefined) {
      return known;
    }
    const declaration = declarationOf(target);
    const { sourceText } = load(target.file).source;
    let uses: readonly Reached[] | undefined;
    const reached: Reached = {
      file: target.file,
      waits: declaration.waits.flatMap((node) => {
        const ms = evaluate({ file: target.file, node });
        return ms === undefined
          ? []
          : [
              {
                site: `${file}#${sourceText.slice(node.start, node.end)}`,
                file,
                ms,
              },
            ];
      }),
      declaredTimeouts: () =>
        declaration.declaredTimeouts.map(
          (node) =>
            evaluate({ file: target.file, node }) ??
            panic(`${file} declares a ${DECLARATION_PROPERTY} without a value`),
        ),
      uses: () => {
        uses ??= [...declaration.names].flatMap((name) => {
          const used = reach({ file: target.file, name });
          return used === undefined ? [] : [used];
        });
        return uses;
      },
    };
    reachable.set(key, reached);
    return reached;
  };

  return {
    /** The handler modules a route table imports. */
    handlersOf: (routeTable: string): string[] =>
      [...load(routeTable).imports.values()]
        .filter(({ name }) => name === "default")
        .map(({ file }) => file),

    waitsOf: (handler: string): HandlerWaits => {
      const start = reach({ file: handler, name: "default" });
      const waits = new Map<string, RequestWait>();
      const declared: number[] = [];
      const visited = new Set<Reached>();
      const queue = start === undefined ? [] : [start];
      for (;;) {
        const reached = queue.pop();
        if (reached === undefined) {
          break;
        }
        if (visited.has(reached)) {
          continue;
        }
        visited.add(reached);
        for (const wait of reached.waits) {
          waits.set(wait.site, wait);
        }
        if (reached.file === handler) {
          pushEach(declared, reached.declaredTimeouts());
        }
        pushEach(queue, reached.uses());
      }
      return {
        waits: [...waits.values()],
        declaredMs: declared.toSorted((left, right) => right - left).at(0),
      };
    },
  };
};
