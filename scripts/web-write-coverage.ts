// Every API write of the web app, and whether it refreshes what it changes.
//
// The scan starts from the API client and the auth client: each reference to
// one is followed through constant aliases and route helpers to the write it
// ends in, so a write is found wherever it runs, in a hook, a handler or a
// plain helper. A write is
// covered when it runs, and is waited for, inside the `mutationFn` of a
// resource mutation, or when the served route declares that it only reads or
// changes nothing a client lists.
//
// Every step fails closed. A client, route or method the scan cannot follow
// is itself a finding, and a helper lends coverage only when each of its uses
// is a waited-for call that is covered in turn.
//
// Two known limits. Another uncovered use of a helper whose write is already
// in the baseline is no new finding, because the write is counted where it is
// written. A baseline entry may also be replaced by a different write to the
// same route in the same change, because the check reads that as moved code.
import { toKebabCase } from "@better-auth/core/utils/string";
import { panic } from "better-result";

import {
  API_CLIENT_CLIENT_EXPORTS,
  API_CLIENT_CLIENT_MODULES,
  API_CLIENT_REQUEST_METHODS,
  API_CLIENT_WRITE_METHODS,
} from "../.oxlint-plugins/api-client-chain.ts";
import { canonicalModuleId } from "../.oxlint-plugins/module-id.ts";
import {
  type ArrowFunctionExpression,
  type CallExpression,
  type Function as FunctionNode,
  locator,
  type Node,
  type Program,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";
import {
  AUTH_CLIENT_LOCAL_METHODS,
  AUTH_CLIENT_METHOD_ROUTES,
} from "./auth-client-routes";
import { type Binding, bindModule, type LexicalModule } from "./lexical-scope";
import { parseSyntax } from "./parse-memo";

const OWNER_MODULE = "apps/web/src/lib/workspace-realtime";
const OWNERS: ReadonlySet<string> = new Set([
  "resourceMutation",
  "useResourceMutation",
]);
const WHOLE_MODULE: ReadonlySet<string> = new Set(["*"]);
const CLIENT_FACTORY_MODULE = "@stll/api-client";
const CLIENT_FACTORY = "createApiClient";
/** Each framework entry point of the auth library exports its own factory. */
const AUTH_FACTORY = /^better-auth\/[^\0]*\0(?:createAuthClient|\*)$/u;
/** The auth client's untyped call: its route is the first argument. */
const AUTH_FETCH = "$fetch";
/** What the auth client sends whenever a call has a body. */
const AUTH_WRITE_METHOD = "POST";
/** Array methods that collect the promises of their callback. */
const COLLECTING_METHODS: ReadonlySet<string> = new Set(["map", "flatMap"]);
const PROMISE_CALLBACK_METHOD = "then";
/** The method of a client value that escaped before any method was chosen. */
const ANY_METHOD = "ANY";
const DYNAMIC_SEGMENT = "*";
const PROMISE_COLLECTORS: ReadonlySet<string> = new Set(["all", "allSettled"]);
const RESULT_AWAIT: ReadonlySet<string> = new Set(["await"]);
const RESULT_RUNNERS: ReadonlySet<string> = new Set(["tryPromise", "gen"]);
const RESULT: ReadonlySet<string> = new Set(["Result"]);

type WebSource = { file: string; text: string };

/** What the server declares about one mounted route. */
export type ServedRoute = {
  method: string;
  path: string;
  declares: "read" | "no-resource-updates" | "resource-updates" | "nothing";
};

type WriteOutcome =
  | { type: "covered" }
  | { type: "server-read" }
  | { type: "server-unlisted" }
  | { type: "open"; reason: string };

export type WebWrite = {
  client: "api" | "auth";
  file: string;
  line: number;
  /** Enclosing named functions, outermost first. */
  scope: string;
  /** `PUT /v1/workspaces/:`; parameter names are dropped. */
  route: string;
  outcome: WriteOutcome;
};

type Module = LexicalModule & {
  file: string;
  id: string;
  program: Program;
  locate: ReturnType<typeof locator>;
  /** Exported name to the top-level binding it exports. */
  exports: ReadonlyMap<string, Binding>;
};
/**
 * `within` narrows the question from "does this run inside a resource
 * mutation" to "does this run before that function settles".
 */
type Site = {
  module: Module;
  node: Node;
  within?: Node | undefined;
};
/** How a value was reached from its client. */
type Trail = {
  client: WebWrite["client"];
  path: readonly string[];
  active: ReadonlySet<Binding>;
};
type Use = Site & { type: "reference" | "opaque" };
type Verdict = { covered: true } | { covered: false; reason: string };

const COVERED: Verdict = { covered: true };
const open = (reason: string): Verdict => ({ covered: false, reason });
const NOT_WAITED_FOR = open("it is not awaited or returned");

type Fn = ArrowFunctionExpression | FunctionNode;
const isFunction = (node: Node): node is Fn =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

type Wrapper = Extract<
  Node,
  {
    type:
      | "ChainExpression"
      | "ParenthesizedExpression"
      | "TSAsExpression"
      | "TSSatisfiesExpression"
      | "TSNonNullExpression";
  }
>;
/** Wrappers that change neither the value nor when it settles. */
const isTransparent = (node: Node): node is Wrapper =>
  node.type === "ChainExpression" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSNonNullExpression";

const unwrap = (node: Node): Node =>
  isTransparent(node) ? unwrap(node.expression) : node;

const memberKey = (
  node: Extract<Node, { type: "MemberExpression" }>,
): string | undefined =>
  node.property.type === "PrivateIdentifier"
    ? undefined
    : staticPropertyName({ computed: node.computed, key: node.property });

const exportedName = (node: Node): string | undefined => {
  if (node.type === "Identifier") {
    return node.name;
  }
  return node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;
};

const exportsOf = (
  program: Program,
  { topLevel }: LexicalModule,
): Map<string, Binding> => {
  const exports = new Map<string, Binding>();
  const add = (name: string | undefined, local: string | undefined) => {
    const binding = local === undefined ? undefined : topLevel.get(local);
    if (name !== undefined && binding !== undefined) {
      exports.set(name, binding);
    }
  };
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      const { declaration } = statement;
      add(
        "default",
        declaration.type === "FunctionDeclaration"
          ? declaration.id?.name
          : exportedName(declaration),
      );
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.source) {
      continue;
    }
    for (const { exported, local } of statement.specifiers) {
      add(exportedName(exported), exportedName(local));
    }
    const { declaration } = statement;
    if (declaration?.type === "FunctionDeclaration") {
      add(declaration.id?.name, declaration.id?.name);
    }
    if (declaration?.type === "VariableDeclaration") {
      for (const { id } of declaration.declarations) {
        add(exportedName(id), exportedName(id));
      }
    }
  }
  return exports;
};

