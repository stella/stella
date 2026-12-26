#!/usr/bin/env bun

// Lints migration SQL for operations that need an explicit reviewed
// acknowledgement (destructive changes, bulk backfills, access-control changes)
// and for structural invariants that are never allowed. Lock safety
// (concurrent indexes, NOT VALID, transaction nesting) is owned by squawk; see
// .squawk.toml.
//
// Acknowledgements are statement-scoped and rule-scoped. The comment must sit
// in the comment block directly above the statement it clears:
//
//   -- stella-migration-safety: reviewed drop-object - <why this is safe>
//
// An acknowledgement that clears nothing, names an unknown rule, or carries a
// reason shorter than MIN_ACKNOWLEDGEMENT_REASON_LENGTH is itself an error.

import { panic } from "better-result";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";
import { createSha256 } from "@stll/sha256/node";

import { CODE_OWNED_TABLES } from "../apps/api/src/db/code-owned-tables";
import { HIGH_VOLUME_TABLES } from "../apps/api/src/db/high-volume-tables";
import { PENDING_CONTRACT_MIGRATIONS } from "../apps/api/src/lib/db/pending-contract-migrations/registry";
import type { RequiredMigrationIndex } from "../apps/api/src/lib/db/required-migration-index";
import { ledgerMergeBase, readFileAtCommit } from "./ledger-membership";
// Statement hashes pin historical index work without exempting a whole file.
// The corpus test requires exact findings and forbids additions to this snapshot.
import indexFindingsSnapshot from "./migration-index-findings.json" with { type: "json" };
import type { MigrationSafetyRuleId } from "./migration-safety-rule-ids";
import {
  executedDmlTargets,
  IDENTIFIER_CHARACTER_PATTERN,
  IDENTIFIER_WORD_PATTERN,
  INDEX_BUILD_HINT_PATTERN,
  type IndexToken,
  isCreateTableAsQuery,
  isIndexKeyword,
  isInsertFromQuery,
  isPreDeployRowCopy,
  isPreDeployUpdate,
  isPreDeployValidateConstraint,
  isSelectIntoTable,
  isWhitespaceOnly,
  migrationStatementTokens,
  parseMigrationStatements,
  readMigrationRelation,
  RETURNING_KEYWORD,
  splitMigrationAlterActions,
  type Statement,
  UNIQUE_CONTRACT_MIGRATION_CUTOFF,
  UPDATE_CLAUSE_PREFIXES,
  UPDATE_KEYWORD,
  wordsWithDepth,
} from "./migration-statements";

type GuardedCategory = (typeof GUARDED_CATEGORIES)[number];

type GuardedRule = {
  id: MigrationSafetyRuleId;
  description: string;
  category: GuardedCategory;
  pattern?: RegExp;
  matches?: (statement: string) => boolean;
};

// Never acknowledgeable: the statement has to be rewritten.
type StatementInvariantRule = {
  id: MigrationSafetyRuleId;
  description: string | ((statement: Statement) => string);
  matches: (statement: Statement) => boolean;
  guidance: string;
};

type FileInvariantRule = {
  id: MigrationSafetyRuleId;
  description: string;
  matches: (statements: Statement[]) => boolean;
  guidance: string;
};

type Finding = {
  file: string;
  line: number;
  ruleId: string;
  description: string;
  guidance?: string;
  statementHash?: string;
};

type Acknowledgement = {
  line: number;
  ruleIds: string[];
  reason: string;
  usedRuleIds: Set<string>;
};

const GUARDED_CATEGORIES = [
  "destructive-change",
  "bulk-backfill",
  "access-control",
  "schema-contract",
] as const;

const GUARDED_CATEGORY_GUIDANCE = {
  "destructive-change":
    "Confirm the operation is safe for every running API task and how rollback is handled.",
  "bulk-backfill":
    "Migrations should be fast, additive DDL. Move bulk or idempotent backfills to an out-of-band batched script (see the pattern in apps/api/src/scripts/backfill-case-law-slugs.ts), or add a bounded WHERE clause.",
  "access-control":
    "Privilege, ownership, and policy changes widen or shift data access. Confirm least privilege and workspace isolation are preserved.",
  "schema-contract":
    "Ship uniqueness after compatible writers: move the SQL to the pending-contract registry, or name the writers that already enforce it in a typed acknowledgement.",
} as const satisfies Record<GuardedCategory, string>;

const ACKNOWLEDGEMENT_MARKER_PATTERN =
  /^\s*--\s*stella-migration-safety:\s*reviewed\b(?<rest>.*)$/iu;
// `<ids> - <reason>`: ids and reason split at the first ` - ` (whitespace,
// hyphen, whitespace), ids validated one by one.
const ACKNOWLEDGEMENT_SEPARATOR_PATTERN = /\s-\s/u;
const RULE_ID_PATTERN = /^[a-z][a-z0-9-]*$/iu;
const LINE_COMMENT_PATTERN = /^\s*--/u;
const MIN_ACKNOWLEDGEMENT_REASON_LENGTH = 12;

const DEFAULT_MIGRATIONS_DIR = "apps/api/drizzle";
const PENDING_CONTRACT_MIGRATIONS_DIR =
  "apps/api/src/lib/db/pending-contract-migrations";
// Migrations applied before the current rule set. Shared with squawk via
// scripts/check-migrations.sh. Entries are immutable migrations, so the list
// only shrinks (scripts/check-migration-baseline.ts); a listed file that no
// longer exists is an error.
const BASELINE_FILE = "scripts/migration-baseline.txt";

const ALTER_TABLE_PATTERN = /\bALTER\s+TABLE\b/iu;
const ALTER_COLUMN_TYPE_PATTERN =
  /\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/iu;
const LOCK_TIMEOUT_PATTERN =
  /^\s*SET\s+(?:LOCAL\s+|SESSION\s+)?lock_timeout\b/iu;
const STATEMENT_TIMEOUT_PATTERN =
  /^\s*SET\s+(?:LOCAL\s+|SESSION\s+)?statement_timeout\b/iu;
const WHERE_TAUTOLOGY_PATTERN =
  /^\s*(?:TRUE|1\s*=\s*1)\s*(?:$|;|\)|RETURNING\b)/iu;

const GRANT_PRIVILEGE_KEYWORDS =
  "SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE|EXECUTE|CREATE|CONNECT|TEMP|TEMPORARY|MAINTAIN|SET|ALTER";
const BROAD_GRANT_PATTERNS = [
  /^\s*GRANT\b[\s\S]*\bTO\s+PUBLIC\b/iu,
  /^\s*GRANT\s+ALL\b/iu,
  /^\s*GRANT\b[\s\S]*\bWITH\s+GRANT\s+OPTION\b/iu,
  // Role membership: the word after GRANT is a role, not a privilege. A quoted
  // role is masked to spaces, which the lookahead treats the same way.
  new RegExp(
    `^\\s*GRANT\\s+(?!(?:${GRANT_PRIVILEGE_KEYWORDS})\\b)[^;]*?\\bTO\\b`,
    "iu",
  ),
  /\bALTER\s+DEFAULT\s+PRIVILEGES\b/iu,
];
const CREATE_POLICY_PATTERN = /\bCREATE\s+POLICY\b/iu;
const POLICY_PREDICATE_PATTERN = /\b(?:USING|WITH\s+CHECK)\s*\(/iu;
const POLICY_TRUE_PREDICATE_PATTERN =
  /\b(?:USING|WITH\s+CHECK)\s*\(\s*TRUE\s*\)/iu;
// A policy with no USING and no WITH CHECK permits every row, the same as an
// explicit `USING (true)`.
const isUnconditionalPolicy = (statement: string): boolean =>
  CREATE_POLICY_PATTERN.test(statement) &&
  (POLICY_TRUE_PREDICATE_PATTERN.test(statement) ||
    !POLICY_PREDICATE_PATTERN.test(statement));
// `TO` cannot occur in a policy header except as the role clause, so its
// presence before the predicate is enough even when the role name is a masked
// quoted identifier.
const POLICY_ROLE_CLAUSE_PATTERN =
  /\bCREATE\s+POLICY\b[\s\S]*?\bTO\b[\s\S]*?\b(?:USING|WITH\s+CHECK)\b/iu;
const POLICY_PUBLIC_ROLE_PATTERN =
  /\bCREATE\s+POLICY\b[\s\S]*\bTO\s+(?:[^,\s]+\s*,\s*)*PUBLIC\b/iu;

// Object names are read from the unmasked statement, anchored to its first
// token so a comment or literal later in the statement cannot supply one.
const DROP_INDEX_NAME_PATTERN =
  /^\s*DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?<name>"[^"]+"|[\w.]+)/iu;
const CREATE_INDEX_NAME_PATTERN =
  /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?<name>"[^"]+"|[\w.]+)/iu;

const SET_KEYWORD = "SET";
const WHERE_KEYWORD = "WHERE";

// Scan an executable UPDATE found at `updateIndex` (parenthesis depth
// `baseDepth`) for a WHERE bounding it at that same depth. The update's clause
// runs until its enclosing parenthesis closes, a top-level `;`, `RETURNING`, or
// end of text. A WHERE living only inside a SET subquery sits one level deeper,
// so it does not bound the update and the row set stays the whole table. A
// WHERE whose whole predicate is a tautology (`WHERE true`, `WHERE 1 = 1`) does
// not bound it either. Returns true only when the statement is a real
// `UPDATE ... SET` with no bounding WHERE.
const isUnboundedUpdateAt = (
  statement: string,
  updateIndex: number,
  baseDepth: number,
): boolean => {
  let depth = baseDepth;
  let sawSet = false;

  for (
    let index = updateIndex + UPDATE_KEYWORD.length;
    index < statement.length;
    index++
  ) {
    const char = statement[index] ?? "";

    if (char === "(") {
      depth++;
      continue;
    }

    if (char === ")") {
      depth--;
      // Left the parenthesised context holding this UPDATE (e.g. a CTE body).
      if (depth < baseDepth) {
        break;
      }
      continue;
    }

    if (char === ";" && depth === baseDepth) {
      break;
    }

    const isWordStart =
      depth === baseDepth &&
      IDENTIFIER_CHARACTER_PATTERN.test(char) &&
      !IDENTIFIER_CHARACTER_PATTERN.test(statement[index - 1] ?? "");
    if (!isWordStart) {
      continue;
    }

    const word = (
      IDENTIFIER_WORD_PATTERN.exec(statement.slice(index))?.[0] ?? ""
    ).toUpperCase();

    if (word === SET_KEYWORD) {
      sawSet = true;
      continue;
    }
    if (word === RETURNING_KEYWORD) {
      break;
    }
    if (word === WHERE_KEYWORD && sawSet) {
      return WHERE_TAUTOLOGY_PATTERN.test(
        statement.slice(index + WHERE_KEYWORD.length),
      );
    }
  }

  return sawSet;
};

