// A test may hold a production role to no more than the migrations grant it.
//
// The test databases are built from the drizzle schema and the harness
// grants, not from production, so a test that runs its own GRANT or CREATE
// POLICY for `stella`, `stella_ingestion`, `stella_public_law_reader` or any
// other migrated role can pass on access production never had. The
// role-privilege census (`apps/api/src/lib/db/role-privilege-census.json`
// and `role-policy-census.json`) is the migrated catalog, checked against a
// migrated database by `role-privilege-census.db.test.ts`, so it is the
// reference: a statement a test runs is accepted only when the census
// already holds what it grants.
//
// Flagged, in test files and the `apps/api/src/tests/` helpers:
//   sql`GRANT INSERT (total) ON case_law_calendar_counts TO stella_public_law_reader`
//                                   (a production relation, a privilege the
//                                    census does not hold for that role)
//   db.exec(`CREATE POLICY reader_writes ON case_law_calendar_counts
//     FOR INSERT TO stella_public_law_reader ...`)
//                                   (a permissive policy the census lacks)
//   sql`GRANT SELECT ON ALL TABLES IN SCHEMA public TO stella`
//   sql`GRANT SELECT ON ${relation} TO stella`
//                                   (an object named at run time: unverifiable)
// Accepted:
//   GRANT SELECT ON case_law_citation_doctrine_reviews TO stella_ingestion
//                                   (the census holds it: the test replays
//                                    what a migration grants)
//   GRANT USAGE ON SCHEMA ${schema} TO stella
//                                   (an isolated schema stands in for public)
//   CREATE TABLE member (...); GRANT SELECT ON member TO stella
//                                   (a relation the test file creates)
//   CREATE ROLE stella; GRANT ... TO stella   (a role the test file creates)
//   CREATE POLICY probe ON entities AS RESTRICTIVE ...  (narrows access only)
//   const cases = ["GRANT ... TO stella"]     (data, not run)
//
// Boundary: syntactic. A statement is read where it reaches execution: a
// tagged template other than `String.raw`, or an argument of an `exec`,
// `execute`, `query`, `raw`, `run`, `simple` or `unsafe` call, through
// arrays, `+`, conditionals and nested templates. Statements a helper
// collects and runs later are out of reach, as are role memberships and
// REVOKE. An interpolation that resolves to a static string (a literal, a
// const bound to one, `sql.identifier` or `sql.raw` of one) is read as that
// string; any other one leaves the object it names unverifiable, unless the
// file creates an object of that spelling. A deliberate drift probe states
// its reason in a disable comment.

import { eslintCompatPlugin, type Node } from "@oxlint/plugins";

import policyCensus from "../apps/api/src/lib/db/role-policy-census.json" with { type: "json" };
import roleCensus from "../apps/api/src/lib/db/role-privilege-census.json" with { type: "json" };
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isIdentifierReference,
  isTestFile,
  memberPropertyName,
  resolveVariable,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-unmigrated-test-grant";

/**
 * Brackets the number of an interpolation no static string resolves. The
 * number stands in for its source text, whose quotes, commas and brackets
 * would otherwise read as SQL.
 */
const MARK = "";
const MARKED = /([^]*)/gu;

// --- The census ---------------------------------------------------------------

const PRODUCTION_ROLES = new Set(roleCensus.roles.map(({ role }) => role));

const EFFECTIVE_SUFFIX = /:EFFECTIVE(?:_GRANTABLE)?$/u;

const effective = (privileges: readonly string[]): string[] =>
  privileges
    .filter((privilege) => EFFECTIVE_SUFFIX.test(privilege))
    .map((privilege) => privilege.replace(EFFECTIVE_SUFFIX, ""));

/** What every role holds through PUBLIC, and so all a grantee is sure of. */
const PUBLIC_HELD: ReadonlySet<string> = new Set(effective(roleCensus.public));

/** Every effective privilege a role holds, PUBLIC's included. */
const HELD = new Map<string, ReadonlySet<string>>([
  ["public", PUBLIC_HELD],
  ...roleCensus.roles.map(({ role, privileges }): [string, Set<string>] => [
    role,
    new Set([...PUBLIC_HELD, ...effective(privileges)]),
  ]),
]);

const CENSUS_PRIVILEGES = [
  ...roleCensus.public,
  ...roleCensus.roles.flatMap(({ privileges }) => privileges),
];

