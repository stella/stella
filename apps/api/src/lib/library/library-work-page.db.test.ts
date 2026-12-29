/**
 * The library list over 10,000 books, against a plain reading of the same
 * books. Every title, name and act is invented.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  LIBRARY_UNFILED,
  LIBRARY_WORK_SHELVES,
  LIBRARY_WORK_SORTS,
} from "@stll/api-contract/library";
import type { LibraryWorkSort } from "@stll/api-contract/library";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { assertProperty } from "@stll/property-testing";
import { createTestClock } from "@stll/test-kit";
import { stripDiacritics } from "@stll/text-normalize";

import {
  libraryCollections,
  libraryCollectionWorks,
  libraryEditions,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

import {
  editionsByIsbnQuery,
  readLibraryImportMatches,
  worksBySha256Query,
  worksByTitleQuery,
} from "./library-import-matches";
import { countLibraryWorks } from "./library-work-counts";
import {
  datedPageQuery,
  decodeLibraryWorkCursor,
  encodeLibraryWorkPlace,
  type LibraryWorkFilters,
  listLibraryWorkIds,
  titlePageQuery,
  undatedPageQuery,
  updatedPageQuery,
} from "./library-work-page";

const clock = createTestClock();

const BOOKS = 10_000;
const SUBJECTS = ["Mraky", "Louky", "Žluté kopce", "Čisté potoky"];
/** A third of the books on Czech acts, a third on Slovak ones. */
const actOf = (index: number): string | null =>
  [
    `eli/cz/sb/2090/${String(index % 300)}`,
    `eli/sk/zz/2091/${String(index % 300)}`,
    null,
  ][index % 3] ?? null;

type Book = {
  id: SafeId<"libraryWork">;
  title: string;
  author: string;
  act: string | null;
  isCommentary: boolean;
  jurisdiction: string | null;
  updatedAt: Date;
  /** By edition; the later one of two may be the older. */
  years: (number | null)[];
  isFinished: boolean;
  collection: "none" | "parent" | "child" | "both";
};

/** A title longer than its stored key. */
const LONG_TITLE = "Výklad o mracích a loukách".repeat(5);

/** An ISBN with its check digit. */
const isbnOf = (index: number): string => {
  const body = `979${String(index).padStart(9, "0")}`;
  const sum = Array.from(body).reduce(
    (total, digit, at) => total + Number(digit) * (at % 2 === 0 ? 1 : 3),
    0,
  );
  return `${body}${String((10 - (sum % 10)) % 10)}`;
};
const shaOf = (index: number) => String(index).padStart(64, "0");

const COLLECTIONS = ["none", "parent", "child", "both"] as const;
const books: Book[] = Array.from({ length: BOOKS }, (_, index) => ({
  id: createSafeId<"libraryWork">(),
  title: `${SUBJECTS[index % 4] ?? panic("subject")}: výklad ${String((index * 7919) % BOOKS)}`,
  author: index % 50 === 0 ? "Zoë Křepelková" : "Jan Vzorný",
  act: actOf(index),
  isCommentary: index % 2 === 0,
  jurisdiction: [null, "CZE", "SVK"][index % 3] ?? null,
  // Several books share a moment, so the id decides between them.
  updatedAt: new Date(Date.UTC(2031, 0, 1, 0, 0, (index * 31) % 5000)),
  years: [[], [null], [1990 + (index % 40)], [2010, 1995]][index % 4] ?? [],
  isFinished: index % 200 !== 2,
  collection: COLLECTIONS[index % 5] ?? "none",
}));

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const parent = createSafeId<"libraryCollection">();
const child = createSafeId<"libraryCollection">();

const inOrg = async <T>(read: (tx: Transaction) => Promise<T>): Promise<T> => {
  const { testDb, ids } = fixture;
  return await createScopedDb(
    testDb,
    [ids.wsA1],
    ids.orgA,
    ids.userA1,
  )(async (tx) => await read(testTransaction(tx)));
};