// True when the statement executes an UPDATE that rewrites every row. Catches
// top-level backfills, data-modifying CTEs (`WITH u AS (UPDATE ... RETURNING
// ...) ...`), and DO/function bodies (parseStatements surfaces their inner
// statements). `FOR`/`BEFORE`/`AFTER`/`OF`/`ON`/`DO UPDATE` clauses and `INSERT
// ... ON CONFLICT DO UPDATE` upserts are not executable updates and are skipped.
const isUnboundedUpdate = (statement: string): boolean => {
  let previousWord = "";

  for (const { word, index, depth } of wordsWithDepth(statement)) {
    if (
      word === UPDATE_KEYWORD &&
      !UPDATE_CLAUSE_PREFIXES.has(previousWord) &&
      isUnboundedUpdateAt(statement, index, depth)
    ) {
      return true;
    }

    previousWord = word;
  }

  return false;
};

type UniquenessToken = { kind: "word" | "punctuation"; value: string };

const isUniquenessWordCharacter = (char: string): boolean => {
  const code = char.codePointAt(0) ?? -1;
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    code === 95 ||
    (code >= 97 && code <= 122)
  );
};

const uniquenessTokens = (statement: string): UniquenessToken[] => {
  const tokens: UniquenessToken[] = [];
  for (let index = 0; index < statement.length;) {
    const char = statement[index] ?? "";
    if (char === "(" || char === ")" || char === ",") {
      tokens.push({ kind: "punctuation", value: char });
      index++;
      continue;
    }
    if (!isUniquenessWordCharacter(char)) {
      index++;
      continue;
    }
    const start = index;
    while (
      index < statement.length &&
      isUniquenessWordCharacter(statement[index] ?? "")
    ) {
      index++;
    }
    tokens.push({
      kind: "word",
      value: statement.slice(start, index).toUpperCase(),
    });
  }
  return tokens;
};

const isUniquenessKeyword = (
  tokens: UniquenessToken[],
  index: number,
): boolean => {
  const token = tokens[index];
  return (
    token?.kind === "word" &&
    (token.value === "UNIQUE" ||
      token.value === "EXCLUDE" ||
      (token.value === "PRIMARY" && tokens[index + 1]?.value === "KEY"))
  );
};

// ALTER TABLE's ADD grammar has two uniqueness-producing branches: table
// constraints and column definitions. Their contract keyword is at the action's
// top level, while commas in modifiers such as INCLUDE are parenthesized.
const addsUniquenessContract = (tokens: UniquenessToken[]): boolean => {
  if (tokens[0]?.value !== "ALTER" || tokens[1]?.value !== "TABLE") {
    return false;
  }

  let depth = 0;
  let actionIsAdd = false;
  for (let index = 2; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.value === "(") {
      depth++;
      continue;
    }
    if (token?.value === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) {
      continue;
    }
    if (token?.value === ",") {
      actionIsAdd = false;
      continue;
    }
    if (!actionIsAdd) {
      actionIsAdd = token?.value === "ADD";
      continue;
    }
    if (isUniquenessKeyword(tokens, index)) {
      return true;
    }
  }
  return false;
};

const addsUniqueIndex = (tokens: UniquenessToken[]): boolean =>
  tokens[0]?.value === "CREATE" &&
  tokens[1]?.value === "UNIQUE" &&
  tokens[2]?.value === "INDEX";

const GUARDED_RULES = [
  {
    id: "add-unique-constraint",
    description:
      "adds a uniqueness contract to a table that predates this migration",
    category: "schema-contract",
    matches: (statement) => {
      const tokens = uniquenessTokens(statement);
      return addsUniqueIndex(tokens) || addsUniquenessContract(tokens);
    },
  },
  {
    id: "drop-object",
    description: "drops a database object",
    category: "destructive-change",
    pattern:
      /\bDROP\s+(?:DATABASE|DOMAIN|EXTENSION|FUNCTION|INDEX|MATERIALIZED\s+VIEW|OWNED|POLICY|PROCEDURE|ROLE|RULE|SCHEMA|SEQUENCE|TABLE|TRIGGER|TYPE|VIEW)\b/iu,
  },
  {
    id: "drop-column",
    description: "drops a table column",
    category: "destructive-change",
    pattern:
      /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!(?:CONSTRAINT|DEFAULT|EXPRESSION|IDENTITY|NOT\s+NULL)\b)\S+/iu,
  },
  {
    id: "drop-column-identity",
    description: "drops a column's identity or generated expression",
    category: "destructive-change",
    pattern: /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?:EXPRESSION|IDENTITY)\b/iu,
  },
  {
    id: "drop-constraint",
    description: "drops a table constraint",
    category: "destructive-change",
    pattern: /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+CONSTRAINT\b/iu,
  },
  {
    id: "rename-table-or-column",
    description: "renames a table or column",
    category: "destructive-change",
    pattern: /\bALTER\s+TABLE\b[\s\S]*\bRENAME\b/iu,
  },
  {
    id: "rename-enum-value",
    description: "renames an enum value",
    category: "destructive-change",
    pattern: /\bALTER\s+TYPE\b[\s\S]*\bRENAME\s+VALUE\b/iu,
  },
  {
    id: "alter-column-type",
    description: "changes a column type",
    category: "destructive-change",
    matches: (statement) =>
      ALTER_TABLE_PATTERN.test(statement) &&
      ALTER_COLUMN_TYPE_PATTERN.test(statement),
  },
  {
    id: "truncate-table",
    description: "truncates table data",
    category: "destructive-change",
    pattern: /\bTRUNCATE\b/iu,
  },
  {
    id: "delete-data",
    description: "deletes table data",
    category: "destructive-change",
    pattern: /\bDELETE\s+FROM\b/iu,
  },
  {
    id: "set-unlogged",
    description: "makes a table unlogged (data is lost on crash recovery)",
    category: "destructive-change",
    pattern: /\bALTER\s+TABLE\b[\s\S]*\bSET\s+UNLOGGED\b/iu,
  },
  {
    id: "disable-trigger",
    description: "disables triggers (skips FK, audit, or sync enforcement)",
    category: "destructive-change",
    pattern: /\bALTER\s+TABLE\b[\s\S]*\bDISABLE\s+TRIGGER\b/iu,
  },
  {
    id: "unbounded-update",
    description: "runs a full-table UPDATE with no bounding WHERE clause",
    category: "bulk-backfill",
    matches: isUnboundedUpdate,
  },
  {
    id: "insert-select",
    description:
      "copies rows from another relation (INSERT ... SELECT ... FROM)",
    category: "bulk-backfill",
    matches: isInsertFromQuery,
  },
  {
    id: "merge",
    description: "runs a MERGE statement",
    category: "bulk-backfill",
    pattern: /\bMERGE\s+INTO\b/iu,
  },
  {
    id: "create-table-as",
    description: "materialises a query into a new table (CREATE TABLE AS)",
    category: "bulk-backfill",
    matches: isCreateTableAsQuery,
  },
  {
    id: "materialized-view-populate",
    description: "populates a materialized view during the migration",
    category: "bulk-backfill",
    matches: (statement) =>
      /\bREFRESH\s+MATERIALIZED\s+VIEW\b/iu.test(statement) ||
      (/\bCREATE\s+MATERIALIZED\s+VIEW\b/iu.test(statement) &&
        !/\bWITH\s+NO\s+DATA\b/iu.test(statement)),
  },
  {
    id: "recursive-cte",
    description: "uses a recursive CTE (WITH RECURSIVE)",
    category: "bulk-backfill",
    pattern: /\bWITH\s+RECURSIVE\b/iu,
  },
  {
    id: "disable-row-level-security",
    description: "disables or stops forcing row-level security",
    category: "access-control",
    pattern:
      /\bALTER\s+TABLE\b[\s\S]*\b(?:DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/iu,
  },
  {
    // Routine grants of table privileges to a named service role are the
    // house pattern for every new table and are not flagged. Broad grants are:
    // to PUBLIC, of ALL, WITH GRANT OPTION, role membership, or defaults that
    // apply to objects created later.
    id: "grant-privileges",
    description:
      "grants broad privileges (PUBLIC, ALL, GRANT OPTION, role membership, or default privileges)",
    category: "access-control",
    matches: (statement) =>
      BROAD_GRANT_PATTERNS.some((pattern) => pattern.test(statement)),
  },
  {
    id: "alter-policy",
    description: "alters a row-level security policy",
    category: "access-control",
    pattern: /\bALTER\s+POLICY\b/iu,
  },
  {
    // A `USING (true)` policy scoped `TO <role>` is how global (non-tenant)
    // tables expose themselves to a specific service role. The same predicate
    // with no role clause, or `TO PUBLIC`, disables row-level security for
    // everyone.
    id: "permissive-policy",
    description:
      "creates an unconditionally true policy that is not restricted to a named role",
    category: "access-control",
    matches: (statement) =>
      isUnconditionalPolicy(statement) &&
      (!POLICY_ROLE_CLAUSE_PATTERN.test(statement) ||
        POLICY_PUBLIC_ROLE_PATTERN.test(statement)),
  },
  {
    id: "security-definer",
    description: "defines a SECURITY DEFINER routine",
    category: "access-control",
    pattern: /\bSECURITY\s+DEFINER\b/iu,
  },
  {
    id: "change-owner",
    description: "changes an object's owner",
    category: "access-control",
    pattern: /\bOWNER\s+TO\b/iu,
  },
  {
    id: "set-schema",
    description: "moves an object to another schema",
    category: "access-control",
    pattern: /\bSET\s+SCHEMA\b/iu,
  },
] satisfies GuardedRule[];

const HIGH_VOLUME_TABLE_NAMES = new Set<string>(HIGH_VOLUME_TABLES);
const HIGH_VOLUME_INDEX_BUILD_RULE_ID =
  "high-volume-index-build" satisfies MigrationSafetyRuleId;

// True when the statement rewrites rows of a registered high-volume table. An
// INSERT counts only when it copies rows out of another relation.
const isHighVolumeTableDml = (statement: Statement): boolean =>
  executedDmlTargets(statement).some(
    ({ verb, schema, table }) =>
      schema === "public" &&
      HIGH_VOLUME_TABLE_NAMES.has(table) &&
      (verb !== "INSERT" || isInsertFromQuery(statement.text)),
  );

const CODE_OWNED_TABLE_NAMES = new Set<string>(CODE_OWNED_TABLES);