const censusNames = (kind: string): Set<string> => {
  const pattern = new RegExp(`^${kind}:public\\.([^:(]+)`, "u");
  return new Set(
    CENSUS_PRIVILEGES.flatMap((privilege) => {
      const name = pattern.exec(privilege)?.[1];
      return name === undefined ? [] : [name];
    }),
  );
};

// Every relation has a row type PUBLIC may use, so the types name them all.
const PRODUCTION_RELATIONS = new Set([
  ...censusNames("type"),
  ...censusNames("table"),
  ...policyCensus.map(({ table }) => table),
]);
const PRODUCTION_FUNCTIONS = censusNames("function");
const PRODUCTION_SEQUENCES = censusNames("sequence");

type PolicyShape = {
  table: string;
  policy: string;
  command: string;
  roles: readonly string[];
  permissive: string;
};

const policyKey = ({
  table,
  policy,
  command,
  roles,
  permissive,
}: PolicyShape) =>
  JSON.stringify([table, policy, command, [...roles].toSorted(), permissive]);

const MIGRATED_POLICIES = new Set(
  policyCensus
    .filter(({ schema }) => schema === "public")
    .map((policy) => policyKey(policy)),
);

const ALL_PRIVILEGES = {
  table: [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
    "MAINTAIN",
  ],
  schema: ["USAGE", "CREATE"],
  database: ["CREATE", "CONNECT", "TEMPORARY"],
  sequence: ["USAGE", "SELECT", "UPDATE"],
} as const;

// --- SQL text -----------------------------------------------------------------

/** The text with `--` and block comments blanked, in one linear pass. */
const withoutSqlComments = (text: string): string => {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const line = text.indexOf("--", index);
    const block = text.indexOf("/*", index);
    const next =
      line === -1 ? block : block === -1 ? line : Math.min(line, block);
    if (next === -1) {
      return result + text.slice(index);
    }
    result += `${text.slice(index, next)} `;
    if (next === line) {
      const newline = text.indexOf("\n", next);
      index = newline === -1 ? text.length : newline;
    } else {
      const close = text.indexOf("*/", next + 2);
      index = close === -1 ? text.length : close + 2;
    }
  }
  return result;
};

/** Splits on commas outside parentheses and double quotes. */
const splitTopLevel = (text: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && character === "(") {
      depth += 1;
    } else if (!quoted && character === ")") {
      depth -= 1;
    } else if (!quoted && depth === 0 && character === ",") {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part) => part !== "");
};

/** The unqualified, case-folded name; run-time text stays marked. */
const unqualified = (qualified: string): string => {
  const text = qualified.trim();
  // The part after the last dot outside double quotes.
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && character === ".") {
      start = index + 1;
    }
  }
  const last = text.slice(start).trim();
  return last.startsWith('"') && last.endsWith('"') && last.length > 1
    ? last.slice(1, -1).replaceAll('""', '"')
    : last.toLowerCase();
};

/** A name holding no run-time text, format specifier or bind parameter. */
const isResolved = (name: string): boolean =>
  name !== "" && !name.includes(MARK) && !/[%?]|\$\d/u.test(name);

/** A bare name, run-time text included: `stella_${suffix}` is one name. */
const BARE_NAME = `(?:[A-Za-z_]|${MARK}[^${MARK}]*${MARK})(?:[\\w$]|${MARK}[^${MARK}]*${MARK})*`;

const IDENTIFIER = new RegExp(
  `^(?:GROUP\\s+)?("(?:[^"]|"")+"|${BARE_NAME})`,
  "iu",
);

const roleNames = (list: string): string[] =>
  splitTopLevel(list).flatMap((entry) => {
    const name = IDENTIFIER.exec(entry)?.[1];
    return name === undefined ? [] : [unqualified(name)];
  });

const CREATED_OBJECT =
  /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|PROCEDURE|SEQUENCE|SCHEMA)\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"(?:[^"]|"")+"|[^\s(;]+))/giu;

/** A session's temporary schema, which holds only what the test creates. */
const isTemporary = (qualified: string): boolean =>
  /^\s*pg_temp(?:_\d+)?\s*\./iu.test(qualified);
const CREATED_ROLE = new RegExp(
  `\\bCREATE\\s+ROLE\\s+("(?:[^"]|"")+"|${BARE_NAME})`,
  "giu",
);

