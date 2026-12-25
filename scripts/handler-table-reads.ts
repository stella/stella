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
  type TemplateLiteral,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { attributedPeople, PERSON_COLUMNS } from "./attributed-people";
import {
  API,
  ApiModules,
  calleeName,
  memberOf,
  type Module,
  NO_READ_CALLEES,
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
  /** The body of each stored function, by its database name. */
  functions: ReadonlyMap<string, string>;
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
  /\b(?:from|join|update|using)\s+(?:only\s+|lateral\s+)?(?:"?[a-z_]\w*"?\s*\.\s*)?"?([a-z_]\w*)"?\s*(\()?/giu;
/** `extract(epoch from …)`, `trim(both from …)`, `is distinct from …`. */
const SQL_FROM_IN_EXPRESSION =
  /\b(?:extract|substring|trim|overlay|position)\s*\([^()]*$|\bdistinct\s+$/iu;

/** A text that ends where a table, a view or a function is named next. */
const SQL_SOURCE_NEXT =
  /\b(?:from|join|update|using)\s+(?:only\s+|lateral\s+)?$/iu;
/**
 * A text outside the `sql` tag that is a statement or a part of one: what
 * `sql.raw()` is handed was written somewhere, and is read there.
 */
const SQL_TEXT =
  /\bselect\b[^]*\bfrom\b|\bjoin\b[^]*\bon\b|\bupdate\b[^]*\bset\b|^\s*from\s/iu;
/** Where a value was put into a text; no name of SQL holds it. */
const HOLE = "?";

/** The texts a parameter may hold, when its type lists them. */
const listedTexts = (type: Node | undefined): string[] | undefined => {
  if (type?.type === "TSUnionType") {
    const texts = type.types.map(listedTexts);
    return texts.includes(undefined)
      ? undefined
      : texts.flatMap((each) => each ?? []);
  }
  return type?.type === "TSLiteralType" &&
    type.literal.type === "Literal" &&
    typeof type.literal.value === "string"
    ? [type.literal.value]
    : undefined;
};

/**
 * The template a text is written as: itself, one tagged `String.raw`, or the
 * one each item of a list is put into (`list.map((item) => `…`).join(", ")`).
 */
const writtenTemplate = (node: Node): TemplateLiteral | undefined => {
  if (node.type === "TemplateLiteral") {
    return node;
  }
  if (node.type === "TaggedTemplateExpression") {
    return node.tag.type === "MemberExpression" &&
      node.tag.object.type === "Identifier" &&
      node.tag.object.name === "String" &&
      calleeName(node.tag) === "raw"
      ? node.quasi
      : undefined;
  }
  if (
    node.type !== "CallExpression" ||
    calleeName(node.callee) !== "join" ||
    node.callee.type !== "MemberExpression" ||
    node.arguments.at(0)?.type !== "Literal"
  ) {
    return undefined;
  }
  const items = unwrap(node.callee.object);
  const write =
    items.type === "CallExpression" && calleeName(items.callee) === "map"
      ? items.arguments.at(0)
      : undefined;
  return write?.type === "ArrowFunctionExpression" &&
    write.body.type === "TemplateLiteral"
    ? write.body
    : undefined;
};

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

/**
 * What a declaration takes from another one that reads more than it asks for.
 * It stands only while the first returns a set of names and nothing else.
 */
export type NamesTaken = { by: SymbolId; from: SymbolId };

/** `ReadonlySet<string>`, and no promise of it: nothing in it was read. */
const returnsNames = (node: Node | undefined): boolean => {
  const value = node && unwrap(node);
  const type =
    value?.type === "ArrowFunctionExpression"
      ? value.returnType?.typeAnnotation
      : undefined;
  return (
    type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    type.typeName.name === "ReadonlySet" &&
    type.typeArguments?.params.length === 1 &&
    type.typeArguments.params[0]?.type === "TSStringKeyword"
  );
};

type ReaderContext = {
  api: ApiModules;
  schema: SchemaTables;
  /** Export name of each table by its database name. */
  exportNames: ReadonlyMap<string, string>;
  passedThrough: ReadonlySet<string>;
  peopleChecks: ReadonlySet<SymbolId>;
  namesTaken: readonly NamesTaken[];
  readAs: TablesReadAs;
};

type InsertedTextOptions = {
  expression: Node;
  /** The text of the template up to it. */
  before: string;
  ancestors: readonly Node[];
};

type ReadsOptions = {
  /** How a relational query says it reads people; others are looked at whole. */
  people?: "attributed" | "listed";
};

/** By module, the table that stands for another one it reads. */
type TablesReadAs = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** What one declaration reads itself, and which others it refers to. */
class DeclarationReader {
  readonly facts: Facts = { tables: [], unreadable: [], uses: new Set() };
  private readonly context: ReaderContext;
  private readonly api: ApiModules;
  private readonly file: string;
  private readonly module: Module;
  /** Reads of people by a relational query that lists them. */
  private readonly listed = new Set<TableRead>();
  /** The declaration whose names are all this one takes. */
  private namesFrom: SymbolId | undefined;

  constructor(context: ReaderContext, file: string) {
    this.context = context;
    this.api = context.api;
    this.file = file;
    this.module =
      context.api.moduleOf(file) ??
      panic(`No source for the API module ${file}`);
  }

  /** Reads the declaration `id`, or a handler, which has no name to know. */
  readonly read = (root: Node, id?: SymbolId): Facts => {
    this.namesFrom = returnsNames(root)
      ? this.context.namesTaken.find(({ by }) => by === id)?.from
      : undefined;
    walk(root, (node, ancestors) => {
      const parent = ancestors.at(-1);
      if (isTypeSyntax(node, parent)) {
        return "skip-children";
      }
      if (node.type === "CallExpression") {
        this.readRelationalQuery(node);
        this.readRawSql(node, ancestors);
        this.readArguments(node);
      }
      if (
        node.type === "TaggedTemplateExpression" &&
        calleeName(node.tag) === "sql"
      ) {
        this.readSqlTemplate(node, ancestors);
      } else if (
        node.type === "TemplateLiteral" &&
        parent?.type !== "TaggedTemplateExpression"
      ) {
        const outline = node.quasis.map(templateElementText).join(HOLE);
        if (SQL_TEXT.test(outline)) {
          this.readSql(this.textWithHoles(node, ancestors), node);
        }
      }
      if (node.type === "Literal" && typeof node.value === "string") {
        this.readText(node.value, node);
      }
      if (node.type === "Identifier") {
        this.followName(node, parent);
      }
      if (node.type === "ImportExpression") {
        this.followImport(node, ancestors);
      }
      return undefined;
    });
    if (id !== undefined && this.context.peopleChecks.has(id)) {
      this.facts.tables = this.facts.tables.filter(
        ({ table }) => !PERSON_COLUMNS.has(table),
      );
    } else if (!this.file.startsWith(SCHEMA_DIRECTORY)) {
      // The schema lists its tables; it queries none.
      this.settlePeople(root);
    }
    return this.facts;
  };

  /** Leaves out people a query only names, and adds what it reads unseen. */
  private readonly settlePeople = (root: Node) => {
    const { attributed, read } = attributedPeople({
      root,
      tableOf: this.tableOf,
    });
    this.facts.tables = this.facts.tables.filter(
      (found) => !attributed.has(found.table) || this.listed.has(found),
    );
    for (const [table, node] of read) {
      if (!this.facts.tables.some((found) => found.table === table)) {
        this.reads(table, node);
      }
    }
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
  private readonly reads = (
    table: string,
    node: Node,
    { people }: ReadsOptions = {},
  ) => {
    if (people === "attributed") {
      return;
    }
    const read = {
      table: this.context.readAs.get(this.file)?.get(table) ?? table,
      file: this.file,
      line: this.lineOf(node),
    };
    this.facts.tables.push(read);
    if (people === "listed") {
      this.listed.add(read);
    }
  };
  private readonly follow = (id: SymbolId) => {
    const file = id.slice(0, id.indexOf("#"));
    const { passedThrough } = this.context;
    if (
      id !== this.namesFrom &&
      file.startsWith(API) &&
      !passedThrough.has(file) &&
      !passedThrough.has(id)
    ) {
      this.facts.uses.add(id);
    }
  };
  private readonly cannotRead = (reason: string, node: Node) => {
    const { unreadable } = this.facts;
    const line = this.lineOf(node);
    // A raw template is met as a template and as what `sql.raw` is handed.
    if (!unreadable.some((one) => one.reason === reason && one.line === line)) {
      unreadable.push({ reason, file: this.file, line });
    }
  };
  private readonly useModule = (target: string) => {
    for (const name of this.api.moduleOf(target)?.declarations.keys() ?? []) {
      const found = this.api.lookup(target, name);
      if (found !== undefined) {
        this.follow(`${found.file}#${found.name}`);
      }
    }
  };
  private readonly use = (name: string, member?: string) => {
    const found = this.api.lookup(this.file, name);
    if (found === undefined || this.tableOf(name) !== undefined) {
      return;
    }
    const value = unwrap(found.node);
    const id: SymbolId = `${found.file}#${found.name}`;
    if (
      member !== undefined &&
      value.type === "ObjectExpression" &&
      memberOf(value, member) !== undefined &&
      !this.context.passedThrough.has(id)
    ) {
      this.follow(`${id}.${member}`);
    } else {
      this.follow(id);
    }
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
      const nested = unwrap(property.value);
      this.reads(related, value.file === this.file ? property : node, {
        // Members of a matter are people it lists.
        people:
          table !== "workspaceMembers" &&
          this.selectsPersonOnly(related, nested, value.file)
            ? "attributed"
            : "listed",
      });
      if (nested.type !== "Literal") {
        this.readRelations(related, nested, value.file);
      }
    }
  };

  /** Whether the options of a relational query select who a person is. */
  private readonly selectsPersonOnly = (
    table: string,
    options: Node,
    from: string,
  ): boolean => {
    const allowed = PERSON_COLUMNS.get(table);
    const value = this.api.valueOf(from, options);
    const columns =
      value?.node.type === "ObjectExpression"
        ? memberOf(value.node, "columns")
        : undefined;
    const listed = value && columns && this.api.valueOf(value.file, columns);
    return (
      allowed !== undefined &&
      listed?.node.type === "ObjectExpression" &&
      listed.node.properties.every(
        (property) =>
          property.type === "Property" &&
          allowed.has(staticPropertyName(property) ?? ""),
      )
    );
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
          const options = node.arguments.at(0);
          const where =
            options?.type === "ObjectExpression"
              ? memberOf(options, "where")
              : undefined;
          this.reads(table, node, {
            people:
              options !== undefined &&
              where?.type === "ObjectExpression" &&
              memberOf(where, "id") !== undefined &&
              this.selectsPersonOnly(table, options, this.file)
                ? "attributed"
                : "listed",
          });
          if (options !== undefined) {
            this.readRelations(table, options, this.file);
          }
        }
      }
    }
  };

  private readonly readRawSql = (
    node: CallExpression,
    ancestors: readonly Node[],
  ) => {
    const raw = rawSql(node);
    if (raw === undefined) {
      return;
    }
    const text = this.api.textOf(this.file, raw);
    const value = unwrap(raw);
    const template = writtenTemplate(value);
    if (text !== undefined) {
      this.readSql(text, node);
    } else if (template !== undefined) {
      this.readSql(this.textWithHoles(template, ancestors), node);
    } else if (!this.isInSql(ancestors) && !this.isNumber(value, ancestors)) {
      // In a template, what stands before it says whether it names a table.
      this.cannotRead("raw SQL it is handed", node);
    }
  };

  /** `String(value)` of a parameter typed as a number. */
  private readonly isNumber = (
    node: Node,
    ancestors: readonly Node[],
  ): boolean => {
    const value =
      node.type === "CallExpression" && calleeName(node.callee) === "String"
        ? node.arguments.at(0)
        : undefined;
    return (
      value?.type === "Identifier" &&
      this.parameterType(value.name, ancestors)?.type === "TSNumberKeyword"
    );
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

  /** The type of a parameter, where a function around the use names it. */
  private readonly parameterType = (
    name: string,
    ancestors: readonly Node[],
  ): Node | undefined => {
    for (const scope of ancestors.toReversed()) {
      if (
        scope.type !== "ArrowFunctionExpression" &&
        scope.type !== "FunctionExpression" &&
        scope.type !== "FunctionDeclaration"
      ) {
        continue;
      }
      for (const parameter of scope.params) {
        if (parameter.type === "Identifier" && parameter.name === name) {
          return parameter.typeAnnotation?.typeAnnotation;
        }
      }
    }
    return undefined;
  };

  /**
   * A template as one text for each a value in it may hold. What a source is
   * named by must be known; any other value leaves a hole.
   */
  private readonly textWithHoles = (
    { quasis, expressions }: TemplateLiteral,
    ancestors: readonly Node[],
  ): string => {
    let text = "";
    for (const [index, quasi] of quasis.entries()) {
      text += templateElementText(quasi);
      const expression = expressions[index];
      if (expression !== undefined) {
        text += this.insertedText({ expression, before: text, ancestors });
      }
    }
    return text;
  };

  private readonly insertedText = ({
    expression,
    before,
    ancestors,
  }: InsertedTextOptions): string => {
    const value = unwrap(expression);
    const table =
      value.type === "Identifier" ? this.tableOf(value.name) : undefined;
    if (table !== undefined) {
      return `"${this.context.schema.names.get(table) ?? table}"`;
    }
    const raw = rawSql(value);
    const named = raw ?? identifierSql(value) ?? value;
    const text = this.api.textOf(this.file, named);
    if (text !== undefined) {
      return ` ${text} `;
    }
    if (!SQL_SOURCE_NEXT.test(before)) {
      return ` ${HOLE} `;
    }
    const held = unwrap(named);
    const texts =
      held.type === "Identifier"
        ? listedTexts(this.parameterType(held.name, ancestors))
        : undefined;
    if (texts === undefined) {
      // A fragment built with `sql` is read where it is built.
      const isTagged = ancestors.at(-1)?.type === "TaggedTemplateExpression";
      if (raw !== undefined || named !== value || !isTagged) {
        this.cannotRead(
          "raw SQL that selects from a computed name",
          expression,
        );
      }
      return ` ${HOLE} `;
    }
    // Each of them is read; the statement goes on after the last.
    return ` ${texts.join(" join ")} `;
  };

  private readonly isInSql = (ancestors: readonly Node[]): boolean =>
    ancestors.some(
      (ancestor) =>
        ancestor.type === "TaggedTemplateExpression" &&
        calleeName(ancestor.tag) === "sql",
    );

  private readonly readSqlTemplate = (
    node: TaggedTemplateExpression,
    ancestors: readonly Node[],
  ) => {
    this.readSql(this.textWithHoles(node.quasi, [...ancestors, node]), node);
  };

  /** A text that no `sql` tag marks: read when it is SQL. */
  private readonly readText = (text: string, node: Node) => {
    if (SQL_TEXT.test(text)) {
      this.readSql(text, node);
    }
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
        const found =
          member === undefined
            ? undefined
            : this.api.lookup(namespace.file, member);
        if (found !== undefined) {
          this.follow(`${found.file}#${found.name}`);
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
    if (target === undefined) {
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
        if (found !== undefined) {
          this.follow(`${found.file}#${found.name}`);
        }
      }
    } else {
      this.useModule(target);
    }
  };

  private readonly readSql = (
    text: string,
    node: Node,
    inFunctions: ReadonlySet<string> = new Set(),
  ) => {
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
        const body = this.context.schema.functions.get(name.toLowerCase());
        if (body === undefined) {
          this.cannotRead(`the SQL function ${name}`, node);
        } else if (!inFunctions.has(name)) {
          this.readSql(body, node, new Set([...inFunctions, name]));
        }
      }
    }
  };
}

