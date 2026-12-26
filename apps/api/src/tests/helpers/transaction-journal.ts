import { panic } from "better-result";

import { interceptClient } from "@/api/tests/helpers/intercept-client";
import type { TransactionBound } from "@/api/tests/helpers/intercept-client";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** The entries the journal itself writes around every transaction. */
export const JOURNAL = {
  begin: "begin",
  commit: "commit",
  rollback: "rollback",
} as const satisfies { [Bound in TransactionBound]: Bound };

type JournalEntry = { kind: "bound" | "effect" | "statement"; text: string };

/** The target of each write in a statement, not of `FOR UPDATE` or `DO UPDATE`. */
const WRITES =
  /(?<!\b(?:do|for|key)\s+)\b(?<verb>insert|update|delete|truncate)\s+(?:(?:into|from|table)\s+)?(?:only\s+)?(?:"?\w+"?\.)?"?(?<table>\w+)"?/giu;

const SQL_STRING = /'(?:[^']|'')*'/gu;

const FOR_UPDATE = /\bfor update(?: nowait| skip locked)?$/u;

const INNERMOST_PARENTHESES = /\([^()]*\)/gu;

/** The statement itself, without the queries and expressions nested in it. */
const outermost = (statement: string): string => {
  const outer = statement.replace(INNERMOST_PARENTHESES, "");
  return outer === statement ? outer : outermost(outer);
};

const SAVEPOINT_UNDONE = /^rollback to savepoint\b/iu;

/** A statement as `history` tells it: its writes, or the savepoint it undoes. */
const writesIn = (statement: string): string[] =>
  SAVEPOINT_UNDONE.test(statement)
    ? ["rollback to savepoint"]
    : [...statement.replace(SQL_STRING, "").matchAll(WRITES)].map(
        ({ groups }) =>
          `${groups?.["verb"]?.toLowerCase() ?? ""} ${groups?.["table"] ?? ""}`,
      );

/**
 * One ordered list of what a handler did: each transaction's bounds, the SQL the
 * database ran for it, and the outside effects a test records with `note`.
 *
 * PGlite has one connection: a read started before a commit sees the uncommitted
 * rows inside the transaction, and waits for its end outside it. Looking at the
 * rows therefore cannot show that an effect waited for the commit. Its place in
 * this list can.
 */
export const createTransactionJournal = () => {
  const journal: JournalEntry[] = [];
  const texts = () => journal.map(({ text }) => text);
  const find = (matches: (entry: string) => boolean) => {
    const index = texts().findIndex(matches);
    return index === -1
      ? panic(`No journal entry matches; it holds:\n${texts().join("\n")}`)
      : index;
  };
  return {
    entries: texts,
    /** Records an outside effect where it happens. */
    note: (text: string) => {
      journal.push({ kind: "effect", text });
    },
    /** The same database, with its transactions and statements in the journal. */
    watch: (database: TestDatabase): TestDatabase =>
      interceptClient(database, {
        onStatement: (text) => {
          journal.push({ kind: "statement", text });
        },
        onTransaction: (bound) => {
          journal.push({ kind: "bound", text: JOURNAL[bound] });
        },
      }),
    /**
     * The whole story for one `toEqual`: writes as `insert audit_logs`, the
     * bounds of the transactions holding them, and the noted effects. Reads,
     * and transactions that did nothing else, are left out.
     */
    history: (): string[] => {
      const told: JournalEntry[] = [];
      for (const { kind, text } of journal) {
        if (kind === "statement") {
          told.push(...writesIn(text).map((write) => ({ kind, text: write })));
        } else if (
          kind === "bound" &&
          text !== JOURNAL.begin &&
          told.at(-1)?.kind === "bound" &&
          told.at(-1)?.text === JOURNAL.begin
        ) {
          told.pop();
        } else {
          told.push({ kind, text });
        }
      }
      return told.map(({ text }) => text);
    },
    /** Where the first matching entry stands. Fails when none does. */
    find,
    /**
     * Where the first statement locking rows of `table` with `for update`
     * stands, whether or not it found any. Fails when none does.
     */
    lockOf: (table: string) =>
      find((entry) => {
        const statement = outermost(
          entry.replace(SQL_STRING, ""),
        ).toLowerCase();
        return (
          statement.includes(` from "${table}"`) &&
          FOR_UPDATE.test(statement.trimEnd())
        );
      }),
  };
};
