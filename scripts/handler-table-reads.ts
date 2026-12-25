// Which schema tables the handler of a route reads.
//
// The route table is composed from source (`mount()` and `routes()`), and each
// route's handler is followed symbol by symbol: a function, constant or object
// member it refers to is read too, across modules. A table counts as read
// where a query selects from it, joins it, loads it through the relational
// query API with its `with` relations, or names it in raw SQL.
//
// Limits: it follows tables, not columns, and says nothing about data outside
// the database (search indexes, object storage, providers).
import { panic } from "better-result";

import { pushEach } from "@stll/collections";

import {
  type CallExpression,
  isTypeSyntax,
  type Node,
  staticPropertyName,
  type TaggedTemplateExpression,
  templateElementText,
  walk,
} from "../packages/scripts/src/syntax-tree";
import {
  API,
  ApiModules,
  calleeName,
  memberOf,
  type Module,
  type RouteHandler,
  routeHandlers,
  type SourceText,
  unwrap,
} from "./handler-modules";

const SCHEMA_DIRECTORY = `${API}db/`;

/** The schema as data: its export names, database names and relations. */
export type SchemaTables = {
  /** Database name of each table and view, by export name. */
  names: ReadonlyMap<string, string>;
  /** By export name of the table, then by relation, the related table. */
  relations: ReadonlyMap<string, ReadonlyMap<string, string>>;
};

export type TableRead = { table: string; file: string; line: number };
export type UnreadableQuery = { reason: string; file: string; line: number };
export type HandlerReads = {
  tables: ReadonlyMap<string, TableRead>;
  unreadable: readonly UnreadableQuery[];
};

/** A declaration, or one member of an object constant (`name.member`). */
type SymbolId = `${string}#${string}`;
type Facts = {
  tables: TableRead[];
  unreadable: UnreadableQuery[];
  uses: Set<SymbolId>;
};