/** `/v1/workspaces/:workspaceId/` as the scan spells it. */
const routeShape = (path: string): string =>
  `/${path
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => (segment.startsWith(":") ? ":" : segment))
    .join("/")}`;

class WebWriteScan {
  readonly modules = new Map<string, Module>();
  /** Importing bindings of each module's exports, as `module id\0name`. */
  readonly importers = new Map<
    string,
    { module: Module; binding: Binding }[]
  >();
  /** Every module a scanned file imports a value from. */
  readonly imported = new Set<string>();
  /** Uses of a whole module that hide which export they reach. */
  readonly opaqueImports = new Map<string, Site[]>();
  readonly served = new Map<string, ServedRoute[]>();
  readonly servedAuth: ReadonlyMap<string, ServedRoute>;
  /** Bindings that hold a client value and whose uses were followed. */
  readonly followed = new Set<Binding>();
  readonly writes = new Map<Node, Map<string, WebWrite>>();
  /** Verdicts by the function they were asked about, then by callable. */
  readonly callables = new Map<
    Node | undefined,
    Map<Node, Verdict | "active">
  >();

  constructor({
    sources,
    routes,
    authRoutes,
  }: Required<
    Pick<InspectWebWritesOptions, "sources" | "routes" | "authRoutes">
  >) {
    this.servedAuth = new Map(authRoutes.map((route) => [route.path, route]));
    for (const route of routes) {
      const key = `${route.method} ${routeShape(route.path)}`;
      this.served.set(key, [...(this.served.get(key) ?? []), route]);
    }
    for (const source of sources) {
      this.index(source);
    }
  }

  index({ file, text }: WebSource, id = canonicalModuleId(file, file)) {
    const { program } = parseSyntax({ fileName: file, text });
    const lexical = bindModule(program, file);
    const module: Module = {
      ...lexical,
      file,
      id,
      program,
      locate: locator(text),
      exports: exportsOf(program, lexical),
    };
    if (this.modules.has(id)) {
      panic(`Two scanned files share the module id ${id}`);
    }
    this.modules.set(id, module);
    const addOpaque = (specifier: string, node: Node) => {
      const target = canonicalModuleId(specifier, file);
      this.imported.add(target);
      const sites = this.opaqueImports.get(target) ?? [];
      sites.push({ module, node });
      this.opaqueImports.set(target, sites);
    };
    for (const node of lexical.namedImports) {
      if (
        node.type === "ImportExpression" &&
        node.source.type === "Literal" &&
        typeof node.source.value === "string"
      ) {
        this.imported.add(canonicalModuleId(node.source.value, file));
      }
    }
    for (const binding of lexical.imports) {
      if (binding.origin.type !== "import") {
        continue;
      }
      const key = `${binding.origin.module}\0${binding.origin.imported}`;
      const importers = this.importers.get(key) ?? [];
      importers.push({ module, binding });
      this.importers.set(key, importers);
    }
    walk(program, (node) => {
      if (node.type === "ImportDeclaration" && node.importKind !== "type") {
        this.imported.add(canonicalModuleId(node.source.value, file));
      }
      if (
        node.type === "ImportDeclaration" &&
        node.importKind !== "type" &&
        node.specifiers.some(({ type }) => type === "ImportNamespaceSpecifier")
      ) {
        addOpaque(node.source.value, node);
      } else if (
        (node.type === "ExportAllDeclaration" ||
          node.type === "ExportNamedDeclaration") &&
        node.exportKind !== "type" &&
        node.source
      ) {
        addOpaque(node.source.value, node);
      } else if (
        node.type === "ImportExpression" &&
        !lexical.namedImports.has(node)
      ) {
        const specifier = unwrap(node.source);
        if (
          specifier.type === "Literal" &&
          typeof specifier.value === "string"
        ) {
          addOpaque(specifier.value, node);
        } else {
          panic(
            `${file} imports a module computed at run time, which the write scan cannot follow`,
          );
        }
      }
    });
  }

