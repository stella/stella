import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import type { Verdict } from "@stll/db-load-gate/health";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";

import { backfillDocumentCitations } from "./backfill-document-citations";

const proceedVerdict = async (): Promise<Verdict> => ({
  kind: "normal",
  signals: [],
});

const stopVerdict = async (): Promise<Verdict> => ({
  kind: "stop",
  signals: [],
});

/** What a stored document answers, attempt by attempt, until it is indexed. */
type Setback = "lookup_failed" | "superseded" | "threw";
/** `never` for a document that no attempt can finish. */
type Setbacks = readonly Setback[] | "never";

const PAGE_SIZE = 100;

/** The stored outcomes the script selects by, and indexing that moves them. */
const storedDocuments = (setbacks: ReadonlyMap<string, Setbacks>) => {
  const ids = [...setbacks.keys()].toSorted();
  const waiting = new Set(ids);
  const attempts = new Map<string, number>();
  return {
    ids,
    waiting,
    attempts,
    read: async (after: SafeId<"entity"> | undefined) =>
      ids
        .filter((id) => waiting.has(id) && (!after || id > after))
        .slice(0, PAGE_SIZE + 1)
        .map((id) => ({ entityId: toSafeId<"entity">(id) })),
    refresh: async (id: SafeId<"entity">) => {
      const attempt = attempts.get(id) ?? 0;
      attempts.set(id, attempt + 1);
      const planned = setbacks.get(id);
      const setback = planned === "never" ? "threw" : planned?.at(attempt);
      if (setback === "threw") {
        throw new Error("the stored text cannot be read");
      }
      if (setback === undefined) {
        waiting.delete(id);
      }
    },
  };
};

const createIds = (count: number) =>
  Array.from({ length: count }, () =>
    String(createSafeId<"entity">()),
  ).toSorted();

const entityIds = (ids: readonly string[]) =>
  ids.map((id) => toSafeId<"entity">(id));

/** One run of the script with `--write` over the stored documents. */
const runOver = async (
  { read, refresh }: ReturnType<typeof storedDocuments>,
  cursor: string | null,
) =>
  await backfillDocumentCitations(
    cursor === null ? ["--write"] : ["--write", "--after", cursor],
    { read, refresh, readLoadVerdict: proceedVerdict },
  );

test("a document whose citations were not stored is named and tried by the next walk", async () => {
  const [first, second, third] = createIds(3);
  if (first === undefined || second === undefined || third === undefined) {
    panic("Three documents were created");
  }
  const stored = storedDocuments(
    new Map([
      [first, []],
      [second, ["lookup_failed"]],
      [third, []],
    ]),
  );
  const done = { dryRun: false, held: false, nextCursor: null };
  expect(await runOver(stored, null)).toEqual({
    ...done,
    scanned: 3,
    unfinished: entityIds([second]),
  });
  expect(await runOver(stored, null)).toEqual({
    ...done,
    scanned: 1,
    unfinished: [],
  });
  expect(stored.attempts.get(second)).toBe(2);
});

test("a page of documents that cannot be finished does not stop the walk", async () => {
  const ids = createIds(PAGE_SIZE + 1);
  const never = ids.slice(0, PAGE_SIZE);
  const stored = storedDocuments(
    new Map(ids.map((id) => [id, never.includes(id) ? "never" : []])),
  );
  const first = await runOver(stored, null);
  expect(first.unfinished).toEqual(entityIds(never));
  expect(first.nextCursor).toBe(never.at(-1) ?? null);
  // The end of the walk names them again, though they lie before its cursor.
  expect(await runOver(stored, first.nextCursor)).toEqual({
    dryRun: false,
    held: false,
    scanned: 1,
    unfinished: entityIds(never),
    nextCursor: null,
  });
});

