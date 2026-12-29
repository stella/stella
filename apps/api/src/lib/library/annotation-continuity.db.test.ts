import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { Block } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  legalReaderAnnotations,
  libraryEditions,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createLibrarySourceKey } from "@/api/lib/file-key";
import { listLibrarySectionAnnotationsHandler } from "@/api/lib/legal-search/reader-annotations/list";
import { libraryAnnotationSections } from "@/api/lib/library/annotation-continuity";
import { isRecord } from "@/api/lib/type-guards";
import { seedLibraryEditions } from "@/api/tests/helpers/library-editions";
import { libraryActor } from "@/api/tests/helpers/library-rls-actor";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

const FILES = ["a", "b"] as const;
const NAMES = ["louky", "mraky", "reky", "skaly"] as const;
type Section = { file: (typeof FILES)[number]; name: string };
type Reading = readonly Section[];
type Marked = Section & { reading: number };

const keyOf = ({ file, name }: Section) => `${file}:${name}`;
const wordsOf = (section: Section) => `Slova ${keyOf(section)} stojí`;

/** The sections of each file, in an order of their own; a file may be gone. */
const reading = fc
  .tuple(
    fc.uniqueArray(fc.constantFrom(...NAMES), { maxLength: 4 }),
    fc.uniqueArray(fc.constantFrom(...NAMES), { maxLength: 4 }),
  )
  .map((names): Reading =>
    FILES.flatMap((file, index) =>
      (names[index] ?? []).map((name) => ({ file, name })),
    ),
  )
  .filter((sections) => sections.length > 0);

/** Where a mark is listed, told from the readings alone. */
const expectedPlace = (
  readings: readonly Reading[],
  marked: Marked,
): { section: string; status: "placed" | "unplaced" } => {
  const active = readings.at(-1) ?? panic("A book has a reading");
  const key = keyOf(marked);
  if (active.some((section) => keyOf(section) === key)) {
    return { section: key, status: "placed" };
  }
  const inFile = (sections: Reading) =>
    sections.filter(({ file }) => file === marked.file).map(keyOf);
  const position = inFile(readings.at(marked.reading) ?? []).indexOf(key);
  const now = inFile(active);
  const section =
    now.at(Math.min(position, now.length - 1)) ?? active.map(keyOf).at(0);
  return {
    section: section ?? panic("A reading has a section"),
    status: "unplaced",
  };
};

/** Every row the nodes of an executed plan returned or threw away. */
const rowsTouched = (explained: unknown): number => {
  const rows: unknown = isRecord(explained) ? explained["rows"] : explained;
  const row: unknown = Array.isArray(rows) ? rows.at(0) : undefined;
  const printed = isRecord(row) ? row["QUERY PLAN"] : undefined;
  const plans: unknown =
    typeof printed === "string" ? JSON.parse(printed) : printed;
  const root: unknown = Array.isArray(plans) ? plans.at(0) : undefined;
  const touchedBy = (node: unknown): number => {
    if (!isRecord(node)) {
      return panic("A plan node is a record");
    }
    const each =
      Number(node["Actual Rows"]) +
      Number(node["Rows Removed by Filter"] ?? 0) +
      Number(node["Rows Removed by Join Filter"] ?? 0);
    const below: unknown[] = Array.isArray(node["Plans"]) ? node["Plans"] : [];
    let touched = each * Number(node["Actual Loops"]);
    for (const child of below) {
      touched += touchedBy(child);
    }
    return touched;
  };
  return touchedBy(isRecord(root) ? root["Plan"] : undefined);
};