  /** Every place a binding's value can reach, in its module and importers. */
  usesOf(module: Module, binding: Binding): Use[] {
    const names = [...module.exports]
      .filter(([, exported]) => exported === binding)
      .map(([name]) => name);
    const uses: Use[] = binding.references
      .filter((node) => {
        const parent = module.parents.get(node);
        return !(
          parent?.type === "ExportSpecifier" ||
          parent?.type === "ExportDefaultDeclaration"
        );
      })
      .map((node) => ({ type: "reference", module, node }));
    for (const name of names) {
      for (const importer of this.importers.get(`${module.id}\0${name}`) ??
        []) {
        for (const node of importer.binding.references) {
          uses.push({ type: "reference", module: importer.module, node });
        }
      }
    }
    if (names.length > 0) {
      for (const site of this.opaqueImports.get(module.id) ?? []) {
        uses.push({ type: "opaque", ...site });
      }
    }
    return uses;
  }

  report(module: Module, node: Node) {
    return `${module.file}:${String(module.locate(node.start).line)}`;
  }

  /** Whether an identifier is the real `name` export of `module`. */
  isImported(
    { module, node }: Site,
    from: string,
    names: ReadonlySet<string>,
  ): boolean {
    const origin = module.bindingOf(unwrap(node))?.origin;
    return (
      origin?.type === "import" &&
      origin.module === from &&
      names.has(origin.imported)
    );
  }

  /** `owner.useResourceMutation` of `import * as owner`. */
  isOwnerNamespace({ module, node }: Site): boolean {
    const callee = unwrap(node);
    return (
      callee.type === "MemberExpression" &&
      OWNERS.has(memberKey(callee) ?? "") &&
      this.isImported(
        { module, node: callee.object },
        OWNER_MODULE,
        WHOLE_MODULE,
      )
    );
  }

  // --- Following the client to its writes ------------------------------------

  scan(): WebWrite[] {
    for (const id of API_CLIENT_CLIENT_MODULES) {
      const module = this.modules.get(id) ?? panic(`${id} is not scanned`);
      for (const name of API_CLIENT_CLIENT_EXPORTS) {
        const binding =
          module.exports.get(name) ?? panic(`${id} does not export ${name}`);
        // An export built from another client export is reached through it.
        if (
          binding.origin.type === "const" &&
          unwrap(binding.origin.value).type === "CallExpression"
        ) {
          this.followUses({
            module,
            binding,
            trail: { client: "api", path: [], active: new Set() },
          });
        }
      }
    }
    for (const id of API_CLIENT_CLIENT_MODULES) {
      for (const name of API_CLIENT_CLIENT_EXPORTS) {
        const binding = this.modules.get(id)?.exports.get(name);
        if (binding === undefined || !this.followed.has(binding)) {
          panic(`The write scan cannot follow the ${name} client of ${id}`);
        }
      }
    }
    const api: Trail = { client: "api", path: [], active: new Set() };
    const factory = `${CLIENT_FACTORY_MODULE}\0${CLIENT_FACTORY}`;
    for (const { module, binding } of this.importers.get(factory) ?? []) {
      if (!API_CLIENT_CLIENT_MODULES.includes(module.id)) {
        for (const node of binding.references) {
          this.escape({ module, node }, api, "a second API client is created");
        }
      }
    }
    for (const site of this.opaqueImports.get(CLIENT_FACTORY_MODULE) ?? []) {
      this.escape(site, api, "the client factory is imported as a namespace");
    }
    this.scanAuthClients();
    return [...this.writes.values()].flatMap((byRoute) => [
      ...byRoute.values(),
    ]);
  }

  /** The auth client has no module of its own: every factory call makes one. */
  scanAuthClients() {
    const trail: Trail = { client: "auth", path: [], active: new Set() };
    let clients = 0;
    for (const [key, importers] of this.importers) {
      if (!AUTH_FACTORY.test(key)) {
        continue;
      }
      for (const { module, binding } of importers) {
        for (const node of binding.references) {
          clients += 1;
          const call = this.callOf({ module, node });
          if (call === undefined) {
            this.escape(
              { module, node },
              trail,
              "the client factory is used without calling it",
            );
          } else {
            this.follow({ module, node: call }, trail);
          }
        }
      }
    }
    for (const [id, sites] of this.opaqueImports) {
      if (AUTH_FACTORY.test(`${id}\0*`)) {
        for (const site of sites) {
          this.escape(
            site,
            trail,
            "the client factory's module is imported or re-exported whole",
          );
        }
      }
    }
    if (this.servedAuth.size > 0 && clients === 0) {
      panic("The write scan finds no auth client");
    }
  }

