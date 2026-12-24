import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";

import { backfillDocumentCitations } from "./backfill-document-citations";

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
  let reads = 0;
  return {
    ids,
    waiting,
    attempts,
    countReads: () => reads,
    read: async (after: SafeId<"entity"> | undefined) => {
      reads += 1;
      return ids
        .filter((id) => waiting.has(id) && (!after || id > after))
        .slice(0, PAGE_SIZE + 1)
        .map((id) => ({ entityId: toSafeId<"entity">(id) }));
    },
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

/** Documents that the first attempt finishes. */
const readyDocuments = (count: number) =>
  storedDocuments(new Map(createIds(count).map((id) => [id, []])));

type PageReport = Parameters<
  Parameters<typeof backfillDocumentCitations>[1]["print"]
>[0];

type RunOptions = {
  after?: string | null;
  write?: boolean;
  /** Whether the load check admits the next page; every page when omitted. */
  isAdmitted?: () => boolean;
  /** Ends the walk before the next document or page, as a stop signal does. */
  stop?: AbortController;
};

/** One run of the script: the pages it printed and what ended it. */
const runOver = async (
  {
    read,
    refresh,
  }: Pick<ReturnType<typeof storedDocuments>, "read" | "refresh">,
  {
    after = null,
    write = true,
    isAdmitted = () => true,
    stop = new AbortController(),
  }: RunOptions = {},
) => {
  const pages: PageReport[] = [];
  const report = await backfillDocumentCitations(
    [
      ...(write ? ["--write"] : []),
      ...(after === null ? [] : ["--after", after]),
    ],
    {
      read,
      refresh,
      readLoadVerdict: async () => ({
        kind: isAdmitted() ? "normal" : "stop",
        signals: [],
      }),
      stop: {
        signal: stop.signal,
        sleep: async () => {
          stop.signal.throwIfAborted();
        },
      },
      print: (page) => pages.push(page),
    },
  );
  return { pages, report };
};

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
  const page = {
    dryRun: false,
    scanned: 3,
    unfinished: entityIds([second]),
    nextCursor: null,
  };
  const { pages, report } = await runOver(stored);
  expect(pages).toEqual([page]);
  expect(report).toEqual({ ...page, status: "unfinished" });
  expect((await runOver(stored)).report).toEqual({
    status: "done",
    dryRun: false,
    scanned: 1,
    unfinished: [],
    nextCursor: null,
  });
  expect(stored.attempts.get(second)).toBe(2);
});

test("a page of documents that cannot be finished does not stop the walk", async () => {
  const ids = createIds(PAGE_SIZE + 1);
  const never = ids.slice(0, PAGE_SIZE);
  const stored = storedDocuments(
    new Map(ids.map((id) => [id, never.includes(id) ? "never" : []])),
  );
  const { pages, report } = await runOver(stored);
  expect(pages.map(({ nextCursor }) => nextCursor)).toEqual([
    ...entityIds(never.slice(-1)),
    null,
  ]);
  expect(report).toMatchObject({
    status: "unfinished",
    unfinished: entityIds(never),
  });
  expect([...stored.waiting]).toEqual(never);
});

test("a dry run walks the pages a write takes up and changes nothing", async () => {
  const stored = readyDocuments(2 * PAGE_SIZE + 1);
  const ends = entityIds(stored.ids).filter(
    (_id, index) => (index + 1) % PAGE_SIZE === 0,
  );
  const dry = await runOver(stored, { write: false });
  expect(dry.pages).toEqual(
    [
      { scanned: PAGE_SIZE, nextCursor: ends.at(0) ?? null },
      { scanned: PAGE_SIZE, nextCursor: ends.at(1) ?? null },
      { scanned: 1, nextCursor: null },
    ].map((page) => ({ ...page, dryRun: true, unfinished: [] })),
  );
  expect(dry.report).toEqual({
    status: "done",
    dryRun: true,
    scanned: stored.ids.length,
    unfinished: [],
    nextCursor: null,
  });
  expect(stored.attempts.size).toBe(0);

  const readsBefore = stored.countReads();
  const written = await runOver(stored);
  expect(written.pages).toEqual(
    dry.pages.map((page) => ({ ...page, dryRun: false })),
  );
  expect(written.report).toEqual({ ...dry.report, dryRun: false });
  expect([...stored.waiting]).toEqual([]);
  // Each page is read before and after its documents, the whole only once.
  expect(stored.countReads() - readsBefore).toBe(2 * written.pages.length + 1);
});

