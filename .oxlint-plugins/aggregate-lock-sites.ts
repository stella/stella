import {
  locator,
  type Node,
  type ParsedSource,
  parseSource,
  type TemplateLiteral,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import { sha256Hex } from "../packages/sha256/src/node.ts";

export const AGGREGATE_LOCK_OWNER = "apps/api/src/lib/db/aggregate-lock.ts";
export const AGGREGATE_LOCK_OWNER_FILES: ReadonlySet<string> = new Set([
  AGGREGATE_LOCK_OWNER,
  "apps/api/src/lib/db/aggregate-lock/corpus-projection.ts",
  "apps/api/src/lib/db/aggregate-lock/invoice-transition-source.ts",
  "apps/api/src/lib/db/aggregate-lock/pending-row-locks.ts",
]);
export const aggregateLockSourceIncluded = (file: string) =>
  /\.(?:[cm]?ts|tsx|[cm]?js|jsx|sql)$/u.test(file) &&
  !AGGREGATE_LOCK_OWNER_FILES.has(file) &&
  // Host-local database cluster provisioning has no tenant aggregate transaction.
  file !== "packages/scripts/src/dev-postgres-lock.ts" &&
  !file.startsWith("apps/api/drizzle/") &&
  !/\.(?:test|fixture)\.|\/(?:__tests__|__fixtures__|fixtures|tests)\//u.test(
    file,
  ) &&
  file !== ".oxlint-plugins/aggregate-lock-sites.ts";
/**
 * What a row-locking clause locks, as its site spells it: each relation is a
 * table's SQL name or the source expression naming its Drizzle table.
 * `unwritten` when the site does not spell the relation out (a SQL fragment
 * completed elsewhere, a query held in a variable).
 */
type RowLockTarget =
  { type: "relations"; relations: readonly string[] } | { type: "unwritten" };
/**
 * Why a row lock cannot deadlock with another taking the same rows: it takes
 * them in a stated order, it takes one, or it never waits for one.
 * `unordered` when its site shows none of these.
 */
type RowLockOrder = "ordered" | "single-row" | "skip-locked" | "unordered";
/** A column an order sorts by first, with the relation name written before it. */
type RowLockKey = { relation: string | null; column: string };
type RowLockOrdering = {
  order: RowLockOrder;
  /** Absent when nothing is ordered, or not by a plain ascending column. */
  key?: RowLockKey;
};
export type AggregateLockSite = {
  file: string;
  line: number;
  fingerprint: string;
  primitive: string;
  /** Set exactly on row-locking clauses (FOR UPDATE, FOR SHARE and kin). */
  rowLock?: RowLockTarget;
  /** Set with `rowLock`. */
  rowLockOrder?: RowLockOrder;
  /** What an `ordered` row lock sorts by first; see `RowLockOrdering`. */
  rowLockKey?: RowLockKey;
};
export type AggregateLockBaselineRow = {
  file: string;
  fingerprint: string;
  count: number;
  reason: string;
  /**
   * The role whose transactions take this row lock, when it is not the
   * application role: a role in the privilege census, or `owner`.
   */
  holder?: string | undefined;
};

const maskSqlLiteralsAndComments = (text: string) =>
  text.replace(
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:(?:'')|[^'])*'|"(?:(?:"")|[^"])*"/gu,
    (part) =>
      /^"pg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?"$/iu.test(
        part,
      )
        ? part.replaceAll('"', " ")
        : part.replace(/[^\n]/gu, " "),
  );
const sqlLocks = (text: string, context: "sql" | "unknown" = "unknown") => {
  const masked = maskSqlLiteralsAndComments(text);
  const matches = [
    ...masked.matchAll(
      /\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?\s*\(|\bLOCK\s+TABLE\b|\bFOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b|\bROLLBACK\s+TO(?:\s+SAVEPOINT)?\b|\bRELEASE(?:\s+SAVEPOINT)?\b|\bSAVEPOINT\b/giu,
    ),
  ];
  return matches.filter((match) => {
    if (/^RELEASE$/iu.test(match[0]) && context === "unknown") {
      return false;
    }
    const start = masked.lastIndexOf(";", match.index) + 1;
    if (/^(?:SAVEPOINT|RELEASE|ROLLBACK)\b/iu.test(match[0])) {
      return (
        masked.slice(start, match.index).trim().length === 0 &&
        /^\s+\S/u.test(text.slice(match.index + match[0].length))
      );
    }
    // Outside a known SQL context, decide by what FOLLOWS the clause. In valid
    // SQL a row-lock clause is followed only by the end of the text, `;`, `)`,
    // `,`, a placeholder, `OF <table>`, NOWAIT, SKIP LOCKED, LIMIT, OFFSET,
    // FETCH or another locking clause. Lower-case wording followed by anything
    // else is prose ("metadata for update notifications"); a real clause
    // followed by such a word would not parse. Upper-case clauses always count.
    const after = masked.slice(match.index + match[0].length).trimStart();
    if (
      /^FOR\s/iu.test(match[0]) &&
      context === "unknown" &&
      match[0] !== match[0].toUpperCase() &&
      !/^(?:$|[;),$]|\$\{|(?:OF|NOWAIT|SKIP|LIMIT|OFFSET|FETCH|FOR)\b)/iu.test(
        after,
      )
    ) {
      return false;
    }
    if (!/^FOR\s+UPDATE$/iu.test(match[0])) {
      return true;
    }
    return !/\bCREATE\s+POLICY\b/iu.test(masked.slice(start, match.index));
  });
};
const UNWRITTEN: RowLockTarget = { type: "unwritten" };
const PLACEHOLDER = `\${expression}`;
const SQL_RELATION = String.raw`(?:\$\{expression\}|(?:"?[A-Za-z_]\w*"?\.)?"?[A-Za-z_]\w*"?)`;
const SQL_RELATION_END = String.raw`(?![\w"(.]|\s+\()`;
// An alias is any word after a relation that is not the next clause's keyword.
const SQL_ALIAS = String.raw`(?!(?:WHERE|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|LATERAL|ON|USING|ORDER|GROUP|HAVING|WINDOW|LIMIT|OFFSET|FETCH|FOR|UNION|INTERSECT|EXCEPT|TABLESAMPLE|RETURNING)\b)[A-Za-z_]\w*`;
// Comments and string literals blanked to the same length; quoted
// identifiers stay, since they name relations.
const blankSqlTrivia = (text: string) =>
  text.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/gu, (part) =>
    part.replace(/[^\n]/gu, " "),
  );