  followUses({
    module,
    binding,
    trail,
  }: {
    module: Module;
    binding: Binding;
    trail: Trail;
  }) {
    this.followed.add(binding);
    const nested: Trail = {
      ...trail,
      active: new Set(trail.active).add(binding),
    };
    for (const use of this.usesOf(module, binding)) {
      if (use.type === "opaque") {
        this.escape(use, trail, "its module is imported or re-exported whole");
      } else {
        this.follow(use, nested);
      }
    }
  }

  /** Climb from a client value to the write, alias or factory it becomes. */
  follow(site: Site, { client, path: prefix, active }: Trail) {
    const { module } = site;
    let { node } = site;
    const path = [...prefix];
    const trail: Trail = { client, path, active };
    for (;;) {
      const parent = module.parents.get(node);
      if (parent === undefined) {
        return;
      }
      if (isTransparent(parent) || parent.type === "LogicalExpression") {
        node = parent;
        continue;
      }
      if (parent.type === "ConditionalExpression") {
        if (parent.test === node) {
          return;
        }
        node = parent;
        continue;
      }
      if (parent.type === "MemberExpression" && parent.object === node) {
        const key = memberKey(parent);
        if (key === undefined) {
          this.escape(
            { module, node: parent },
            trail,
            "its path is computed at run time",
          );
          return;
        }
        // `api.me.delete["send-otp"]`: a method name that is read further is
        // a path segment, as it is to the client.
        if (
          client === "api" &&
          API_CLIENT_REQUEST_METHODS.has(key) &&
          module.parents.get(this.outermost(module, parent))?.type !==
            "MemberExpression"
        ) {
          if (API_CLIENT_WRITE_METHODS.has(key)) {
            this.recordMethod({ module, node: parent }, path, key);
          }
          return;
        }
        path.push(key);
        node = parent;
        continue;
      }
      if (parent.type === "CallExpression" && parent.callee === node) {
        if (client === "auth") {
          this.recordAuth({ module, node }, trail, parent);
          return;
        }
        path.push(":");
        node = parent;
        continue;
      }
      this.handOn({ module, node }, parent, trail);
      return;
    }
  }

  /** Follow a client value into the name, parameter or caller that takes it. */
  handOn({ module, node }: Site, parent: Node, trail: Trail) {
    const { active, client, path } = trail;
    const parameter = this.parameterTaking({ module, node });
    if (parameter !== undefined && !active.has(parameter.binding)) {
      this.followUses({ ...parameter, trail });
      return;
    }
    const returnedBy = this.returningFunction(module, node);
    const binding =
      returnedBy === undefined
        ? module.holderOf(node)
        : this.holderOfFunction(module, returnedBy);
    if (
      binding === undefined ||
      binding.reassigned ||
      active.has(binding) ||
      (returnedBy === undefined && parent.type !== "VariableDeclarator")
    ) {
      if (client === "auth" && this.authRouteOf(path) !== undefined) {
        this.recordAuth({ module, node }, trail);
        return;
      }
      this.escape(
        { module, node },
        trail,
        "the client is handed on as a value the check cannot follow",
      );
      return;
    }
    if (returnedBy === undefined) {
      this.followUses({ module, binding, trail });
      return;
    }
    const nested = new Set(active).add(binding);
    for (const use of this.usesOf(module, binding)) {
      const call = use.type === "reference" ? this.callOf(use) : undefined;
      if (call === undefined) {
        this.escape(use, trail, "a route helper is used without calling it");
      } else {
        this.follow(
          { module: use.module, node: call },
          { ...trail, active: nested },
        );
      }
    }
  }

  /** The parameter, or its destructured option, a call hands `node` to. */
  parameterTaking({
    module,
    node,
  }: Site): { module: Module; binding: Binding } | undefined {
    let argument = node;
    let parent = module.parents.get(argument);
    let key: string | undefined;
    if (parent?.type === "Property" && parent.value === node) {
      key = staticPropertyName(parent);
      const literal = module.parents.get(parent);
      if (key === undefined || literal?.type !== "ObjectExpression") {
        return undefined;
      }
      argument = this.outermost(module, literal);
      parent = module.parents.get(argument);
    }
    return parent?.type === "CallExpression" && parent.callee !== argument
      ? this.parameterOf({ module, call: parent, argument, key })
      : undefined;
  }

  /**
   * The one plain, never reassigned name a scanned function gives an
   * argument, or the option `key` of an object argument.
   */
  parameterOf({
    module,
    call,
    argument,
    key,
  }: {
    module: Module;
    call: CallExpression;
    argument: Node;
    key: string | undefined;
  }): { module: Module; fn: Fn; binding: Binding } | undefined {
    const target = this.functionOf({ module, node: call.callee });
    const passed: readonly Node[] = call.arguments;
    const index = passed.indexOf(argument);
    const parameter = target?.fn.params.at(index);
    if (
      target === undefined ||
      index === -1 ||
      parameter === undefined ||
      passed.slice(0, index).some(({ type }) => type === "SpreadElement")
    ) {
      return undefined;
    }
    let name: Node | undefined = parameter;
    if (key !== undefined) {
      const property =
        parameter.type === "ObjectPattern"
          ? parameter.properties.find(
              (item) =>
                item.type === "Property" && staticPropertyName(item) === key,
            )
          : undefined;
      name = property?.type === "Property" ? property.value : undefined;
    }
    const binding = name && target.module.declaredBy(name);
    return binding === undefined || binding.reassigned
      ? undefined
      : { ...target, binding };
  }