// DELETE stays allowed: removing a row the code no longer declares, or one an
// older migration seeded, converges every database on the code's state.
const isCodeOwnedTableWrite = (statement: Statement): boolean =>
  executedDmlTargets(statement).some(
    ({ verb, schema, table }) =>
      verb !== "DELETE" &&
      schema === "public" &&
      CODE_OWNED_TABLE_NAMES.has(table),
  );

// Calls whose result depends on when, or by which draw, the statement runs.
// Matched against masked text, so a quoted identifier, string literal or
// comment never matches; the SQL-standard datetime keywords take no
// parentheses.
const VOLATILE_VALUE_PATTERN =
  /\b(?:(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|random|gen_random_uuid|uuid_generate_v1|uuid_generate_v1mc|uuid_generate_v4|uuidv4|uuidv7)\s*\(|(?:current_timestamp|current_time|current_date|localtimestamp|localtime)\b)/iu;

// A row written from the clock or a random draw differs between a database
// that ran the migration at deploy time and one migrated from scratch later,
// so the clean and upgraded catalogs never converge. Column DEFAULTs in DDL
// are not writes and stay allowed; DELETE writes no value.
const isVolatileDataWrite = (statement: Statement): boolean =>
  VOLATILE_VALUE_PATTERN.test(statement.text) &&
  executedDmlTargets(statement).some(
    ({ verb, schema }) => verb !== "DELETE" && schema === "public",
  );

const ONLINE_BACKFILL_GUIDANCE =
  "Move data changes to the post-deploy online phase owned by apps/api/src/db/backfill-runtime.ts; use its bounded, resumable backfill pattern.";

const ROUTINE_OPTION_KEYWORDS = new Set([
  "as",
  "called",
  "cost",
  "external",
  "immutable",
  "language",
  "leakproof",
  "not",
  "parallel",
  "returns",
  "rows",
  "security",
  "set",
  "stable",
  "strict",
  "support",
  "transform",
  "volatile",
  "window",
]);

type SearchPathSetting =
  | { type: "accepted" }
  | { type: "missing" }
  | { type: "repeated" }
  | { type: "non-canonical" }
  | { type: "reset" };

const CANONICAL_SEARCH_PATH_PATTERN =
  /^\s*(?:=|TO)\s*(?:(?!pg_temp)[a-z_][a-z0-9_]*\s*,\s*)*pg_temp\s*$/u;

// Setting names are case-insensitive and may be quoted, so a quoted
// "search_path" names the same setting as the bare keyword.
const isSearchPathName = (token: IndexToken | undefined): boolean =>
  token !== undefined &&
  token.kind !== "punctuation" &&
  token.value.toLowerCase() === "search_path";

const readSecurityDefinerSearchPath = (
  statement: Statement,
): { functionName: string; setting: SearchPathSetting } | undefined => {
  const tokens = migrationStatementTokens(statement);
  const functionIndex = tokens.findIndex((token) =>
    isIndexKeyword(token, "function"),
  );
  const isSecurityDefinerFunction = tokens.some(
    (token, index) =>
      isIndexKeyword(token, "security") &&
      isIndexKeyword(tokens[index + 1], "definer"),
  );
  if (functionIndex === -1) {
    return undefined;
  }

  const nameEnd = tokens.findIndex(
    (token, index) => index > functionIndex && token.value === "(",
  );
  const functionName = tokens
    .slice(functionIndex + 1, nameEnd === -1 ? functionIndex + 2 : nameEnd)
    .map(({ value }) => value)
    .join("");
  const settingIndexes = tokens.flatMap((token, index) =>
    isIndexKeyword(token, "set") && isSearchPathName(tokens[index + 1])
      ? [index]
      : [],
  );
  const resetIndexes = tokens.flatMap((token, index) =>
    isIndexKeyword(token, "reset") &&
    (isSearchPathName(tokens[index + 1]) ||
      isIndexKeyword(tokens[index + 1], "all"))
      ? [index]
      : [],
  );
  const isCreate = tokens.some((token) => isIndexKeyword(token, "create"));
  const isAlter = tokens.some((token) => isIndexKeyword(token, "alter"));
  if (!isCreate && !isAlter) {
    return undefined;
  }
  if (isCreate && !isSecurityDefinerFunction) {
    return undefined;
  }
  if (resetIndexes.length > 0) {
    return {
      functionName: functionName || "<unknown>",
      setting: { type: "reset" },
    };
  }
  if (settingIndexes.length > 1) {
    return { functionName, setting: { type: "repeated" } };
  }
  if (!isSecurityDefinerFunction && settingIndexes.length === 0) {
    return undefined;
  }

  const settingIndex = settingIndexes.at(0);
  if (settingIndex === undefined) {
    return { functionName, setting: { type: "missing" } };
  }

  const valueStart = tokens[settingIndex + 1]?.index;
  if (valueStart === undefined) {
    return { functionName, setting: { type: "non-canonical" } };
  }
  const pathEnd = tokens.find(
    (token, index) =>
      index > settingIndex + 1 &&
      token.kind !== "punctuation" &&
      ROUTINE_OPTION_KEYWORDS.has(token.value.toLowerCase()),
  )?.index;
  const leadingMaskedCharacters = statement.text.length - statement.raw.length;
  const originalValue = statement.raw.slice(
    valueStart - leadingMaskedCharacters + "search_path".length,
    pathEnd === undefined ? undefined : pathEnd - leadingMaskedCharacters,
  );
  return {
    functionName,
    setting: CANONICAL_SEARCH_PATH_PATTERN.test(originalValue)
      ? { type: "accepted" }
      : { type: "non-canonical" },
  };
};

const securityDefinerSearchPathEndsWithPgTemp = (
  statement: Statement,
): boolean => {
  const result = readSecurityDefinerSearchPath(statement);
  if (!result) {
    return true;
  }
  switch (result.setting.type) {
    case "accepted":
      return true;
    case "missing":
    case "repeated":
    case "non-canonical":
    case "reset":
      return false;
    default: {
      result.setting satisfies never;
      return panic("Unhandled search_path setting");
    }
  }
};

const STATEMENT_INVARIANT_RULES = [
  {
    id: "security-definer-search-path",
    description: (statement) => {
      const result = readSecurityDefinerSearchPath(statement);
      if (!result) {
        return "function <unknown> has an invalid search_path setting";
      }
      switch (result.setting.type) {
        case "repeated":
          return `function ${result.functionName} has a repeated search_path setting`;
        case "reset":
          return `function ${result.functionName} resets search_path`;
        case "missing":
          return `function ${result.functionName} is missing a search_path setting`;
        case "non-canonical":
          return `function ${result.functionName} has a non-canonical search_path setting`;
        case "accepted":
          return panic("Accepted search_path cannot produce a finding");
        default: {
          result.setting satisfies never;
          return panic("Unhandled search_path setting");
        }
      }
    },
    matches: (statement) =>
      !statement.deferred &&
      !securityDefinerSearchPathEndsWithPgTemp(statement),
    guidance:
      "Use exactly one SET search_path = <unquoted lowercase identifiers>, pg_temp clause.",
  },
  {
    id: "pre-deploy-concurrent-index",
    description: "builds an index concurrently during the pre-deploy phase",
    matches: ({ deferred, text }) =>
      !deferred &&
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/iu.test(text),
    guidance:
      "Register the index in ONLINE_MIGRATION_INDEXES in apps/api/src/db/online-migrations.ts, which builds it concurrently after deploy.",
  },
  {
    id: "pre-deploy-validate-constraint",
    description: "validates a constraint during the pre-deploy phase",
    matches: ({ deferred, text }) =>
      !deferred && isPreDeployValidateConstraint(text),
    guidance:
      "Add the constraint NOT VALID in the migration, then validate it in the post-deploy online phase owned by apps/api/src/db/online-migrations.ts.",
  },
  {
    id: "pre-deploy-update",
    description: "updates existing rows during the pre-deploy phase",
    matches: isPreDeployUpdate,
    guidance: ONLINE_BACKFILL_GUIDANCE,
  },
  {
    id: "pre-deploy-row-copy",
    description:
      "copies or materialises existing rows (INSERT ... SELECT, MERGE, CREATE TABLE AS, a populated materialized view) during the pre-deploy phase",
    matches: ({ deferred, enclosingLine, text }) =>
      !deferred &&
      (isPreDeployRowCopy(text) ||
        (enclosingLine === undefined && isSelectIntoTable(text))),
    guidance: ONLINE_BACKFILL_GUIDANCE,
  },
  {
    id: "pre-deploy-dynamic-sql",
    description:
      "runs an operation the pre-deploy phase refuses (a row update or copy, VALIDATE CONSTRAINT) through EXECUTE in a DO block",
    matches: ({ executableRefusedOperation }) =>
      executableRefusedOperation === true,
    guidance:
      "Run the operation as plain SQL in the post-deploy online phase: backfills through apps/api/src/db/backfill-runtime.ts, validation through apps/api/src/db/online-migrations.ts.",
  },
  {
    id: "pre-deploy-row-loop",
    description:
      "loops over relation rows in a DO block or stored function during the pre-deploy phase",
    matches: ({ rowLoop }) => rowLoop === true,
    guidance: ONLINE_BACKFILL_GUIDANCE,
  },
  {
    id: "on-conflict-column-target",
    description: "uses a column-target ON CONFLICT clause",
    matches: ({ text }) => /\bON\s+CONFLICT\s*\([^)]*\)/iu.test(text),
    guidance:
      "Use ON CONFLICT ON CONSTRAINT for a named table constraint, or use WHERE NOT EXISTS when the arbiter is a partial unique index.",
  },
  {
    id: "code-owned-table-write",
    description: "inserts or updates rows of a table the application code owns",
    matches: isCodeOwnedTableWrite,
    guidance: `The application writes these rows from its own declarations at boot, so a migration copy drifts from what the code declares and from a database migrated at another time. Declare the row in code (scheduler jobs: DECLARED_SCHEDULER_JOBS in apps/api/src/lib/scheduler/jobs.ts); a migration may only DELETE rows the code no longer owns. Registered tables: ${CODE_OWNED_TABLES.join(", ")}.`,
  },
  {
    id: "volatile-data-write",
    description:
      "writes rows from the clock or a random draw (now(), current_timestamp, random(), gen_random_uuid(), ...)",
    matches: isVolatileDataWrite,
    guidance:
      'A database migrated at deploy time and one migrated from scratch later then hold different rows. Seed literal values; for a column whose own DEFAULT is volatile (an id, a created_at), omit it or write DEFAULT (INSERT ... DEFAULT, UPDATE ... SET "updated_at" = DEFAULT), which the migration catalog comparison already excludes; or write the row from application code.',
  },
  {
    id: "high-volume-table-dml",
    description:
      "rewrites rows of a high-volume table inside the migration transaction",
    matches: isHighVolumeTableDml,
    guidance: `The table holds millions of rows in production and the statement runs under the migration's statement budget whatever its WHERE clause matches. Keep the migration to DDL and register the data repair as an online repair in apps/api/src/db/online-migrations.ts (bounded batches over an indexed access path, resumable, validated on completion). Registered tables: ${HIGH_VOLUME_TABLES.join(", ")}.`,
  },
] satisfies StatementInvariantRule[];