/** The relations, routines, sequences and roles a text creates. */
const createdNames = (text: string): string[] => [
  ...[...text.matchAll(CREATED_OBJECT)].map(([, name = ""]) =>
    unqualified(name),
  ),
  ...[...text.matchAll(CREATED_ROLE)].map(([, name = ""]) => unqualified(name)),
];

// --- Statements ---------------------------------------------------------------

type Finding = {
  kind: "unmigrated" | "unresolved";
  role: string;
  grant: string;
  /** The object granted on, so one the file creates is exempt. */
  object: string | null;
};

type Privilege = { name: string; columns: string[] | null };

const privilegesOf = (list: string): Privilege[] =>
  splitTopLevel(list).map((entry) => {
    // `SELECT (a, b)`: a privilege name, then an optional column list.
    const open = entry.indexOf("(");
    const listed = open !== -1 && entry.endsWith(")");
    const head = (listed ? entry.slice(0, open) : entry).trim();
    const plain = /^[A-Za-z ]+$/u.test(head);
    const name = (plain ? head : entry.trim()).toUpperCase();
    const columns = plain && listed ? entry.slice(open + 1, -1) : undefined;
    return {
      name: name === "ALL PRIVILEGES" ? "ALL" : name,
      columns:
        columns === undefined ? null : splitTopLevel(columns).map(unqualified),
    };
  });

/** Privilege names, with ALL read as every privilege the object kind has. */
const expand = (
  privileges: readonly Privilege[],
  all: readonly string[],
): string[] =>
  privileges.flatMap(({ name }) => (name === "ALL" ? all : [name]));

const relationFindings = (
  role: string,
  held: ReadonlySet<string>,
  privileges: readonly Privilege[],
  objects: string,
): Finding[] =>
  splitTopLevel(objects).flatMap((object): Finding[] => {
    if (isTemporary(object)) {
      return [];
    }
    const relation = unqualified(object);
    if (!isResolved(relation)) {
      return [
        { kind: "unresolved", role, grant: `ON ${object}`, object: relation },
      ];
    }
    if (!PRODUCTION_RELATIONS.has(relation)) {
      return [];
    }
    const missing = (grant: string): Finding => ({
      kind: "unmigrated",
      role,
      grant,
      object: relation,
    });
    return privileges.flatMap(({ name, columns }) => {
      const names: readonly string[] =
        name === "ALL" ? ALL_PRIVILEGES.table : [name];
      return names.flatMap((privilege): Finding[] => {
        if (held.has(`table:public.${relation}:${privilege}`)) {
          return [];
        }
        if (columns === null) {
          return [missing(`${privilege} ON ${relation}`)];
        }
        return columns.flatMap((column): Finding[] => {
          if (!isResolved(column)) {
            return [
              {
                kind: "unresolved",
                role,
                grant: `${privilege} (${column}) ON ${relation}`,
                object: relation,
              },
            ];
          }
          return held.has(`column:public.${relation}.${column}:${privilege}`)
            ? []
            : [missing(`${privilege} (${column}) ON ${relation}`)];
        });
      });
    });
  });

const routineFindings = (
  role: string,
  held: ReadonlySet<string>,
  objects: string,
): Finding[] =>
  splitTopLevel(objects).flatMap((object): Finding[] => {
    const name = unqualified(object.split("(", 1)[0] ?? "");
    if (!isResolved(name)) {
      return [
        {
          kind: "unresolved",
          role,
          grant: `ON FUNCTION ${object}`,
          object: name,
        },
      ];
    }
    if (!PRODUCTION_FUNCTIONS.has(name)) {
      return [];
    }
    const prefix = `function:public.${name}(`;
    return [...held].some(
      (privilege) =>
        privilege.startsWith(prefix) && privilege.endsWith(":EXECUTE"),
    )
      ? []
      : [
          {
            kind: "unmigrated",
            role,
            grant: `EXECUTE ON FUNCTION ${name}`,
            object: name,
          },
        ];
  });

