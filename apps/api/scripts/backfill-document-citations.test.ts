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

/** The stored outcomes the script selects by, and indexing that moves them. */
const storedDocuments = (setbacks: ReadonlyMap<string, readonly Setback[]>) => {
  const ids = [...setbacks.keys()].toSorted();
  const waiting = new Set(ids);
  const attempts = new Map<string, number>();
  const failed = new Set<string>();
  return {
    ids,
    waiting,
    attempts,
    read: async (after: SafeId<"entity"> | undefined) =>
      ids
        .filter((id) => waiting.has(id) && (!after || id > after))
        .slice(0, 101)
        .map((id) => ({
          entityId: toSafeId<"entity">(id),
          citationsOutcome: failed.has(id)
            ? ("failed" as const)
            : ("not_indexed" as const),
        })),
    refresh: async (id: SafeId<"entity">) => {
      const attempt = attempts.get(id) ?? 0;
      attempts.set(id, attempt + 1);
      const setback = setbacks.get(id)?.at(attempt);
      if (setback === "lookup_failed") {
        failed.add(id);
      }
      if (setback === "threw") {
        throw new Error("the stored text cannot be read");
      }
      if (setback === undefined) {
        waiting.delete(id);
      }
    },
  };
};

test("a document whose citations were not stored stays ahead of the cursor", async () => {
  const [first, second, third] = Array.from({ length: 3 }, () =>
    String(createSafeId<"entity">()),
  ).toSorted();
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
  const run = async (args: string[]) =>
    await backfillDocumentCitations(["--write", ...args], {
      read: stored.read,
      refresh: stored.refresh,
      readLoadVerdict: proceedVerdict,
    });
  // The others are indexed; the cursor waits before the one that is not.
  expect(await run([])).toEqual({
    dryRun: false,
    held: false,
    scanned: 3,
    failedBefore: [],
    unfinished: [toSafeId<"entity">(second)],
    nextCursor: toSafeId<"entity">(first),
  });
  expect([...stored.waiting]).toEqual([second]);
  expect(await run(["--after", first])).toEqual({
    dryRun: false,
    held: false,
    scanned: 1,
    failedBefore: [toSafeId<"entity">(second)],
    unfinished: [],
    nextCursor: null,
  });
  expect(stored.attempts.get(second)).toBe(2);
});

test(
  "following the cursor never passes a document that is not indexed",
  async () => {
    await assertProperty(
      "document citation backfill never passes an unfinished document",
      fc.asyncProperty(
        fc.array(
          fc.array(
            fc.constantFrom<Setback>("lookup_failed", "superseded", "threw"),
            { maxLength: 3 },
          ),
          { minLength: 1, maxLength: 220 },
        ),
        async (documents) => {
          const stored = storedDocuments(
            new Map(
              documents.map((setbacks) => [
                String(createSafeId<"entity">()),
                setbacks,
              ]),
            ),
          );
          let cursor: string | null = null;
          // Every round indexes a document or uses up one of its setbacks.
          for (let round = 0; round < documents.length * 4 + 1; round++) {
            const result = await backfillDocumentCitations(
              cursor === null ? ["--write"] : ["--write", "--after", cursor],
              {
                read: stored.read,
                refresh: stored.refresh,
                readLoadVerdict: proceedVerdict,
              },
            );
            cursor = result.nextCursor;
            const reached = cursor;
            const passed = stored.ids.filter(
              (id) => reached !== null && id <= reached,
            );
            expect(passed.filter((id) => stored.waiting.has(id))).toEqual([]);
            if (cursor === null && result.unfinished.length === 0) {
              break;
            }
          }
          expect([...stored.waiting]).toEqual([]);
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
      .map((entityId) => ({
        entityId,
        citationsOutcome: "not_indexed" as const,
      }));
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
    failedBefore: [],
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
    failedBefore: [],
    unfinished: [],
    nextCursor: null,
  });
  expect(processed).toEqual(ids);
});

test("holds writes without advancing cursor when the database load gate pauses", async () => {
  const id = createSafeId<"entity">();
  const processed: SafeId<"entity">[] = [];
  const result = await backfillDocumentCitations(["--write"], {
    read: async () => [{ entityId: id, citationsOutcome: "failed" }],
    refresh: async (entityId) => {
      processed.push(entityId);
    },
    readLoadVerdict: stopVerdict,
  });
  expect(result).toEqual({
    dryRun: false,
    held: true,
    scanned: 0,
    failedBefore: [id],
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
