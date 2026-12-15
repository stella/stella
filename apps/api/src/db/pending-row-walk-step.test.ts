/**
 * The pick walk's states, with the database scripted: a window that reads
 * rows moves on, an empty one ends the walk or turns it into the waiting
 * walk, and a cursor the earlier pick left starts the pass over.
 */
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  type PendingRowIndexPick,
  pendingRowsSql,
} from "../lib/db/aggregate-lock/pending-row-locks";
import {
  pendingRowWalkStatement,
  pendingRowWalkStep,
  type PendingRowWalkTarget,
} from "./pending-row-backfill";

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type ScriptedRow = {
  last_id: string | null;
  last_key?: string | null;
  read: number;
  written: number;
  passed: string | null;
  passed_key?: string | null;
  prefix_values?: number;
};

const scripted = (rows: readonly ScriptedRow[]) => {
  const statements: { text: string; params: readonly unknown[] }[] = [];
  let next = 0;
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      statements.push({ text, params });
      const row = rows[next];
      next += 1;
      return row === undefined ? [] : [{ prefix_values: 1, ...row }];
    },
  };
  return { tx, statements };
};

const TARGET: PendingRowWalkTarget = {
  relation: "public.walked",
  pending: "done IS NULL",
  pick: { kind: "window", pageIndex: "walked_pkey" },
  set: "done = true",
};

const step = async (
  tx: ReturnType<typeof scripted>["tx"],
  cursor: string | null,
  target: PendingRowWalkTarget = TARGET,
) =>
  await pendingRowWalkStep({
    tx,
    size: 10,
    cursor,
    owed: pendingRowsSql(target),
    target,
  });

const END = { last_id: null, read: 0, written: 0, passed: null };

test("a pass that passed over a held row walks again from it, waiting, then ends", async () => {
  const { tx, statements } = scripted([
    { last_id: ID(5), read: 5, written: 3, passed: ID(4) },
    { last_id: ID(9), read: 4, written: 3, passed: ID(2) },
    END,
    { last_id: ID(9), read: 8, written: 1, passed: null },
    END,
  ]);
  const first = await step(tx, null);
  expect(first).toMatchObject({ done: false, value: 3 });
  const second = await step(tx, first.cursor);
  // The first row passed over is the lower of the two windows' rows.
  expect(JSON.parse(second.cursor ?? "null")).toEqual({
    mode: "pass",
    bound: ID(9),
    from: false,
    passed: ID(2),
  });
  const turn = await step(tx, second.cursor);
  expect(turn.done).toBeFalse();
  expect(JSON.parse(turn.cursor ?? "null")).toEqual({
    mode: "wait",
    bound: ID(2),
    from: true,
    passed: null,
  });
  const waited = await step(tx, turn.cursor);
  expect(waited).toMatchObject({ done: false, value: 1 });
  expect(await step(tx, waited.cursor)).toEqual({
    cursor: null,
    done: true,
    value: 0,
  });

  const [start, after, , waitFrom] = statements;
  expect(start?.params).toEqual([10]);
  expect(start?.text).toContain("SKIP LOCKED");
  expect(after?.params).toEqual([10, ID(5)]);
  expect(after?.text).toContain("id > $2::uuid");
  // The waiting walk starts at the passed row itself and waits for locks.
  expect(waitFrom?.params).toEqual([10, ID(2)]);
  expect(waitFrom?.text).toContain("id >= $2::uuid");
  expect(waitFrom?.text).not.toContain("SKIP LOCKED");
});

test("a pass that passed over nothing ends at its first empty window", async () => {
  const { tx } = scripted([
    { last_id: ID(3), read: 3, written: 3, passed: null },
    END,
  ]);
  const first = await step(tx, null);
  expect(await step(tx, first.cursor)).toEqual({
    cursor: null,
    done: true,
    value: 0,
  });
});

const INDEX_PICK = {
  kind: "pendingIndex",
  pageIndex: "walked_open_owner_id_idx",
  indexed: "open OR reopened",
  extra: "done IS NULL",
  key: "owner",
} as const satisfies PendingRowIndexPick;
const INDEXED = {
  relation: "public.walked",
  pick: INDEX_PICK,
  set: "done = true",
} as const;

test("an index pick's pending rows are its index's rows, narrowed by its further condition", () => {
  expect(pendingRowsSql(INDEXED)).toBe("(open OR reopened) AND (done IS NULL)");
  const { text } = pendingRowWalkStatement({
    target: INDEXED,
    owed: pendingRowsSql(INDEXED),
    size: 10,
    cursor: null,
  });
  // The window is scoped by the index predicate alone, so it ends at its
  // limit however few of its rows are owed.
  expect(text).toMatch(
    /FROM public\.walked\s+WHERE \(open OR reopened\)\s+ORDER BY owner, id\s+LIMIT \$1/u,
  );
});

