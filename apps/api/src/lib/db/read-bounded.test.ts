import { Panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  readBounded,
  readBoundedByGroup,
  readCapped,
  readCappedByGroup,
  readLeading,
} from "./read-bounded";

describe("complete reads bounded per group", () => {
  test.each([
    { groups: [], cap: 2, overflow: false },
    { groups: [0, 2, 2], cap: 2, overflow: false },
    { groups: [3, 1], cap: 2, overflow: true },
    { groups: [1, 3], cap: 2, overflow: true },
    { groups: [2, 2, 6], cap: 2, overflow: true },
    { groups: [0], cap: 0, overflow: false },
    { groups: [1], cap: 0, overflow: true },
  ])(
    "refuses any sentinel in $groups with cap $cap",
    async ({ groups, cap, overflow }) => {
      const limited = { perGroupLimit: cap + 1 };
      const limits: number[] = [];
      const sourceRows = groups.flatMap((count, group) =>
        Array.from({ length: count }, (_unused, index) => ({ group, index })),
      );
      const result = await readBoundedByGroup(
        {
          limit: (limit) => {
            limits.push(limit);
            return limited;
          },
        },
        {
          cap,
          readRows: async (builder) => {
            expect(builder).toBe(limited);
            return sourceRows.filter(
              ({ index }) => index < builder.perGroupLimit,
            );
          },
          groupKeyOf: (row) => row.group,
        },
      );
      expect(limits).toEqual([cap + 1]);
      expect(result).toEqual(
        overflow
          ? { type: "overflow", cap }
          : { type: "complete", rows: sourceRows },
      );
    },
  );

  test.each([
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER,
  ])("rejects invalid cap %s before limiting or reading", async (cap) => {
    const rows = [{ group: "first" }];
    let limits = 0;
    let reads = 0;
    const rejection: unknown = await rejectionOf(
      readBoundedByGroup(
        {
          limit: () => {
            limits += 1;
            return rows;
          },
        },
        {
          cap,
          readRows: async (limited) => {
            reads += 1;
            return limited;
          },
          groupKeyOf: (row) => row.group,
        },
      ),
    );
    expect(rejection).toBeInstanceOf(Panic);
    expect(limits).toBe(0);
    expect(reads).toBe(0);
  });

  test("query failures propagate without a complete or partial result", async () => {
    const rows = [{ group: "first" }];
    const failure = new DOMException("Read denied", "NotAllowedError");
    const rejection: unknown = await rejectionOf(
      readBoundedByGroup(
        { limit: () => rows },
        {
          cap: 2,
          readRows: async () => Promise.reject(failure).then(() => rows),
          groupKeyOf: (row) => row.group,
        },
      ),
    );
    expect(rejection).toBe(failure);
  });
});

describe("reads capped per group", () => {
  test.each([
    { groups: [], cap: 2, overflowed: [] },
    { groups: [0, 2, 2], cap: 2, overflowed: [] },
    { groups: [3, 1], cap: 2, overflowed: [0] },
    { groups: [2, 2, 6], cap: 2, overflowed: [2] },
    { groups: [1], cap: 0, overflowed: [0] },
  ])(
    "keeps the first $cap rows of each of $groups",
    async ({ groups, cap, overflowed }) => {
      const limits: number[] = [];
      const sourceRows = groups.flatMap((count, group) =>
        Array.from({ length: count }, (_unused, index) => ({ group, index })),
      );
      const result = await readCappedByGroup(
        {
          limit: (limit) => {
            limits.push(limit);
            return limit;
          },
        },
        {
          cap,
          readRows: async (perGroupLimit) =>
            sourceRows.filter(({ index }) => index < perGroupLimit),
          groupKeyOf: (row) => row.group,
        },
      );
      expect(limits).toEqual([cap + 1]);
      const kept = sourceRows.filter(({ index }) => index < cap);
      expect(result).toEqual(
        overflowed.length === 0
          ? { type: "complete", rows: kept }
          : {
              type: "partial",
              shown: kept,
              overflowed: new Set(overflowed),
              cap,
            },
      );
    },
  );
});

describe("a read that takes its limit as an argument", () => {
  const rowsUpTo = (held: number) => async (limit: number) =>
    Array.from({ length: Math.min(held, limit) }, (_unused, index) => index);

  test("a capped read says whether its rows are all of them", async () => {
    expect(await readCapped(rowsUpTo(3), 3)).toEqual({
      type: "complete",
      rows: [0, 1, 2],
    });
    expect(await readCapped(rowsUpTo(4), 3)).toEqual({
      type: "partial",
      shown: [0, 1, 2],
      cap: 3,
    });
  });

  test("a bounded read refuses, and a leading read asks for no more", async () => {
    expect(await readBounded(rowsUpTo(4), 3)).toEqual({
      type: "overflow",
      cap: 3,
    });
    const limits: number[] = [];
    const rows = await readLeading(async (limit) => {
      limits.push(limit);
      return await rowsUpTo(4)(limit);
    }, 3);
    expect(rows).toEqual([0, 1, 2]);
    expect(limits).toEqual([3]);
  });

  test("a cap of zero is complete only for an empty set", async () => {
    expect(await readBounded(rowsUpTo(0), 0)).toEqual({
      type: "complete",
      rows: [],
    });
    expect(await readBounded(rowsUpTo(1), 0)).toEqual({
      type: "overflow",
      cap: 0,
    });
    expect(await readCapped(rowsUpTo(0), 0)).toEqual({
      type: "complete",
      rows: [],
    });
    expect(await readCapped(rowsUpTo(1), 0)).toEqual({
      type: "partial",
      shown: [],
      cap: 0,
    });
    expect(await readLeading(rowsUpTo(1), 0)).toEqual([]);
  });

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "a leading read refuses the count %s before it reads",
    async (count) => {
      let reads = 0;
      const rejection: unknown = await rejectionOf(
        readLeading(async (limit) => {
          reads += 1;
          return await rowsUpTo(1)(limit);
        }, count),
      );
      expect(rejection).toBeInstanceOf(Panic);
      expect(reads).toBe(0);
    },
  );
});