type SqlRowLockOptions = {
  before: string;
  /** The locking clause as written. */
  clause: string;
  after: string;
  /** What each placeholder of the whole text stands for, in order. */
  expressions: readonly string[];
};
type SqlRowLock = {
  target: RowLockTarget;
  /** The other names the statement gives its relations, in lower case. */
  aliases: ReadonlyMap<string, string>;
  /** How many relations the statement reads, locked or not. */
  reads: number;
};
const UNREAD: SqlRowLock = { target: UNWRITTEN, aliases: new Map(), reads: 0 };
/**
 * The relations a SQL row-locking clause locks: its `OF` list, or else every
 * relation its statement reads FROM or JOINs before it, subqueries included,
 * since PostgreSQL locks those too. Over-reading a WHERE subquery's relation
 * only makes the privilege check stricter.
 */
const sqlRowLock = ({
  before: textBefore,
  clause,
  after: textAfter,
  expressions,
}: SqlRowLockOptions): SqlRowLock => {
  const clean = blankSqlTrivia(`${textBefore}${clause}${textAfter}`);
  const clauseStart = textBefore.length;
  const clauseEnd = clauseStart + clause.length;
  const start = clean.lastIndexOf(";", clauseStart) + 1;
  const statementEnd = clean.indexOf(";", clauseStart);
  const before = clean.slice(start, clauseStart);
  const after = clean.slice(
    clauseEnd,
    statementEnd === -1 ? clean.length : statementEnd,
  );
  const name = (token: string, offset: number) =>
    token === PLACEHOLDER
      ? expressions.at(clean.slice(0, offset).split(PLACEHOLDER).length - 1)
      : token.replaceAll('"', "").replace(/^public\./iu, "");
  const ctes = new Set(
    [
      ...before.matchAll(
        /\b([A-Za-z_]\w*)\s+AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/giu,
      ),
    ].map((match) => match[1]?.toLowerCase()),
  );
  const aliases = new Map<string, string>();
  const relations: string[] = [];
  for (const match of before.matchAll(
    new RegExp(
      String.raw`\b(?:FROM|JOIN)\s+(?:ONLY\s+)?(${SQL_RELATION})${SQL_RELATION_END}(?:\s+(?:AS\s+)?(${SQL_ALIAS}))?`,
      "giu",
    ),
  )) {
    const token = match[1] ?? "";
    const relation = name(token, start + match.index + match[0].indexOf(token));
    if (relation === undefined) {
      return UNREAD;
    }
    const alias = match[2];
    // A comma-separated FROM list names relations this reading skips.
    if (/^\s*,/u.test(before.slice(match.index + match[0].length))) {
      return UNREAD;
    }
    if (ctes.has(relation.toLowerCase())) {
      continue;
    }
    relations.push(relation);
    if (alias !== undefined) {
      aliases.set(alias.toLowerCase(), relation);
    }
  }
  const of = new RegExp(
    String.raw`^\s+OF\s+(${SQL_RELATION}(?:\s*,\s*${SQL_RELATION})*)`,
    "iu",
  ).exec(after);
  if (of?.[1] !== undefined) {
    const listStart = clauseEnd + of[0].indexOf(of[1]);
    const named: string[] = [];
    for (const item of of[1].matchAll(new RegExp(SQL_RELATION, "gu"))) {
      const relation = name(item[0], listStart + item.index);
      if (relation === undefined) {
        return UNREAD;
      }
      named.push(aliases.get(relation.toLowerCase()) ?? relation);
    }
    return {
      target: { type: "relations", relations: named },
      aliases,
      reads: relations.length,
    };
  }
  return relations.length === 0
    ? UNREAD
    : {
        target: { type: "relations", relations },
        aliases,
        reads: relations.length,
      };
};
/**
 * The text on the nesting level a scan starts on, from the text's end
 * (`before` a clause) or its start (`after` it), up to the end of the query:
 * a nested group reads as `()`, so an ORDER BY inside one (a subquery, an
 * aggregate, a window) is not the query's own.
 */