const STATEMENT_INVARIANT_RULE_IDS = new Set<string>([
  ...STATEMENT_INVARIANT_RULES.map((rule) => rule.id),
  HIGH_VOLUME_INDEX_BUILD_RULE_ID,
]);

// Statements allowed before the timeouts are set: only other SET commands. The
// timeouts must precede the first migration operation, or that operation runs
// without them.
const SET_STATEMENT_PATTERN = /^\s*SET\b/iu;

const isTimeoutSetBeforeFirstOperation = (
  statements: Statement[],
  timeoutPattern: RegExp,
): boolean => {
  for (const statement of statements) {
    if (timeoutPattern.test(statement.text)) {
      return true;
    }
    if (!SET_STATEMENT_PATTERN.test(statement.text)) {
      return false;
    }
  }

  return false;
};

const FILE_INVARIANT_RULES = [
  {
    id: "missing-lock-timeout",
    description:
      "does not set lock_timeout before the first migration operation",
    matches: (statements) =>
      !isTimeoutSetBeforeFirstOperation(statements, LOCK_TIMEOUT_PATTERN),
    guidance:
      "Start the migration with SET LOCAL lock_timeout = '<short>'; so a blocked DDL lock fails fast instead of queueing behind live traffic.",
  },
  {
    id: "missing-statement-timeout",
    description:
      "does not set statement_timeout before the first migration operation",
    matches: (statements) =>
      !isTimeoutSetBeforeFirstOperation(statements, STATEMENT_TIMEOUT_PATTERN),
    guidance:
      "Start the migration with SET LOCAL statement_timeout = '<bound>'; so a slow statement cannot hold locks indefinitely.",
  },
] satisfies FileInvariantRule[];

// Every id in MIGRATION_SAFETY_RULE_IDS names a rule defined above.
type DefinedRuleId =
  | (typeof GUARDED_RULES)[number]["id"]
  | (typeof STATEMENT_INVARIANT_RULES)[number]["id"]
  | (typeof FILE_INVARIANT_RULES)[number]["id"]
  | typeof HIGH_VOLUME_INDEX_BUILD_RULE_ID;
true satisfies [Exclude<MigrationSafetyRuleId, DefinedRuleId>] extends [never]
  ? true
  : never;

const KNOWN_RULE_IDS = new Set<string>(GUARDED_RULES.map((rule) => rule.id));

const usage = () => {
  console.error(
    "Usage: bun scripts/check-migration-safety.ts [apps/api/drizzle/<migration>/migration.sql ...]",
  );
};

const duplicatesIn = (names: readonly string[]): string[] => [
  ...new Set(names.filter((name, at) => names.indexOf(name) !== at)),
];

const indexLedgerSection = v.pipe(
  v.array(
    v.string("holds an entry that is not an index name"),
    "is not a list of index names",
  ),
  v.check(
    (names) => duplicatesIn(names).length === 0,
    ({ input }) => `lists ${duplicatesIn(input).join(", ")} more than once`,
  ),
);

/**
 * An unproven entry means no query-plan contract proves a reader of the index
 * yet, not that nothing reads it: dropping one needs production scan evidence
 * (`pg_stat_user_indexes.idx_scan`), never the entry alone.
 */
const indexLedgerSchema = v.strictObject({
  /** Online indexes no committed query plan scans yet. */
  unproven: indexLedgerSection,
  /** Online indexes keyed or filtered on a column every update stamps. */
  stamped: indexLedgerSection,
  /** Schema indexes no committed query plan scans yet. */
  schemaUnproven: indexLedgerSection,
  /** Schema indexes keyed or filtered on a column every update stamps. */
  schemaStamped: indexLedgerSection,
});

export type IndexLedger = Readonly<v.InferOutput<typeof indexLedgerSchema>>;

/** The ledger at a base: a section the base does not have yet is absent. */
const baseIndexLedgerSchema = v.partial(v.object(indexLedgerSchema.entries));

export type BaseIndexLedger = Readonly<
  v.InferOutput<typeof baseIndexLedgerSchema>
>;

/** What is wrong with the ledger, under the section key it concerns. */
export type IndexLedgerIssue = {
  /** The section key, or null when the ledger is not an object at all. */
  key: string | null;
  message: string;
};

const INDEX_LEDGER_SECTIONS = Object.keys(indexLedgerSchema.entries).join(", ");

const indexLedgerIssue = (issue: v.BaseIssue<unknown>): IndexLedgerIssue => {
  const key = issue.path?.at(0)?.key;
  if (typeof key !== "string") {
    return { key: null, message: "is not an object of ledger sections" };
  }
  if (issue.type !== "strict_object") {
    return { key, message: issue.message };
  }
  return {
    key,
    message: `${issue.expected === "never" ? "is not a ledger section" : "is missing"}; the ledger holds exactly ${INDEX_LEDGER_SECTIONS}`,
  };
};

export const formatIndexLedgerIssue = ({
  key,
  message,
}: IndexLedgerIssue): string =>
  `${INDEX_LEDGER_FILE}${key === null ? "" : ` section ${key}`} ${message}.`;

/**
 * The ledger as the branch holds it: exactly the four sections, each a list
 * of index names without repeats.
 */
export const parseIndexLedger = (
  value: unknown,
):
  | { success: true; ledger: IndexLedger }
  | { success: false; issues: IndexLedgerIssue[] } => {
  const parsed = v.safeParse(indexLedgerSchema, value);
  return parsed.success
    ? { success: true, ledger: parsed.output }
    : { success: false, issues: parsed.issues.map(indexLedgerIssue) };
};

const UNPROVEN_MEANING =
  "an unproven entry means no query-plan contract proves a reader yet, not that nothing reads the index, so dropping one needs production scan evidence (pg_stat_user_indexes.idx_scan), never the entry alone";

export type ReaderIndex = RequiredMigrationIndex & {
  readerName?: string;
  /** Whether the index entry that declares it is still `pending`. */
  pending?: boolean;
};

export type IndexReaderInput = {
  /**
   * The online indexes. `readerName` is the name a query plan scans the
   * index under, when that is not its own: a cutover's staged index is
   * renamed to its final name.
   */
  indexes: readonly ReaderIndex[];
  /** The indexes the schema declares that no online migration builds. */
  schemaIndexes: readonly RequiredMigrationIndex[];
  /** Per high-volume table, the columns every update stamps (`$onUpdate`). */
  stampedColumns: ReadonlyMap<string, readonly string[]>;
  /** Indexes a query-plan contract's committed plan scans. */
  scannedIndexes: ReadonlySet<string>;
  /** Pending online indexes whose reader lands when their entry is finalized. */
  awaitingReader: readonly string[];
  ledger: IndexLedger;
  /** The ledger at the comparison base; null when the base has none. */
  baseLedger: BaseIndexLedger | null;
};

export const INDEX_LEDGER_FILE = "scripts/migration-index-ledger.json";
export const PLAN_CONTRACTS_FILE =
  "apps/api/src/tests/query-plans/contracts.json";

const stampedColumnsIn = (
  { definitionBody, tableName }: RequiredMigrationIndex,
  stampedColumns: IndexReaderInput["stampedColumns"],
): string[] =>
  (stampedColumns.get(tableName) ?? []).filter((column) =>
    new RegExp(`(?<![\\w$"])"?${column}"?(?![\\w$])`, "u").test(
      // A string literal such as `metadata ->> 'updated_at'` names no column.
      definitionBody.replaceAll(/'(?:[^']|'')*'/gu, "''"),
    ),
  );

/**
 * Every index on a high-volume table is written by every insert and by
 * every update that is not HOT, so one nobody reads only costs. A new
 * non-unique index there names its reader: a query-plan contract whose
 * committed plan scans it. And none keys or filters on a column every update
 * stamps (`updated_at`): PostgreSQL can apply an update as HOT only when it
 * changes no indexed column, so one such index makes every update of the
 * table rewrite all of its indexes. An index the schema declares, built by
 * a schema migration rather than online, is held to the same rules. The
 * ledger holds the indexes that predate the rule; it only shrinks. Its
 * unproven sections list indexes whose reader no contract proves yet, which
 * production may still scan. A pending online index may name its reader when
 * its entry is finalized, if it is listed as awaiting one
 * (`migration-index-awaiting-reader.ts`).
 */
export const checkIndexReaders = ({
  indexes,
  schemaIndexes,
  stampedColumns,
  scannedIndexes,
  awaitingReader,
  ledger,
  baseLedger,
}: IndexReaderInput): string[] => {
  const problems: string[] = [];
  const checkOrigin = (
    origin: readonly ReaderIndex[],
    kind: string,
    unprovenSection: "unproven" | "schemaUnproven",
    stampedSection: "stamped" | "schemaStamped",
  ) => {
    const unproven = new Set(ledger[unprovenSection]);
    const stamped = new Set(ledger[stampedSection]);
    const byName = new Map(origin.map((index) => [index.name, index]));
    for (const index of origin) {
      const reader = index.readerName ?? index.name;
      if (
        !index.isUnique &&
        !scannedIndexes.has(reader) &&
        !unproven.has(reader) &&
        !(index.pending === true && awaitingReader.includes(index.name))
      ) {
        problems.push(
          `${index.name} on ${index.tableName} names no reader: no query-plan contract proves one. Add the query that needs it to the query-plan contracts (${PLAN_CONTRACTS_FILE}) with a plan that scans it, or drop the index.`,
        );
      }
      const columns = stampedColumnsIn(index, stampedColumns);
      if (columns.length > 0 && !stamped.has(index.name)) {
        problems.push(
          `${index.name} on ${index.tableName} reads ${columns.join(", ")}, which every update stamps, so no update of the table could be HOT: key the read on a column that changes only with what it orders.`,
        );
      }
    }
    for (const name of unproven) {
      const index = byName.get(name);
      if (
        !index ||
        index.isUnique ||
        scannedIndexes.has(name) ||
        (index.readerName ?? name) !== name
      ) {
        problems.push(
          `${INDEX_LEDGER_FILE} lists ${name} as ${unprovenSection}, but ${index ? "a query-plan contract scans it, it is unique, or it is read under its final name" : `no ${kind} on a high-volume table has that name`}: remove the entry (${UNPROVEN_MEANING}).`,
        );
      }
    }
    for (const name of stamped) {
      const index = byName.get(name);
      if (!index || stampedColumnsIn(index, stampedColumns).length === 0) {
        problems.push(
          `${INDEX_LEDGER_FILE} lists ${name} as ${stampedSection}, but ${index ? "it reads no stamped column" : `no ${kind} on a high-volume table has that name`}: remove the entry.`,
        );
      }
    }
  };
  checkOrigin(indexes, "online index", "unproven", "stamped");
  checkOrigin(schemaIndexes, "schema index", "schemaUnproven", "schemaStamped");
  if (baseLedger !== null) {
    // A section the base lacks is created once, by the change that adds it,
    // and only shrinks from then on: the branch's own ledger always holds all
    // four sections (`parseIndexLedger`), so once this layout lands every
    // base has all four keys and no section is created again. An entry may
    // move between the online and schema sections of one kind: an index
    // rebuilt online under its own name stays the same index.
    const gained = (
      current: readonly string[],
      base: readonly string[],
    ): string[] => current.filter((name) => !base.includes(name));
    const atBase = (section: keyof IndexLedger) =>
      baseLedger[section] ?? ledger[section];
    const added = [
      ...gained(
        [...ledger.unproven, ...ledger.schemaUnproven],
        [...atBase("unproven"), ...atBase("schemaUnproven")],
      ),
      ...gained(
        [...ledger.stamped, ...ledger.schemaStamped],
        [...atBase("stamped"), ...atBase("schemaStamped")],
      ),
    ];
    for (const name of added) {
      problems.push(
        `${INDEX_LEDGER_FILE} gained ${name}; the ledger only shrinks.`,
      );
    }
  }
  return problems;
};

