import { deepStrictEqual, ok, strictEqual } from "node:assert";

import { unwrapStatus } from "@/api/http/status";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";

const codeOf = (value: unknown) =>
  typeof value === "object" && value !== null && "code" in value
    ? value.code
    : undefined;

export type ConflictCode =
  | typeof VERSION_CONFLICT_ERROR_CODE
  | "billing_arrangement_stale"
  | "folio_collab_snapshot_revision_changed"
  | "desktop_edit_session_taken_over";

const isVersionConflict = (
  answer: ReturnType<typeof unwrapStatus>,
  expected: ConflictCode = VERSION_CONFLICT_ERROR_CODE,
) =>
  answer.code ===
    (expected === "folio_collab_snapshot_revision_changed" ? 428 : 409) &&
  codeOf(answer.value) === expected;

type StaleWriteOptions = {
  conflict?: ConflictCode | undefined;
  read: () => Promise<unknown>;
  write: () => Promise<Parameters<typeof unwrapStatus>[0]>;
};

/** A write on a record that changed since is refused and leaves no trace. */
export const refusesStaleWrite = async ({
  read,
  write,
  conflict,
}: StaleWriteOptions) => {
  const before = await read();
  const answer = unwrapStatus(await write());
  ok(isVersionConflict(answer, conflict), JSON.stringify(answer));
  deepStrictEqual(await read(), before);
};

/** Of two writes sent at once from one reading, exactly one is stored. */
export const storesOneOfTwo = async (
  answers: readonly [
    Promise<Parameters<typeof unwrapStatus>[0]>,
    Promise<Parameters<typeof unwrapStatus>[0]>,
  ],
  conflict?: ConflictCode,
) => {
  const settled = (await Promise.all(answers)).map((answer) =>
    unwrapStatus(answer),
  );
  strictEqual(
    settled.filter((answer) => isVersionConflict(answer, conflict)).length,
    1,
    JSON.stringify(settled),
  );
  ok(settled.some(({ code }) => code === undefined));
};