const ownLevel = (text: string, side: "before" | "after"): string => {
  const [opens, closes] = side === "before" ? [")", "("] : ["(", ")"];
  const level: string[] = [];
  let depth = 0;
  for (let offset = 0; offset < text.length; offset += 1) {
    const character = text.charAt(
      side === "before" ? text.length - 1 - offset : offset,
    );
    if (character === opens) {
      depth += 1;
      level.push(" () ");
      continue;
    }
    if (character === closes) {
      if (depth === 0) {
        break;
      }
      depth -= 1;
      continue;
    }
    if (depth > 0) {
      continue;
    }
    if (character === ";") {
      break;
    }
    level.push(character);
  }
  return (side === "before" ? level.toReversed() : level).join("");
};
const SQL_SKIPS_LOCKED = new RegExp(
  String.raw`^\s*(?:OF\s+${SQL_RELATION}(?:\s*,\s*${SQL_RELATION})*\s+)?SKIP\s+LOCKED\b`,
  "iu",
);
// A longer expression that starts with 1 (`1 + n`) states no single row.
const SQL_SINGLE_ROW = /\bLIMIT\s+1(?=\s*(?:$|(?:OFFSET|FOR)\b))/iu;
// PostgreSQL also locks the rows an offset skips; only a literal zero skips none.
const SQL_SKIPS_ROWS = /\bOFFSET\b(?!\s+0(?=\s*(?:$|(?:LIMIT|FETCH|FOR)\b)))/iu;
/** A WHERE that matches a row by an alternative may find it by another key. */
const SQL_ALTERNATIVE = /\bOR\b/iu;
/** A relation the query reads from a group of its own, as `ownLevel` spells it. */
const SQL_DERIVED_RELATION = /\b(?:FROM|JOIN)\s+(?:LATERAL\s+)?\(\)/iu;
const SQL_NAMES_LOCKED = /^\s*OF\s/iu;
/** What stands before and after a locking clause. */
type SqlClauseText = { before: string; after: string };
const SQL_ORDERS = /\bORDER\s+BY\b/iu;
// A longer expression, a placeholder or a descending key is no plain column.
const SQL_FIRST_ORDER_KEY =
  /\bORDER\s+BY\s+(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)(?:\s+ASC)?\s*(?=$|,|(?:LIMIT|OFFSET|FETCH|FOR)\b)/iu;
/** The order a query states on its own level, or null when it states none. */
const sqlOrdering = (query: string): RowLockOrdering | null => {
  if (!SQL_ORDERS.test(query)) {
    return null;
  }
  const match = SQL_FIRST_ORDER_KEY.exec(query);
  const column = match?.[2];
  const relation = match?.[1] ?? null;
  // `expression AS id ... ORDER BY id` sorts by the expression.
  const isRenamed =
    relation === null &&
    column !== undefined &&
    new RegExp(String.raw`\bAS\s+${column}\b`, "iu").test(query);
  return column === undefined || isRenamed
    ? { order: "ordered" }
    : { order: "ordered", key: { relation, column } };
};
/** Where the group `text` ends inside of opens, or -1 outside any. */
const openingOf = (text: string): number => {
  let depth = 0;
  for (let offset = text.length - 1; offset >= 0; offset -= 1) {
    const character = text.charAt(offset);
    if (character === ")") {
      depth += 1;
    } else if (character === "(") {
      if (depth === 0) {
        return offset;
      }
      depth -= 1;
    }
  }
  return -1;
};
/**
 * The order a LATERAL subquery that locks one row a time takes them in: that
 * of the query it repeats for, which has to read a CTE with an order of its
 * own. The CTE has to be `MATERIALIZED`: PostgreSQL may fold any other into
 * the outer query and read it in another order. The order is the locked
 * relation's when the subquery finds its row by the CTE's key.
 */
const lateralRowLockOrdering = (
  outer: string,
  query: string,
): RowLockOrdering => {
  const from = new RegExp(
    String.raw`\bFROM\s+([A-Za-z_]\w*)\b(?:\s+(?:AS\s+)?(${SQL_ALIAS}))?`,
    "iu",
  ).exec(ownLevel(outer, "before"));
  const source = from?.[1];
  const declared =
    source === undefined
      ? null
      : new RegExp(String.raw`\b${source}\s+AS\s+MATERIALIZED\s*\(`, "iu").exec(
          outer,
        );
  if (source === undefined || declared === null) {
    return { order: "unordered" };
  }
  const repeated = sqlOrdering(
    ownLevel(outer.slice(declared.index + declared[0].length), "after"),
  );
  // Every row the lookup finds must be found by the page's key.
  if (repeated?.key === undefined || SQL_ALTERNATIVE.test(query)) {
    return { order: "unordered" };
  }
  const found = new RegExp(
    String.raw`\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*=\s*${from?.[2] ?? source}\.${repeated.key.column}\b`,
    "iu",
  ).exec(query);
  const relation = found?.[1];
  const column = found?.[2];
  return relation === undefined || column === undefined
    ? { order: "unordered" }
    : { order: "ordered", key: { relation, column } };
};
const sqlRowLockOrdering = ({
  before,
  after,
}: SqlClauseText): RowLockOrdering => {
  const masked = maskSqlLiteralsAndComments(before);
  const query = ownLevel(masked, "before");
  const rest = ownLevel(maskSqlLiteralsAndComments(after), "after");
  if (SQL_SKIPS_LOCKED.test(rest)) {
    return { order: "skip-locked" };
  }
  // PostgreSQL locks a subquery's rows as the subquery returns them, before
  // the outer query sorts or limits; an OF list names the relations instead.
  if (SQL_DERIVED_RELATION.test(query) && !SQL_NAMES_LOCKED.test(rest)) {
    return { order: "unordered" };
  }
  // PostgreSQL also accepts LIMIT after the locking clause.
  const isSingleRow =
    (SQL_SINGLE_ROW.test(query) || SQL_SINGLE_ROW.test(rest)) &&
    !SQL_SKIPS_ROWS.test(query) &&
    !SQL_SKIPS_ROWS.test(rest);
  const opening = openingOf(masked);
  const outer = opening === -1 ? "" : masked.slice(0, opening);
  if (/\bLATERAL\s*$/iu.test(outer)) {
    return isSingleRow
      ? lateralRowLockOrdering(outer, query)
      : { order: "unordered" };
  }
  return (
    sqlOrdering(query) ?? { order: isSingleRow ? "single-row" : "unordered" }
  );
};
/** What a SQL row-locking clause locks, and in which order of which table. */
const readSqlRowLock = (
  options: SqlRowLockOptions,
): { rowLock: RowLockTarget; rowLockOrdering: RowLockOrdering } => {
  const { target, aliases, reads } = sqlRowLock(options);
  const { order, key } = sqlRowLockOrdering(options);
  if (key === undefined) {
    return { rowLock: target, rowLockOrdering: { order } };
  }
  // A bare column is the table's own only where the statement reads one
  // table: with more, it may be another relation's output column.
  const sole =
    reads === 1 && target.type === "relations" && target.relations.length === 1
      ? (target.relations[0] ?? null)
      : null;
  const relation =
    key.relation === null
      ? sole
      : (aliases.get(key.relation.toLowerCase()) ?? key.relation);
  return {
    rowLock: target,
    rowLockOrdering: { order, key: { relation, column: key.column } },
  };
};
type SqlClauseContext = SqlClauseText & {
  /** The substitutions each side's placeholders stand for, in order. */
  expressionsBefore: readonly Node[];
  expressionsAfter: readonly Node[];
};
const NO_ENCLOSING_SQL: SqlClauseContext = {
  before: "",
  after: "",
  expressionsBefore: [],
  expressionsAfter: [],
};
/**
 * What stands around a literal in the templates it is substituted into, so a
 * clause built as a fragment is read inside the statement that takes it.
 */