// A base may predate a section, or hold one under an earlier name: it is
// read for the sections it has, which the branch's ledger then may not grow.
const parseBaseIndexLedger = (source: string): BaseIndexLedger => {
  const parsed = v.safeParse(baseIndexLedgerSchema, JSON.parse(source));
  return parsed.success
    ? parsed.output
    : panic(
        `At the base, ${parsed.issues
          .map((issue) => formatIndexLedgerIssue(indexLedgerIssue(issue)))
          .join(" ")}`,
      );
};

/** A repository file as a commit holds it, or null when it has none. */
export const readRepoFileAt = (commit: string, file: string): string | null =>
  readFileAtCommit({
    repoRoot: path.resolve(import.meta.dir, ".."),
    commit,
    file,
  });

/** The commit where the branch left the base. */
export const branchMergeBase = (baseRef: string): string =>
  ledgerMergeBase({ repoRoot: path.resolve(import.meta.dir, ".."), baseRef });

// The ledger where the branch left the base: entries the base dropped since
// are not additions of the branch.
export const readBaseIndexLedger = (
  mergeBase: string,
): BaseIndexLedger | null => {
  const source = readRepoFileAt(mergeBase, INDEX_LEDGER_FILE);
  return source === null ? null : parseBaseIndexLedger(source);
};

const toRepoPath = (file: string): string =>
  repoRelativePath(
    process.cwd(),
    existsSync(file) ? realpathSync(file) : path.resolve(file),
  );