/** Whether `Candidate` can be a walk's target. */
type IsWalkTarget<Candidate> = Candidate extends PendingRowWalkTarget
  ? true
  : false;

test("an index pick cannot walk for rows its index predicate does not cover", () => {
  // The compiler holds each constant to its type: a walk that stated pending
  // rows apart from its index predicate, or an index pick with no predicate,
  // is no target.
  const accepted: IsWalkTarget<typeof INDEXED> = true;
  const pendingApart: IsWalkTarget<
    typeof INDEXED & { pending: "other IS NULL" }
  > = false;
  const unstated: IsWalkTarget<{
    relation: string;
    set: string;
    pick: Omit<typeof INDEX_PICK, "indexed">;
  }> = false;
  expect({ accepted, pendingApart, unstated }).toEqual({
    accepted: true,
    pendingApart: false,
    unstated: false,
  });
});

test("a keyed pass resumes after a key and id, and ends past the rows with no key", async () => {
  const { tx, statements } = scripted([
    {
      last_id: ID(2),
      last_key: "b",
      read: 3,
      written: 2,
      passed: ID(7),
      passed_key: "a",
    },
    { ...END, last_key: null, passed_key: null },
    {
      last_id: ID(4),
      last_key: null,
      read: 1,
      written: 0,
      passed: ID(4),
      passed_key: null,
    },
    { ...END, last_key: null, passed_key: null },
    { ...END, last_key: null, passed_key: null },
    { ...END, last_key: null, passed_key: null },
  ]);
  const cursors: unknown[] = [];
  let cursor: string | null = null;
  for (let at = 0; at < 6; at += 1) {
    // db-await-in-loop: each step starts at the cursor of the one before
    const walked = await step(tx, cursor, INDEXED);
    cursor = walked.cursor;
    cursors.push(cursor === null ? null : JSON.parse(cursor));
    expect(walked.done).toBe(at === 5);
  }
  const passed = { key: "a", id: ID(7) };
  expect(cursors).toEqual([
    { mode: "pass", bound: { key: "b", id: ID(2) }, from: false, passed },
    // Nothing is left after the last key: the rows without one come next.
    { mode: "pass", bound: { key: null, id: null }, from: false, passed },
    { mode: "pass", bound: { key: null, id: ID(4) }, from: false, passed },
    // The pass went over a held row: it waits for it, from its place.
    { mode: "wait", bound: passed, from: true, passed: null },
    { mode: "wait", bound: { key: null, id: null }, from: false, passed: null },
    null,
  ]);
  expect(statements.map(({ params }) => params)).toEqual([
    [10],
    [10, ID(2), "b"],
    [10],
    [10, ID(4)],
    [10, ID(7), "a"],
    [10],
  ]);
  const [, afterKey, nullKeys, afterNullKey, waitFrom] = statements;
  expect(afterKey?.text).toContain("(owner, id) > ($3::text, $2::uuid)");
  expect(nullKeys?.text).toContain("(owner) IS NULL");
  expect(afterNullKey?.text).toMatch(/\(owner\) IS NULL\s+AND id > \$2::uuid/u);
  expect(waitFrom?.text).toContain("(owner, id) >= ($3::text, $2::uuid)");
});

test("a saved cursor of the other kind starts the pass over", () => {
  const statementOf = (target: PendingRowWalkTarget, bound: unknown) =>
    pendingRowWalkStatement({
      target,
      owed: pendingRowsSql(target),
      size: 10,
      cursor: JSON.stringify({
        mode: "pass",
        bound,
        from: false,
        passed: null,
      }),
    });
  const keyed = { key: "b", id: ID(2) };
  // An id says nothing of where a keyed walk stands, nor a key and id of
  // where a walk by id does.
  expect(statementOf(INDEXED, ID(2)).params).toEqual([10]);
  expect(statementOf(TARGET, keyed).params).toEqual([10]);
  // Each kind reads its own, an id saved before a pick could have a key too.
  expect(statementOf(TARGET, ID(2)).params).toEqual([10, ID(2)]);
  expect(statementOf(INDEXED, keyed).params).toEqual([10, ID(2), "b"]);
});

test("a prefix that selects more than one value stops the batch", async () => {
  const { tx } = scripted([
    { last_id: ID(1), read: 1, written: 1, passed: null, prefix_values: 2 },
  ]);
  const prefixed: PendingRowWalkTarget = {
    relation: "public.walked",
    pending: "done IS NULL",
    set: "done = true",
    pick: {
      kind: "window",
      pageIndex: "walked_owner_id_idx",
      prefix: { column: "owner_id", query: "SELECT owner.id FROM owner" },
    },
  };
  const rejection = await rejectionOf(step(tx, null, prefixed));
  expect(rejection).toBeInstanceOf(Error);
  expect(String(rejection)).toContain(
    "walk prefix selects more than one value",
  );
});