const enclosingSql = (
  node: Node,
  ancestors: readonly Node[],
): SqlClauseContext => {
  let before = "";
  let after = "";
  const beforeGroups: Node[][] = [];
  const expressionsAfter: Node[] = [];
  for (const ancestor of ancestors.toReversed()) {
    if (ancestor.type !== "TemplateLiteral") {
      continue;
    }
    const at = ancestor.expressions.findIndex(
      ({ start, end }) => start <= node.start && node.end <= end,
    );
    if (at === -1) {
      continue;
    }
    const parts = templateText(ancestor);
    before = `${parts.slice(0, at + 1).join(` ${PLACEHOLDER} `)} ${before}`;
    after = `${after} ${parts.slice(at + 1).join(` ${PLACEHOLDER} `)}`;
    beforeGroups.push(ancestor.expressions.slice(0, at));
    for (const item of ancestor.expressions.slice(at + 1)) {
      expressionsAfter.push(item);
    }
  }
  return {
    before,
    after,
    expressionsBefore: beforeGroups.toReversed().flat(),
    expressionsAfter,
  };
};
// Drizzle query-builder steps that add a relation to the FROM clause.
const BUILDER_RELATION_METHODS: ReadonlySet<string> = new Set([
  "from",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "crossJoin",
  "innerJoinLateral",
  "leftJoinLateral",
  "crossJoinLateral",
]);
type BuilderRowLockOptions = {
  call: Node;
  textOf: (node: Node) => string;
  /** Each name the file declares once with `const`, and its initializer. */
  constants: ReadonlyMap<string, Node | null>;
};
/** One call of a builder chain, with its first argument. */
type BuilderStep = { method: string | undefined; argument: Node | undefined };
/**
 * The calls a Drizzle `.for(...)` is chained on, nearest first, following a
 * chain held in a `const` the file declares once.
 */
const builderChain = (
  call: Node,
  constants: BuilderRowLockOptions["constants"],
) => {
  // A const holding the chain, or a const arrow function returning it.
  const follow = (node: Node): Node => {
    if (node.type === "Identifier") {
      return constants.get(node.name) ?? node;
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      const builder = constants.get(node.callee.name);
      if (
        builder?.type === "ArrowFunctionExpression" &&
        builder.body.type !== "BlockStatement"
      ) {
        return builder.body;
      }
    }
    return node;
  };
  const steps: BuilderStep[] = [];
  const visited = new Set<Node>();
  let receiver: Node =
    call.type === "CallExpression" && call.callee.type === "MemberExpression"
      ? follow(call.callee.object)
      : call;
  while (
    receiver.type === "CallExpression" &&
    receiver.callee.type === "MemberExpression" &&
    receiver !== call &&
    !visited.has(receiver)
  ) {
    visited.add(receiver);
    steps.push({
      method: memberName(receiver.callee),
      argument: receiver.arguments.at(0),
    });
    receiver = follow(receiver.callee.object);
  }
  return steps;
};
/** The calls chained after a `.for(...)`, such as `.for("update").limit(1)`. */
const builderContinuation = (
  call: Node,
  ancestors: readonly Node[],
): BuilderStep[] => {
  const steps: BuilderStep[] = [];
  let receiver = call;
  for (let depth = ancestors.length - 1; depth > 0; depth -= 2) {
    const member = ancestors[depth];
    const next = ancestors[depth - 1];
    if (
      member?.type !== "MemberExpression" ||
      member.object !== receiver ||
      next?.type !== "CallExpression" ||
      next.callee !== member
    ) {
      break;
    }
    steps.push({ method: memberName(member), argument: next.arguments.at(0) });
    receiver = next;
  }
  return steps;
};
/** A query given a name with `.as(...)`, inline or held in a `const`. */
const isAliasedSubquery = (
  relation: Node,
  constants: BuilderRowLockOptions["constants"],
) => {
  const query =
    relation.type === "Identifier"
      ? (constants.get(relation.name) ?? relation)
      : relation;
  return query.type === "CallExpression" && memberName(query.callee) === "as";
};
/** The column `orderBy` sorts by first: `table.column`, plain or in `asc()`. */
const builderOrderKey = (
  argument: Node | undefined,
  textOf: BuilderRowLockOptions["textOf"],
): RowLockKey | null => {
  const column =
    argument?.type === "CallExpression" &&
    argument.callee.type === "Identifier" &&
    argument.callee.name === "asc"
      ? argument.arguments.at(0)
      : argument;
  if (column?.type !== "MemberExpression") {
    return null;
  }
  const name = memberName(column);
  return name === undefined
    ? null
    : { relation: textOf(column.object), column: name };
};
type BuilderRowLockOrderOptions = BuilderRowLockOptions & {
  ancestors: readonly Node[];
};
const builderRowLockOrdering = ({
  call,
  ancestors,
  textOf,
  constants,
}: BuilderRowLockOrderOptions): RowLockOrdering => {
  const continuation = builderContinuation(call, ancestors);
  const steps: readonly BuilderStep[] = [
    ...builderChain(call, constants),
    ...continuation,
  ];
  const config =
    call.type === "CallExpression" ? call.arguments.at(1) : undefined;
  const option = (name: string) =>
    config?.type === "ObjectExpression"
      ? config.properties.find(
          (property) =>
            property.type === "Property" &&
            !property.computed &&
            property.key.type === "Identifier" &&
            property.key.name === name,
        )
      : undefined;
  const skipLocked = option("skipLocked");
  if (
    skipLocked?.type === "Property" &&
    skipLocked.value.type === "Literal" &&
    skipLocked.value.value === true
  ) {
    return { order: "skip-locked" };
  }
  // As in SQL: a subquery's rows are locked before the outer sort and limit.
  if (
    option("of") === undefined &&
    steps.some(
      ({ method, argument }) =>
        method !== undefined &&
        BUILDER_RELATION_METHODS.has(method) &&
        argument !== undefined &&
        isAliasedSubquery(argument, constants),
    )
  ) {
    return { order: "unordered" };
  }
  const ordering = steps.find(({ method }) => method === "orderBy");
  if (ordering !== undefined) {
    const key = builderOrderKey(ordering.argument, textOf);
    return key === null ? { order: "ordered" } : { order: "ordered", key };
  }
  // PostgreSQL also locks the rows an offset skips.
  const isSingleRow =
    steps.some(
      ({ method, argument }) =>
        method === "limit" &&
        argument?.type === "Literal" &&
        argument.value === 1,
    ) &&
    steps.every(
      ({ method, argument }) =>
        method !== "offset" ||
        (argument?.type === "Literal" && argument.value === 0),
    );
  // A query given a name may be joined LATERAL, one row for each outer row.
  const isNamed = continuation.some(({ method }) => method === "as");
  return { order: isSingleRow && !isNamed ? "single-row" : "unordered" };
};
/**
 * The relations a Drizzle `.for(strength, { of })` locks: its `of`, or else
 * every relation its builder chain reads.
 */