const sequenceFindings = (
  role: string,
  held: ReadonlySet<string>,
  privileges: readonly Privilege[],
  objects: string,
): Finding[] =>
  splitTopLevel(objects).flatMap((object): Finding[] => {
    const name = unqualified(object);
    if (!isResolved(name)) {
      return [
        {
          kind: "unresolved",
          role,
          grant: `ON SEQUENCE ${object}`,
          object: name,
        },
      ];
    }
    if (!PRODUCTION_SEQUENCES.has(name)) {
      return [];
    }
    return expand(privileges, ALL_PRIVILEGES.sequence).flatMap(
      (privilege): Finding[] =>
        held.has(`sequence:public.${name}:${privilege}`)
          ? []
          : [
              {
                kind: "unmigrated",
                role,
                grant: `${privilege} ON SEQUENCE ${name}`,
                object: name,
              },
            ],
    );
  });

const GRANT_KEYWORD = /^GRANT\s/iu;
const ON_KEYWORD = /\sON\s/iu;
const TO_KEYWORD = /\sTO\s/iu;
const GRANT_OPTIONS = /\s(?:WITH\s+GRANT\s+OPTION|GRANTED\s+BY)\b/iu;
const IN_SCHEMA =
  /^ALL\s+(?:TABLES|SEQUENCES|FUNCTIONS|ROUTINES|PROCEDURES)\s+IN\s+SCHEMA\b/iu;
const OBJECT_KIND =
  /^(SCHEMA|DATABASE|FUNCTION|PROCEDURE|ROUTINE|SEQUENCE|TABLE)\s/iu;

/**
 * `GRANT <privileges> ON <objects> TO <grantees> [WITH GRANT OPTION]`, split
 * at the first ON and the first TO after it. A role grant has no ON.
 */
const grantParts = (statement: string) => {
  const keyword = GRANT_KEYWORD.exec(statement);
  if (keyword === null) {
    return null;
  }
  const body = statement.slice(keyword[0].length - 1);
  const on = ON_KEYWORD.exec(body);
  if (on === null) {
    return null;
  }
  const target = body.slice(on.index + on[0].length);
  const to = TO_KEYWORD.exec(target);
  if (to === null) {
    return null;
  }
  const grantees = target.slice(to.index + to[0].length);
  const options = GRANT_OPTIONS.exec(grantees);
  return {
    privilegeList: body.slice(0, on.index).trim(),
    objectList: target.slice(0, to.index).trim(),
    grantees: (options === null
      ? grantees
      : grantees.slice(0, options.index)
    ).trim(),
  };
};

const grantFindings = (statement: string): Finding[] => {
  const parts = grantParts(statement);
  if (parts === null) {
    return [];
  }
  const { privilegeList, objectList: objects, grantees } = parts;
  const privileges = privilegesOf(privilegeList);
  const kinded = OBJECT_KIND.exec(objects);
  const kind = kinded?.[1]?.toUpperCase() ?? "TABLE";
  const rest = kinded === null ? "" : objects.slice(kinded[0].length).trim();
  const named = rest === "" ? objects : rest;
  const beyond = (role: string, held: ReadonlySet<string>): Finding[] => {
    if (IN_SCHEMA.test(objects)) {
      // Every relation in a schema: no migration grants a role that much,
      // unless the test created the schema and so everything in it.
      const schema = unqualified(objects.replace(IN_SCHEMA, ""));
      return [
        { kind: "unmigrated", role, grant: `ON ${objects}`, object: schema },
      ];
    }
    switch (kind) {
      case "SCHEMA":
        // An isolated test schema stands in for public.
        return expand(privileges, ALL_PRIVILEGES.schema).flatMap(
          (privilege): Finding[] =>
            held.has(`schema:public:${privilege}`)
              ? []
              : [
                  {
                    kind: "unmigrated",
                    role,
                    grant: `${privilege} ON SCHEMA`,
                    object: null,
                  },
                ],
        );
      case "DATABASE":
        return expand(privileges, ALL_PRIVILEGES.database).flatMap(
          (privilege): Finding[] =>
            [...held].some(
              (entry) =>
                entry.startsWith("database:") &&
                entry.endsWith(`:${privilege}`),
            )
              ? []
              : [
                  {
                    kind: "unmigrated",
                    role,
                    grant: `${privilege} ON DATABASE`,
                    object: null,
                  },
                ],
        );
      case "FUNCTION":
      case "PROCEDURE":
      case "ROUTINE":
        return routineFindings(role, held, named);
      case "SEQUENCE":
        return sequenceFindings(role, held, privileges, named);
      default:
        return relationFindings(role, held, privileges, named);
    }
  };
  return roleNames(grantees).flatMap((role): Finding[] => {
    if (isResolved(role)) {
      const held = HELD.get(role);
      return held === undefined ? [] : beyond(role, held);
    }
    // A role named at run time may be any production role: only what
    // PUBLIC holds is sure, and the rest cannot be confirmed.
    return beyond(role, PUBLIC_HELD).map((finding): Finding => ({
      ...finding,
      kind: "unresolved",
    }));
  });
};

