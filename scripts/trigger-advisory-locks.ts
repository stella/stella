// Row triggers on high-volume tables must not take an exclusive advisory lock
// on a constant key: every row any writer inserts or updates would wait on
// the same key, so concurrent writers of unrelated rows run one at a time.
// Take a constant key shared once per statement (FOR EACH STATEMENT), or key
// the lock by the row.
//
// The live state is replayed from the migrations in order: the latest
// CREATE [OR REPLACE] FUNCTION body wins, and DROP FUNCTION / DROP TRIGGER
// remove what they name.
import { HIGH_VOLUME_TABLES } from "../apps/api/src/db/high-volume-tables";

export type TriggerLockSource = { file: string; source: string };

type LiveTrigger = {
  name: string;
  table: string;
  rowLevel: boolean;
  functionName: string;
  file: string;
};

const IDENTIFIER = String.raw`(?:"?public"?\.)?"?(\w+)"?`;
// The header runs to its dollar-quoted body without a `;`: a function in
// another quoting never borrows the body of a later one.
const FUNCTION_DEFINITION = new RegExp(
  String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${IDENTIFIER}\s*\((?:[^()]|\([^()]*\))*\)[^;]*?\bAS\s+(\$\w*\$)([\s\S]*?)\2`,
  "iu",
);
const FUNCTION_DROP = new RegExp(
  String.raw`^DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?${IDENTIFIER}`,
  "iu",
);
const TRIGGER_DEFINITION = new RegExp(
  String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(CONSTRAINT\s+)?TRIGGER\s+"?(\w+)"?\s+([\s\S]*?)\bON\s+${IDENTIFIER}([\s\S]*?)\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\s+${IDENTIFIER}`,
  "iu",
);
const TRIGGER_DROP = new RegExp(
  String.raw`^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?\s+ON\s+${IDENTIFIER}`,
  "iu",
);
const STATEMENT_START =
  /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(?:FUNCTION|TRIGGER)|DROP\s+(?:FUNCTION|TRIGGER))\b/giu;

/** A constant key: an integer literal or a hash of a string literal. */
const CONSTANT_KEY_PART =
  /^(?:-?\d+|(?:pg_catalog\.)?hashtext(?:extended)?\(\s*'[^']*'\s*(?:,\s*-?\d+\s*)?\))$/iu;

/**
 * The source without `--` and block comments, string literals kept: a
 * commented-out statement or lock call is not part of the live state.
 */
export const stripSqlComments = (source: string) => {
  let result = "";
  let index = 0;
  let quoted = false;
  while (index < source.length) {
    const character = source.charAt(index);
    if (quoted) {
      result += character;
      quoted = character !== "'";
      index += 1;
    } else if (source.startsWith("--", index)) {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end;
    } else if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      result += " ";
    } else {
      result += character;
      quoted = character === "'";
      index += 1;
    }
  }
  return result;
};
/** Exclusive advisory lock calls; the `_shared` forms do not match. */
const EXCLUSIVE_ADVISORY_LOCK =
  /\bpg_(?:try_)?advisory(?:_xact)?_lock\s*\(((?:[^()]|\([^()]*\))*)\)/giu;

const splitArguments = (text: string) => {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of text) {
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
    } else if (character === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  parts.push(current.trim());
  return parts;
};

/** The exclusive constant-key advisory lock calls in a function body. */
export const exclusiveConstantAdvisoryLocks = (body: string): string[] =>
  [...body.matchAll(EXCLUSIVE_ADVISORY_LOCK)]
    .filter(({ 1: args = "" }) =>
      splitArguments(args).every((part) => CONSTANT_KEY_PART.test(part)),
    )
    .map(({ 0: call }) => call.replaceAll(/\s+/gu, " "));

const triggerKey = (table: string, name: string) =>
  `${table.toLowerCase()}.${name.toLowerCase()}`;

/** Replay the migrations into the live functions and triggers. */
export const liveTriggerState = (sources: readonly TriggerLockSource[]) => {
  const functions = new Map<string, string>();
  const triggers = new Map<string, LiveTrigger>();
  for (const { file, source: written } of sources) {
    const source = stripSqlComments(written);
    // Statement keywords inside a function body (dynamic SQL) are part of
    // that body, not statements of the migration.
    let bodyEnd = 0;
    for (const { index: start } of source.matchAll(STATEMENT_START)) {
      if (start < bodyEnd) {
        continue;
      }
      const text = source.slice(start);
      const definition = FUNCTION_DEFINITION.exec(text);
      if (definition?.index === 0) {
        const [whole, name = "", , body = ""] = definition;
        functions.set(name.toLowerCase(), body);
        bodyEnd = start + whole.length;
        continue;
      }
      const dropped = FUNCTION_DROP.exec(text);
      if (dropped?.index === 0) {
        functions.delete((dropped[1] ?? "").toLowerCase());
        continue;
      }
      const trigger = TRIGGER_DEFINITION.exec(text);
      if (trigger?.index === 0) {
        const [
          ,
          constraint,
          name = "",
          ,
          table = "",
          clauses = "",
          functionName = "",
        ] = trigger;
        triggers.set(triggerKey(table, name), {
          name,
          table: table.toLowerCase(),
          rowLevel:
            constraint !== undefined || /\bFOR\s+EACH\s+ROW\b/iu.test(clauses),
          functionName: functionName.toLowerCase(),
          file,
        });
        continue;
      }
      const droppedTrigger = TRIGGER_DROP.exec(text);
      if (droppedTrigger?.index === 0) {
        triggers.delete(
          triggerKey(droppedTrigger[2] ?? "", droppedTrigger[1] ?? ""),
        );
      }
    }
  }
  return { functions, triggers };
};

const HIGH_VOLUME = new Set<string>(HIGH_VOLUME_TABLES);

/** One message per live row trigger that serializes a high-volume table. */
export const rowTriggerAdvisoryLockProblems = (
  sources: readonly TriggerLockSource[],
): string[] => {
  const { functions, triggers } = liveTriggerState(sources);
  return [...triggers.values()]
    .filter(({ rowLevel, table }) => rowLevel && HIGH_VOLUME.has(table))
    .flatMap((trigger) =>
      exclusiveConstantAdvisoryLocks(
        functions.get(trigger.functionName) ?? "",
      ).map(
        (call) =>
          `${trigger.file}: row trigger ${trigger.name} on high-volume table ${trigger.table} takes ${call} through ${trigger.functionName}(); every row write would wait on that one key. Take it shared once per statement (FOR EACH STATEMENT, pg_advisory_xact_lock_shared) or key it by the row.`,
      ),
    )
    .toSorted();
};