const builderRowLock = ({
  call,
  textOf,
  constants,
}: BuilderRowLockOptions): RowLockTarget => {
  if (
    call.type !== "CallExpression" ||
    call.callee.type !== "MemberExpression"
  ) {
    return UNWRITTEN;
  }
  const config = call.arguments.at(1);
  if (config?.type === "ObjectExpression") {
    const of = config.properties.find(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        property.key.type === "Identifier" &&
        property.key.name === "of",
    );
    if (of?.type === "Property") {
      const values =
        of.value.type === "ArrayExpression" ? of.value.elements : [of.value];
      const relations: string[] = [];
      for (const value of values) {
        if (value === null || value.type === "SpreadElement") {
          return UNWRITTEN;
        }
        relations.push(textOf(value));
      }
      return { type: "relations", relations };
    }
    if (
      config.properties.some((property) => property.type === "SpreadElement")
    ) {
      return UNWRITTEN;
    }
  }
  const relations: string[] = [];
  for (const { method, argument } of builderChain(call, constants)) {
    if (method !== undefined && BUILDER_RELATION_METHODS.has(method)) {
      if (argument === undefined || argument.type === "SpreadElement") {
        return UNWRITTEN;
      }
      relations.push(textOf(argument));
    }
  }
  return relations.length === 0
    ? UNWRITTEN
    : { type: "relations", relations: relations.toReversed() };
};
const ROW_LOCK_PRIMITIVES: ReadonlySet<string> = new Set([
  "for update",
  "for no key update",
  "for share",
  "for key share",
]);
const fingerprint = (primitive: string, text: string) =>
  sha256Hex(`${primitive}:${text.replace(/\s+/gu, " ").trim()}`);
// The cooked text of a template without substitutions, like TypeScript's
// `text` of a string literal.
const templateText = (node: TemplateLiteral) =>
  node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw);
