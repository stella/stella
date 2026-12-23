import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { walkAuditLogPages } from "@/api/lib/db/read-all-pages";

const START = "start";

type Entry = { at: number; id: number };

/** An append-only log, newest first, whose entries can share an instant. */
const createLog = (instants: readonly number[]) => {
  const entries: Entry[] = instants
    .toSorted((left, right) => left - right)
    .map((at, id) => ({ at, id }));
  const before = entries.length;
  const cursorOf = ({ at, id }: Entry) => `${String(at)}:${String(id)}`;
  const readRows = async (cursor: string, limit: number) => {
    const newestFirst = entries.toReversed();
    const start =
      cursor === START
        ? newestFirst.length - before
        : newestFirst.findIndex((entry) => cursorOf(entry) === cursor) + 1;
    return await Promise.resolve(
      Result.ok(newestFirst.slice(start, start + limit)),
    );
  };
  return {
    entries,
    cursorOf,
    readRows,
    append: () => {
      entries.push({
        at: (entries.at(-1)?.at ?? 0) + 1,
        id: entries.length,
      });
    },
  };
};

describe("walking the audit log", () => {
  test("hands on every entry once, whatever is added and however often it stops", async () => {
    await assertProperty(
      "audit-log-walk-complete",
      fc.asyncProperty(
        fc.array(fc.nat({ max: 5 }), { maxLength: 40 }),
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 1, max: 4 }),
        async (instants, pageRows, pagesPerWalk) => {
          const log = createLog(instants);
          const expected = log.entries.toReversed();
          log.append();
          const seen: Entry[] = [];
          const pageSizes: number[] = [];
          const walkFrom = async (after: string) => {
            let pages = 0;
            const walked = await walkAuditLogPages<Entry, never>({
              pageRows,
              after,
              readRows: log.readRows,
              cursorForRow: log.cursorOf,
              onPage: async (rows) => {
                pageSizes.push(rows.length);
                seen.push(...rows);
                log.append();
                return await Promise.resolve(Result.ok(undefined));
              },
              mayContinue: () => {
                pages += 1;
                return pages < pagesPerWalk;
              },
            });
            return walked.unwrap();
          };
          let walked = await walkFrom(START);
          let counted = walked.rowCount;
          while (walked.nextCursor !== null) {
            walked = await walkFrom(walked.nextCursor);
            counted += walked.rowCount;
          }

          expect(seen).toEqual(expected);
          expect(counted).toBe(expected.length);
          expect(Math.max(...pageSizes)).toBeLessThanOrEqual(pageRows);
        },
      ),
    );
  });

  test("a page that cannot be read or stored ends the walk with its failure", async () => {
    const log = createLog([1, 2, 3]);
    const options = {
      pageRows: 2,
      after: START,
      cursorForRow: log.cursorOf,
      mayContinue: () => true,
    };
    const unread = await walkAuditLogPages<Entry, "unread">({
      ...options,
      readRows: async (cursor, limit) =>
        cursor === START
          ? await log.readRows(cursor, limit)
          : Result.err("unread"),
      onPage: async () => await Promise.resolve(Result.ok(undefined)),
    });
    expect(unread).toEqual(Result.err("unread"));

    const unstored = await walkAuditLogPages<Entry, "unstored">({
      ...options,
      readRows: log.readRows,
      onPage: async () => await Promise.resolve(Result.err("unstored")),
    });
    expect(unstored).toEqual(Result.err("unstored"));
  });
});