  /**
   * The function whose result `node` is, if it is returned. An async one
   * hands its caller a promise, which `follow` then refuses.
   */
  returningFunction(module: Module, node: Node): Fn | undefined {
    const parent = module.parents.get(node);
    if (parent?.type === "ArrowFunctionExpression" && parent.body === node) {
      return parent;
    }
    return parent?.type === "ReturnStatement"
      ? this.enclosingFunction(module, parent)
      : undefined;
  }

  callOf({ module, node }: Site): CallExpression | undefined {
    const value = this.outermost(module, node);
    const parent = module.parents.get(value);
    return parent?.type === "CallExpression" && parent.callee === value
      ? parent
      : undefined;
  }

  outermost(module: Module, node: Node): Node {
    let value = node;
    for (
      let parent = module.parents.get(value);
      parent !== undefined && isTransparent(parent);
      parent = module.parents.get(value)
    ) {
      value = parent;
    }
    return value;
  }

  enclosingFunction(module: Module, node: Node): Fn | undefined {
    for (
      let current = module.parents.get(node);
      current !== undefined;
      current = module.parents.get(current)
    ) {
      if (isFunction(current)) {
        return current;
      }
    }
    return undefined;
  }

  holderOfFunction(module: Module, fn: Node): Binding | undefined {
    const binding = module.holderOf(this.outermost(module, fn));
    return binding?.reassigned === true ? undefined : binding;
  }

  scopeOf(module: Module, node: Node): string {
    const names: string[] = [];
    for (
      let current = this.enclosingFunction(module, node);
      current !== undefined;
      current = this.enclosingFunction(module, current)
    ) {
      const name = module.holderOf(this.outermost(module, current))?.name;
      if (name !== undefined) {
        names.unshift(name);
      }
    }
    return names.join("/") || "module";
  }

  record({
    site: { module, node },
    client,
    route,
    outcome,
  }: {
    site: Site;
    client: WebWrite["client"];
    route: string;
    outcome: WriteOutcome;
  }) {
    const byRoute = this.writes.get(node) ?? new Map<string, WebWrite>();
    byRoute.set(route, {
      client,
      file: module.file,
      line: module.locate(node.start).line,
      scope: this.scopeOf(module, node),
      route,
      outcome,
    });
    this.writes.set(node, byRoute);
  }

  escape(site: Site, { client, path }: Trail, reason: string) {
    const route = `${ANY_METHOD} /${[...path, DYNAMIC_SEGMENT].join("/")}`;
    this.record({ site, client, route, outcome: { type: "open", reason } });
  }

  recordMethod(site: Site, path: readonly string[], method: string) {
    const route = `${method.toUpperCase()} /${path.join("/")}`;
    this.record({
      site,
      client: "api",
      route,
      outcome: this.judge({
        module: site.module,
        call: this.callOf(site),
        mounts: this.served.get(route) ?? [],
      }),
    });
  }

  /** The route an auth client method sends to, named as the client names it. */
  authRouteOf(path: readonly string[]): ServedRoute | undefined {
    const route =
      AUTH_CLIENT_METHOD_ROUTES.get(path.join(".")) ??
      `/${path.map(toKebabCase).join("/")}`;
    return this.servedAuth.get(route);
  }

  /** A call of an auth client method, or the method itself passed on. */
  recordAuth(site: Site, trail: Trail, call?: CallExpression) {
    const { path } = trail;
    if (AUTH_CLIENT_LOCAL_METHODS.has(path.join("."))) {
      return;
    }
    let route = `/${path.map(toKebabCase).join("/")}`;
    let mount = this.authRouteOf(path);
    if (path.length === 1 && path[0] === AUTH_FETCH) {
      const target = call?.arguments.at(0);
      const sent =
        target && this.stringOf({ module: site.module, node: target });
      if (sent === undefined) {
        this.escape(
          site,
          { ...trail, path: [] },
          "its path is computed at run time",
        );
        return;
      }
      route = sent;
      mount = this.servedAuth.get(sent);
    }
    this.record({
      site,
      client: "auth",
      route: `${mount?.method ?? AUTH_WRITE_METHOD} ${mount?.path ?? route}`,
      outcome: this.judge({
        module: site.module,
        call,
        mounts: mount === undefined ? [] : [mount],
      }),
    });
  }

  /** The text of a string literal, or of a constant that holds one. */
  stringOf({ module, node }: Site): string | undefined {
    const value = unwrap(node);
    if (value.type === "Literal") {
      return typeof value.value === "string" ? value.value : undefined;
    }
    const held = this.valueOf({ module, node: value });
    const text = held && unwrap(held.node);
    return text?.type === "Literal" && typeof text.value === "string"
      ? text.value
      : undefined;
  }

