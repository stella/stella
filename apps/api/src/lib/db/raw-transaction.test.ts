import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { afterCommit } from "@/api/lib/idempotency/commit-effects";

import { runRawTransaction } from "./raw-transaction";

/** A session that records each statement and fails the ones named. */
const recordingSession = (failing: readonly string[] = []) => {
  const statements: string[] = [];
  const run = async (statement: string) => {
    statements.push(statement);
    if (failing.includes(statement)) {
      panic(`${statement} failed`);
    }
    return await Promise.resolve([]);
  };
  return { statements, execute: run };
};

describe("runRawTransaction", () => {
  test("effects requested inside wait for COMMIT", async () => {
    const session = recordingSession();
    const ran: string[] = [];
    const outcome = await runRawTransaction(session, "BEGIN", async () => {
      afterCommit(() => {
        ran.push(`after ${session.statements.at(-1) ?? ""}`);
      });
      return await Promise.resolve({ end: "commit", value: 1 });
    });
    expect(outcome.unwrap()).toBe(1);
    expect(session.statements).toEqual(["BEGIN", "COMMIT"]);
    expect(ran).toEqual(["after COMMIT"]);
  });

  test("a rollback, chosen or thrown, drops them", async () => {
    const session = recordingSession();
    const ran: string[] = [];
    const chosen = await runRawTransaction(
      session,
      "BEGIN READ ONLY",
      async () => {
        afterCommit(() => {
          ran.push("chosen");
        });
        return await Promise.resolve({ end: "rollback", value: "read" });
      },
    );
    expect(chosen.unwrap()).toBe("read");
    const thrown = await runRawTransaction(session, "BEGIN", async () => {
      afterCommit(() => {
        ran.push("thrown");
      });
      return await Promise.resolve(panic("refused"));
    });
    expect(thrown.isErr()).toBe(true);
    expect(session.statements).toEqual([
      "BEGIN READ ONLY",
      "ROLLBACK",
      "BEGIN",
      "ROLLBACK",
    ]);
    expect(ran).toEqual([]);
  });

  test("a failed COMMIT rolls back and drops the effects", async () => {
    const session = recordingSession(["COMMIT"]);
    const ran: string[] = [];
    const outcome = await runRawTransaction(session, "BEGIN", async () => {
      afterCommit(() => {
        ran.push("lost");
      });
      return await Promise.resolve({ end: "commit", value: 1 });
    });
    expect(outcome.isErr()).toBe(true);
    expect(session.statements).toEqual(["BEGIN", "COMMIT", "ROLLBACK"]);
    expect(ran).toEqual([]);
  });

  test("a failed ROLLBACK is reported, or else becomes the outcome", async () => {
    const reported: unknown[] = [];
    const kept = await runRawTransaction(
      recordingSession(["ROLLBACK"]),
      "BEGIN",
      async () => await Promise.resolve(panic("work failed")),
      {
        onRollbackFailure: (cause) => {
          reported.push(cause);
        },
      },
    );
    expect(kept.isErr() && String(kept.error)).toContain("work failed");
    expect(String(reported)).toContain("ROLLBACK failed");
    const replaced = await runRawTransaction(
      recordingSession(["ROLLBACK"]),
      "BEGIN",
      async () => await Promise.resolve(panic("work failed")),
    );
    expect(replaced.isErr() && String(replaced.error)).toContain(
      "ROLLBACK failed",
    );
  });
});
