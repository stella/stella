import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";

import {
  type CallExpression,
  type ExportNamedDeclaration,
  type ImportDeclaration,
  isFunctionLike,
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
 * Starting at a handler, the census follows every name it
 * uses to the declaration of that name, across modules, and collects each
 * time limit set on the way whose length the source states.
 */

const WAIT_PROPERTIES: ReadonlySet<string> = new Set([
  "timeoutMs",
  "deadlineMs",
  "totalTimeoutMs",
]);
const DECLARATION_PROPERTY = "requestTimeoutMs";
const BUDGET_FACTORY = "createRequestBudget";
const BUDGET_TYPE = "RequestBudget";
const MAX_CONSTANT_DEPTH = 8;
/** Packages of this repository, whose constants a handler may take. */
const PACKAGE_SCOPE = "@stll/";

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
  readonly budgets: readonly Node[];
  readonly declaredTimeouts: readonly Node[];
};
type Module = {
  readonly source: ParsedSource;
  readonly declarations: ReadonlyMap<string, Declaration>;
  readonly imports: ReadonlyMap<string, Reference>;
  /** Modules whose every export this one passes on. */
  readonly passedOn: readonly string[];
};

export type RequestWait = {
  /** `<path under the source root>#<limit as written>`. */
  readonly site: string;
  readonly file: string;
  readonly ms: number;
};

type HandlerWaits = {
  readonly waits: readonly RequestWait[];
  /** The longest time the handler gives itself as a budget. */
  readonly budgetMs: number | undefined;
  /** The handler's own `requestTimeoutMs`, where it declares one. */
  readonly declaredMs: number | undefined;
};

const CLOCK_READS: ReadonlySet<string> = new Set(["now", "epochMilliseconds"]);
const COMPARISONS: ReadonlySet<string> = new Set(["<", "<=", ">", ">="]);
const LOOPS: ReadonlySet<string> = new Set([
  "DoWhileStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "WhileStatement",
]);

/** `now()`, `performance.now()` or an instant's milliseconds, at any depth. */
const readsClock = (root: Node): boolean => {
  let found = false;
  walk(root, (node, ancestors) => {
    if (node.type === "Identifier" && CLOCK_READS.has(node.name)) {
      const parent = ancestors.at(-1);
      found ||=
        parent?.type === "MemberExpression"
          ? parent.property === node
          : parent?.type === "CallExpression";
    }
    return found ? "skip-children" : undefined;
  });
  return found;
};

const calleeName = (callee: Node): string | undefined => {
  if (callee.type === "Identifier") {
    return callee.name;
  }
  return callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.property.type === "Identifier"
    ? `${callee.object.name}.${callee.property.name}`
    : undefined;
};

/** Where a call that waits states for how long. */
const WAIT_ARGUMENTS: ReadonlyMap<string, number> = new Map([
  ["AbortSignal.timeout", 0],
  ["Bun.sleep", 0],
  ["setTimeout", 1],
]);

/**
 * How long a loop goes on: a constant its clock is compared with, or one
 * added to the clock where the loop's deadline is set.
 */
const readLoopLimit = (
  node: Node,
  ancestors: readonly Node[],
): Node | undefined => {
  if (node.type !== "BinaryExpression") {
    return undefined;
  }
  const holder = ancestors.at(-1);
  const isLimit =
    COMPARISONS.has(node.operator) &&
    ancestors.some(({ type }) => LOOPS.has(type));
  const isDeadline =
    node.operator === "+" &&
    holder?.type === "VariableDeclarator" &&
    holder.id.type === "Identifier" &&
    /deadline/iu.test(holder.id.name);
  if (!isLimit && !isDeadline) {
    return undefined;
  }
  const clockIsLeft = readsClock(node.left);
  if (clockIsLeft === readsClock(node.right)) {
    return undefined;
  }
  return clockIsLeft ? node.right : node.left;
};

const readTimeoutProperty = (node: Node): Node | undefined => {
  if (node.type !== "Property") {
    return undefined;
  }
  const name = staticPropertyName(node);
  if (name !== undefined && WAIT_PROPERTIES.has(name)) {
    return node.value;
  }
  if (name !== "timeout" || node.value.type !== "ObjectExpression") {
    return undefined;
  }
  const ms = node.value.properties.find(
    (entry) => entry.type === "Property" && staticPropertyName(entry) === "ms",
  );
  return ms?.type === "Property" ? ms.value : undefined;
};

/** The limit a node sets, if it is one that waits. */
const readWait = (node: Node, ancestors: readonly Node[]): Node | undefined => {
  if (node.type === "CallExpression") {
    const position = WAIT_ARGUMENTS.get(calleeName(node.callee) ?? "");
    return position === undefined ? undefined : node.arguments.at(position);
  }
  return ancestors.at(-1)?.type === "ObjectExpression"
    ? readTimeoutProperty(node)
    : readLoopLimit(node, ancestors);
};