const staticText = (node: Node): string | undefined => {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return templateText(node).join("");
  }
  if (node.type === "ParenthesizedExpression") {
    return staticText(node.expression);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = staticText(node.left);
    const right = staticText(node.right);
    if (left !== undefined && right !== undefined) {
      return left + right;
    }
  }
  return undefined;
};
/** The name of a non-computed member, spelled as TypeScript's `name.text`. */
const memberName = (node: Node) => {
  if (node.type !== "MemberExpression" || node.computed) {
    return undefined;
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};
type AddAggregateLockSiteOptions = {
  primitive: string;
  text: string;
  offset: number;
  rowLock?: RowLockTarget;
  rowLockOrdering?: RowLockOrdering;
};
const orderFields = ({
  order,
  key,
}: RowLockOrdering): Pick<AggregateLockSite, "rowLockOrder" | "rowLockKey"> =>
  key === undefined
    ? { rowLockOrder: order }
    : { rowLockOrder: order, rowLockKey: key };
type SqlFragmentContextOptions = {
  ancestors: readonly Node[];
  source: string;
  text: string;
};
// Every operator TypeScript parses as one binary expression.
const BINARY_TYPES: ReadonlySet<string> = new Set([
  "AssignmentExpression",
  "BinaryExpression",
  "LogicalExpression",
  "SequenceExpression",
]);
const isSqlFragmentContext = ({
  ancestors,
  source,
  text,
}: SqlFragmentContextOptions) => {
  // The fragment's context is its nearest ancestor that does not combine it
  // into a larger expression.
  const parent = ancestors.findLast(
    (ancestor) =>
      !BINARY_TYPES.has(ancestor.type) &&
      ancestor.type !== "ParenthesizedExpression",
  );
  const textOf = (node: Node) => source.slice(node.start, node.end);
  const taggedSql =
    parent?.type === "TaggedTemplateExpression" && textOf(parent.tag) === "sql";
  const rawSql =
    parent?.type === "CallExpression" &&
    memberName(parent.callee) === "raw" &&
    parent.callee.type === "MemberExpression" &&
    textOf(parent.callee.object) === "sql";
  const executionSql =
    parent?.type === "CallExpression" &&
    ["execute", "query", "unsafe"].includes(
      (parent.callee.type === "Identifier"
        ? parent.callee.name
        : memberName(parent.callee)) ?? "",
    );
  const statement = text.trimStart();
  const sqlStatement =
    /^SELECT\b/iu.test(statement) ||
    (/^WITH\b/iu.test(statement) &&
      /\b(?:SELECT|UPDATE|DELETE|INSERT)\b/iu.test(statement)) ||
    (/^UPDATE\s+\S+/iu.test(statement) && /\bSET\b/iu.test(statement)) ||
    /^(?:DELETE\s+FROM|INSERT\s+INTO|LOCK\s+TABLE)\b/iu.test(statement);
  return taggedSql || rawSql || executionSql || sqlStatement;
};
/**
 * A file's `const` names and initializers. A name declared more than once maps
 * to null: which declaration a use reads is a scoping question this
 * syntax-only read does not answer.
 */
const declaredConstants = (program: Node) => {
  const constants = new Map<string, Node | null>();
  walk(program, (node) => {
    if (node.type !== "VariableDeclaration") {
      return undefined;
    }
    for (const declarator of node.declarations) {
      if (declarator.id.type !== "Identifier") {
        continue;
      }
      const { name } = declarator.id;
      constants.set(
        name,
        node.kind === "const" && !constants.has(name) ? declarator.init : null,
      );
    }
    return undefined;
  });
  return constants;
};

const sqlSite = ({
  textOf,
  match,
  lockedText,
  expressions,
  enclosing,
}: {
  textOf: (node: Node) => string;
  match: RegExpExecArray;
  lockedText: string;
  expressions: readonly string[];
  enclosing: SqlClauseContext;
}) => {
  const primitive = match[0].toLowerCase().replace(/\s+/gu, " ");
  if (!ROW_LOCK_PRIMITIVES.has(primitive)) {
    return { primitive };
  }
  const before = `${enclosing.before} ${lockedText.slice(0, match.index)}`;
  const after = `${lockedText.slice(match.index + match[0].length)} ${enclosing.after}`;
  return {
    primitive,
    ...readSqlRowLock({
      before,
      clause: match[0],
      after,
      expressions: [
        ...enclosing.expressionsBefore.map(textOf),
        ...expressions,
        ...enclosing.expressionsAfter.map(textOf),
      ],
    }),
  };
};

export const aggregateLockSites = (
  file: string,
  input: string | ParsedSource,
): AggregateLockSite[] => {
  const source = typeof input === "string" ? input : input.sourceText;
  const textOf = (node: Node) => source.slice(node.start, node.end);
  const locate = typeof input === "string" ? locator(source) : input.locate;
  const sites: AggregateLockSite[] = [];
  const add = ({
    primitive,
    text,
    offset,
    rowLock,
    rowLockOrdering,
  }: AddAggregateLockSiteOptions) =>
    sites.push({
      file,
      primitive,
      fingerprint: fingerprint(primitive, text),
      line: locate(offset).line,
      ...(rowLock === undefined ? {} : { rowLock }),
      ...(rowLockOrdering === undefined ? {} : orderFields(rowLockOrdering)),
    });
  if (file.endsWith(".sql")) {
    for (const match of sqlLocks(source, "sql")) {
      const start = source.lastIndexOf(";", match.index) + 1;
      const end = source.indexOf(";", match.index);
      add({
        ...sqlSite({
          textOf,
          match,
          lockedText: source,
          expressions: [],
          enclosing: NO_ENCLOSING_SQL,
        }),
        text: source.slice(start, end === -1 ? source.length : end),
        offset: match.index,
      });
    }
    return sites;
  }
  const { program } =
    typeof input === "string" ? parseSource(file, input) : input;
  let constants: BuilderRowLockOptions["constants"] | undefined;
  const addFragmentedSites = (
    node: Node,
    ancestors: readonly Node[],
    text: string,
  ) => {
    if (!isSqlFragmentContext({ ancestors, source, text })) {
      return;
    }
    const complete = sqlLocks(text, "sql");
    const fragments = maskSqlLiteralsAndComments(text).matchAll(
      /\bFOR(?:\s+(?:NO(?:\s+KEY)?|KEY))?\s*(?:$|\$\{expression\})|\bpg_(?:try_)?advisory[a-z_]*/giu,
    );
    for (const fragment of fragments) {
      if (complete.some((match) => match.index === fragment.index)) {
        continue;
      }
      const enclosing = enclosingSql(node, ancestors);
      add(
        fragment[0].toLowerCase().startsWith("for")
          ? {
              primitive: "fragmented-row-lock",
              text: textOf(node),
              offset: node.start,
              rowLock: UNWRITTEN,
              rowLockOrdering: sqlRowLockOrdering({
                before: `${enclosing.before} ${text.slice(0, fragment.index)}`,
                after: `${text.slice(fragment.index + fragment[0].length)} ${enclosing.after}`,
              }),
            }
          : {
              primitive: "fragmented-advisory-lock",
              text: textOf(node),
              offset: node.start,
            },
      );
    }
  };
  walk(program, (node, ancestors) => {
    if (node.type === "CallExpression") {
      const { callee } = node;
      const method =
        callee.type !== "MemberExpression"
          ? undefined
          : callee.computed
            ? staticText(callee.property)
            : memberName(callee);
      const receiver =
        callee.type === "MemberExpression" ? textOf(callee.object) : "";
      // The generic row-lock owner takes a lock on any table, so each call
      // is an acquisition of its own, counted like an inline `.for(...)`.
      if (callee.type === "Identifier" && callee.name === "lockRowsForWrite") {
        add({
          primitive: "locked-rows-write",
          text: textOf(node),
          offset: node.start,
        });
      }
      if (method === "for" && receiver !== "Symbol") {
        constants ??= declaredConstants(program);
        add({
          primitive: "builder-for",
          text: textOf(node),
          offset: node.start,
          rowLock: builderRowLock({ call: node, textOf, constants }),
          rowLockOrdering: builderRowLockOrdering({
            call: node,
            ancestors,
            textOf,
            constants,
          }),
        });
      }
      if (method === "transaction" && file.startsWith("apps/api/")) {
        add({
          primitive: "transaction-boundary",
          text: textOf(node),
          offset: node.start,
        });
      }
      if (method === "raw" && receiver === "sql") {
        const argument = node.arguments.at(0);
        const text = argument === undefined ? undefined : staticText(argument);
        if (
          text !== undefined &&
          /^\s*pg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?\s*$/iu.test(
            text,
          )
        ) {
          add({
            primitive: "raw-advisory-name",
            text: textOf(node),
            offset: node.start,
          });
          return "skip-children";
        }
      }
    }
    const literal =
      (node.type === "Literal" && typeof node.value === "string") ||
      node.type === "TemplateLiteral";
    let text: string | undefined;
    if (node.type === "TemplateLiteral") {
      // Each substitution reads as a placeholder between the static parts.
      text = templateText(node).join(` \${expression} `);
    } else if (node.type === "BinaryExpression" || literal) {
      text = staticText(node);
    }
    if (text === undefined) {
      return undefined;
    }
    const expressions =
      node.type === "TemplateLiteral" ? node.expressions.map(textOf) : [];
    for (const match of sqlLocks(
      text,
      isSqlFragmentContext({ ancestors, source, text }) ? "sql" : "unknown",
    )) {
      add({
        ...sqlSite({
          textOf,
          match,
          lockedText: text,
          expressions,
          enclosing: enclosingSql(node, ancestors),
        }),
        text: textOf(node),
        offset: node.start,
      });
    }
    addFragmentedSites(node, ancestors, text);
    // A template's substitutions are read on their own; a concatenation of
    // static text has nothing left to read.
    return node.type === "TemplateLiteral" ? undefined : "skip-children";
  });
  return sites;
};
export const aggregateLockBaseline = (
  sites: readonly AggregateLockSite[],
): AggregateLockBaselineRow[] => {
  const rows = new Map<string, AggregateLockBaselineRow>();
  for (const site of sites) {
    const key = `${site.file}:${site.fingerprint}`;
    const existing = rows.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    const reason =
      site.primitive === "transaction-boundary"
        ? "Existing transaction runner or savepoint; migrate nested boundaries through the aggregate owner."
        : /^(?:savepoint|release|rollback)\b/iu.test(site.primitive)
          ? "Existing SQL savepoint coordination; migrate through the aggregate owner to retain parent lock history."
          : /pg_(?:try_)?advisory_(?:lock|unlock)/iu.test(site.primitive)
            ? "Existing session coordination remains with its connection owner."
            : /entity-cap-lock|lock-for-write|flow-executor|write-file-version/iu.test(
                  site.file,
                )
              ? "Existing acquisition sequence; migrate together with its aggregate order."
              : /document-processing|ocr/iu.test(site.file)
                ? "Existing document processing coordination; retain until its acquisition order is migrated."
                : /migration|schema-lane/iu.test(site.file)
                  ? "Existing schema coordination remains with its deployment owner."
                  : /maintenance|load-gate/iu.test(site.file)
                    ? "Existing session coordination remains with its connection owner."
                    : "Existing transaction coordination; migrate this acquisition through the aggregate owner.";
    rows.set(key, {
      file: site.file,
      fingerprint: site.fingerprint,
      count: 1,
      reason: `${site.primitive} in ${site.file}: ${reason}`,
    });
  }
  return [...rows.values()].toSorted((a, b) =>
    `${a.file}:${a.fingerprint}`.localeCompare(`${b.file}:${b.fingerprint}`),
  );
};
/**
 * A reviewed replacement of one existing baseline row by a changed acquisition
 * (same lock, edited SQL or moved file). It never admits an additional
 * acquisition: the replaced row must exist in the merge base and be gone now,
 * and the new count may not exceed the replaced one.
 */
export type AggregateLockRekey = {
  file: string;
  from: string;
  to: string;
  fromFile?: string | undefined;
  reason: string;
};
type AggregateLockBaselineOptions = {
  actual: readonly AggregateLockBaselineRow[];
  baseline: readonly AggregateLockBaselineRow[];
  previous?: readonly AggregateLockBaselineRow[];
  rekeys?: readonly AggregateLockRekey[];
};
export const aggregateLockBaselineProblems = ({
  actual,
  baseline,
  previous,
  rekeys = [],
}: AggregateLockBaselineOptions) => {
  const problems: string[] = [];
  const keyed = (rows: readonly AggregateLockBaselineRow[]) =>
    new Map(rows.map((row) => [`${row.file}:${row.fingerprint}`, row]));
  const accepted = keyed(baseline);
  const observed = keyed(actual);
  if (accepted.size !== baseline.length) {
    problems.push("Duplicate aggregate lock baseline row");
  }
  for (const [key, row] of accepted) {
    if (!row.reason.trim() || !Number.isInteger(row.count) || row.count < 1) {
      problems.push(`Invalid aggregate lock baseline row: ${key}`);
    }
    if (observed.get(key)?.count !== row.count) {
      problems.push(`Stale aggregate lock baseline row: ${key}`);
    }
  }
  for (const [key, row] of observed) {
    if (accepted.get(key)?.count !== row.count) {
      problems.push(`Unowned aggregate lock: ${key}`);
    }
  }
  if (previous) {
    const old = keyed(previous);
    const usedSources = new Set<string>();
    const replaces = (key: string, row: AggregateLockBaselineRow) =>
      rekeys.some((rekey) => {
        const source = `${rekey.fromFile ?? rekey.file}:${rekey.from}`;
        const replaced = old.get(source);
        if (
          `${rekey.file}:${rekey.to}` !== key ||
          !rekey.reason.trim() ||
          replaced === undefined ||
          accepted.has(source) ||
          usedSources.has(source) ||
          row.count > replaced.count
        ) {
          return false;
        }
        usedSources.add(source);
        return true;
      });
    for (const [key, row] of accepted) {
      const grew = !old.has(key) || row.count > (old.get(key)?.count ?? 0);
      if (grew && !replaces(key, row)) {
        problems.push(`Aggregate lock baseline may only shrink: ${key}`);
      }
    }
  }
  return problems;
};

/**
 * Tables whose row locks only the owner takes, whatever the baseline says:
 * the owner records each one per transaction and keeps them in one order.
 * Keyed by the SQL name; a site spells a table by it or by its Drizzle export.
 */
const OWNER_ONLY_ROW_LOCKS: ReadonlyMap<string, string> = new Map([
  [
    "case_law_corpus_upload_intents",
    "corpus upload reservations are locked in id order after their decisions; use lockCaseLawCorpusUploadIntentRows, lockCaseLawCorpusUploadReservationsOf or claimCaseLawCorpusUploadIntentCleanups",
  ],
  [
    "case_law_decisions",
    "case-law decision rows are locked in id order; use lockCaseLawDecisionRows or lockFreeCaseLawDecisionRows",
  ],
  [
    "case_law_sources",
    "case-law source rows are locked in one order with their decisions; use lockCaseLawSourceRows, claimCaseLawSourceRow or lockCaseLawRemovalSources",
  ],
]);
const OWNER_ONLY_ROW_LOCK_SPELLINGS: ReadonlyMap<string, string> = new Map(
  [...OWNER_ONLY_ROW_LOCKS.keys()].flatMap((table) => [
    [table, table] as const,
    [
      table.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase()),
      table,
    ] as const,
  ]),
);
/**
 * Tables every waiting lock takes in id order, by each name the owner spells
 * them with: the SQL name, the Drizzle export and the owner's parameter.
 */