const CREATE_POLICY =
  /^CREATE\s+POLICY\s+("(?:[^"]|"")+"|[^\s"]+)\s+ON\s+(\S+)/iu;

const policyFindings = (statement: string): Finding[] => {
  const match = CREATE_POLICY.exec(statement);
  if (match === null) {
    return [];
  }
  const [matched, rawName = "", rawTable = ""] = match;
  const rest = statement.slice(matched.length);
  // AS, FOR and TO precede the predicates, whose text may hold any word.
  const head = rest.split(/\bUSING\b|\bWITH\s+CHECK\b/iu, 1)[0] ?? "";
  // A restrictive policy only narrows what the grants and policies allow.
  if (/\bAS\s+RESTRICTIVE\b/iu.test(head)) {
    return [];
  }
  const command =
    /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/iu
      .exec(head)?.[1]
      ?.toUpperCase() ?? "ALL";
  const to = /\bTO\s/iu.exec(head);
  const toList =
    to === null ? undefined : head.slice(to.index + to[0].length).trim();
  const roles = toList === undefined ? ["public"] : roleNames(toList);
  // One finding per role, so a role the test creates exempts only itself.
  const affected = roles.filter(
    (candidate) =>
      candidate === "public" ||
      PRODUCTION_ROLES.has(candidate) ||
      !isResolved(candidate),
  );
  if (affected.length === 0 || isTemporary(rawTable)) {
    return [];
  }
  const table = unqualified(rawTable);
  const name = unqualified(rawName);
  const finding = (role: string, kind: Finding["kind"], grant: string) => ({
    kind: isResolved(role) ? kind : "unresolved",
    role,
    grant,
    object: table,
  });
  if (!isResolved(table)) {
    return affected.map((role) =>
      finding(role, "unresolved", `POLICY ON ${rawTable}`),
    );
  }
  if (!PRODUCTION_RELATIONS.has(table)) {
    return [];
  }
  if (!isResolved(name)) {
    return affected.map((role) =>
      finding(role, "unresolved", `POLICY ${rawName} ON ${table}`),
    );
  }
  return MIGRATED_POLICIES.has(
    policyKey({
      table,
      policy: name,
      command,
      roles,
      permissive: "PERMISSIVE",
    }),
  )
    ? []
    : affected.map((role) =>
        finding(role, "unmigrated", `POLICY ${name} ON ${table}`),
      );
};

// Not a `$grant$` dollar-quote tag, which wraps a statement rather than being one.
const STATEMENT_START = /(?<![\w$])(?:GRANT\b|CREATE\s+POLICY\b)/iu;

/** Each GRANT or CREATE POLICY statement in the text, from its keyword. */
const statementsIn = (text: string): string[] =>
  withoutSqlComments(text)
    .split(";")
    .flatMap((chunk) => {
      const start = STATEMENT_START.exec(chunk);
      return start === null ? [] : [chunk.slice(start.index).trim()];
    });

/** What the text grants a production role beyond the census. */
export const findUnmigratedGrants = (text: string): Finding[] =>
  STATEMENT_START.test(text)
    ? statementsIn(text).flatMap((statement) => [
        ...grantFindings(statement),
        ...policyFindings(statement),
      ])
    : [];

// --- Syntax -------------------------------------------------------------------

const quasiText = (quasi: unknown): string => {
  const value = isAstNode(quasi) ? quasi.value : undefined;
  if (typeof value !== "object" || value === null) {
    return "";
  }
  if ("cooked" in value && typeof value.cooked === "string") {
    return value.cooked;
  }
  return "raw" in value && typeof value.raw === "string" ? value.raw : "";
};

/** Calls that run their SQL argument: drizzle, Bun SQL and PGlite. */
const EXECUTORS = new Set([
  "exec",
  "execute",
  "query",
  "raw",
  "run",
  "simple",
  "unsafe",
]);

