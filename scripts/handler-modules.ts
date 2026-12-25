// The API's source as symbols: which declaration a name stands for across
// modules, what a constant says, and which handler each served route runs.
import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import {
  type Node,
  type ObjectExpression,
  type ParsedSource,
  parseSource,
  staticPropertyName,
  templateElementText,
  walk,
} from "../packages/scripts/src/syntax-tree";

export const API = "apps/api/src/";
const API_ROUTES = `${API}api-routes.ts`;

/** The text of a repository file; undefined when there is none. */
export type SourceText = (file: string) => string | undefined;

export type Module = {
  file: string;
  parsed: ParsedSource;
  /** Top-level declarations by name; `default` for the default export. */
  declarations: Map<string, Node>;
  imports: Map<string, { file: string; name: string }>;
  reexports: Map<string, { file: string; name: string }>;
  stars: string[];
};

const packageSchema = v.object({
  exports: v.optional(
    v.record(
      v.string(),
      v.union([v.string(), v.record(v.string(), v.string())]),
    ),
  ),
});

export const unwrap = (node: Node): Node => {
  if (
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "ChainExpression"
  ) {
    return unwrap(node.expression);
  }
  return node;
};

export const calleeName = (callee: Node): string | undefined => {
  const node = unwrap(callee);
  if (node.type === "Identifier") {
    return node.name;
  }
  return node.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier"
    ? node.property.name
    : undefined;
};

export const memberOf = (
  object: ObjectExpression,
  name: string,
): Node | undefined => {
  for (const property of object.properties) {
    if (property.type === "Property" && staticPropertyName(property) === name) {
      return property.value;
    }
  }
  return undefined;
};

/** Calls that write to the table they are given, or only describe it. */
export const NO_READ_CALLEES = new Set([
  "insert",
  "update",
  "delete",
  "into",
  "getColumns",
  "getTableColumns",
  "getTableName",
  "getTableConfig",
  "getTableUniqueName",
  "createSelectSchema",
  "createInsertSchema",
  "createUpdateSchema",
  "is",
]);

const indexModule = (
  file: string,
  text: string,
  resolve: (from: string, specifier: string) => string | undefined,
): Module => {
  const parsed = parseSource(file, text);
  const module: Module = {
    file,
    parsed,
    declarations: new Map(),
    imports: new Map(),
    reexports: new Map(),
    stars: [],
  };
  const declare = (statement: Node) => {
    if (
      (statement.type === "FunctionDeclaration" ||
        statement.type === "ClassDeclaration") &&
      statement.id
    ) {
      module.declarations.set(statement.id.name, statement);
    }
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations) {
        if (declarator.id.type === "Identifier") {
          module.declarations.set(
            declarator.id.name,
            declarator.init ?? declarator,
          );
          continue;
        }
        // Every name of a destructured declaration comes from its value.
        walk(declarator.id, (node) => {
          if (node.type === "Identifier") {
            module.declarations.set(node.name, declarator.init ?? declarator);
          }
        });
      }
    }
  };
  for (const statement of parsed.program.body) {
    if (statement.type === "ImportDeclaration") {
      const target = resolve(file, statement.source.value);
      if (target === undefined || statement.importKind === "type") {
        continue;
      }
      for (const specifier of statement.specifiers) {
        let name = "*";
        if (specifier.type === "ImportDefaultSpecifier") {
          name = "default";
        } else if (specifier.type === "ImportSpecifier") {
          name =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
        }
        module.imports.set(specifier.local.name, { file: target, name });
      }
      continue;
    }
    if (statement.type === "ExportNamedDeclaration") {
      if (statement.declaration) {
        declare(statement.declaration);
        continue;
      }
      const target =
        statement.source === null
          ? file
          : resolve(file, statement.source.value);
      if (target === undefined) {
        continue;
      }
      for (const { local, exported } of statement.specifiers) {
        const nameOf = (node: typeof local) =>
          node.type === "Literal" ? node.value : node.name;
        if (statement.source !== null || nameOf(local) !== nameOf(exported)) {
          module.reexports.set(nameOf(exported), {
            file: target,
            name: nameOf(local),
          });
        }
      }
      continue;
    }
    if (statement.type === "ExportAllDeclaration") {
      const target = resolve(file, statement.source.value);
      if (target !== undefined) {
        module.stars.push(target);
      }
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration") {
      module.declarations.set("default", statement.declaration);
      continue;
    }
    declare(statement);
  }
  return module;
};