const ID_ORDERED_ROW_LOCK_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["case_law_corpus_upload_intents", "case_law_corpus_upload_intents"],
  ["caseLawCorpusUploadIntents", "case_law_corpus_upload_intents"],
  ["intents", "case_law_corpus_upload_intents"],
  ["case_law_decisions", "case_law_decisions"],
  ["caseLawDecisions", "case_law_decisions"],
  ["decisions", "case_law_decisions"],
]);
/** The id-ordered tables a site locks in another order. */
const tablesOutOfIdOrder = ({
  rowLock,
  rowLockOrder,
  rowLockKey,
}: AggregateLockSite): string[] => {
  if (rowLock?.type !== "relations" || rowLockOrder !== "ordered") {
    return [];
  }
  const sorted =
    rowLockKey?.column === "id" && rowLockKey.relation !== null
      ? ID_ORDERED_ROW_LOCK_SPELLINGS.get(rowLockKey.relation)
      : undefined;
  const locked = rowLock.relations.flatMap((relation) => {
    const table = ID_ORDERED_ROW_LOCK_SPELLINGS.get(relation);
    return table === undefined || table === sorted ? [] : [table];
  });
  return [...new Set(locked)];
};
/**
 * Whether a site names a table every waiting lock takes in id order. A lock
 * whose table the site does not write (a fragment, a generic helper's query)
 * is not read here; the shared decision lock clauses are covered by the
 * Postgres lock order suite.
 */