test(
  "a walk ends, names every document it leaves waiting, and later walks finish the rest",
  async () => {
    const setbacksArb = fc.array(
      fc.constantFrom<Setback>("lookup_failed", "superseded", "threw"),
      { maxLength: 3 },
    );
    await assertProperty(
      "document citation backfill names every document it leaves waiting",
      fc.asyncProperty(
        fc.array(
          fc.oneof<fc.Arbitrary<Setbacks>[]>(
            setbacksArb,
            fc.constant<Setbacks>("never"),
          ),
          { minLength: 1, maxLength: 260 },
        ),
        async (documents) => {
          const ids = createIds(documents.length);
          const setbacks = new Map(
            ids.map((id, index) => [id, documents.at(index) ?? []]),
          );
          const stored = storedDocuments(setbacks);
          // A document has at most three setbacks before it is indexed.
          for (let walk = 0; walk < 4; walk++) {
            const named = new Set<string>();
            let cursor: string | null = null;
            let runs = 0;
            do {
              const result = await runOver(stored, cursor);
              for (const id of result.unfinished) {
                named.add(id);
              }
              cursor = result.nextCursor;
              runs += 1;
              const reached = cursor;
              const left = ids.filter(
                (id) =>
                  stored.waiting.has(id) && reached !== null && id <= reached,
              );
              expect(left.filter((id) => !named.has(id))).toEqual([]);
              if (cursor === null) {
                expect(result.unfinished).toEqual(
                  entityIds([...stored.waiting].slice(0, PAGE_SIZE)),
                );
              }
            } while (cursor !== null);
            expect(runs).toBeLessThanOrEqual(
              Math.ceil(documents.length / PAGE_SIZE),
            );
          }
          expect([...stored.waiting]).toEqual(
            ids.filter((id) => setbacks.get(id) === "never"),
          );
        },
      ),
    );
  },
  propertyTestTimeout(15_000),
);

test("dry run and write use the same exclusive cursor without processing the lookahead", async () => {
  const ids = Array.from({ length: 101 }, () =>
    createSafeId<"entity">(),
  ).toSorted();
  const processed: SafeId<"entity">[] = [];
  const read = async (after: SafeId<"entity"> | undefined) =>
    ids
      .filter((id) => !processed.includes(id) && (!after || id > after))
      .map((entityId) => ({ entityId }));
  const refresh = async (id: SafeId<"entity">) => {
    processed.push(id);
  };
  const preview = await backfillDocumentCitations([], {
    read,
    refresh,
    readLoadVerdict: proceedVerdict,
  });
  expect(preview).toEqual({
    dryRun: true,
    held: false,
    scanned: 100,
    unfinished: [],
    nextCursor: String(ids[99]),
  });
  expect(processed).toEqual([]);
  const first = await backfillDocumentCitations(["--write"], {
    read,
    refresh,
    readLoadVerdict: proceedVerdict,
  });
  expect(first).toEqual({ ...preview, dryRun: false });
  expect(processed).toEqual(ids.slice(0, 100));
  const last = await backfillDocumentCitations(
    ["--write", "--after", String(first.nextCursor)],
    { read, refresh, readLoadVerdict: proceedVerdict },
  );
  expect(last).toEqual({
    dryRun: false,
    held: false,
    scanned: 1,
    unfinished: [],
    nextCursor: null,
  });
  expect(processed).toEqual(ids);
});

test("holds writes without advancing cursor when the database load gate pauses", async () => {
  const id = createSafeId<"entity">();
  const processed: SafeId<"entity">[] = [];
  const result = await backfillDocumentCitations(["--write"], {
    read: async () => [{ entityId: id }],
    refresh: async (entityId) => {
      processed.push(entityId);
    },
    readLoadVerdict: stopVerdict,
  });
  expect(result).toEqual({
    dryRun: false,
    held: true,
    scanned: 0,
    unfinished: [],
    nextCursor: null,
  });
  expect(processed).toEqual([]);
});

test("an invalid resume cursor cannot restart the scan", async () => {
  let reads = 0;
  const error = await rejectionOf(
    backfillDocumentCitations(["--write", "--after", "bad"], {
      read: async () => {
        reads++;
        return [];
      },
      readLoadVerdict: proceedVerdict,
    }),
  );
  expect(error).toBeInstanceOf(v.ValiError);
  expect(reads).toBe(0);
});