const editionRow = (
  { id: workId }: Pick<Book, "id">,
  { index, year }: { index: number; year: number | null },
) => {
  const id = createSafeId<"libraryEdition">();
  const { ids } = fixture;
  return {
    id,
    organizationId: ids.orgA,
    workId,
    editionLabel: index % 25 === 1 ? "Mlžné vydání" : null,
    publicationYear: year,
    isbn: isbnOf(index).replace(/^(.{3})(.{4})/u, "$1\u{a0}$2-"),
    sourceObjectKey: `${ids.orgA}/library/${id}`,
    scanState: "scanned" as const,
    sourceSha256Hex: shaOf(index),
    sourceMime: DOCX_MIME_TYPE,
    sourceFilename: "book.docx",
    sourceByteSize: 1,
    createdBy: ids.userA1,
  };
};

const insertBooks = async (
  rows: readonly Book[],
  organizationId = fixture.ids.orgA,
) => {
  const { testDb, ids } = fixture;
  await testDb.insert(libraryWorks).values(
    rows.map(
      ({ id, title, author, act, isCommentary, jurisdiction, updatedAt }) => ({
        id,
        organizationId,
        title,
        authors: [author],
        workKind: isCommentary
          ? ("commentary" as const)
          : ("monograph" as const),
        jurisdiction,
        primaryActEli: act,
        createdBy: ids.userA1,
        updatedAt,
      }),
    ),
  );
};

/** Takes the books a case adds out again, however the case ends. */
const removedAtEnd = (added: readonly SafeId<"libraryWork">[]) => ({
  [Symbol.asyncDispose]: async () => {
    await fixture.testDb
      .delete(libraryWorks)
      .where(inArray(libraryWorks.id, [...added]));
  },
});

