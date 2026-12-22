import { SQL } from "bun";

import type { ScopedDb } from "@/api/db/safe-db-types";

export const COMMIT_FAULTS = [
  /** The write fails inside its transaction, which rolls back. */
  "write-refused",
  /** The write commits, and the answer to the commit does not arrive. */
  "commit-answer-lost",
  /** As above, and every later transaction fails as well. */
  "commit-answer-and-read-lost",
  /** The write finishes, and its transaction rolls back all the same. */
  "commit-lost",
] as const;

export type CommitFault = (typeof COMMIT_FAULTS)[number];

const connectionClosed = () =>
  new SQL.PostgresError("Connection closed", {
    code: "ERR_POSTGRES_CONNECTION_CLOSED",
    detail: "",
    hint: "",
    severity: "ERROR",
  });

/**
 * A scoped database that puts one fault on the transaction calling
 * `insideWrite`, which the test injects as a step of the write under test.
 */
export const withCommitFault = (scopedDb: ScopedDb, fault: CommitFault) => {
  let phase: "before" | "writing" | "after" = "before";
  const failOnce = () => {
    if (phase === "writing") {
      phase = "after";
      throw connectionClosed();
    }
  };
  const faulty: ScopedDb = async (run) => {
    if (phase === "after" && fault === "commit-answer-and-read-lost") {
      throw connectionClosed();
    }
    const value = await scopedDb(async (tx) => {
      const written = await run(tx);
      if (fault === "commit-lost") {
        failOnce();
      }
      return written;
    });
    failOnce();
    return value;
  };
  return {
    scopedDb: faulty,
    insideWrite: async () => {
      await Promise.resolve();
      if (fault === "write-refused") {
        throw connectionClosed();
      }
      phase = "writing";
    },
  };
};
