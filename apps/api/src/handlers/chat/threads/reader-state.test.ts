import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { missingWhenThreadGone } from "@/api/handlers/chat/threads/reader-state";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";

describe("a reader-state write whose thread is deleted meanwhile", () => {
  test("reads as a missing thread when the insert loses its thread", () => {
    const lost = Result.err(
      new DatabaseError({
        code: PG_ERROR.FOREIGN_KEY_VIOLATION,
        message:
          "insert violates foreign key chat_thread_reader_states_thread_id_chat_threads_id_fk",
      }),
    );
    expect(missingWhenThreadGone(lost)).toEqual(Result.ok("missing"));
  });

  test("any other failure stays the failure it was", () => {
    const failed = Result.err(
      new DatabaseError({
        code: PG_ERROR.DEADLOCK_DETECTED,
        message: "deadlock detected",
      }),
    );
    expect(missingWhenThreadGone(failed)).toBe(failed);
    const written = Result.ok("changed" as const);
    expect(missingWhenThreadGone(written)).toBe(written);
  });
});