const readBaseline = (): Set<string> => {
  if (!existsSync(BASELINE_FILE)) {
    console.error(`ERROR: ${BASELINE_FILE} is missing.`);
    process.exit(1);
  }

  return new Set(
    readFileSync(BASELINE_FILE, "utf-8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
};

// Emit a GitHub Actions annotation so the finding renders inline on the PR
// diff. Message must stay single-line (newlines would need %0A escaping).
const annotate = ({ file, line, ruleId, description }: Finding) => {
  if (process.env["GITHUB_ACTIONS"] !== "true") {
    return;
  }

  console.log(
    `::error file=${toRepoPath(file)},line=${line},title=${ruleId}::${description}`,
  );
};

type IndexRelation = {
  schema: string;
  name: string;
  key: string;
  qualified: boolean;
};

type MigrationIndexOperation =
  | { type: "create-table"; table: IndexRelation; conditional: boolean }
  | { type: "create-index"; table: IndexRelation; index?: IndexRelation }
  | { type: "reindex"; target: "index" | "table"; relation?: IndexRelation }
  | { type: "reindex-scope" }
  | {
      type: "rename-table" | "rename-index";
      from: IndexRelation;
      to: IndexRelation;
    }
  | { type: "drop-index"; index: IndexRelation };

// The tail starts inside format(...); its outer close must end the expression.
const isWholeFormatCallTail = (tail: string): boolean => {
  let depth = 1;
  for (let index = 0; index < tail.length; index++) {
    const char = tail[index];
    if (char === "(") {
      depth++;
    }
    if (char !== ")") {
      continue;
    }
    depth--;
    if (depth === 0) {
      return tail.slice(index + 1).trim() === "";
    }
  }
  return false;
};

const migrationRelationLifecycle = (
  tokens: IndexToken[],
  position: number,
): MigrationIndexOperation | undefined => {
  let cursor = position + 1;
  if (isIndexKeyword(tokens[position], "alter")) {
    const table = isIndexKeyword(tokens[cursor], "table");
    if (!table && !isIndexKeyword(tokens[cursor], "index")) {
      return undefined;
    }
    cursor++;
    if (isIndexKeyword(tokens[cursor], "if")) {
      cursor += 2;
    }
    if (isIndexKeyword(tokens[cursor], "only")) {
      cursor++;
    }
    const from = readMigrationRelation(tokens, cursor);
    if (
      !from ||
      !isIndexKeyword(tokens[from.next], "rename") ||
      !isIndexKeyword(tokens[from.next + 1], "to")
    ) {
      return undefined;
    }
    const name = readMigrationRelation(tokens, from.next + 2)?.relation.name;
    if (name === undefined) {
      return undefined;
    }
    return {
      type: table ? "rename-table" : "rename-index",
      from: from.relation,
      to: {
        ...from.relation,
        name,
        key: JSON.stringify([from.relation.schema, name]),
      },
    };
  }
  if (
    isIndexKeyword(tokens[position], "drop") &&
    isIndexKeyword(tokens[cursor], "index")
  ) {
    cursor++;
    if (isIndexKeyword(tokens[cursor], "concurrently")) {
      cursor++;
    }
    if (isIndexKeyword(tokens[cursor], "if")) {
      cursor += 2;
    }
    const index = readMigrationRelation(tokens, cursor)?.relation;
    if (index) {
      return { type: "drop-index", index };
    }
  }
  return undefined;
};

const migrationReindexOperation = (
  tokens: IndexToken[],
  position: number,
): MigrationIndexOperation | undefined => {
  let cursor = position + 1;
  if (!isIndexKeyword(tokens[position], "reindex")) {
    return undefined;
  }
  // PostgreSQL also permits parenthesized options before the target kind.
  if (tokens[cursor]?.value === "(") {
    while (cursor < tokens.length && tokens[cursor]?.value !== ")") {
      cursor++;
    }
    cursor++;
  }
  const kind = tokens[cursor];
  if (
    ["schema", "database", "system"].some((value) =>
      isIndexKeyword(kind, value),
    )
  ) {
    return { type: "reindex-scope" };
  }
  if (!isIndexKeyword(kind, "index") && !isIndexKeyword(kind, "table")) {
    return undefined;
  }
  cursor++;
  if (isIndexKeyword(tokens[cursor], "concurrently")) {
    cursor++;
  }
  const relation = readMigrationRelation(tokens, cursor)?.relation;
  return {
    type: "reindex",
    target: isIndexKeyword(kind, "index") ? "index" : "table",
    ...(relation ? { relation } : {}),
  };
};

const topLevelAlterTokens = (tokens: IndexToken[]): IndexToken[] => {
  let depth = 0;
  return tokens.filter((token) => {
    if (token.value === "(") {
      depth++;
      return false;
    }
    if (token.value === ")") {
      depth--;
      return false;
    }
    return depth === 0;
  });
};

const namedConstraintIndex = (
  name: string,
  table: IndexRelation,
): IndexRelation => ({
  schema: table.schema,
  name,
  key: JSON.stringify([table.schema, name]),
  qualified: true,
});

const isIndexConstraint = (tokens: IndexToken[], position: number): boolean =>
  isIndexKeyword(tokens[position], "unique") ||
  isIndexKeyword(tokens[position], "exclude") ||
  (isIndexKeyword(tokens[position], "primary") &&
    isIndexKeyword(tokens[position + 1], "key"));

const addedConstraintIndexes = (
  action: IndexToken[],
  table: IndexRelation,
): MigrationIndexOperation[] => {
  if (!isIndexKeyword(action[0], "add")) {
    return [];
  }
  const tokens = topLevelAlterTokens(action);
  const operations: MigrationIndexOperation[] = [];
  let constraint: IndexRelation | undefined;
  for (let position = 1; position < tokens.length; position++) {
    if (isIndexKeyword(tokens[position], "constraint")) {
      const name = readMigrationRelation(tokens, position + 1);
      constraint = name
        ? namedConstraintIndex(name.relation.name, table)
        : undefined;
      position = (name?.next ?? position + 2) - 1;
      continue;
    }
    if (!isIndexConstraint(tokens, position)) {
      continue;
    }
    // Attaching an existing online-built index does not build another one.
    const attached = tokens
      .slice(position + 1)
      .some(
        (candidate, offset, tail) =>
          isIndexKeyword(candidate, "using") &&
          isIndexKeyword(tail[offset + 1], "index"),
      );
    if (!attached) {
      operations.push({
        type: "create-index",
        table,
        ...(constraint ? { index: constraint } : {}),
      });
    }
    constraint = undefined;
  }
  return operations;
};

const migrationAlterIndexOperations = (
  tokens: IndexToken[],
  position: number,
): MigrationIndexOperation[] => {
  if (
    !isIndexKeyword(tokens[position], "alter") ||
    !isIndexKeyword(tokens[position + 1], "table")
  ) {
    return [];
  }
  let cursor = position + 2;
  if (isIndexKeyword(tokens[cursor], "if")) {
    cursor += 2;
  }
  if (isIndexKeyword(tokens[cursor], "only")) {
    cursor++;
  }
  const table = readMigrationRelation(tokens, cursor);
  if (!table) {
    return [];
  }
  return splitMigrationAlterActions(tokens.slice(table.next)).flatMap(
    (action) => addedConstraintIndexes(action, table.relation),
  );
};

const migrationIndexOperations = (
  statement: Statement,
): MigrationIndexOperation[] => {
  if (statement.deferred) {
    return [];
  }
  const tokens = migrationStatementTokens(statement);
  const operations: MigrationIndexOperation[] = [];
  for (let position = 0; position < tokens.length; position++) {
    let cursor = position + 1;
    const lifecycle = migrationRelationLifecycle(tokens, position);
    if (lifecycle) {
      operations.push(lifecycle);
      continue;
    }
    pushEach(operations, migrationAlterIndexOperations(tokens, position));
    const reindex = migrationReindexOperation(tokens, position);
    if (reindex) {
      operations.push(reindex);
      continue;
    }
    if (!isIndexKeyword(tokens[position], "create")) {
      continue;
    }
    if (
      ["unlogged", "temp", "temporary", "unique"].some((value) =>
        isIndexKeyword(tokens[cursor], value),
      )
    ) {
      cursor++;
    }
    const tableCreation = isIndexKeyword(tokens[cursor], "table");
    if (!tableCreation && !isIndexKeyword(tokens[cursor], "index")) {
      continue;
    }
    cursor++;
    if (isIndexKeyword(tokens[cursor], "concurrently")) {
      cursor++;
    }
    const conditional = isIndexKeyword(tokens[cursor], "if");
    if (conditional) {
      cursor += 3; // IF NOT EXISTS
    }
    if (tableCreation) {
      const table = readMigrationRelation(tokens, cursor)?.relation;
      if (table) {
        operations.push({ type: "create-table", table, conditional });
      }
      continue;
    }
    let index: IndexRelation | undefined;
    if (!isIndexKeyword(tokens[cursor], "on")) {
      const name = readMigrationRelation(tokens, cursor);
      index = name?.relation;
      cursor = name?.next ?? cursor;
    }
    if (!isIndexKeyword(tokens[cursor], "on")) {
      continue;
    }
    cursor++;
    if (isIndexKeyword(tokens[cursor], "only")) {
      cursor++;
    }
    const table = readMigrationRelation(tokens, cursor)?.relation;
    if (!table) {
      continue;
    }
    // An unqualified index is created in its table's schema, not search_path.
    if (index) {
      index = {
        schema: table.schema,
        name: index.name,
        key: JSON.stringify([table.schema, index.name]),
        qualified: true,
      };
    }
    operations.push({
      type: "create-index",
      table,
      ...(index ? { index } : {}),
    });
  }
  pushEach(operations, dynamicIndexOperations(statement, tokens));
  return operations;
};

type ExecutedSqlOptions = {
  statement: Statement;
  token: IndexToken;
  end: number;
  literals: Statement["literals"];
  first: Statement["literals"][number];
};

const resolveExecutedSql = ({
  statement,
  token,
  end,
  literals,
  first,
}: ExecutedSqlOptions): string | undefined => {
  const before = statement.text
    .slice(token.index + token.value.length, first.index)
    .trim();
  const after = statement.text.slice(first.end, end).trim();
  let tail = statement.text.slice(first.end, end);
  for (const literal of literals.slice(1).toReversed()) {
    const start = literal.index - first.end;
    tail = `${tail.slice(0, start)}'literal'${tail.slice(literal.end - first.end)}`;
  }
  let sql: string | undefined;
  if (
    (before === "" || before.toLowerCase() === "e") &&
    /^(?:INTO|USING|$)/iu.test(after)
  ) {
    sql = first.value;
  } else if (/^format\s*\($/iu.test(before)) {
    // Only literal format arguments can prove the target. Variables and
    // expressions must not masquerade as constant identifiers.
    const argumentShape = tail;
    if (/^\s*(?:,\s*(?:E?'(?:[^']|'')*')\s*)*\)\s*$/iu.test(argumentShape)) {
      // Each %I/%s consumes the next literal argument; more placeholders than
      // arguments leaves the target unknown.
      const placeholders = [...first.value.matchAll(/%%|%[Is]/gu)].filter(
        ([match]) => match !== "%%",
      ).length;
      const unresolvedArgument = placeholders > literals.length - 1;
      let argument = 1;
      sql = first.value.replace(
        /%%|%([Is])/gu,
        (match, kind: string | undefined) => {
          if (match === "%%") {
            return "%";
          }
          const value = literals[argument++]?.value;
          if (value === undefined) {
            return "%";
          }
          return kind === "I" ? `"${value.replaceAll('"', '""')}"` : value;
        },
      );
      if (
        unresolvedArgument ||
        /%(?!%)/u.test(first.value.replace(/%%|%[Is]/gu, ""))
      ) {
        sql = undefined;
      }
    } else if (isWholeFormatCallTail(tail) && !/%(?!%|I)/u.test(first.value)) {
      // Unknown %I arguments are quoted identifiers, so they cannot inject
      // another SQL statement. A placeholder target still fails closed.
      sql = first.value.replace(/%%|%I/gu, (match) =>
        match === "%%" ? "%" : '"__migration_dynamic_identifier__"',
      );
    }
  } else if (
    /^(?:E)?$/iu.test(before) &&
    /^\s*(?:\|\|\s*(?:E?'(?:[^']|'')*')\s*)+$/iu.test(tail)
  ) {
    sql = literals.map(({ value }) => value).join("");
  }
  return sql;
};

const dynamicIndexOperations = (
  statement: Statement,
  tokens: IndexToken[],
): MigrationIndexOperation[] => {
  const operations: MigrationIndexOperation[] = [];
  if (statement.enclosingLine !== undefined) {
    for (const [position, token] of tokens.entries()) {
      if (!isIndexKeyword(token, "execute")) {
        continue;
      }
      const nextExecute = tokens
        .slice(position + 1)
        .find((candidate) => isIndexKeyword(candidate, "execute"));
      const end = nextExecute?.index ?? statement.text.length;
      const literals = statement.literals.filter(
        (literal) => literal.index > token.index && literal.index < end,
      );
      const first = literals.at(0);
      if (!first) {
        if (statement.executableIndexHint) {
          operations.push({ type: "reindex-scope" });
        }
        continue;
      }
      const sql = resolveExecutedSql({
        statement,
        token,
        end,
        literals,
        first,
      });
      if (sql !== undefined) {
        for (const nested of parseMigrationStatements(sql)) {
          for (const operation of migrationIndexOperations(nested)) {
            let table: IndexRelation | undefined;
            if (operation.type === "create-index") {
              table = operation.table;
            } else if (operation.type === "reindex") {
              table = operation.relation;
            }
            if (
              table &&
              (table.name.includes("__migration_dynamic_identifier__") ||
                table.schema.includes("__migration_dynamic_identifier__"))
            ) {
              operations.push({ type: "reindex-scope" });
              continue;
            }
            if (
              operation.type === "create-index" &&
              operation.index?.name.includes("__migration_dynamic_identifier__")
            ) {
              operations.push({ type: "create-index", table: operation.table });
              continue;
            }
            operations.push(operation);
          }
        }
      } else if (
        statement.executableIndexHint ||
        INDEX_BUILD_HINT_PATTERN.test(
          literals.map(({ value }) => value).join(" "),
        )
      ) {
        operations.push({ type: "reindex-scope" });
      }
    }
  }
  return operations;
};

type MigrationIndexSource = { file: string; source: string };

// Sources are supplied in migration order. Only prior executable definitions
// resolve a REINDEX INDEX; missing or conflicting owners fail closed.
export const checkMigrationIndexBuilds = (
  sources: MigrationIndexSource[],
): Finding[] => {
  const findings: Finding[] = [];
  const indexTables = new Map<string, Map<string, IndexRelation>>();
  const renamedHighVolume = new Set<string>();
  const isHeavy = (table: IndexRelation) =>
    HIGH_VOLUME_TABLE_NAMES.has(table.name) || renamedHighVolume.has(table.key);
  const resolveOwners = (relation: IndexRelation) => {
    if (relation.qualified) {
      return indexTables.get(relation.key);
    }
    const matches = [...indexTables.entries()].filter(([key]) =>
      key.endsWith(`,${JSON.stringify(relation.name)}]`),
    );
    return matches.length === 1 ? matches[0]?.[1] : undefined;
  };
  const normalizedSources = sources.map(({ file, source }) => ({
    file: toRepoPath(file),
    source,
  }));
  for (const { file, source } of normalizedSources) {
    const newTables = new Set<string>();
    for (const statement of parseMigrationStatements(source)) {
      for (const operation of migrationIndexOperations(statement)) {
        let unsafe: boolean;
        switch (operation.type) {
          case "create-table":
            // A procedural CREATE may sit behind a condition that never runs.
            if (
              !operation.conditional &&
              statement.enclosingLine === undefined
            ) {
              newTables.add(operation.table.key);
            }
            continue;
          case "rename-table": {
            const fresh = newTables.delete(operation.from.key);
            newTables.delete(operation.to.key);
            if (fresh) {
              newTables.add(operation.to.key);
            }
            if (!fresh && isHeavy(operation.from)) {
              renamedHighVolume.add(operation.to.key);
            }
            for (const owners of indexTables.values()) {
              if (owners.delete(operation.from.key)) {
                owners.set(operation.to.key, operation.to);
              }
            }
            continue;
          }
          case "rename-index": {
            const owners = resolveOwners(operation.from);
            if (owners) {
              const ownerSchema =
                owners.values().next().value?.schema ?? operation.from.schema;
              indexTables.delete(
                JSON.stringify([ownerSchema, operation.from.name]),
              );
              indexTables.set(
                JSON.stringify([ownerSchema, operation.to.name]),
                owners,
              );
            }
            continue;
          }
          case "drop-index": {
            const owners = resolveOwners(operation.index);
            if (owners) {
              const ownerSchema =
                owners.values().next().value?.schema ?? operation.index.schema;
              indexTables.delete(
                JSON.stringify([ownerSchema, operation.index.name]),
              );
            }
            continue;
          }
          case "create-index": {
            const { table, index } = operation;
            if (index) {
              const owners =
                indexTables.get(index.key) ?? new Map<string, IndexRelation>();
              owners.set(table.key, table);
              indexTables.set(index.key, owners);
            }
            unsafe = isHeavy(table) && !newTables.has(table.key);
            break;
          }
          case "reindex": {
            const { target, relation } = operation;
            const owners = relation ? resolveOwners(relation) : undefined;
            const knownOwner =
              owners?.size === 1 ? owners.values().next().value : undefined;
            const table = target === "table" ? relation : knownOwner;
            unsafe = !table || (isHeavy(table) && !newTables.has(table.key));
            break;
          }
          case "reindex-scope":
            unsafe = true;
            break;
          default: {
            operation satisfies never;
            panic("Unhandled migration index operation");
          }
        }
        if (unsafe) {
          findings.push({
            file,
            line: statement.line,
            ruleId: HIGH_VOLUME_INDEX_BUILD_RULE_ID,
            statementHash: createSha256().update(statement.raw).digest("hex"),
            description:
              "builds indexes on a high-volume table or an unresolved REINDEX target during a schema migration",
            guidance:
              "Register the index in ONLINE_MIGRATION_INDEXES in apps/api/src/db/online-migrations.ts (online phase) instead. Schema-wide, database-wide and system-wide REINDEX must also run outside schema migrations.",
          });
        }
      }
    }
  }
  return findings;
};

// Keeps the schema qualifier: `audit.old_idx` and `old_idx` are different
// objects, so a drop of one is not rebuilt by a create of the other.
const normalizeIndexName = (quotedOrBare: string): string =>
  quotedOrBare.replace(/"/gu, "").toLowerCase();

// Index names created by statements later in the file than the given position.
// A `DROP INDEX [IF EXISTS] x` followed by `CREATE INDEX x` is a rebuild (the
// retry-cleanup shape used with concurrent builds), not a destructive change.
const isIndexRebuiltLater = (
  statements: Statement[],
  dropPosition: number,
): boolean => {
  const droppedName = DROP_INDEX_NAME_PATTERN.exec(
    statements[dropPosition]?.raw ?? "",
  )?.groups?.["name"];

  if (!droppedName) {
    return false;
  }

  const normalized = normalizeIndexName(droppedName);

  return statements.slice(dropPosition + 1).some((statement) => {
    const created = CREATE_INDEX_NAME_PATTERN.exec(statement.raw)?.groups?.[
      "name"
    ];

    return created !== undefined && normalizeIndexName(created) === normalized;
  });
};

const guardedRuleMatches = (rule: GuardedRule, statement: string): boolean =>
  rule.matches
    ? rule.matches(statement)
    : (rule.pattern?.test(statement) ?? false);

type AcknowledgementBody = { ruleIds: string[]; reason: string };

const parseAcknowledgementBody = (rest: string): AcknowledgementBody | null => {
  if (!/^\s/u.test(rest)) {
    return null;
  }

  const separator = ACKNOWLEDGEMENT_SEPARATOR_PATTERN.exec(rest);
  if (!separator) {
    return null;
  }

  const ruleIds = rest
    .slice(0, separator.index)
    .split(",")
    .map((id) => id.trim().toLowerCase());
  if (ruleIds.some((id) => !RULE_ID_PATTERN.test(id))) {
    return null;
  }

  return {
    ruleIds,
    reason: rest.slice(separator.index + separator[0].length),
  };
};

type AcknowledgementParseResult = {
  acknowledgements: Acknowledgement[];
  errors: Finding[];
};

// Reads every acknowledgement marker with its reason. The reason continues over
// the immediately following `--` comment lines until the block ends or another
// marker starts.
const parseAcknowledgements = (
  file: string,
  lines: string[],
): AcknowledgementParseResult => {
  const acknowledgements: Acknowledgement[] = [];
  const errors: Finding[] = [];

  for (let index = 0; index < lines.length; index++) {
    const marker = ACKNOWLEDGEMENT_MARKER_PATTERN.exec(lines[index] ?? "");
    if (!marker) {
      continue;
    }

    const lineNumber = index + 1;
    const body = parseAcknowledgementBody(marker.groups?.["rest"] ?? "");

    if (!body) {
      errors.push({
        file,
        line: lineNumber,
        ruleId: "malformed-acknowledgement",
        description:
          "acknowledgement must read `-- stella-migration-safety: reviewed <rule-id>[, <rule-id>] - <reason>`",
      });
      continue;
    }

    const reasonLines = [body.reason];
    for (let next = index + 1; next < lines.length; next++) {
      const candidate = lines[next] ?? "";
      if (
        !LINE_COMMENT_PATTERN.test(candidate) ||
        ACKNOWLEDGEMENT_MARKER_PATTERN.test(candidate)
      ) {
        break;
      }
      reasonLines.push(candidate.replace(/^\s*--\s?/u, ""));
    }

    const { ruleIds } = body;
    const structuralIds = ruleIds.filter((id) =>
      STATEMENT_INVARIANT_RULE_IDS.has(id),
    );

    if (structuralIds.length > 0) {
      errors.push({
        file,
        line: lineNumber,
        ruleId: "unacknowledgeable-rule",
        description: `${structuralIds.join(", ")} cannot be acknowledged: the statement is structurally unsafe and has to be rewritten`,
      });
      continue;
    }

    const unknownIds = ruleIds.filter((id) => !KNOWN_RULE_IDS.has(id));

    if (unknownIds.length > 0) {
      errors.push({
        file,
        line: lineNumber,
        ruleId: "unknown-acknowledgement-rule",
        description: `acknowledges unknown rule(s) ${unknownIds.join(", ")}; known rules: ${[...KNOWN_RULE_IDS].join(", ")}`,
      });
      continue;
    }

    const reason = reasonLines.join(" ").trim();

    if (reason.length < MIN_ACKNOWLEDGEMENT_REASON_LENGTH) {
      errors.push({
        file,
        line: lineNumber,
        ruleId: "acknowledgement-reason-too-short",
        description: `acknowledgement reason must be at least ${MIN_ACKNOWLEDGEMENT_REASON_LENGTH} characters`,
      });
      continue;
    }

    acknowledgements.push({
      line: lineNumber,
      ruleIds,
      reason,
      usedRuleIds: new Set(),
    });
  }

  return { acknowledgements, errors };
};

// The comment block directly above a statement: contiguous comment or blank
// lines walking upward from the line before the statement. Returns the 1-based
// line numbers in that block.
const precedingCommentBlock = (
  lines: string[],
  statementLine: number,
): Set<number> => {
  const block = new Set<number>();

  for (let lineNumber = statementLine - 1; lineNumber >= 1; lineNumber--) {
    const content = lines[lineNumber - 1] ?? "";
    if (!(isWhitespaceOnly(content) || LINE_COMMENT_PATTERN.test(content))) {
      break;
    }
    block.add(lineNumber);
  }

  return block;
};

type StatementAcknowledgementLookup = (
  statement: Statement,
  ruleId: string,
) => Acknowledgement | undefined;

type AcknowledgementLookupOptions = {
  lines: string[];
  acknowledgements: Acknowledgement[];
  statements: Statement[];
};

const createAcknowledgementLookup = ({
  lines,
  acknowledgements,
  statements,
}: AcknowledgementLookupOptions): StatementAcknowledgementLookup => {
  const firstStatementByLine = new Map<number, Statement>();
  for (const statement of statements) {
    const first = firstStatementByLine.get(statement.line);
    // Quoted bodies surface before their header; they must not take its
    // acknowledgement when both start on the same physical line.
    if (
      first === undefined ||
      (first.enclosingLine !== undefined &&
        statement.enclosingLine === undefined)
    ) {
      firstStatementByLine.set(statement.line, statement);
    }
  }
  const blockCache = new Map<number, Set<number>>();
  const blockFor = (statementLine: number): Set<number> => {
    const cached = blockCache.get(statementLine);
    if (cached) {
      return cached;
    }
    const block = precedingCommentBlock(lines, statementLine);
    blockCache.set(statementLine, block);
    return block;
  };

  return (statement, ruleId) => {
    // A preceding comment block belongs to the first statement on a line.
    // Executable bodies retain their explicit enclosing-statement contract.
    const candidateLines = new Set(
      firstStatementByLine.get(statement.line) === statement
        ? blockFor(statement.line)
        : [],
    );
    if (statement.enclosingLine !== undefined) {
      for (const lineNumber of blockFor(statement.enclosingLine)) {
        candidateLines.add(lineNumber);
      }
    }

    return acknowledgements.find(
      (acknowledgement) =>
        candidateLines.has(acknowledgement.line) &&
        acknowledgement.ruleIds.includes(ruleId),
    );
  };
};

export type MigrationGuardedRuleId = (typeof GUARDED_RULES)[number]["id"];

export const matchingMigrationGuardedRules = (sql: string) =>
  GUARDED_RULES.filter((rule) => guardedRuleMatches(rule, sql)).map(
    ({ id }) => id,
  );

export const reviewedMigrationStatements = (source: string) => {
  const lines = source.split("\n");
  const { acknowledgements, errors } = parseAcknowledgements(
    "migration.sql",
    lines,
  );
  const reviewed = new Map<number, Set<MigrationGuardedRuleId>>();
  if (errors.length > 0) {
    return reviewed;
  }
  const statements = parseMigrationStatements(source);
  const findAcknowledgement = createAcknowledgementLookup({
    lines,
    acknowledgements,
    statements,
  });
  for (const [statementIndex, statement] of statements.entries()) {
    const rules = matchingMigrationGuardedRules(statement.text).filter(
      (rule) => findAcknowledgement(statement, rule) !== undefined,
    );
    if (rules.length > 0) {
      reviewed.set(statementIndex, new Set(rules));
    }
  }
  return reviewed;
};

type FileCheckResult = {
  invariantFindings: Finding[];
  guardedFindings: (Finding & { category: GuardedCategory })[];
  acknowledgementErrors: Finding[];
};

const SQL_IDENTIFIER_SOURCE = '(?:"(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*)';
const SQL_RELATION_SOURCE = `${SQL_IDENTIFIER_SOURCE}(?:\\s*\\.\\s*${SQL_IDENTIFIER_SOURCE})?`;
const CREATE_TABLE_RELATION_PATTERN = new RegExp(
  `^\\s*CREATE\\s+(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?<relation>${SQL_RELATION_SOURCE})`,
  "iu",
);
const UNIQUE_INDEX_RELATION_PATTERN = new RegExp(
  `^\\s*CREATE\\s+UNIQUE\\s+INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${SQL_IDENTIFIER_SOURCE}\\s+ON\\s+(?:ONLY\\s+)?(?<relation>${SQL_RELATION_SOURCE})`,
  "iu",
);
const ALTER_TABLE_RELATION_PATTERN = new RegExp(
  `^\\s*ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(?<relation>${SQL_RELATION_SOURCE})`,
  "iu",
);
const UNIQUENESS_WRITER_PATTERN = /^[A-Za-z0-9_./#:-]+$/u;

const hasUniquenessWriters = (reason: string): boolean => {
  if (!reason.startsWith("writers:")) {
    return false;
  }
  const separator = reason.indexOf(";");
  if (separator === -1) {
    return false;
  }
  const reviewReason = reason.slice(separator + 1);
  if (reviewReason.length < 12 || reviewReason.includes("\n")) {
    return false;
  }
  return reason
    .slice("writers:".length, separator)
    .split(",")
    .every((writer) => UNIQUENESS_WRITER_PATTERN.test(writer.trim()));
};

const normalizeSqlRelation = (relation: string): string => {
  const parts = relation
    .split(".")
    .map((part) => part.trim().replace(/^"|"$/gu, "").replace(/""/gu, '"'))
    .map((part) => part.toLowerCase());
  if (parts.length > 1) {
    return parts.join(".");
  }
  return `public.${parts.at(0) ?? panic("SQL relation has no identifier")}`;
};

const matchedRelation = (pattern: RegExp, statement: Statement) => {
  const relation = pattern.exec(statement.raw)?.groups?.["relation"];
  return relation === undefined ? undefined : normalizeSqlRelation(relation);
};

type PendingContractNames = readonly { name: string }[];

const uniquenessContractRuleAppliesToFile = (
  file: string,
  pendingContracts: PendingContractNames,
): boolean => {
  const normalized = file.replaceAll("\\", "/");
  if (
    (normalized.startsWith(`${PENDING_CONTRACT_MIGRATIONS_DIR}/`) ||
      normalized.includes(`/${PENDING_CONTRACT_MIGRATIONS_DIR}/`)) &&
    pendingContracts.some(
      ({ name }) => `${name}.sql` === path.posix.basename(normalized),
    )
  ) {
    return false;
  }

  const migration = new RegExp(
    `(?:^|/)${DEFAULT_MIGRATIONS_DIR}/(?<name>[^/]+)/migration\\.sql$`,
    "u",
  ).exec(normalized)?.groups?.["name"];
  if (migration === undefined) {
    return true;
  }

  const timestamp = /^\d{14}/u.exec(migration)?.[0];
  return (
    timestamp === undefined || timestamp > UNIQUE_CONTRACT_MIGRATION_CUTOFF
  );
};

const existingTableUniquenessStatements = (
  file: string,
  statements: Statement[],
  pendingContracts: PendingContractNames,
): Set<Statement> => {
  if (!uniquenessContractRuleAppliesToFile(file, pendingContracts)) {
    return new Set();
  }

  const createdTables = new Set(
    statements
      .map((statement) =>
        matchedRelation(CREATE_TABLE_RELATION_PATTERN, statement),
      )
      .filter((relation) => relation !== undefined),
  );

  return new Set(
    statements.filter((statement) => {
      const relation =
        matchedRelation(UNIQUE_INDEX_RELATION_PATTERN, statement) ??
        matchedRelation(ALTER_TABLE_RELATION_PATTERN, statement);
      return relation !== undefined && !createdTables.has(relation);
    }),
  );
};

const checkSource = (
  { file, source }: MigrationIndexSource,
  indexFindings: Finding[],
  pendingContracts: PendingContractNames,
): FileCheckResult => {
  const lines = source.split("\n");
  const statements = parseMigrationStatements(source);
  const existingTableUniqueness = existingTableUniquenessStatements(
    file,
    statements,
    pendingContracts,
  );

  const invariantFindings = indexFindings.filter(
    (finding) => finding.file === file,
  );

  for (const rule of FILE_INVARIANT_RULES) {
    if (rule.matches(statements)) {
      invariantFindings.push({
        file,
        line: 1,
        ruleId: rule.id,
        description: rule.description,
        guidance: rule.guidance,
      });
    }
  }

  for (const statement of statements) {
    for (const rule of STATEMENT_INVARIANT_RULES) {
      if (rule.matches(statement)) {
        invariantFindings.push({
          file,
          line: statement.line,
          ruleId: rule.id,
          description:
            typeof rule.description === "string"
              ? rule.description
              : rule.description(statement),
          guidance: rule.guidance,
        });
      }
    }
  }

  const { acknowledgements, errors: acknowledgementErrors } =
    parseAcknowledgements(file, lines);
  const findAcknowledgement = createAcknowledgementLookup({
    lines,
    acknowledgements,
    statements,
  });
  const guardedFindings: FileCheckResult["guardedFindings"] = [];

  for (const [position, statement] of statements.entries()) {
    // A deferred (stored-routine) statement executes nothing at migration
    // time, so no guarded rule applies to it.
    if (statement.deferred) {
      continue;
    }

    for (const rule of GUARDED_RULES) {
      if (!guardedRuleMatches(rule, statement.text)) {
        continue;
      }

      if (
        rule.id === "add-unique-constraint" &&
        !existingTableUniqueness.has(statement)
      ) {
        continue;
      }

      if (
        rule.id === "drop-object" &&
        isIndexRebuiltLater(statements, position)
      ) {
        continue;
      }

      const acknowledgement = findAcknowledgement(statement, rule.id);
      if (acknowledgement) {
        acknowledgement.usedRuleIds.add(rule.id);
        if (
          rule.id === "add-unique-constraint" &&
          !hasUniquenessWriters(acknowledgement.reason)
        ) {
          acknowledgementErrors.push({
            file,
            line: acknowledgement.line,
            ruleId: "invalid-uniqueness-writers",
            description:
              'add-unique-constraint acknowledgement must use "writers: <path-or-symbol>[, ...]; <review reason>"',
          });
        }
        continue;
      }

      guardedFindings.push({
        file,
        line: statement.line,
        ruleId: rule.id,
        description: rule.description,
        category: rule.category,
      });
    }
  }

  for (const acknowledgement of acknowledgements) {
    const unusedRuleIds = acknowledgement.ruleIds.filter(
      (ruleId) => !acknowledgement.usedRuleIds.has(ruleId),
    );
    if (unusedRuleIds.length === 0) {
      continue;
    }

    acknowledgementErrors.push({
      file,
      line: acknowledgement.line,
      ruleId: "unused-acknowledgement",
      description: `acknowledgement for ${unusedRuleIds.join(", ")} clears no statement; place it directly above the statement it reviews, or remove the rule id`,
    });
  }

  return { invariantFindings, guardedFindings, acknowledgementErrors };
};

const reportFindings = (findings: Finding[]) => {
  for (const finding of findings) {
    console.error(
      `  ${finding.file}:${finding.line} [${finding.ruleId}] ${finding.description}`,
    );
    if (finding.guidance) {
      console.error(`    ${finding.guidance}`);
    }
    annotate(finding);
  }
};

const collectMigrationFiles = (directory: string): string[] => {
  if (!existsSync(directory)) {
    return [];
  }

  const files: string[] = [];

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filePath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      pushEach(files, collectMigrationFiles(filePath));
      continue;
    }

    if (entry.isFile() && entry.name.endsWith(".sql")) {
      files.push(filePath);
    }
  }

  return files.toSorted();
};

const normalizeInputFiles = (args: string[]): string[] => {
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    process.exit(0);
  }

  const baseline = readBaseline();

  if (args.length === 0) {
    for (const entry of baseline) {
      if (existsSync(entry)) {
        continue;
      }
      console.error(
        `ERROR: ${BASELINE_FILE} lists ${entry}, which no longer exists; remove the entry.`,
      );
      process.exitCode = 1;
    }

    return collectMigrationFiles(DEFAULT_MIGRATIONS_DIR).filter(
      (file) => !baseline.has(toRepoPath(file)),
    );
  }

  return args.filter((file) => {
    if (!existsSync(file)) {
      console.error(`ERROR: Migration file does not exist: ${file}`);
      process.exitCode = 1;
      return false;
    }

    if (!statSync(file).isFile()) {
      console.error(`ERROR: Migration path is not a file: ${file}`);
      process.exitCode = 1;
      return false;
    }

    if (baseline.has(toRepoPath(file))) {
      console.log(`Skipping ${file}: listed in ${BASELINE_FILE}.`);
      return false;
    }

    return true;
  });
};

/**
 * Every finding for the selected migrations, keyed by repo-relative path. The
 * committed corpus is read only to resolve REINDEX owners.
 */
export const checkMigrationSources = (
  selectedSources: readonly MigrationIndexSource[],
  pendingContracts: PendingContractNames = PENDING_CONTRACT_MIGRATIONS,
): (FileCheckResult & { file: string })[] => {
  // The corpus is needed only for ownership resolution. A raw keyword check
  // may over-select literals, but never skips an executable REINDEX.
  const needsIndexOwners = selectedSources.some(({ source }) =>
    /\bREINDEX\b/iu.test(source),
  );
  const selected = new Map(
    selectedSources.map(({ file, source }) => [file, source]),
  );
  const indexFindings = checkMigrationIndexBuilds(
    needsIndexOwners
      ? [
          ...new Set([
            ...collectMigrationFiles(DEFAULT_MIGRATIONS_DIR),
            ...selected.keys(),
          ]),
        ]
          .toSorted()
          .map((file) => ({
            file,
            source: selected.get(file) ?? readFileSync(file, "utf-8"),
          }))
      : [...selectedSources],
  ).filter(
    (finding) =>
      !indexFindingsSnapshot.some(
        (entry) =>
          entry.file === toRepoPath(finding.file) &&
          entry.line === finding.line &&
          entry.ruleId === finding.ruleId &&
          entry.statementHash === finding.statementHash,
      ),
  );
  return selectedSources.map((migration) => ({
    file: migration.file,
    ...checkSource(migration, indexFindings, pendingContracts),
  }));
};

const main = () => {
  const files = normalizeInputFiles(Bun.argv.slice(2)).map(toRepoPath);
  let violations = 0;
  const checks = checkMigrationSources(
    files.map((file) => ({ file, source: readFileSync(file, "utf-8") })),
  );

  for (const {
    file,
    invariantFindings,
    guardedFindings,
    acknowledgementErrors,
  } of checks) {
    if (invariantFindings.length > 0) {
      violations += invariantFindings.length;
      console.error(
        `ERROR: ${file} contains migration operations that are structurally unsafe:`,
      );
      reportFindings(invariantFindings);
    }

    if (acknowledgementErrors.length > 0) {
      violations += acknowledgementErrors.length;
      console.error(`ERROR: ${file} has invalid safety acknowledgements:`);
      reportFindings(acknowledgementErrors);
    }

    if (guardedFindings.length === 0) {
      continue;
    }

    violations += guardedFindings.length;
    console.error(
      `ERROR: ${file} contains migration operations that need explicit review:`,
    );
    reportFindings(guardedFindings);

    const categories = new Set(
      guardedFindings.map((finding) => finding.category),
    );
    for (const category of GUARDED_CATEGORIES) {
      if (categories.has(category)) {
        console.error(`  ${category}: ${GUARDED_CATEGORY_GUIDANCE[category]}`);
      }
    }

    console.error(
      "After review, acknowledge each statement in the comment block directly above it:",
    );
    console.error(
      "  -- stella-migration-safety: reviewed <rule-id> - <why this is safe and how rollback is handled>",
    );
  }

  if (violations > 0 || process.exitCode) {
    process.exit(1);
  }
};

if (import.meta.main) {
  main();
}