const openBook = async () => {
  const { testDb } = fixture;
  const { organizationId, userId, context } = libraryActor(fixture);
  const { safeDb, scopedDb } = context({
    role: "owner",
    method: "GET",
    route: "/v1/library/editions/:editionId/sections/:sectionId/annotations",
  });
  const scope = executeRowsScopedDb(scopedDb);
  const { workId, editionId } = await seedLibraryEditions({
    scope,
    organizationId,
    actorUserId: userId,
  });
  const files = {
    a: createSafeId<"librarySourceFile">(),
    b: createSafeId<"librarySourceFile">(),
  };
  await testDb.insert(librarySourceFiles).values(
    FILES.map((file) => ({
      id: files[file],
      organizationId,
      objectKey: createLibrarySourceKey({
        organizationId,
        editionId,
        sanitizedFileName: `${file}.md`,
      }),
      scanState: "scanned" as const,
      sha256Hex: file.repeat(64),
      mime: MARKDOWN_MIME_TYPE,
      filename: `${file}.md`,
      byteSize: 1,
      createdBy: userId,
    })),
  );
  return {
    /** Stores a reading as the text of the book, with its sections' ids. */
    publish: async (sections: Reading, revisionNumber: number) => {
      const revisionId = createSafeId<"libraryRevision">();
      await testDb.insert(libraryRevisions).values({
        id: revisionId,
        organizationId,
        editionId,
        revisionNumber,
        parseStatus: "ready",
      });
      const isMultiPart = new Set(sections.map(({ file }) => file)).size > 1;
      const rows = sections.map((section, sectionIndex) => {
        const { file, name } = section;
        const plainText = wordsOf(section);
        const block: Block = {
          type: "paragraph",
          id: "b-0",
          anchorId: "b-0",
          plainText,
          inlines: [{ type: "text", text: plainText }],
        };
        return {
          id: createSafeId<"librarySection">(),
          organizationId,
          editionId,
          revisionId,
          sectionIndex,
          slug: isMultiPart ? `part-${file}--${name}` : name,
          title: name,
          blocks: [block],
          plainText,
          sourceFileId: files[file],
          logicalPartId: `part-${file}`,
        };
      });
      await testDb.insert(librarySections).values(rows);
      await testDb
        .update(libraryEditions)
        .set({ activeRevisionId: revisionId })
        .where(eq(libraryEditions.id, editionId));
      const ids = new Map(
        sections.map((section, index) => [
          keyOf(section),
          rows[index]?.id ?? panic("Every section is stored"),
        ]),
      );
      return { revisionId, ids };
    },
    mark: async (
      section: Section,
      {
        revisionId,
        ids,
      }: {
        revisionId: SafeId<"libraryRevision">;
        ids: ReadonlyMap<string, SafeId<"librarySection">>;
      },
    ) => {
      const id = createSafeId<"legalReaderAnnotation">();
      const quote = wordsOf(section);
      await testDb.insert(legalReaderAnnotations).values({
        id,
        organizationId,
        userId,
        targetType: "library-edition",
        targetId: editionId,
        libraryRevisionId: revisionId,
        librarySectionId:
          ids.get(keyOf(section)) ?? panic("The section is not stored"),
        kind: "highlight",
        visibility: "private",
        color: "yellow",
        style: "highlight",
        blockAnchorId: "b-0",
        startOffset: 0,
        endOffset: quote.length,
        quote,
        quotePrefix: "",
        quoteSuffix: "",
      });
      return id;
    },
    /** Every mark each section of a reading lists. */
    list: async ({
      revisionId,
      ids,
    }: {
      revisionId: SafeId<"libraryRevision">;
      ids: ReadonlyMap<string, SafeId<"librarySection">>;
    }) => {
      const listed: { id: string; section: string; status: string }[] = [];
      for (const [section, sectionId] of ids) {
        // db-await-in-loop: a reader opens the sections one by one
        const page = await Result.gen(async function* () {
          return yield* listLibrarySectionAnnotationsHandler({
            organizationId,
            userId,
            safeDb: executeRowsSafeDb(safeDb),
            librarySection: { editionId, revisionId, sectionId },
            query: { targetId: editionId, targetType: "library-edition" },
          });
        });
        listed.push(
          ...page.unwrap().items.map(({ id, placement: { status } }) => ({
            id,
            section,
            status,
          })),
        );
      }
      return listed;
    },
    /** How many rows the search for the marks of a section touches. */
    listingWork: async (
      revisionId: SafeId<"libraryRevision">,
      sectionId: SafeId<"librarySection">,
    ) => {
      const explained = await scope(
        async (tx) =>
          await tx.execute(
            sql`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${tx
              .select({ id: legalReaderAnnotations.id })
              .from(legalReaderAnnotations)
              .where(
                libraryAnnotationSections(tx, organizationId, {
                  editionId,
                  revisionId,
                  sectionId,
                }),
              )}`,
          ),
      );
      return rowsTouched(explained);
    },
    close: async () => {
      await testDb
        .delete(legalReaderAnnotations)
        .where(eq(legalReaderAnnotations.targetId, editionId));
      await testDb.delete(libraryWorks).where(eq(libraryWorks.id, workId));
    },
  };
};