/** What runs for a route, as its table writes it. */
export type RouteHandler = {
  method: string;
  path: string;
  file: string;
  node: Node;
};

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

const joinPath = (prefix: string, route: string): string => {
  const joined = `${prefix.replace(/\/$/u, "")}/${route.replace(/^\//u, "")}`;
  return joined.length > 1 ? joined.replace(/\/$/u, "") : joined;
};

export class ApiModules {
  private readonly modules = new Map<string, Module | undefined>();
  private readonly source: SourceText;

  constructor(source: SourceText) {
    this.source = source;
  }

  /** The source a workspace package exports; its constants name routes. */
  readonly resolvePackage = (specifier: string): string | undefined => {
    const [, name = "", ...rest] = specifier.split("/");
    const directory = `packages/${name}`;
    const text = this.source(`${directory}/package.json`);
    if (text === undefined) {
      return undefined;
    }
    const { exports } = v.parse(packageSchema, JSON.parse(text));
    const target = exports?.[[".", ...rest].join("/")];
    const file =
      typeof target === "string"
        ? target
        : Object.values(target ?? {}).find((value) => value.endsWith(".ts"));
    return file !== undefined && /\.tsx?$/u.test(file)
      ? path.posix.join(directory, file)
      : undefined;
  };
  readonly resolveModule = (
    from: string,
    specifier: string,
  ): string | undefined => {
    let base: string;
    if (specifier.startsWith("@stll/")) {
      return this.resolvePackage(specifier);
    }
    if (specifier.startsWith("@/api/")) {
      base = `${API}${specifier.slice("@/api/".length)}`;
    } else if (specifier.startsWith(".")) {
      base = path.posix.join(path.posix.dirname(from), specifier);
    } else {
      return undefined;
    }
    base = base.replace(/\.(?:ts|tsx|js)$/u, "");
    return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(
      (file) => this.source(file) !== undefined,
    );
  };
  readonly moduleOf = (file: string): Module | undefined => {
    if (!this.modules.has(file)) {
      const text = this.source(file);
      this.modules.set(
        file,
        text === undefined
          ? undefined
          : indexModule(file, text, this.resolveModule),
      );
    }
    return this.modules.get(file);
  };

  /** Where a name a module exports, imports or declares is declared. */
  readonly lookup = (
    file: string,
    name: string,
    seen: ReadonlySet<string> = new Set(),
  ): { file: string; name: string; node: Node } | undefined => {
    const id = `${file}#${name}`;
    const module = this.moduleOf(file);
    if (module === undefined || seen.has(id)) {
      return undefined;
    }
    const visited = new Set([...seen, id]);
    const node = module.declarations.get(name);
    if (node !== undefined) {
      const value = unwrap(node);
      // `export default name` and `const a = b` stand for what they name.
      if (value.type === "Identifier" && value.name !== name) {
        const target = this.lookup(file, value.name, visited);
        if (target !== undefined) {
          return target;
        }
      }
      return { file, name, node };
    }
    const link = module.imports.get(name) ?? module.reexports.get(name);
    if (link !== undefined) {
      return this.lookup(link.file, link.name, visited);
    }
    for (const star of module.stars) {
      const found = this.lookup(star, name, visited);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };

  /** The value a constant expression names, with its module. */
  readonly valueOf = (
    file: string,
    node: Node,
  ): { file: string; node: Node } | undefined => {
    const expression = unwrap(node);
    if (expression.type === "Identifier") {
      const found = this.lookup(file, expression.name);
      return found && { file: found.file, node: unwrap(found.node) };
    }
    if (
      expression.type === "MemberExpression" &&
      !expression.computed &&
      expression.property.type === "Identifier"
    ) {
      const owner = expression.object;
      const module = this.moduleOf(file);
      const namespace =
        owner.type === "Identifier"
          ? module?.imports.get(owner.name)
          : undefined;
      if (namespace?.name === "*") {
        const found = this.lookup(namespace.file, expression.property.name);
        return found && { file: found.file, node: unwrap(found.node) };
      }
      const object = this.valueOf(file, owner);
      if (object?.node.type !== "ObjectExpression") {
        return undefined;
      }
      const member = memberOf(object.node, expression.property.name);
      return member && this.valueOf(object.file, member);
    }
    if (
      expression.type === "CallExpression" &&
      expression.callee.type === "MemberExpression" &&
      calleeName(expression.callee) === "freeze"
    ) {
      const argument = expression.arguments.at(0);
      return argument && this.valueOf(file, argument);
    }
    return { file, node: expression };
  };

  readonly textOf = (
    file: string,
    node: Node,
    partial = false,
  ): string | undefined => {
    const value = this.valueOf(file, node);
    if (value?.node.type === "Literal") {
      return typeof value.node.value === "string"
        ? value.node.value
        : undefined;
    }
    if (value?.node.type === "TemplateLiteral") {
      const { quasis, expressions } = value.node;
      // What a value fills in is no part of the statement's own text.
      const parts = expressions.map(
        (part) => this.textOf(value.file, part) ?? (partial ? "?" : undefined),
      );
      return parts.includes(undefined)
        ? undefined
        : quasis
            .map(
              (quasi, index) =>
                templateElementText(quasi) + (parts[index] ?? ""),
            )
            .join("");
    }
    return undefined;
  };
}

/** Reads the route table composed with `mount()` and `routes()`. */
class RouteTable {
  private readonly api: ApiModules;