type HandlerTableReadsOptions = {
  source: SourceText;
  schema: SchemaTables;
  /**
   * Modules, or declarations of one (`file#name`), a handler passes through
   * whose reads are no part of its answer.
   */
  passedThrough: ReadonlySet<string>;
  /**
   * Declarations (`file#name`) that read people to decide what somebody may
   * see, or to name them, in a form this cannot tell from a list of people.
   * Any other table they read counts.
   */
  peopleChecks: ReadonlySet<SymbolId>;
  namesTaken: readonly NamesTaken[];
  readAs: TablesReadAs;
};

export const createHandlerTableReads = ({
  source,
  schema,
  passedThrough,
  peopleChecks,
  namesTaken,
  readAs,
}: HandlerTableReadsOptions) => {
  const api = new ApiModules(source);
  const context: ReaderContext = {
    api,
    schema,
    passedThrough,
    peopleChecks,
    namesTaken,
    readAs,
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
      id,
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

  /** Names given above that no module declares any more. */
  const undeclared = (): string[] =>
    [
      ...passedThrough,
      ...peopleChecks,
      ...namesTaken.flatMap(({ by, from }) => [by, from]),
      ...readAs.keys(),
    ].filter((id) => {
      const [file = "", name] = id.split("#");
      const declarations = api.moduleOf(file)?.declarations;
      return (
        declarations === undefined ||
        (name !== undefined && !declarations.has(name))
      );
    });

  return { readsOf, undeclared, routeHandlers: () => routeHandlers(api) };
};
