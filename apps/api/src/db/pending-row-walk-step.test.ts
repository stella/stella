/**
 * The pick walk's states, with the database scripted: a window that reads
 * rows moves on, an empty one ends the walk or turns it into the waiting
 * walk, and a cursor the earlier pick left starts the pass over.
 */
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  pendingRowWalkStep,
  type PendingRowWalkTarget,
} from "./pending-row-backfill";

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type ScriptedRow = {
  last_id: string | null;
  read: number;
  written: number;
  passed: string | null;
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
    owed: target.pending,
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

test("a prefix that selects more than one value stops the batch", async () => {
  const { tx } = scripted([
    { last_id: ID(1), read: 1, written: 1, passed: null, prefix_values: 2 },
  ]);
  const prefixed: PendingRowWalkTarget = {
    ...TARGET,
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