/** Calls that write to the table they are given, or only describe it. */
const NO_READ_CALLEES = new Set([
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
const QUERY_METHODS = new Set(["findFirst", "findMany"]);
/** Set-returning built-ins, which read no table of their own. */
const SQL_FUNCTIONS = new Set([
  "current_setting",
  "current_timestamp",
  "generate_series",
  "json_array_elements",
  "json_each",
  "json_to_recordset",
  "jsonb_array_elements",
  "jsonb_array_elements_text",
  "jsonb_each",
  "jsonb_each_text",
  "jsonb_object_keys",
  "jsonb_to_recordset",
  "jsonb_path_query",
  "lateral",
  "now",
  "regexp_matches",
  "regexp_split_to_table",
  "rows",
  "string_to_table",
  "ts_debug",
  "ts_parse",
  "ts_stat",
  "unnest",
  "values",
]);
const SQL_SOURCE =
  /\b(?:from|join)\s+(?:only\s+|lateral\s+)?(?:"?[a-z_]\w*"?\s*\.\s*)?"?([a-z_]\w*)"?\s*(\()?/giu;
/** `extract(epoch from …)`, `trim(both from …)`, `is distinct from …`. */
const SQL_FROM_IN_EXPRESSION =
  /\b(?:extract|substring|trim|overlay|position)\s*\([^()]*$|\bdistinct\s+$/iu;

/** The argument of `sql.<method>(…)`. */
const sqlCall =
  (method: string) =>
  (input: Node): Node | undefined => {
    const node = unwrap(input);
    return node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      node.callee.object.type === "Identifier" &&
      node.callee.object.name === "sql" &&
      calleeName(node.callee) === method
      ? node.arguments.at(0)
      : undefined;
  };
const rawSql = sqlCall("raw");
const identifierSql = sqlCall("identifier");

type ReaderContext = {
  api: ApiModules;
  schema: SchemaTables;
  /** Export name of each table by its database name. */
  exportNames: ReadonlyMap<string, string>;
  passedThrough: ReadonlySet<string>;
};

/** What one declaration reads itself, and which others it refers to. */
class DeclarationReader {
  readonly facts: Facts = { tables: [], unreadable: [], uses: new Set() };
  private readonly context: ReaderContext;
  private readonly api: ApiModules;
  private readonly file: string;
  private readonly module: Module;

  constructor(context: ReaderContext, file: string) {
    this.context = context;
    this.api = context.api;
    this.file = file;
    this.module =
      context.api.moduleOf(file) ??
      panic(`No source for the API module ${file}`);
  }

  readonly read = (root: Node): Facts => {
    walk(root, (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (isTypeSyntax(node, parent)) {
        return "skip-children";
      }
      if (node.type === "CallExpression") {
        this.readRelationalQuery(node);
        this.readRawSql(node);
        this.readArguments(node);
      }
      if (
        node.type === "TaggedTemplateExpression" &&
        calleeName(node.tag) === "sql"
      ) {
        this.readSqlTemplate(node);
      }
      if (node.type === "Identifier") {
        this.followName(node, parent);
      }
      if (node.type === "ImportExpression") {
        this.followImport(node, ancestors);
      }
      return undefined;
    });
    return this.facts;
  };

  private readonly tableOf = (name: string): string | undefined => {
    const found = this.api.lookup(this.file, name);
    return found !== undefined &&
      found.file.startsWith(SCHEMA_DIRECTORY) &&
      this.context.schema.names.has(found.name)
      ? found.name
      : undefined;
  };
  private readonly lineOf = (node: Node) =>
    this.module.parsed.locate(node.start).line;
  private readonly reads = (table: string, node: Node) => {
    this.facts.tables.push({ table, file: this.file, line: this.lineOf(node) });
  };
  private readonly cannotRead = (reason: string, node: Node) => {
    this.facts.unreadable.push({
      reason,
      file: this.file,
      line: this.lineOf(node),
    });
  };
  private readonly useModule = (target: string) => {
    for (const name of this.api.moduleOf(target)?.declarations.keys() ?? []) {
      const found = this.api.lookup(target, name);
      if (found !== undefined && !this.context.passedThrough.has(found.file)) {
        this.facts.uses.add(`${found.file}#${found.name}`);
      }
    }
  };
  private readonly use = (name: string, member?: string) => {
    const found = this.api.lookup(this.file, name);
    if (
      found === undefined ||
      !found.file.startsWith(API) ||
      this.context.passedThrough.has(found.file) ||
      this.tableOf(name) !== undefined
    ) {
      return;
    }
    const value = unwrap(found.node);
    this.facts.uses.add(
      member !== undefined &&
        value.type === "ObjectExpression" &&
        memberOf(value, member) !== undefined
        ? `${found.file}#${found.name}.${member}`
        : `${found.file}#${found.name}`,
    );
  };

  /** The tables `with` and relation filters load beside `table`. */
  private readonly readRelations = (
    table: string,
    options: Node,
    from: string,
  ) => {
    const value = this.api.valueOf(from, options);
    if (value?.node.type !== "ObjectExpression") {
      this.cannotRead(`the options of a query on ${table}`, options);
      return;
    }
    for (const property of value.node.properties) {
      if (property.type === "SpreadElement") {
        // What a spread adds is read as the constant it names, if it can be.
        const spread = this.api.valueOf(value.file, property.argument);
        if (spread?.node.type === "ObjectExpression") {
          this.readRelations(table, property.argument, value.file);
        }
        continue;
      }
      if (staticPropertyName(property) === "with") {
        this.readWith(table, property.value, value.file);
      }
    }
  };
  private readonly readWith = (table: string, node: Node, from: string) => {
    const value = this.api.valueOf(from, node);
    if (value?.node.type !== "ObjectExpression") {
      this.cannotRead(`the relations of a query on ${table}`, node);
      return;
    }
    for (const property of value.node.properties) {
      if (property.type === "SpreadElement") {
        this.readWith(table, property.argument, value.file);
        continue;
      }
      const relation = staticPropertyName(property);
      const related =
        relation === undefined
          ? undefined
          : this.context.schema.relations.get(table)?.get(relation);
      if (related === undefined) {
        this.cannotRead(
          `the relation ${relation ?? "with a computed name"} of ${table}`,
          node,
        );
        continue;
      }
      this.reads(related, value.file === this.file ? property : node);
      const nested = unwrap(property.value);
      if (nested.type !== "Literal") {
        this.readRelations(related, nested, value.file);
      }
    }
  };

  private readonly readRelationalQuery = (node: CallExpression) => {
    const callee = unwrap(node.callee);
    const method = calleeName(callee);
    if (
      method !== undefined &&
      QUERY_METHODS.has(method) &&
      callee.type === "MemberExpression"
    ) {
      const owner = unwrap(callee.object);
      if (
        owner.type === "MemberExpression" &&
        calleeName(owner.object) === "query"
      ) {
        const table =
          !owner.computed && owner.property.type === "Identifier"
            ? owner.property.name
            : undefined;
        if (table === undefined || !this.context.schema.names.has(table)) {
          this.cannotRead("a relational query on a computed table", node);
        } else {
          this.reads(table, node);
          const options = node.arguments.at(0);
          if (options !== undefined) {
            this.readRelations(table, options, this.file);
          }
        }
      }
    }
  };

  private readonly readRawSql = (node: CallExpression) => {
    const raw = rawSql(node);
    const text = raw && this.api.textOf(this.file, raw, true);
    if (raw !== undefined && text !== undefined) {
      this.readSql(text, node);
    } else if (raw !== undefined && unwrap(raw).type === "Identifier") {
      this.cannotRead("raw SQL handed over by its caller", node);
    }
  };

  private readonly readArguments = (node: CallExpression) => {
    const method = calleeName(node.callee);
    for (const argument of node.arguments) {
      const value = unwrap(argument);
      if (value.type !== "Identifier") {
        continue;
      }
      const table = this.tableOf(value.name);
      if (
        table !== undefined &&
        (method === undefined || !NO_READ_CALLEES.has(method))
      ) {
        this.reads(table, value);
      }
    }
  };

  private readonly readSqlTemplate = (node: TaggedTemplateExpression) => {
    const { quasis, expressions } = node.quasi;
    let text = "";
    for (const [index, quasi] of quasis.entries()) {
      text += templateElementText(quasi);
      const expression = expressions[index];
      if (expression === undefined) {
        continue;
      }
      const value = unwrap(expression);
      const table =
        value.type === "Identifier" ? this.tableOf(value.name) : undefined;
      const named = rawSql(value) ?? identifierSql(value);
      const name = named && this.api.textOf(this.file, named);
      if (
        named !== undefined &&
        name === undefined &&
        /\b(?:from|join)\s*$/iu.test(text)
      ) {
        this.cannotRead("raw SQL that selects from a computed name", node);
      }
      text +=
        table === undefined
          ? ` ${name ?? "?"} `
          : `"${this.context.schema.names.get(table) ?? table}"`;
    }
    this.readSql(text, node);
  };

  private readonly followName = (
    node: Extract<Node, { type: "Identifier" }>,
    parent: Node | undefined,
  ) => {
    // A key or a property name is no reference; a shorthand's value is.
    const isName =
      (parent?.type === "MemberExpression" &&
        parent.property === node &&
        !parent.computed) ||
      ((parent?.type === "Property" ||
        parent?.type === "MethodDefinition" ||
        parent?.type === "PropertyDefinition") &&
        parent.key === node &&
        !parent.computed &&
        parent.value !== node);
    if (!isName) {
      const member =
        parent?.type === "MemberExpression" &&
        parent.object === node &&
        !parent.computed &&
        parent.property.type === "Identifier"
          ? parent.property.name
          : undefined;
      const namespace = this.module.imports.get(node.name);
      if (namespace?.name === "*") {
        if (
          member !== undefined &&
          !this.context.passedThrough.has(namespace.file)
        ) {
          const found = this.api.lookup(namespace.file, member);
          if (
            found !== undefined &&
            !this.context.passedThrough.has(found.file)
          ) {
            this.facts.uses.add(`${found.file}#${found.name}`);
          }
        }
      } else {
        this.use(node.name, member);
      }
    }
  };

  private readonly followImport = (
    node: Extract<Node, { type: "ImportExpression" }>,
    ancestors: readonly Node[],
  ) => {
    if (
      node.source.type !== "Literal" ||
      typeof node.source.value !== "string"
    ) {
      return;
    }
    const target = this.api.resolveModule(this.file, node.source.value);
    const declarator = ancestors.findLast(
      (ancestor) => ancestor.type === "VariableDeclarator",
    );
    if (target === undefined || this.context.passedThrough.has(target)) {
      return;
    }
    if (
      declarator?.type === "VariableDeclarator" &&
      declarator.id.type === "ObjectPattern"
    ) {
      for (const property of declarator.id.properties) {
        const name =
          property.type === "Property"
            ? staticPropertyName({
                computed: property.computed,
                key: property.key,
              })
            : undefined;
        const found =
          name === undefined ? undefined : this.api.lookup(target, name);
        if (
          found !== undefined &&
          !this.context.passedThrough.has(found.file)
        ) {
          this.facts.uses.add(`${found.file}#${found.name}`);
        }
      }
    } else {
      this.useModule(target);
    }
  };

  private readonly readSql = (text: string, node: Node) => {
    const code = text
      .replaceAll(/--[^\n]*/gu, " ")
      .replaceAll(/'(?:[^']|'')*'/gu, " '' ");
    for (const match of code.matchAll(SQL_SOURCE)) {
      const [, name = "", call] = match;
      const before = code.slice(0, match.index);
      if (
        SQL_FROM_IN_EXPRESSION.test(before) ||
        /\bdelete\s+$/iu.test(before)
      ) {
        continue;
      }
      const table = this.context.exportNames.get(name.toLowerCase());
      if (table !== undefined) {
        this.reads(table, node);
      } else if (call !== undefined && !SQL_FUNCTIONS.has(name.toLowerCase())) {
        this.cannotRead(`the SQL function ${name}`, node);
      }
    }
  };
}

type HandlerTableReadsOptions = {
  source: SourceText;
  schema: SchemaTables;
  /**
   * Modules a handler passes through that decide who may call it, or record
   * that it was called: what they read is no part of the answer.
   */
  passedThrough: ReadonlySet<string>;
};

export const createHandlerTableReads = ({
  source,
  schema,
  passedThrough,
}: HandlerTableReadsOptions) => {
  const api = new ApiModules(source);
  const context: ReaderContext = {
    api,
    schema,
    passedThrough,
    exportNames: new Map(
      [...schema.names].map(([exported, name]) => [name, exported]),
    ),
  };
  const factsById = new Map<SymbolId, Facts>();
  const factsOf = (id: SymbolId): Facts => {
    const known = factsById.get(id);
    if (known !== undefined) {
      return known;
    }
    const separator = id.indexOf("#");
    const file = id.slice(0, separator);
    const [name = "", member] = id.slice(separator + 1).split(".");
    const declared = api.moduleOf(file)?.declarations.get(name);
    const owner = declared && unwrap(declared);
    const node =
      member !== undefined && owner?.type === "ObjectExpression"
        ? memberOf(owner, member)
        : declared;
    const facts = new DeclarationReader(context, file).read(
      node ?? panic(`The API symbol ${id} has no declaration`),
    );
    factsById.set(id, facts);
    return facts;
  };

  /** What the handler and everything it refers to read. */
  const readsOf = ({ file, node }: RouteHandler): HandlerReads => {
    const tables = new Map<string, TableRead>();
    const unreadable: UnreadableQuery[] = [];
    const seen = new Set<SymbolId>();
    const take = (facts: Facts) => {
      for (const read of facts.tables) {
        if (!tables.has(read.table)) {
          tables.set(read.table, read);
        }
      }
      pushEach(unreadable, facts.unreadable);
      for (const used of facts.uses) {
        seen.add(used);
      }
    };
    take(new DeclarationReader(context, file).read(node));
    for (const id of seen) {
      take(factsOf(id));
    }
    return { tables, unreadable };
  };

  return { readsOf, routeHandlers: () => routeHandlers(api) };
};