  judge({
    module,
    call,
    mounts,
  }: {
    module: Module;
    call: CallExpression | undefined;
    mounts: readonly ServedRoute[];
  }): WriteOutcome {
    if (mounts.length === 0) {
      return { type: "open", reason: "the API serves no such route" };
    }
    const verdict =
      call === undefined
        ? open("its method is passed on as a value instead of being called")
        : this.executed({ module, node: call });
    if (verdict.covered) {
      return { type: "covered" };
    }
    if (mounts.every(({ declares }) => declares === "read")) {
      return { type: "server-read" };
    }
    return mounts.every(
      ({ declares }) =>
        declares === "read" || declares === "no-resource-updates",
    )
      ? { type: "server-unlisted" }
      : { type: "open", reason: verdict.reason };
  }

  // --- Whether a write runs inside a resource mutation -----------------------

  /**
   * Whether the promise `node` settles before a covered function returns.
   * `collected` marks an array of promises: it waits for nothing until
   * `Promise.all` takes it, and inside another array only when spread there.
   */
  executed({
    module,
    node,
    within,
    collected = false,
  }: Site & { collected?: boolean }): Verdict {
    const parent = module.parents.get(node);
    if (parent === undefined) {
      return NOT_WAITED_FOR;
    }
    const on = (value: Node, inArray = collected) =>
      this.executed({ module, node: value, within, collected: inArray });
    if (
      isTransparent(parent) ||
      (parent.type === "LogicalExpression" &&
        !(parent.operator === "&&" && parent.left === node)) ||
      (parent.type === "ConditionalExpression" && parent.test !== node)
    ) {
      return on(parent);
    }
    if (parent.type === "SpreadElement" || parent.type === "ArrayExpression") {
      const array = this.arrayTaking(module, parent, collected);
      return "covered" in array ? array : on(array, true);
    }
    if (parent.type === "MemberExpression") {
      // `write.then(...)`: the chained promise settles after the write.
      const chained = this.callOf({ module, node: parent });
      return collected || parent.object !== node || chained === undefined
        ? NOT_WAITED_FOR
        : on(chained);
    }
    if (parent.type === "CallExpression") {
      const site = { module, node: parent };
      const settles = collected
        ? this.isStaticCall(site, "Promise", PROMISE_COLLECTORS)
        : this.isStaticCall(site, "Result", RESULT_AWAIT);
      return settles
        ? on(parent, false)
        : open(
            `it is handed to \`${this.calleeText(parent)}\` before it is awaited`,
          );
    }
    if (parent.type === "VariableDeclarator") {
      const fn = this.enclosingFunction(module, node);
      const settles = module
        .holderOf(node)
        ?.references.some(
          (reference) =>
            this.enclosingFunction(module, reference) === fn &&
            on(reference).covered,
        );
      return settles === true
        ? COVERED
        : open("the promise it is assigned to is not awaited there");
    }
    const isWaitedFor =
      parent.type === "AwaitExpression" ||
      parent.type === "ReturnStatement" ||
      (parent.type === "YieldExpression" && parent.delegate) ||
      (parent.type === "ArrowFunctionExpression" && parent.body === node);
    return isWaitedFor && !collected
      ? this.ranIn({ module, node, within })
      : NOT_WAITED_FOR;
  }

  /** The array of promises an element or a spread joins, or why it does not. */
  arrayTaking(
    module: Module,
    parent: Extract<Node, { type: "SpreadElement" | "ArrayExpression" }>,
    collected: boolean,
  ): Node | Verdict {
    if (parent.type === "ArrayExpression") {
      return collected
        ? open("an array inside an array is not awaited; spread it")
        : parent;
    }
    const array = module.parents.get(parent);
    return collected && array?.type === "ArrayExpression"
      ? array
      : NOT_WAITED_FOR;
  }

  ranIn({ module, node, within }: Site): Verdict {
    const fn = this.enclosingFunction(module, node);
    if (fn === undefined) {
      return open("it runs when its module loads");
    }
    return fn === within
      ? COVERED
      : this.callable({ module, node: fn, within });
  }

  calledMethod(call: CallExpression): string | undefined {
    const callee = unwrap(call.callee);
    return callee.type === "MemberExpression" ? memberKey(callee) : undefined;
  }

  /** Whether a call returns an array of what its callback returns. */
  collects(call: CallExpression): boolean {
    return COLLECTING_METHODS.has(this.calledMethod(call) ?? "");
  }

  calleeText(call: CallExpression): string {
    const callee = unwrap(call.callee);
    if (callee.type === "Identifier") {
      return callee.name;
    }
    return callee.type === "MemberExpression"
      ? (memberKey(callee) ?? "a computed method")
      : "a call result";
  }

  /** `Result.name(...)` of better-result or `Promise.name(...)`. */
  isStaticCall(
    { module, node }: Site & { node: CallExpression },
    owner: "Promise" | "Result",
    names: ReadonlySet<string>,
  ): boolean {
    const callee = unwrap(node.callee);
    if (
      callee.type !== "MemberExpression" ||
      !names.has(memberKey(callee) ?? "")
    ) {
      return false;
    }
    const object = unwrap(callee.object);
    if (object.type !== "Identifier" || object.name !== owner) {
      return false;
    }
    return owner === "Promise"
      ? module.bindingOf(object) === undefined
      : this.isImported({ module, node: object }, "better-result", RESULT);
  }