// timeout: seeds and analyzes 10,000 books with their editions.
beforeAll(
  async () => {
    fixture = await getRlsFixture();
    const { testDb, ids } = fixture;
    await testDb.insert(libraryCollections).values([
      {
        id: parent,
        organizationId: ids.orgA,
        name: "P",
        createdBy: ids.userA1,
      },
      {
        id: child,
        organizationId: ids.orgA,
        name: "C",
        parentId: parent,
        createdBy: ids.userA1,
      },
    ]);
    for (let from = 0; from < BOOKS; from += 1000) {
      const batch = books.slice(from, from + 1000);
      await insertBooks(batch);
      const editions = batch.flatMap((book, at) =>
        book.years.map((year) => editionRow(book, { index: from + at, year })),
      );
      await testDb.insert(libraryEditions).values(editions);
      const finished = new Map(batch.map((book) => [book.id, book.isFinished]));
      await testDb.insert(libraryRevisions).values(
        editions.flatMap(({ id: editionId, workId }) => [
          // A revision that failed and was followed by a finished one.
          {
            id: createSafeId<"libraryRevision">(),
            organizationId: ids.orgA,
            editionId,
            revisionNumber: 1,
            parseStatus: "failed" as const,
          },
          {
            id: createSafeId<"libraryRevision">(),
            organizationId: ids.orgA,
            editionId,
            revisionNumber: 2,
            parseStatus: "ready" as const,
            citationStatus:
              finished.get(workId) === true
                ? ("ready" as const)
                : ("pending" as const),
          },
        ]),
      );
      await testDb.insert(libraryCollectionWorks).values(
        batch.flatMap(({ id: workId, collection }) =>
          [
            ...(collection === "parent" || collection === "both"
              ? [parent]
              : []),
            ...(collection === "child" || collection === "both" ? [child] : []),
          ].map((collectionId) => ({
            organizationId: ids.orgA,
            collectionId,
            workId,
            addedBy: ids.userA1,
          })),
        ),
      );
    }
    // Another organization's books, which no list or count may hold.
    await insertBooks(
      books
        .slice(0, 100)
        .map((book) => ({ ...book, id: createSafeId<"libraryWork">() })),
      ids.orgB,
    );
    await testDb.execute(
      sql`ANALYZE library_works, library_editions, library_revisions, library_collection_works`,
    );
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  const { testDb, ids } = fixture;
  await testDb
    .delete(libraryWorks)
    .where(inArray(libraryWorks.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .delete(libraryCollections)
    .where(inArray(libraryCollections.id, [child, parent]));
  await releaseRlsFixture();
});

const fold = (text: string) => stripDiacritics(text).toLowerCase();
const latestYear = ({ years }: Book) =>
  Math.max(-1, ...years.map((year) => year ?? -1));

const isInPlace = (
  { collection: filedIn }: Book,
  asked: NonNullable<LibraryWorkFilters["collection"]>,
): boolean => {
  switch (asked) {
    case LIBRARY_UNFILED:
      return filedIn === "none";
    case parent:
      return filedIn !== "none";
    default:
      return filedIn === "child" || filedIn === "both";
  }
};

/** Whether a book belongs to a list, by a plain reading of it. */
const isListed = (
  book: Book,
  { search = "", shelf, jurisdiction, collection }: LibraryWorkFilters,
): boolean => {
  const actParts = book.act?.split("/") ?? [];
  const label = books.indexOf(book) % 25 === 1 && book.years.length > 0;
  const text = fold(
    `${book.title} ${book.author} ${book.act ?? ""} ${String(actParts.at(4))}/${String(actParts.at(3))} ${label ? "Mlžné vydání" : ""}`,
  );
  const inShelf = {
    commentaries: book.isCommentary,
    references: !book.isCommentary,
    processing: !book.isFinished && book.years.length > 0,
  };
  return (
    search.split(" ").every((word) => text.includes(fold(word))) &&
    (shelf === undefined || inShelf[shelf]) &&
    (jurisdiction === undefined || book.jurisdiction === jurisdiction) &&
    (collection === undefined || isInPlace(book, collection))
  );
};

const PAGE = 40;

type AskedList = { sort: LibraryWorkSort; filters: LibraryWorkFilters };

const readPage = async (options: AskedList, cursor: string | null) =>
  await inOrg(
    async (tx) =>
      await listLibraryWorkIds(tx, {
        ...options,
        after:
          cursor === null
            ? undefined
            : (decodeLibraryWorkCursor(cursor, options.sort) ??
              panic("The list issued a cursor it cannot read")),
        limit: PAGE,
        organizationId: fixture.ids.orgA,
      }),
  );

const readPages = async (
  options: AskedList,
  { pages, between }: { pages: number; between?: () => Promise<void> },
): Promise<SafeId<"libraryWork">[][]> => {
  const read: SafeId<"libraryWork">[][] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof readPage>> = await readPage(
      options,
      cursor,
    );
    read.push(page.ids);
    cursor = page.nextCursor;
    await between?.();
  } while (cursor !== null && read.length < pages);
  return read;
};

const bookById = new Map(books.map((book) => [book.id, book]));
const placeOf: Record<LibraryWorkSort, (book: Book) => number | string> = {
  updated: (book) => -book.updatedAt.getTime(),
  year: (book) => -latestYear(book),
  title: (book) => fold(book.title).replaceAll(/[\s\p{P}]+/gu, "-"),
};

const filters = fc.record(
  {
    search: fc.constantFrom(
      "mraky",
      "ZLUTE vyklad",
      "křepelková",
      "12/2090",
      "mlzne",
      "100%",
      "výklad_1",
    ),
    shelf: fc.constantFrom(...LIBRARY_WORK_SHELVES),
    jurisdiction: fc.constantFrom("CZE", "SVK"),
    collection: fc.constantFrom<LibraryWorkFilters["collection"][]>(
      parent,
      child,
      LIBRARY_UNFILED,
    ),
  },
  { requiredKeys: [] },
);

describe("library list", () => {
  // timeout: reads many pages of 10,000 books.
  test(
    "library list pages hold every asked book once in order",
    async () => {
      await assertProperty(
        "library list pages hold every asked book once in order",
        fc.asyncProperty(
          fc.constantFrom(...LIBRARY_WORK_SORTS),
          filters,
          async (sort, asked) => {
            const expected = books.filter((book) => isListed(book, asked));
            const pages = 6;
            const read = (
              await readPages({ sort, filters: asked }, { pages })
            ).flat();
            expect(read).toHaveLength(Math.min(expected.length, pages * PAGE));
            expect(new Set(read).size).toBe(read.length);
            const places = expected
              .map(placeOf[sort])
              .toSorted((left, right) => (left < right ? -1 : 1));
            expect(
              read.map((id) =>
                placeOf[sort](bookById.get(id) ?? panic("An unknown book")),
              ),
            ).toEqual(places.slice(0, read.length));
          },
        ),
        { numRuns: 40 },
      );
    },
    { timeout: 120_000 },
  );

  // timeout: reads the whole list of 10,000 books in each order.
  test.each(LIBRARY_WORK_SORTS)(
    "a book added while somebody pages by %s moves no other",
    async (sort) => {
      const added: SafeId<"libraryWork">[] = [];
      await using _added = removedAtEnd(added);
      const read = await readPages(
        { sort, filters: { shelf: "commentaries", search: "mraky" } },
        {
          pages: Number.POSITIVE_INFINITY,
          between: async () => {
            const id = createSafeId<"libraryWork">();
            const template = books[added.length] ?? panic("template");
            const book: Book = {
              ...template,
              id,
              isCommentary: true,
              title: `Mraky: přídavek ${String(added.length)}`,
              updatedAt: new Date(clock.now()),
            };
            added.push(id);
            await insertBooks([book]);
            await fixture.testDb
              .insert(libraryEditions)
              .values(editionRow(book, { index: 1, year: 2030 }));
          },
        },
      );
      const known = read.flat().filter((id) => !added.includes(id));
      const expected = books.filter((book) =>
        isListed(book, { shelf: "commentaries", search: "mraky" }),
      );
      expect(known.toSorted()).toEqual(expected.map(({ id }) => id).toSorted());
      expect(new Set(read.flat()).size).toBe(read.flat().length);
    },
    { timeout: 120_000 },
  );

  test("library title cursor fits a request in any script", async () => {
    await assertProperty(
      "library title cursor fits a request in any script",
      fc.asyncProperty(
        fc.array(
          fc.constantFrom("a", "Ž", "ж", "法", "𠮷", "𝔸", " ", "-", '"', "\\"),
          { minLength: 1, maxLength: 250 },
        ),
        async (letters) => {
          const { testDb } = fixture;
          const id = createSafeId<"libraryWork">();
          const [template = panic("A book")] = books;
          await using _added = removedAtEnd([id]);
          await insertBooks([{ ...template, id, title: letters.join("") }]);
          const [row = panic("The stored book")] = await testDb
            .select({ key: libraryWorks.titleKey })
            .from(libraryWorks)
            .where(eq(libraryWorks.id, id));
          const place = { sort: "title", key: row.key, id } as const;
          const cursor = encodeLibraryWorkPlace(place);
          expect(v.is(paginationCursorSchema(), cursor)).toBe(true);
          expect(decodeLibraryWorkCursor(cursor, "title")).toEqual(place);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("a cursor of another order or text is refused", async () => {
    const first = await inOrg(
      async (tx) =>
        await listLibraryWorkIds(tx, {
          sort: "title",
          filters: {},
          after: undefined,
          limit: 1,
          organizationId: fixture.ids.orgA,
        }),
    );
    const cursor = first.nextCursor ?? panic("More books follow");
    expect(decodeLibraryWorkCursor(cursor, "title")).not.toBeNull();
    expect(decodeLibraryWorkCursor(cursor, "updated")).toBeNull();
    expect(decodeLibraryWorkCursor(cursor, "year")).toBeNull();
    expect(decodeLibraryWorkCursor("not a cursor", "title")).toBeNull();
  });

  test("the counts are those of the lists", async () => {
    const { collections, ...counts } = await inOrg(
      async (tx) => await countLibraryWorks(tx, fixture.ids.orgA),
    );
    const listed = (asked: LibraryWorkFilters) =>
      books.filter((book) => isListed(book, asked)).length;
    expect(counts).toEqual({
      all: BOOKS,
      commentaries: listed({ shelf: "commentaries" }),
      references: listed({ shelf: "references" }),
      processing: listed({ shelf: "processing" }),
      unfiled: listed({ collection: LIBRARY_UNFILED }),
      jurisdictions: ["CZE", "SVK"],
    });
    expect(
      new Map(
        collections.map(({ collectionId, works }) => [collectionId, works]),
      ),
    ).toEqual(
      new Map([
        [parent, listed({ collection: parent })],
        [child, listed({ collection: child })],
      ]),
    );
  });

  test("every collection is counted, however many there are", async () => {
    const { testDb, ids } = fixture;
    const [book = panic("The library holds books")] = books;
    const added = Array.from(
      { length: LIMITS.libraryCollectionsPerOrganization + 1 },
      (_, index) => ({
        id: createSafeId<"libraryCollection">(),
        organizationId: ids.orgA,
        // Before the fixture's collections in the list's order.
        name: `A${String(index).padStart(4, "0")}`,
        createdBy: ids.userA1,
      }),
    );
    await testDb.insert(libraryCollections).values(added);
    try {
      await testDb.insert(libraryCollectionWorks).values(
        added.map(({ id: collectionId }) => ({
          organizationId: ids.orgA,
          collectionId,
          workId: book.id,
          addedBy: ids.userA1,
        })),
      );
      const { collections } = await inOrg(
        async (tx) => await countLibraryWorks(tx, ids.orgA),
      );
      const counted = new Map(
        collections.map(({ collectionId, works }) => [collectionId, works]),
      );
      expect(added.map(({ id }) => counted.get(id))).toEqual(
        added.map(() => 1),
      );
      expect(counted.size).toBe(added.length + 2);
    } finally {
      await testDb.delete(libraryCollections).where(
        inArray(
          libraryCollections.id,
          added.map(({ id }) => id),
        ),
      );
    }
  });
});

type PlanSummary = { indexes: string[]; buffers: number; discarded: number };

/** What a statement read when it ran: its indexes, pages and dropped rows. */
const planOf = async (
  tx: Transaction,
  query: SQLWrapper,
): Promise<PlanSummary> => {
  const result = await tx.execute(
    sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${query}`,
  );
  const rows: unknown = "rows" in result ? result.rows : result;
  const [row] = Array.isArray(rows) ? rows : [];
  const explained = isRecord(row) ? row["QUERY PLAN"] : undefined;
  const parsed: unknown =
    typeof explained === "string" ? JSON.parse(explained) : explained;
  const root = Array.isArray(parsed) ? parsed.at(0) : undefined;
  const summary: PlanSummary = { indexes: [], buffers: 0, discarded: 0 };
  const walk = (node: unknown, isRoot: boolean): void => {
    if (!isRecord(node)) {
      return panic("A plan node is a record");
    }
    if (typeof node["Index Name"] === "string") {
      summary.indexes.push(node["Index Name"]);
    } else if (String(node["Node Type"]).includes("Scan")) {
      summary.indexes.push(String(node["Node Type"]));
    }
    if (isRoot) {
      summary.buffers =
        Number(node["Shared Hit Blocks"]) + Number(node["Shared Read Blocks"]);
    }
    summary.discarded +=
      Number(node["Rows Removed by Filter"] ?? 0) *
      Number(node["Actual Loops"]);
    const children = node["Plans"];
    if (Array.isArray(children)) {
      for (const nested of children) {
        walk(nested, false);
      }
    }
  };
  walk(isRecord(root) ? root["Plan"] : undefined, true);
  return summary;
};

type AskedPage = {
  limit: number;
  organizationId: SafeId<"organization">;
  filters: LibraryWorkFilters;
};

describe("library list plans over 10,000 books", () => {
  const LIMIT = 50;
  const middle = books[BOOKS / 2] ?? panic("A book in the middle");

  test.each([
    [
      "updated",
      "library_works_org_updated_idx",
      (tx: Transaction, page: AskedPage) =>
        updatedPageQuery(tx, {
          ...page,
          after: {
            timestamp: {
              type: "pgTimestampCursor",
              value: "2031-01-01T00:40:00.000000Z",
              precision: "microseconds",
            },
            id: middle.id,
          },
        }),
    ],
    [
      "title",
      "library_works_org_title_idx",
      (tx: Transaction, page: AskedPage) =>
        titlePageQuery(tx, {
          ...page,
          after: { key: "mraky-vyklad-5", id: middle.id },
        }),
    ],
    [
      "year",
      "library_editions_org_year_idx",
      (tx: Transaction, page: AskedPage) =>
        datedPageQuery(tx, {
          ...page,
          after: { year: 2010, editionId: middle.id },
        }),
    ],
    [
      "no year",
      // One organization holds every book here, so either id index serves.
      "library_works_pkey",
      (tx: Transaction, page: AskedPage) =>
        undatedPageQuery(tx, { ...page, after: middle.id }),
    ],
  ])("a page by %s walks %s", async (_, index, query) => {
    const plan = await inOrg(
      async (tx) =>
        await planOf(
          tx,
          query(tx, {
            organizationId: fixture.ids.orgA,
            filters: {},
            limit: LIMIT,
          }),
        ),
    );
    expect(plan.indexes).toContain(index);
    // Reading every book would take thousands of pages.
    expect(plan.buffers).toBeLessThan(1000);
    expect(plan.discarded).toBeLessThan(500);
  });

  test("an import finds the oldest books by their indexes", async () => {
    // The books changed first, far beyond the 500 changed last.
    const oldest = books
      .filter(({ years }) => years.length === 1)
      .toSorted((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
      .slice(0, 3);
    const [
      byIsbn = panic("An old book"),
      byTitle = panic("A second old book"),
      byAct = panic("A third old book"),
    ] = oldest;
    const onAct =
      books.find(({ act, years }) => act !== null && years.length > 0) ??
      panic("A book on an act");
    const options = {
      organizationId: fixture.ids.orgA,
      books: [
        {
          suggestedTitle: "Jiný název",
          isbn: isbnOf(books.indexOf(byIsbn)),
          primaryActEli: null,
        },
        {
          // Case, accents and punctuation do not matter.
          suggestedTitle: fold(byTitle.title).replace(":", " -").toUpperCase(),
          isbn: null,
          primaryActEli: null,
        },
        {
          suggestedTitle: `${onAct.title} (s dodatky)`,
          isbn: null,
          primaryActEli: onAct.act,
        },
        // The same start as a book's, another end.
        {
          suggestedTitle: `${LONG_TITLE} druhá`,
          isbn: null,
          primaryActEli: null,
        },
        { suggestedTitle: "Neznámá kniha", isbn: null, primaryActEli: null },
        { suggestedTitle: "Mr", isbn: null, primaryActEli: onAct.act },
      ],
      sha256Hexes: [shaOf(books.indexOf(byAct)), "f".repeat(64)],
    };
    const longWork = { ...onAct, id: createSafeId<"libraryWork">() };
    await using _added = removedAtEnd([longWork.id]);
    await insertBooks([{ ...longWork, title: `${LONG_TITLE} první` }]);
    await fixture.testDb
      .insert(libraryEditions)
      .values(editionRow(longWork, { index: 1, year: null }));
    const { matches, plans } = await inOrg(async (tx) => ({
      matches: await readLibraryImportMatches(tx, options),
      plans: [
        await planOf(tx, editionsByIsbnQuery(tx, options)),
        await planOf(tx, worksByTitleQuery(tx, options)),
        await planOf(tx, worksBySha256Query(tx, options)),
      ],
    }));
    expect(
      matches.suggestedTargets.map((target) => [
        target.kind,
        "workId" in target ? toSafeId<"libraryWork">(target.workId) : null,
      ]),
    ).toEqual([
      ["append_parts", byIsbn.id],
      ["new_edition", byTitle.id],
      ["new_edition", onAct.id],
      ["new_work", null],
      ["new_work", null],
      ["new_work", null],
    ]);
    expect([...matches.workTitleBySha256]).toEqual([
      [shaOf(books.indexOf(byAct)), byAct.title],
    ]);
    expect(plans.map(({ indexes }) => indexes)).toEqual([
      expect.arrayContaining(["library_editions_org_isbn_idx"]),
      expect.arrayContaining([
        "library_works_org_title_idx",
        "library_works_org_act_idx",
      ]),
      expect.arrayContaining(["library_editions_org_source_sha_idx"]),
    ]);
    for (const { indexes, buffers } of plans) {
      expect(indexes).not.toContain("Seq Scan");
      expect(buffers).toBeLessThan(1000);
    }
  });
});