test("a walk the load check holds goes on from its cursor without losing or repeating a document", async () => {
  const stored = readyDocuments(2 * PAGE_SIZE + 1);
  let asked = 0;
  const held = await runOver(stored, {
    isAdmitted: () => {
      asked += 1;
      return asked === 1;
    },
  });
  expect(held.pages).toHaveLength(1);
  expect(held.report).toEqual({
    status: "held",
    dryRun: false,
    scanned: PAGE_SIZE,
    nextCursor: entityIds(stored.ids).at(PAGE_SIZE - 1) ?? null,
  });
  expect(stored.attempts.size).toBe(PAGE_SIZE);

  const rest = await runOver(stored, { after: held.report.nextCursor });
  expect(rest.report).toMatchObject({ status: "done", scanned: PAGE_SIZE + 1 });
  expect([...stored.attempts.values()]).toEqual(stored.ids.map(() => 1));
});

test("a load check that holds from the start leaves every document and no cursor", async () => {
  const stored = readyDocuments(1);
  const { pages, report } = await runOver(stored, { isAdmitted: () => false });
  expect(pages).toEqual([]);
  expect(report).toEqual({
    status: "held",
    dryRun: false,
    scanned: 0,
    nextCursor: null,
  });
  expect(stored.attempts.size).toBe(0);
});

test.each([
  { place: "between two pages", stopAfter: PAGE_SIZE },
  { place: "within a page", stopAfter: PAGE_SIZE + 50 },
])(
  "a stop signal $place ends the walk at the last printed cursor",
  async ({ stopAfter }) => {
    const stored = readyDocuments(2 * PAGE_SIZE + 1);
    const stop = new AbortController();
    const stopped = await runOver(
      {
        read: stored.read,
        refresh: async (id) => {
          await stored.refresh(id);
          if (stored.attempts.size === stopAfter) {
            stop.abort(new DOMException("The task was stopped", "AbortError"));
          }
        },
      },
      { stop },
    );
    expect(stopped.pages).toHaveLength(1);
    expect(stopped.report).toEqual({
      status: "stopped",
      dryRun: false,
      scanned: PAGE_SIZE,
      nextCursor: entityIds(stored.ids).at(PAGE_SIZE - 1) ?? null,
    });
    expect(stopped.pages.at(0)?.nextCursor).toBe(stopped.report.nextCursor);
    expect(stored.attempts.size).toBe(stopAfter);

    const rest = await runOver(stored, { after: stopped.report.nextCursor });
    expect(rest.report.status).toBe("done");
    expect([...stored.attempts.values()]).toEqual(stored.ids.map(() => 1));
  },
);

test("a walk that cannot read its documents fails instead of answering a status", async () => {
  const unreadable = new Error("connection lost");
  const error = await rejectionOf(
    runOver({
      read: async () => await Promise.reject(unreadable),
      refresh: async () => panic("Nothing was read to index"),
    }),
  );
  expect(error).toBe(unreadable);
});

test(
  "document citation backfill names every document it leaves waiting",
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
        // Which admissions the load check holds, counted over all runs.
        fc.array(fc.boolean(), { maxLength: 12 }),
        async (documents, holds) => {
          const ids = createIds(documents.length);
          const setbacks = new Map(
            ids.map((id, index) => [id, documents.at(index) ?? []]),
          );
          const stored = storedDocuments(setbacks);
          let asked = 0;
          const isAdmitted = () => {
            const isHeld = asked < holds.length && holds.at(asked) === true;
            asked += 1;
            return !isHeld;
          };
          // A document has at most three setbacks before it is indexed.
          for (let walk = 1; walk <= 4; walk++) {
            const attemptsDue = [...stored.waiting].map((id) => [
              id,
              (stored.attempts.get(id) ?? 0) + 1,
            ]);
            const named = new Set<string>();
            let run = await runOver(stored, { isAdmitted });
            for (;;) {
              for (const id of run.pages.flatMap((page) => page.unfinished)) {
                named.add(id);
              }
              if (run.report.status !== "held") {
                break;
              }
              run = await runOver(stored, {
                after: run.report.nextCursor,
                isAdmitted,
              });
            }
            const left = [...stored.waiting];
            expect([...named].toSorted()).toEqual(left);
            expect(run.report).toMatchObject({
              status: left.length === 0 ? "done" : "unfinished",
              unfinished: entityIds(left.slice(0, PAGE_SIZE)),
            });
            // However often it is held, a walk tries each document once.
            expect(
              attemptsDue.map(([id]) => [id, stored.attempts.get(String(id))]),
            ).toEqual(attemptsDue);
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

test("an invalid resume cursor cannot restart the scan", async () => {
  const stored = readyDocuments(1);
  const error = await rejectionOf(runOver(stored, { after: "bad" }));
  expect(error).toBeInstanceOf(v.ValiError);
  expect(stored.countReads()).toBe(0);
});