/** The time a handler gives its whole request. */
const readBudget = (node: Node): Node | undefined => {
  if (
    node.type !== "CallExpression" ||
    calleeName(node.callee) !== BUDGET_FACTORY
  ) {
    return undefined;
  }
  const options = node.arguments.at(0);
  const work =
    options?.type === "ObjectExpression"
      ? options.properties.find(
          (entry) =>
            entry.type === "Property" && staticPropertyName(entry) === "workMs",
        )
      : undefined;
  return work?.type === "Property"
    ? work.value
    : panic(`${BUDGET_FACTORY} takes its workMs where it is called`);
};

const isUsedName = (node: Node, parent: Node | undefined): boolean =>
  !(
    (parent?.type === "MemberExpression" &&
      parent.property === node &&
      !parent.computed) ||
    (parent?.type === "Property" &&
      parent.key === node &&
      !parent.computed &&
      !parent.shorthand)
  );

const readDeclaration = (
  root: Node,
  initializer: Node | undefined,
): Declaration => {
  const names = new Set<string>();
  const waits: Node[] = [];
  const budgets: Node[] = [];
  const declaredTimeouts: Node[] = [];
  walk(root, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (isTypeSyntax(node, parent)) {
      return "skip-children";
    }
    if (node.type === "Identifier" && isUsedName(node, parent)) {
      names.add(node.name);
    }
    if (
      node.type === "Property" &&
      parent?.type === "ObjectExpression" &&
      staticPropertyName(node) === DECLARATION_PROPERTY
    ) {
      declaredTimeouts.push(node.value);
    }
    const budget = readBudget(node);
    if (budget !== undefined) {
      budgets.push(budget);
    }
    const wait = readWait(node, ancestors);
    if (wait !== undefined) {
      waits.push(wait);
    }
    return undefined;
  });
  return { initializer, names, waits, budgets, declaredTimeouts };
};

type ResolveModule = (specifier: string) => string | undefined;