  /** The scanned function an expression names, or a hook's returned member. */
  functionOf({ module, node }: Site): { module: Module; fn: Fn } | undefined {
    const value = unwrap(node);
    if (isFunction(value)) {
      return { module, fn: value };
    }
    if (value.type === "Identifier") {
      const held = this.valueOf({ module, node: value });
      return held === undefined || held.node === value
        ? undefined
        : this.functionOf(held);
    }
    // `const submit = useSubmit()` then `submit.run(...)`: the member of the
    // one object literal the hook returns.
    const key =
      value.type === "MemberExpression" ? memberKey(value) : undefined;
    if (value.type !== "MemberExpression" || key === undefined) {
      return undefined;
    }
    const made = this.valueOf({ module, node: unwrap(value.object) });
    const call = made && unwrap(made.node);
    const maker =
      made && call?.type === "CallExpression"
        ? this.functionOf({ module: made.module, node: call.callee })
        : undefined;
    const returned = maker && this.soleResult(maker);
    if (returned?.type !== "ObjectExpression") {
      return undefined;
    }
    const members = returned.properties.filter(
      (property) =>
        property.type === "SpreadElement" ||
        (staticPropertyName(property) ?? key) === key,
    );
    const member = members.length === 1 ? members[0] : undefined;
    const fn = member?.type === "Property" ? unwrap(member.value) : undefined;
    return maker && fn && isFunction(fn)
      ? { module: maker.module, fn }
      : undefined;
  }

  /** What an identifier's never-reassigned binding holds, across imports. */
  valueOf({ module, node }: Site): Site | undefined {
    const binding = module.bindingOf(node);
    if (binding === undefined || binding.reassigned) {
      return undefined;
    }
    const { origin } = binding;
    if (origin.type === "const" || origin.type === "function") {
      return { module, node: origin.value };
    }
    const from =
      origin.type === "import" ? this.modules.get(origin.module) : undefined;
    const exported =
      origin.type === "import" ? from?.exports.get(origin.imported) : undefined;
    return from !== undefined &&
      exported !== undefined &&
      !exported.reassigned &&
      (exported.origin.type === "const" || exported.origin.type === "function")
      ? { module: from, node: exported.origin.value }
      : undefined;
  }

  /** The one expression a function returns, if it returns exactly one. */
  soleResult({ fn }: { fn: Fn }): Node | undefined {
    if (fn.body?.type !== "BlockStatement") {
      return fn.body ? unwrap(fn.body) : undefined;
    }
    const results: (Node | null)[] = [];
    walk(fn.body, (node) => {
      if (isFunction(node)) {
        return "skip-children";
      }
      if (node.type === "ReturnStatement") {
        results.push(node.argument);
      }
      return undefined;
    });
    const result = results.length === 1 ? results[0] : undefined;
    return result ? unwrap(result) : undefined;
  }

  /**
   * Whether a call runs the callback it is given before it settles: a known
   * method, or a scanned function whose every use of that parameter is a
   * waited-for call.
   */
  runsCallback({
    module,
    call,
    argument,
    key,
  }: {
    module: Module;
    call: CallExpression;
    argument: Node;
    /** The option the callback is passed as, in an options object. */
    key?: string;
  }): boolean {
    const site = { module, node: call };
    if (
      key === undefined &&
      (this.collects(call) ||
        this.calledMethod(call) === PROMISE_CALLBACK_METHOD)
    ) {
      return true;
    }
    if (
      (key === undefined || key === "try") &&
      this.isStaticCall(site, "Result", RESULT_RUNNERS)
    ) {
      return true;
    }
    const target = this.parameterOf({ module, call, argument, key });
    return (
      target !== undefined &&
      target.binding.references.length > 0 &&
      target.binding.references.every(
        (reference) =>
          this.callable({
            module: target.module,
            node: reference,
            within: target.fn,
          }).covered,
      )
    );
  }

  /** Whether every run of a function, or of a reference to one, is covered. */
  callable(site: Site): Verdict {
    const verdicts = this.callables.get(site.within) ?? new Map();
    this.callables.set(site.within, verdicts);
    const known = verdicts.get(site.node);
    if (known === "active") {
      return open("it runs in a cycle of helpers");
    }
    if (known !== undefined) {
      return known;
    }
    verdicts.set(site.node, "active");
    const verdict = this.judgeCallable(site);
    verdicts.set(site.node, verdict);
    return verdict;
  }