const isStringRaw = (tag: unknown): boolean =>
  isAstNode(tag) &&
  tag.type === "MemberExpression" &&
  memberPropertyName(tag) === "raw" &&
  isAstNode(tag.object) &&
  tag.object.type === "Identifier" &&
  tag.object.name === "String";

/** Expressions a statement passes through on its way to an executor. */
const CARRIERS = new Set([
  "ArrayExpression",
  "BinaryExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "SpreadElement",
  "TemplateLiteral",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

const calleeName = (callee: unknown): string | null => {
  const unwrapped = unwrapExpression(callee);
  if (unwrapped?.type === "Identifier" && typeof unwrapped.name === "string") {
    return unwrapped.name;
  }
  return unwrapped?.type === "MemberExpression"
    ? (memberPropertyName(unwrapped) ?? null)
    : null;
};

/** String methods whose result still holds the statement text. */
const TEXT_METHODS = new Set([
  "concat",
  "join",
  "trim",
  "trimEnd",
  "trimStart",
]);

/** The reads of the variable a declarator binds, or null if it binds none. */
type BindingReads = (declarator: AstNode) => readonly AstNode[] | null;

/**
 * Whether the literal reaches SQL execution: a tagged template (other than
 * `String.raw`), or an argument of an executor call, directly or through a
 * variable holding it. A statement held as data, such as a parser case or
 * an expected value, is not run.
 */
const isExecuted = (
  node: AstNode,
  readsOf: BindingReads,
  depth = 0,
): boolean => {
  let child: AstNode = node;
  let parent = isAstNode(node.parent) ? node.parent : null;
  while (parent !== null) {
    if (parent.type === "VariableDeclarator" && parent.init === child) {
      const reads = depth < 4 ? readsOf(parent) : null;
      return (
        reads !== null &&
        reads.some((read) => isExecuted(read, readsOf, depth + 1))
      );
    }
    const call = isAstNode(parent.parent) ? parent.parent : null;
    if (
      parent.type === "MemberExpression" &&
      parent.object === child &&
      TEXT_METHODS.has(memberPropertyName(parent) ?? "") &&
      call?.type === "CallExpression" &&
      call.callee === parent
    ) {
      child = call;
      parent = isAstNode(call.parent) ? call.parent : null;
      continue;
    }
    if (parent.type === "TaggedTemplateExpression") {
      return parent.quasi === child && !isStringRaw(parent.tag);
    }
    if (parent.type === "CallExpression") {
      const name = calleeName(parent.callee);
      return (
        Array.isArray(parent.arguments) &&
        parent.arguments.includes(child) &&
        name !== null &&
        EXECUTORS.has(name)
      );
    }
    if (!CARRIERS.has(parent.type)) {
      return false;
    }
    child = parent;
    parent = isAstNode(parent.parent) ? parent.parent : null;
  }
  return false;
};

const MESSAGES = {
  unmigrated:
    "This test grants {{role}} {{grant}}, which no migration grants (the role-privilege census does not hold it), so the test can pass on access production lacks. Grant it in a migration (and declare the policy in the schema), or replay the migration's own statements.",
  unresolved:
    "This test grants {{role}} {{grant}}, naming the role or object at run time, so the role-privilege census cannot confirm a migration grants it. Name both literally, or replay the migration's own statements.",
} as const;

type Pending = { node: Node; finding: Finding };

const DIRECTIVE =
  /^\s*(?:oxlint|eslint)-(disable|enable)(-next-line|-line)?(?=\s|$)/u;

type CommentSource = {
  getAllComments: () => readonly unknown[];
  getLocFromIndex: (index: number) => { line: number };
};

/** The lines directives for this rule silence: single lines and block spans. */
export type Directed = {
  lines: ReadonlySet<number>;
  spans: readonly { from: number; to: number }[];
};

export const isDirected = ({ lines, spans }: Directed, line: number) =>
  lines.has(line) || spans.some(({ from, to }) => from <= line && line <= to);

/** Whether a directive's rule list (up to ` -- reason`) reaches this rule. */
const namesThisRule = (afterKeyword: string): boolean => {
  const list = afterKeyword.split(/\s--/u, 1)[0] ?? "";
  const rules = list
    .split(",")
    .map((rule) => rule.trim())
    .filter((rule) => rule !== "");
  // A bare directive covers every rule.
  return rules.length === 0 || rules.includes(`${RULE_NAME}/${RULE_NAME}`);
};

/**
 * The lines directives for this rule silence. The rollout's changed-lines
 * gate must still report there: the directive hides the report, and without
 * it a reasoned disable on an untouched line would read as unused. A block
 * `oxlint-disable` runs to its `oxlint-enable` or the end of the file, and
 * only a block comment opens one, as only oxlint honours it there.
 */
export const directedLines = (source: CommentSource): Directed => {
  const lines = new Set<number>();
  const spans: { from: number; to: number }[] = [];
  let open: number | null = null;
  for (const comment of source.getAllComments()) {
    if (
      typeof comment !== "object" ||
      comment === null ||
      !("value" in comment) ||
      typeof comment.value !== "string" ||
      !("range" in comment) ||
      !Array.isArray(comment.range)
    ) {
      continue;
    }
    const match = DIRECTIVE.exec(comment.value);
    const [start, end] = comment.range;
    if (
      match === null ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !namesThisRule(comment.value.slice(match[0].length))
    ) {
      continue;
    }
    const [, action, scope] = match;
    if (action === "disable" && scope === "-next-line") {
      lines.add(source.getLocFromIndex(end).line + 1);
    } else if (action === "disable" && scope === "-line") {
      lines.add(source.getLocFromIndex(start).line);
    } else if (
      scope === undefined &&
      "type" in comment &&
      comment.type === "Block"
    ) {
      const line = source.getLocFromIndex(start).line;
      if (action === "disable") {
        open ??= line;
      } else if (open !== null) {
        spans.push({ from: open, to: line });
        open = null;
      }
    }
  }
  if (open !== null) {
    spans.push({ from: open, to: Number.POSITIVE_INFINITY });
  }
  return { lines, spans };
};

/** One mark per distinct source text in a file, so `${role}` twice is one name. */
const createMarks = () => {
  const marks = new Map<string, string>();
  const sources: string[] = [];
  return {
    markOf: (source: string): string => {
      const known = marks.get(source);
      if (known !== undefined) {
        return known;
      }
      const mark = `${MARK}${sources.length}${MARK}`;
      sources.push(source);
      marks.set(source, mark);
      return mark;
    },
    /** The text with each mark shown as the interpolation it stands for. */
    shown: (text: string): string =>
      text.replace(
        MARKED,
        (_marked, index: string) => `\${${sources[Number(index)] ?? index}}`,
      ),
  };
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        docs: {
          description:
            "Tests may grant production roles only what the migrations grant.",
        },
        messages: MESSAGES,
        schema: [],
      },
      createOnce(context) {
        let pending: Pending[] = [];
        let created = new Set<string>();
        let marks = createMarks();

        /** The loop's static strings, for `for (const x of ["a", "b"])`. */
        const loopStrings = (
          variable: NonNullable<ReturnType<typeof resolveVariable>>,
        ): string[] | null => {
          const definition = variable.defs.at(0);
          const declaration = definition?.parent;
          const loop = isAstNode(declaration) ? declaration.parent : null;
          if (
            variable.defs.length !== 1 ||
            !isAstNode(loop) ||
            loop.type !== "ForOfStatement" ||
            loop.left !== declaration ||
            !isAstNode(loop.right) ||
            loop.right.type !== "ArrayExpression" ||
            !Array.isArray(loop.right.elements)
          ) {
            return null;
          }
          const values = loop.right.elements.map((element: unknown) =>
            staticStringValue(element),
          );
          return values.every((value): value is string => value !== null)
            ? values
            : null;
        };

        /** The static strings an expression may hold, through bindings. */
        const resolvedStrings = (node: unknown, depth = 0): string[] | null => {
          const expression = unwrapExpression(node);
          const value = staticStringValue(expression);
          if (value !== null) {
            return [value];
          }
          if (expression === null || depth > 4) {
            return null;
          }
          if (isIdentifierReference(expression)) {
            const variable = resolveVariable(context, expression);
            if (variable === null) {
              return null;
            }
            const initializer = stableInitializer(variable);
            return initializer === null
              ? loopStrings(variable)
              : resolvedStrings(initializer, depth + 1);
          }
          // sql.identifier(name) and sql.raw(name) spell their argument.
          if (
            expression.type === "CallExpression" &&
            ["identifier", "raw"].includes(
              calleeName(expression.callee) ?? "",
            ) &&
            Array.isArray(expression.arguments) &&
            expression.arguments.length === 1
          ) {
            return resolvedStrings(expression.arguments[0], depth + 1);
          }
          return null;
        };

        /** Every text the template can produce, or one marked text. */
        const templateTexts = (node: AstNode): string[] => {
          const quasis = Array.isArray(node.quasis) ? node.quasis : [];
          const expressions = Array.isArray(node.expressions)
            ? node.expressions
            : [];
          const sources = expressions.map((expression: unknown) =>
            isAstNode(expression) ? context.sourceCode.getText(expression) : "",
          );
          // One spelling per distinct expression: `${table}` twice is one value.
          let bindings: Map<string, string>[] = [new Map()];
          for (const [index, source] of sources.entries()) {
            if (bindings[0]?.has(source) === true) {
              continue;
            }
            const resolved = resolvedStrings(expressions[index]);
            const spellings =
              resolved === null || resolved.length * bindings.length > 64
                ? [marks.markOf(source)]
                : resolved;
            bindings = bindings.flatMap((binding) =>
              spellings.map(
                (spelling) => new Map([...binding, [source, spelling]]),
              ),
            );
          }
          return bindings.map((binding) =>
            quasis
              .map((quasi: unknown, offset: number) =>
                offset === 0
                  ? quasiText(quasi)
                  : `${binding.get(sources[offset - 1] ?? "") ?? ""}${quasiText(quasi)}`,
              )
              .join(""),
          );
        };

        const readsOf: BindingReads = (declarator) => {
          const { id } = declarator;
          if (!isIdentifierReference(id)) {
            return null;
          }
          const variable = resolveVariable(context, id);
          return variable === null
            ? null
            : variable.references.flatMap((reference): AstNode[] =>
                reference.identifier !== id &&
                isAstNode(reference.identifier) &&
                reference.isRead()
                  ? [reference.identifier]
                  : [],
              );
        };

        const read = (node: Node, texts: readonly string[]) => {
          // Only what runs creates an object; a statement held as data,
          // such as a parser case, creates nothing.
          if (!isAstNode(node) || !isExecuted(node, readsOf)) {
            return;
          }
          for (const name of texts.flatMap(createdNames)) {
            created.add(name);
          }
          for (const finding of texts.flatMap(findUnmigratedGrants)) {
            pending.push({ node, finding });
          }
        };

        return {
          before: () => {
            pending = [];
            created = new Set();
            marks = createMarks();
            return isTestFile(filenameForContext(context));
          },
          Literal(node) {
            if (typeof node.value === "string") {
              read(node, [node.value]);
            }
          },
          TemplateLiteral(node) {
            if (isAstNode(node)) {
              read(node, templateTexts(node));
            }
          },
          "Program:exit"() {
            // One report per literal, kind and role, naming every grant.
            const groups = new Map<
              string,
              {
                node: Node;
                kind: Finding["kind"];
                role: string;
                grants: Set<string>;
              }
            >();
            for (const { node, finding } of pending) {
              if (
                created.has(finding.role) ||
                (finding.object !== null && created.has(finding.object))
              ) {
                continue;
              }
              const key = [
                node.range.join(":"),
                finding.kind,
                finding.role,
              ].join(" ");
              const group = groups.get(key) ?? {
                node,
                kind: finding.kind,
                role: finding.role,
                grants: new Set<string>(),
              };
              group.grants.add(marks.shown(finding.grant));
              groups.set(key, group);
            }
            let directed: Directed | undefined;
            for (const { node, kind, role, grants } of groups.values()) {
              // First-week rollout: only lines this change touched
              // (scripts/guard-rollouts/no-unmigrated-test-grant.json), and
              // lines a directive silences, so the directive stays in use.
              const line = context.sourceCode.getLocFromIndex(
                node.range[0],
              ).line;
              directed ??= directedLines(context.sourceCode);
              if (
                !isDirected(directed, line) &&
                !guardEnforcesLine({
                  guard: RULE_NAME,
                  file: filenameForContext(context),
                  line,
                })
              ) {
                continue;
              }
              context.report({
                node,
                messageId: kind,
                data: {
                  role: marks.shown(role),
                  grant: [...grants].join(", "),
                },
              });
            }
          },
        };
      },
    },
  },
});