type ModuleNames = {
  readonly declarations: Map<string, Declaration>;
  readonly imports: Map<string, Reference>;
  readonly passedOn: string[];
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
  const names: ModuleNames = {
    declarations: new Map(),
    imports: new Map(),
    passedOn: [],
  };
  for (const statement of source.program.body) {
    if (statement.type === "ImportDeclaration") {
      const target = resolveModule(statement.source.value);
      if (target !== undefined) {
        readImport(statement, target, names);
      }
      continue;
    }
    if (statement.type === "ExportAllDeclaration") {
      const target = resolveModule(statement.source.value);
      if (target !== undefined && statement.exported === null) {
        names.passedOn.push(target);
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
  const packageFiles = new Set<string>();

  const resolveModule = (from: string, specifier: string) => {
    // A JSON import carries data, never a module to follow.
    if (specifier.endsWith(".json")) {
      return undefined;
    }
    let base: string | undefined;
    if (specifier.startsWith(alias)) {
      base = path.join(root, specifier.slice(alias.length));
    } else if (specifier.startsWith(".")) {
      base = path.resolve(path.dirname(from), specifier);
    } else if (specifier.startsWith(PACKAGE_SCOPE)) {
      base = Bun.resolveSync(specifier, path.dirname(from));
    }
    const target =
      base === undefined
        ? undefined
        : [base, `${base}.ts`, `${base}.tsx`].find(
            (file) => /\.tsx?$/u.test(file) && existsSync(file),
          );
    if (
      target !== undefined &&
      (packageFiles.has(from) || specifier.startsWith(PACKAGE_SCOPE))
    ) {
      packageFiles.add(target);
    }
    return target;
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
  const locate = (
    reference: Reference,
    seen: ReadonlySet<string> = new Set(),
  ): Reference | undefined => {
    const key = `${reference.file}#${reference.name}`;
    if (seen.has(key)) {
      return undefined;
    }
    const visited = new Set([...seen, key]);
    const { declarations, imports, passedOn } = load(reference.file);
    if (declarations.has(reference.name)) {
      return reference;
    }
    const next = imports.get(reference.name);
    if (next !== undefined) {
      return locate(next, visited);
    }
    for (const file of passedOn) {
      const found = locate({ file, name: reference.name }, visited);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };

  const declarationOf = ({ file, name }: Reference): Declaration =>
    load(file).declarations.get(name) ??
    panic(`${file} does not declare ${name}`);

  /** A package states limits; the waits themselves are the tree's own. */
  const isOfPackage = (file: string) => packageFiles.has(file);

  return { load, locate, declarationOf, isOfPackage };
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

const HANDLERS_PATH = "handlers/";
const HANDLER_FACTORY = /^createSafe\w*Handler$/u;

/** A module that mounts routes, by its name. */
export const isRouteTable = (file: string): boolean =>
  /(?:^|[/-])(?:routes?|route-table)\.ts$/u.test(file);

export type RequestHandler = Reference & {
  /** The module, with the handler's name where it is not the default export. */
  readonly id: string;
};

const longestOf = (limits: readonly number[]): number | undefined =>
  limits.toSorted((left, right) => right - left).at(0);

/** Reads the handlers of one source tree. */
export const createRequestWaitCensus = ({
  stopAt,
  ...tree
}: SourceTree & {
  /** Modules under these paths are not followed. */
  readonly stopAt: readonly string[];
}) => {
  const modules = createModules(tree);
  const { load, locate, declarationOf, isOfPackage } = modules;
  const evaluate = createLimitReader(modules);
  const relative = (file: string) => repoRelativePath(tree.root, file);

  /** A declaration with what it waits for; its uses are found when asked. */
  type Reached = {
    readonly file: string;
    readonly waits: readonly RequestWait[];
    readonly budgets: () => readonly number[];
    readonly declaredTimeouts: () => readonly number[];
    readonly uses: () => readonly Reached[];
  };
  const reachable = new Map<string, Reached>();
  const reach = (reference: Reference): Reached | undefined => {
    const target = locate(reference);
    if (target === undefined || isOfPackage(target.file)) {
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
    const stated = (node: Node, what: string) =>
      evaluate({ file: target.file, node }) ??
      panic(`${file} declares ${what} without a value`);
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
      budgets: () =>
        declaration.budgets.map((node) => stated(node, "a time budget")),
      declaredTimeouts: () =>
        declaration.declaredTimeouts.map((node) =>
          stated(node, `a ${DECLARATION_PROPERTY}`),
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
    /** What a route table mounts: the handlers it imports or declares. */
    handlersOf: (routeTable: string): RequestHandler[] => {
      const { declarations, imports } = load(routeTable);
      const imported = [...imports.values()].filter(
        ({ file }) =>
          relative(file).startsWith(HANDLERS_PATH) && !isRouteTable(file),
      );
      const declared = [...declarations]
        .filter(([, { names }]) =>
          [...names].some((name) => HANDLER_FACTORY.test(name)),
        )
        .map(([name]) => ({ file: routeTable, name }));
      return [...imported, ...declared].map((reference) => {
        const file = relative(reference.file);
        return {
          ...reference,
          id: reference.name === "default" ? file : `${file}#${reference.name}`,
        };
      });
    },

    waitsOf: (handler: Reference): HandlerWaits => {
      const start = reach(handler);
      const waits = new Map<string, RequestWait>();
      const budgets: number[] = [];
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
        pushEach(budgets, reached.budgets());
        if (reached.file === handler.file) {
          pushEach(declared, reached.declaredTimeouts());
        }
        pushEach(queue, reached.uses());
      }
      return {
        waits: [...waits.values()],
        budgetMs: longestOf(budgets),
        declaredMs: longestOf(declared),
      };
    },
  };
};

const DATABASE_NAMES: ReadonlySet<string> = new Set(["safeDb", "scopedDb"]);
const ENQUEUE_NAME = /^enqueue[A-Z]/u;
/** The budget's own steps for work on the database or a queue. */
const BUDGET_STEPS: ReadonlySet<string> = new Set(["store", "read", "finish"]);
/** Prepare what a model call records of itself; they store nothing yet. */
const MODEL_CALL_DEPENDENCIES: ReadonlySet<string> = new Set([
  "completionDeps",
  "createTanStackAIAnalyticsCallbacks",
]);

/**
 * Whether a value handed on brings the database with it: the database itself,
 * read from what holds it, or an object literal around either. `holders` names
 * the values of the function that hold it.
 */
const bringsDatabase = (node: Node, holders: ReadonlySet<string>): boolean => {
  if (node.type === "Identifier") {
    return holders.has(node.name);
  }
  if (node.type === "MemberExpression") {
    return (
      node.property.type === "Identifier" &&
      DATABASE_NAMES.has(node.property.name)
    );
  }
  return (
    node.type === "ObjectExpression" &&
    node.properties.some((property) =>
      bringsDatabase(
        property.type === "SpreadElement" ? property.argument : property.value,
        holders,
      ),
    )
  );
};

/** The names in `owner` that hold the database, on their own or inside. */
const databaseHolders = (owner: Node): ReadonlySet<string> => {
  const holders = new Set(DATABASE_NAMES);
  walk(owner, (node) => {
    if (
      node.type === "MemberExpression" &&
      node.object.type === "Identifier" &&
      bringsDatabase(node, holders)
    ) {
      holders.add(node.object.name);
    }
  });
  walk(owner, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init &&
      bringsDatabase(node.init, holders)
    ) {
      holders.add(node.id.name);
    }
  });
  return holders;
};

/** A call that opens the database, is handed it, or queues a job. */
const reachesStorage = (
  { arguments: given, callee }: CallExpression,
  holders: ReadonlySet<string>,
) =>
  !MODEL_CALL_DEPENDENCIES.has(calleeName(callee) ?? "") &&
  (DATABASE_NAMES.has(calleeName(callee) ?? "") ||
    ENQUEUE_NAME.test(calleeName(callee) ?? "") ||
    given.some((argument) => bringsDatabase(argument, holders)));

const isBudgetStep = (node: Node, budget: string): boolean =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === budget &&
  node.callee.property.type === "Identifier" &&
  BUDGET_STEPS.has(node.callee.property.name);

const isBudgetType = (node: Node | null | undefined): boolean =>
  node?.type === "TSTypeAnnotation" &&
  node.typeAnnotation.type === "TSTypeReference" &&
  node.typeAnnotation.typeName.type === "Identifier" &&
  node.typeAnnotation.typeName.name === BUDGET_TYPE;

/** The names under which a module's option types hand on a budget. */
const budgetOptionNames = (source: ParsedSource): ReadonlySet<string> => {
  const names = new Set<string>();
  walk(source.program, (node) => {
    if (
      node.type === "TSPropertySignature" &&
      node.key.type === "Identifier" &&
      isBudgetType(node.typeAnnotation)
    ) {
      names.add(node.key.name);
    }
  });
  return names;
};

/** A budget with the function that shares it, from `from` on. */
type SharedBudget = { name: string; owner: Node; from: number };

/** The budgets a module's functions create or are handed. */
const budgetsIn = (source: ParsedSource): readonly SharedBudget[] => {
  const options = budgetOptionNames(source);
  const found: SharedBudget[] = [];
  walk(source.program, (node, above) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init?.type === "CallExpression" &&
      calleeName(node.init.callee) === BUDGET_FACTORY
    ) {
      const owner = above.findLast(isFunctionLike);
      if (owner !== undefined) {
        found.push({ name: node.id.name, owner, from: node.end });
      }
      return;
    }
    if (
      node.type !== "ArrowFunctionExpression" &&
      node.type !== "FunctionExpression" &&
      node.type !== "FunctionDeclaration"
    ) {
      return;
    }
    for (const parameter of node.params) {
      if (parameter.type === "Identifier") {
        if (isBudgetType(parameter.typeAnnotation)) {
          found.push({
            name: parameter.name,
            owner: node,
            from: parameter.end,
          });
        }
        continue;
      }
      if (parameter.type !== "ObjectPattern") {
        continue;
      }
      for (const property of parameter.properties) {
        if (
          property.type === "Property" &&
          property.key.type === "Identifier" &&
          options.has(property.key.name) &&
          property.value.type === "Identifier"
        ) {
          found.push({
            name: property.value.name,
            owner: node,
            from: parameter.end,
          });
        }
      }
    }
  });
  return found;
};

/** The budget, and the options built around it for a later call. */
const budgetCarriers = (owner: Node, budget: string): ReadonlySet<string> => {
  const names = new Set([budget]);
  walk(owner, (node, above) => {
    if (node.type !== "Identifier" || node.name !== budget) {
      return;
    }
    const holder = above.findLast(({ type }) => type === "VariableDeclarator");
    if (
      holder?.type === "VariableDeclarator" &&
      holder.id.type === "Identifier" &&
      holder.init?.type === "ObjectExpression"
    ) {
      names.add(holder.id.name);
    }
  });
  return names;
};

/**
 * The lines on which a function that shares one request budget reaches the
 * database or a queue after its first wait, outside the budget's own steps:
 * the caller may have been told to try again by then. A function shares the
 * budget it creates and one it is handed; a call that is handed the budget is
 * one of the waits.
 */
export const lateStoresIn = (source: ParsedSource): readonly number[] => {
  const lines = new Set<number>();
  for (const { name, owner, from } of budgetsIn(source)) {
    const holders = databaseHolders(owner);
    const names = budgetCarriers(owner, name);
    const uses: number[] = [];
    walk(owner, (node) => {
      if (
        node.type === "Identifier" &&
        names.has(node.name) &&
        node.start > from
      ) {
        uses.push(node.start);
      }
    });
    const [firstUse = Number.POSITIVE_INFINITY] = uses.toSorted(
      (left, right) => left - right,
    );
    walk(owner, (node, ancestors) => {
      if (
        node.type === "CallExpression" &&
        node.start > firstUse &&
        reachesStorage(node, holders) &&
        !uses.some((use) => use > node.start && use < node.end) &&
        !ancestors.some((ancestor) => isBudgetStep(ancestor, name))
      ) {
        lines.add(source.locate(node.start).line);
      }
    });
  }
  return [...lines];
};