  judgeCallable({ module, node, within }: Site): Verdict {
    let value = this.outermost(module, node);
    let parent = module.parents.get(value);
    while (parent?.type === "ConditionalExpression" && parent.test !== value) {
      value = this.outermost(module, parent);
      parent = module.parents.get(value);
    }
    if (
      isFunction(node) &&
      node.generator &&
      !(
        parent?.type === "CallExpression" &&
        this.isStaticCall({ module, node: parent }, "Result", RESULT_RUNNERS)
      )
    ) {
      return open("it runs in a generator, which waits to be iterated");
    }
    if (parent?.type === "CallExpression") {
      const called = parent.callee === value;
      return called ||
        this.runsCallback({ module, call: parent, argument: value })
        ? this.executed({
            module,
            node: parent,
            within,
            collected: !called && this.collects(parent),
          })
        : open(`it runs in a callback of \`${this.calleeText(parent)}\``);
    }
    if (parent?.type === "Property" && parent.value === value) {
      return this.judgeProperty({ module, node: parent, within });
    }
    const binding = module.holderOf(value);
    if (
      binding !== undefined &&
      (parent?.type === "VariableDeclarator" ||
        value.type === "FunctionDeclaration")
    ) {
      return binding.reassigned
        ? open(`\`${binding.name}\` is reassigned`)
        : this.judgeUses(binding.name, this.usesOf(module, binding), within);
    }
    return open(
      isFunction(node) ? "it runs in a callback" : "it is passed on as a value",
    );
  }

  judgeProperty({
    module,
    node: property,
    within,
  }: Site & { node: Extract<Node, { type: "Property" }> }): Verdict {
    const key = staticPropertyName(property) ?? "a computed key";
    const literal = module.parents.get(property);
    if (literal?.type !== "ObjectExpression") {
      return open("it is a destructuring default");
    }
    const value = this.outermost(module, literal);
    const parent = module.parents.get(value);
    if (parent?.type === "CallExpression" && parent.callee !== value) {
      if (
        parent.arguments.at(0) === value &&
        this.isImported({ module, node: parent.callee }, OWNER_MODULE, OWNERS)
      ) {
        return key === "mutationFn" && property.kind === "init"
          ? COVERED
          : open(`it runs in \`${key}\`, outside the mutation function`);
      }
      if (this.isOwnerNamespace({ module, node: parent.callee })) {
        return open(
          "it reaches the mutation owner through a namespace; import `useResourceMutation` or `resourceMutation` by name",
        );
      }
      // A later key or spread could replace the callback; then it never runs.
      return this.runsCallback({ module, call: parent, argument: value, key })
        ? this.executed({ module, node: parent, within })
        : open(
            `it runs in the \`${key}\` option of \`${this.calleeText(parent)}\``,
          );
    }
    // `export const transport = { open: async () => ... }`: its uses are the
    // `transport.open` reads, as long as the object itself goes nowhere else.
    const binding = module.holderOf(value);
    if (binding === undefined || parent?.type !== "VariableDeclarator") {
      return open(`it runs in the \`${key}\` option`);
    }
    const uses: Use[] = [];
    for (const use of this.usesOf(module, binding)) {
      const object = this.outermost(use.module, use.node);
      const member = use.module.parents.get(object);
      if (
        use.type === "opaque" ||
        member?.type !== "MemberExpression" ||
        member.object !== object ||
        memberKey(member) === undefined
      ) {
        return open(`\`${binding.name}\` is passed on as a value`);
      }
      if (memberKey(member) === key) {
        uses.push({ type: "reference", module: use.module, node: member });
      }
    }
    return this.judgeUses(`${binding.name}.${key}`, uses, within);
  }

  judgeUses(name: string, uses: readonly Use[], within?: Node): Verdict {
    if (uses.length === 0) {
      return open(`\`${name}\` is never called`);
    }
    for (const use of uses) {
      const verdict: Verdict =
        use.type === "opaque"
          ? open("its module is imported or re-exported whole")
          : this.callable({ ...use, within });
      if (!verdict.covered) {
        return open(
          `\`${name}\` at ${this.report(use.module, use.node)}: ${verdict.reason}`,
        );
      }
    }
    return COVERED;
  }
}

type InspectWebWritesOptions = {
  sources: readonly WebSource[];
  /** Test and fixture files: scanned once product code imports them. */
  fixtures?: ReadonlyMap<string, () => string>;
  /** Package modules by import specifier: scanned once a source imports them. */
  packages?: ReadonlyMap<string, WebSource>;
  routes: readonly ServedRoute[];
  /** The auth client's endpoints, one entry a path. */
  authRoutes?: readonly ServedRoute[];
};

/** Every API write of the scanned sources, in source order. */
export const inspectWebWrites = ({
  sources,
  fixtures = new Map(),
  packages = new Map(),
  routes,
  authRoutes = [],
}: InspectWebWritesOptions): WebWrite[] => {
  const scan = new WebWriteScan({ sources, routes, authRoutes });
  const waiting = new Map(
    [...fixtures].map(([file, read]) => [
      canonicalModuleId(file, file),
      { file, read },
    ]),
  );
  // Indexing adds to `imported`, which this loop then also visits.
  for (const id of scan.imported) {
    const fixture = waiting.get(id);
    if (fixture !== undefined) {
      scan.index({ file: fixture.file, text: fixture.read() });
    }
    const shared = packages.get(id);
    if (shared !== undefined) {
      scan.index(shared, id);
    }
  }
  return scan.scan();
};