  constructor(api: ApiModules) {
    this.api = api;
  }

  readonly optionPrefix = (file: string, options: Node | undefined) => {
    const value = options && this.api.valueOf(file, options);
    const prefix =
      value?.node.type === "ObjectExpression"
        ? memberOf(value.node, "prefix")
        : undefined;
    return value === undefined || prefix === undefined
      ? ""
      : (this.api.textOf(value.file, prefix) ??
          panic(`${file} mounts routes under a prefix that is no constant`));
  };
  readonly handlersIn = (file: string, node: Node): RouteHandler[] => {
    const value = this.api.valueOf(file, node);
    if (value === undefined) {
      return [];
    }
    const expression = value.node;
    if (expression.type === "ArrayExpression") {
      return expression.elements.flatMap((element) =>
        element === null || element.type === "SpreadElement"
          ? []
          : this.handlersIn(value.file, element),
      );
    }
    if (expression.type !== "CallExpression") {
      return [];
    }
    const callee = calleeName(expression.callee);
    const [first, options] = expression.arguments;
    if (callee === "mount" && first !== undefined) {
      const prefix = this.optionPrefix(value.file, options);
      return this.handlersIn(value.file, first).map((handler) => ({
        ...handler,
        path: joinPath(prefix, handler.path),
      }));
    }
    if (callee === "routes" && first !== undefined) {
      return this.tableHandlers(
        value.file,
        first,
        this.optionPrefix(value.file, options),
      );
    }
    // A function that builds a group: what it returns.
    const built = this.api.valueOf(value.file, expression.callee);
    const body =
      built?.node.type === "ArrowFunctionExpression"
        ? built.node.body
        : undefined;
    if (built === undefined || body === undefined) {
      return [];
    }
    if (body.type !== "BlockStatement") {
      return this.handlersIn(built.file, body);
    }
    const returned = body.body.find(({ type }) => type === "ReturnStatement");
    return returned?.type === "ReturnStatement" && returned.argument
      ? this.handlersIn(built.file, returned.argument)
      : [];
  };
  readonly tableHandlers = (
    file: string,
    node: Node,
    prefix: string,
  ): RouteHandler[] => {
    const table = this.api.valueOf(file, node);
    if (table?.node.type !== "ObjectExpression") {
      return [];
    }
    return table.node.properties.flatMap((entry) => {
      if (entry.type !== "Property") {
        return [];
      }
      const route =
        staticPropertyName(entry) ?? this.api.textOf(table.file, entry.key);
      const methods = this.api.valueOf(table.file, entry.value);
      if (route === undefined || methods?.node.type !== "ObjectExpression") {
        return [];
      }
      return methods.node.properties.flatMap((property) => {
        const method =
          property.type === "Property"
            ? staticPropertyName(property)
            : undefined;
        if (
          property.type !== "Property" ||
          method === undefined ||
          !HTTP_METHODS.has(method)
        ) {
          return [];
        }
        return [
          {
            method,
            path: joinPath(prefix, route),
            file: methods.file,
            node: unwrap(property.value),
          },
        ];
      });
    });
  };
}

/** Every route the API serves whose handler its source names. */
export const routeHandlers = (api: ApiModules): RouteHandler[] => {
  const table =
    api.moduleOf(API_ROUTES)?.declarations.get("apiRoutes") ??
    panic(`${API_ROUTES} declares no apiRoutes`);
  return new RouteTable(api).handlersIn(API_ROUTES, table);
};
