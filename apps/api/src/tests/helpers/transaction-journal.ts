import type { SafeDb } from "@/api/db/safe-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** The two entries the journal itself writes around every transaction. */
export const JOURNAL = { begin: "begin", commit: "commit" } as const;

/**
 * One ordered list of what a handler did: each transaction's bounds, the SQL it
 * sent, and the outside effects a test records with `note`.
 *
 * Tests on PGlite share one connection, so work started before a commit already
 * reads the uncommitted rows. Looking at the rows therefore cannot show that an
 * effect waited for the commit. Its place in this list can.
 */
export const createTransactionJournal = () => {
  const entries: string[] = [];
  const note = (entry: string) => {
    entries.push(entry);
  };
  return {
    entries,
    note,
    /** Pass to `withQueryLogger`. */
    logger: { logQuery: note },
    /** The same database, with every transaction's bounds in the journal. */
    watch: (safeDb: SafeDb): SafeDb =>
      asTestRaw<SafeDb>(async (...args: Parameters<SafeDb>) => {
        note(JOURNAL.begin);
        const result = await safeDb(...args);
        note(JOURNAL.commit);
        return result;
      }),
    /** Where the first matching entry stands, or -1. */
    find: (matches: (entry: string) => boolean) => entries.findIndex(matches),
    /** Where the first `for update` lock on `table` stands, or -1. */
    lockOf: (table: string) =>
      entries.findIndex(
        (entry) =>
          entry.includes(` from "${table}"`) && entry.endsWith("for update"),
      ),
  };
};