const locksIdOrderedTable = ({ rowLock }: AggregateLockSite): boolean =>
  rowLock?.type === "relations" &&
  rowLock.relations.some((relation) =>
    ID_ORDERED_ROW_LOCK_SPELLINGS.has(relation),
  );
/**
 * Row locks inside the owner on decisions or upload reservations that may
 * take several rows, waiting for each, in no stated order, or not in id
 * order: two of them can each hold the row the other waits for.
 */
export const unorderedOwnerRowLockProblems = (
  sites: readonly AggregateLockSite[],
) =>
  sites.flatMap((site) => {
    if (
      !AGGREGATE_LOCK_OWNER_FILES.has(site.file) ||
      !locksIdOrderedTable(site)
    ) {
      return [];
    }
    if (site.rowLockOrder === "unordered") {
      return [
        `${site.file}:${site.line}: locks rows in no stated order; end the query with ORDER BY on the locked rows' key, LIMIT 1 for one row, or SKIP LOCKED`,
      ];
    }
    return tablesOutOfIdOrder(site).map(
      (table) =>
        `${site.file}:${site.line}: locks ${table} rows in another order than their id; sort by the table's id first`,
    );
  });
/** Row locks outside the owner on a table only the owner may lock. */
export const ownerOnlyRowLockProblems = (sites: readonly AggregateLockSite[]) =>
  sites.flatMap((site) => {
    if (site.rowLock?.type !== "relations") {
      return [];
    }
    return [
      ...new Set(
        site.rowLock.relations.flatMap((relation) => {
          const table = OWNER_ONLY_ROW_LOCK_SPELLINGS.get(
            relation.split(".").at(-1) ?? relation,
          );
          return table === undefined ? [] : [table];
        }),
      ),
    ].map(
      (table) =>
        `${site.file}:${site.line}: locks ${table} rows outside ${AGGREGATE_LOCK_OWNER}; ${OWNER_ONLY_ROW_LOCKS.get(table) ?? ""}`,
    );
  });