const byId = (one: { id: string }, other: { id: string }) =>
  one.id < other.id ? -1 : 1;

/** Marks every section of every reading; checks the lists after each one. */
const expectEveryMarkListedOnce = async (readings: readonly Reading[]) => {
  const book = await openBook();
  try {
    const marks: (Marked & { id: string })[] = [];
    for (const [index, sections] of readings.entries()) {
      // db-await-in-loop: each reading replaces the one before it
      const stored = await book.publish(sections, index + 1);
      for (const section of sections) {
        // db-await-in-loop: the marks of one small book
        const id = await book.mark(section, stored);
        marks.push({ ...section, reading: index, id });
      }
      const soFar = readings.slice(0, index + 1);
      // db-await-in-loop: the lists of this reading, before the next replaces it
      expect((await book.list(stored)).toSorted(byId)).toEqual(
        marks
          .map((marked) => ({ id: marked.id, ...expectedPlace(soFar, marked) }))
          .toSorted(byId),
      );
    }
  } finally {
    await book.close();
  }
};

// timeout: every run stores up to three readings of a book
test("library marks are listed once in every reading of the book", async () => {
  await assertProperty(
    "library marks are listed once in every reading of the book",
    fc.asyncProperty(
      fc.array(reading, { minLength: 2, maxLength: 3 }),
      expectEveryMarkListedOnce,
    ),
    { numRuns: 25 },
  );
}, 120_000);

test("the marks of a section return with it, also when its file was gone", async () => {
  const louky = { file: "b", name: "louky" } as const;
  const mraky = { file: "a", name: "mraky" } as const;
  const book = [mraky, louky];
  await expectEveryMarkListedOnce([book, [mraky], book]);
});

const LARGE_BOOK = 3000;
/** Rows touched for each section stored; comparing them in pairs takes thousands. */
const ROWS_PER_SECTION = 30;

// The last section of a file stands for every later position: a shorter
// reading leaves it the marks of all the sections past its end.
// timeout: stores two readings of a book of thousands of sections
test.each([
  { title: "as long as the one before", sections: LARGE_BOOK },
  { title: "half as long as the one before", sections: LARGE_BOOK / 2 },
])(
  "the marks of a section are found by reading each section a few times, in a reading $title",
  async ({ sections }) => {
    const book = await openBook();
    try {
      const named = (prefix: string, length: number): Reading =>
        Array.from({ length }, (_, index) => ({
          file: "a",
          name: `${prefix}-${String(index)}`,
        }));
      const first = named("louka", LARGE_BOOK);
      const before = await book.publish(first, 1);
      for (const section of first.filter((_, index) => index % 6 === 0)) {
        // db-await-in-loop: the marks of one book
        await book.mark(section, before);
      }
      // Every section renamed: no mark is found by its section's name. The book
      // is read as it is after an import, before any statistics are gathered.
      const renamed = named("skala", sections);
      const after = await book.publish(renamed, 2);
      const last = renamed.at(-1) ?? panic("The book has sections");
      const work = await book.listingWork(
        after.revisionId,
        after.ids.get(keyOf(last)) ?? panic("The section is stored"),
      );
      expect(work).toBeGreaterThan(sections);
      expect(work).toBeLessThan((LARGE_BOOK + sections) * ROWS_PER_SECTION);
    } finally {
      await book.close();
    }
  },
  120_000,
);
