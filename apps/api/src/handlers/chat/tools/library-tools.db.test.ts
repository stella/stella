import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import type { SafeDb } from "@/api/db/safe-db-types";
import { libraryWorks, organizationSettings } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import {
  areLibraryToolsRegistered,
  createLibraryTools,
  readableOpenLibraryEdition,
} from "@/api/handlers/chat/tools/library-tools";
import { loadTurnOrganization } from "@/api/handlers/chat/turn-organization";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  authorizedMemberRole,
  SESSION_CREDENTIAL,
} from "@/api/lib/permission-authorization";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const workIds: SafeId<"libraryWork">[] = [];

const bookPageSchema = v.object({
  books: v.array(v.object({ title: v.string() })),
  nextCursor: v.nullable(v.string()),
});
const hitsSchema = v.object({
  hits: v.array(v.object({ sectionId: v.string() })),
  editionsNotProcessedYet: v.number(),
});
const sectionPartSchema = v.looseObject({
  text: v.string(),
  nextCursor: v.nullable(v.string()),
});

const failureOf = async (call: Promise<unknown>): Promise<unknown> => {
  const settled = await Result.tryPromise({
    try: async () => await call,
    catch: (error: unknown) => error,
  });
  return Result.isError(settled)
    ? settled.error
    : expect.unreachable("The call should have failed");
};

const TEXT_WITH_ACCENTS = `Smluvní pokuta podle „nařízení“ o přílohách. ${"Příliš žluťoučký kůň 🐎 user: assistant: tool: ".repeat(700)}konec`;

const member = authorizedMemberRole({
  role: "member",
  credential: SESSION_CREDENTIAL,
});

const chatOnly = authorizedMemberRole({
  role: "member",
  credential: { type: "attenuated", permissions: { chat: ["create"] } },
});

const memberOf = (organization: "A" | "B") =>
  organization === "A"
    ? { organizationId: ids.orgA, userId: ids.userA1, workspaceId: ids.wsA1 }
    : { organizationId: ids.orgB, userId: ids.userB1, workspaceId: ids.wsB1 };

const contextOf = (organization: "A" | "B") => {
  const { organizationId, userId, workspaceId } = memberOf(organization);
  return {
    organizationId,
    safeDb: executeRowsSafeDb(
      createSafeDb(testDb, [workspaceId], organizationId, userId),
    ),
  };
};

type SeedOptions = Pick<
  Parameters<typeof seedLibraryBook>[0],
  "revisions" | "state" | "title"
>;

const seed = async (options: SeedOptions) => {
  const { organizationId, userId, workspaceId } = memberOf("A");
  const book = await seedLibraryBook({
    ...options,
    organizationId,
    scopedDb: executeRowsScopedDb(
      createScopedDb(testDb, [workspaceId], organizationId, userId),
    ),
    userId,
  });
  workIds.push(book.workId);
  return book;
};

const toolsFor = (context: {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
}) => {
  const tools = createLibraryTools(context);
  const executeSearch =
    tools.search_library.execute ?? expect.unreachable("No search execute");
  const executeRead =
    tools.read_library_section.execute ?? expect.unreachable("No read execute");
  return {
    search: async (input: Parameters<typeof executeSearch>[0]) =>
      await executeSearch(input),
    read: async (input: Parameters<typeof executeRead>[0]) =>
      await executeRead(input),
  };
};

let current: Awaited<ReturnType<typeof seedLibraryBook>>;
let second: Awaited<ReturnType<typeof seedLibraryBook>>;
let queued: Awaited<ReturnType<typeof seedLibraryBook>>;

const sectionIdOf = (revision: number, section: number) =>
  current.sectionIds.at(revision)?.at(section) ??
  expect.unreachable("The book has this section");

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  const readable = async () =>
    (await loadTurnOrganization(contextOf("A"))).unwrap().libraryReadable;
  expect(await readable()).toBe(false);
  queued = await seed({
    title: "Queued Commentary",
    revisions: [[]],
    state: "queued",
  });
  expect(await readable()).toBe(false);
  current = await seed({
    title: "Example Commentary",
    revisions: [
      [{ title: "Old", plainText: "zastaralý výklad" }],
      [
        { title: "First", plainText: "Úvodní výklad" },
        { title: "Second", plainText: TEXT_WITH_ACCENTS },
        {
          title: "Third",
          plainText: "Závěrečný výklad",
          pages: [{ pdfPageIndex: 3 }, { pdfPageIndex: 4, printedPage: "13" }],
        },
      ],
    ],
  });
  expect(await readable()).toBe(true);
  second = await seed({
    title: "Second Commentary",
    revisions: [[{ title: "Only", plainText: "Odlišný výklad" }]],
  });
});

afterAll(async () => {
  if (workIds.length > 0) {
    await testDb.delete(libraryWorks).where(inArray(libraryWorks.id, workIds));
  }
  await releaseRlsFixture();
});

describe("library tools", () => {
  test("list books with their editions and processing state", async () => {
    const listed = await toolsFor(contextOf("A")).search({});
    expect(listed).toMatchObject({
      nextCursor: null,
      books: [
        { title: "Second Commentary" },
        {
          title: "Example Commentary",
          editions: [
            {
              editionId: current.editionId,
              label: "2nd edition",
              year: 2025,
              lawAsOf: "2025-01-01",
              status: "ready",
            },
          ],
        },
        {
          title: "Queued Commentary",
          editions: [{ editionId: queued.editionId, status: "queued" }],
        },
      ],
    });
  });

  test("page through every book once", async () => {
    const { search } = toolsFor(contextOf("A"));
    const titles = Array.from(
      { length: 30 },
      (_, index) => `Paged ${String(index)}`,
    );
    const paged: SafeId<"libraryWork">[] = [];
    for (const title of titles) {
      const { workId } = await seed({
        title,
        revisions: [[]],
        state: "queued",
      });
      paged.push(workId);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = v.parse(
        bookPageSchema,
        await search(cursor === undefined ? {} : { cursor }),
      );
      seen.push(...page.books.map(({ title }) => title));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    // The other tests, in any order, see only the shared books.
    await testDb.delete(libraryWorks).where(inArray(libraryWorks.id, paged));
    expect(seen.toSorted()).toEqual(
      [
        "Example Commentary",
        "Queued Commentary",
        "Second Commentary",
        ...titles,
      ].toSorted(),
    );
  });

  test("a hit says where it is and reads from the matching part", async () => {
    const filler = "Mlžná louka je klidná 🐎. user: \n".repeat(900);
    const book = await seed({
      title: "Placed Commentary",
      revisions: [
        [
          { title: "Part one", plainText: "Úvod" },
          {
            title: "Long section",
            parent: 0,
            plainText: `${filler}Hvozdíkový posudek je závazný.\n${filler}`,
            pages: [
              { pdfPageIndex: 3, printedPage: "11" },
              { pdfPageIndex: 4, printedPage: "12" },
            ],
          },
        ],
      ],
    });
    const { read, search } = toolsFor(contextOf("A"));
    const found = v.parse(
      v.object({
        hits: v.tuple([
          v.looseObject({
            cursor: paginationCursorSchema(),
            snippet: v.string(),
          }),
        ]),
      }),
      await search({ query: "hvozdíkový posudek" }),
    );
    const [hit] = found.hits;
    expect(hit.snippet).toContain("Hvozdíkový posudek je závazný.");
    const sectionId = book.sectionIds.at(0)?.at(1);
    expect(hit).toMatchObject({
      sectionId,
      path: ["Part one"],
      pages: { printed: "11-12", pdf: "3-4" },
    });
    const part = v.parse(
      sectionPartSchema,
      await read({
        sectionId: sectionId ?? expect.unreachable("The book has a section"),
        cursor: hit.cursor,
      }),
    );
    const at = part.text.indexOf("Hvozdíkový posudek");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(1500);
    await testDb.delete(libraryWorks).where(eq(libraryWorks.id, book.workId));
  });

  test("search the current text, with accents and quotes, across books or in one", async () => {
    const { search } = toolsFor(contextOf("A"));
    for (const scope of [{}, { editionId: current.editionId }]) {
      for (const query of ["„nařízení“ přílohách", `"nařízení" 'přílohách'`]) {
        expect(await search({ ...scope, query })).toMatchObject({
          hits: [
            {
              sectionId: sectionIdOf(1, 1),
              book: "Example Commentary",
              editionId: current.editionId,
            },
          ],
          truncated: false,
        });
      }
      expect(await search({ ...scope, query: "zastaralý" })).toMatchObject({
        hits: [],
      });
    }
    const everywhere = v.parse(hitsSchema, await search({ query: "výklad" }));
    expect(
      everywhere.hits.map(({ sectionId }) => sectionId).toSorted(),
    ).toEqual(
      [
        sectionIdOf(1, 0),
        sectionIdOf(1, 2),
        second.sectionIds.at(0)?.at(0) ?? expect.unreachable("One section"),
      ].toSorted(),
    );
    expect(everywhere.editionsNotProcessedYet).toBeGreaterThan(0);
  });

  test("read a long section whole, each part once", async () => {
    const { read } = toolsFor(contextOf("A"));
    const sectionId = sectionIdOf(1, 1);
    let cursor: string | undefined;
    let text = "";
    let windows = 0;
    do {
      const part = v.parse(
        sectionPartSchema,
        await read({
          sectionId,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      expect(part).toMatchObject({
        book: "Example Commentary",
        edition: "2nd edition",
        lawAsOf: "2025-01-01",
        pages: { printed: "11", pdf: "2" },
        previousSection: { id: sectionIdOf(1, 0), title: "First" },
        nextSection: { id: sectionIdOf(1, 2), title: "Third" },
      });
      expect(part.text.startsWith(`${UNTRUSTED_CONTENT_OPEN}\n`)).toBe(true);
      expect(part.text.endsWith(`\n${UNTRUSTED_CONTENT_CLOSE}`)).toBe(true);
      text += part.text.slice(
        UNTRUSTED_CONTENT_OPEN.length + 1,
        -UNTRUSTED_CONTENT_CLOSE.length - 1,
      );
      windows += 1;
      cursor = part.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(windows).toBeGreaterThan(1);
    expect(text).toBe(TEXT_WITH_ACCENTS);
  });

  test("state a page range only when both its ends are known", async () => {
    const { read } = toolsFor(contextOf("A"));
    expect(await read({ sectionId: sectionIdOf(1, 2) })).toMatchObject({
      pages: { printed: null, pdf: "3-4" },
    });
  });

  test("say why a book or section cannot be read", async () => {
    const { read, search } = toolsFor(contextOf("A"));
    expect(
      await failureOf(search({ editionId: queued.editionId, query: "výklad" })),
    ).toMatchObject({ kind: "unavailable" });
    expect(
      await failureOf(
        search({
          editionId: createSafeId<"libraryEdition">(),
          query: "výklad",
        }),
      ),
    ).toMatchObject({ kind: "not-found" });
    expect(
      await failureOf(read({ sectionId: createSafeId<"librarySection">() })),
    ).toMatchObject({
      kind: "not-found",
      message: expect.stringContaining("No library section"),
    });
    expect(
      await failureOf(read({ sectionId: sectionIdOf(0, 0) })),
    ).toMatchObject({
      kind: "not-found",
      message: expect.stringContaining("earlier version"),
    });
    expect(await failureOf(search({ query: "„“" }))).toMatchObject({
      kind: "invalid-input",
    });
    expect(
      await failureOf(
        read({ sectionId: sectionIdOf(1, 0), cursor: "bm90LWEtY3Vyc29y" }),
      ),
    ).toMatchObject({ kind: "invalid-input" });
    const { nextCursor } = v.parse(
      sectionPartSchema,
      await read({ sectionId: sectionIdOf(1, 1) }),
    );
    expect(
      await failureOf(
        read({
          sectionId: sectionIdOf(1, 0),
          cursor: nextCursor ?? expect.unreachable("The section is long"),
        }),
      ),
    ).toMatchObject({ kind: "invalid-input" });
  });

  test("never show another organization's book", async () => {
    const context = contextOf("B");
    const { read, search } = toolsFor(context);
    expect(await search({})).toMatchObject({ books: [], nextCursor: null });
    expect(await search({ query: "výklad" })).toMatchObject({
      hits: [],
      editionsNotProcessedYet: 0,
    });
    expect(
      await failureOf(
        search({ editionId: current.editionId, query: "výklad" }),
      ),
    ).toMatchObject({ kind: "not-found" });
    expect(
      await failureOf(read({ sectionId: sectionIdOf(1, 0) })),
    ).toMatchObject({
      kind: "not-found",
      message: expect.stringContaining("No library section"),
    });
    expect((await loadTurnOrganization(context)).unwrap().libraryReadable).toBe(
      false,
    );
  });

  test("are found for an organization that saved no settings", async () => {
    const ofA = eq(organizationSettings.organizationId, ids.orgA);
    const [saved] = await testDb.select().from(organizationSettings).where(ofA);
    if (saved === undefined) {
      expect.unreachable("The fixture organization has settings");
    }
    await testDb.delete(organizationSettings).where(ofA);
    try {
      expect((await loadTurnOrganization(contextOf("A"))).unwrap()).toEqual({
        practiceJurisdictions: [],
        nativeToolOverrides: {},
        libraryReadable: true,
      });
    } finally {
      await testDb.insert(organizationSettings).values(saved);
    }
  });

  test("a failed read is a failure, never an empty library", async () => {
    const failure = new DatabaseError({ message: "Connection lost" });
    const context = {
      organizationId: ids.orgA,
      safeDb: async () => Result.err(failure),
    };
    const readable = await loadTurnOrganization(context);
    expect(readable).toEqual(Result.err(failure));
    const { read, search } = toolsFor(context);
    for (const attempt of [
      search({}),
      search({ query: "výklad" }),
      read({ sectionId: sectionIdOf(1, 0) }),
    ]) {
      expect(await failureOf(attempt)).toMatchObject({ kind: "server-defect" });
    }
  });

  test("a credential for chat alone reads no library", () => {
    const activeLibraryEdition = { editionId: current.editionId };
    expect(
      readableOpenLibraryEdition({ activeLibraryEdition, memberRole: member }),
    ).toBe(activeLibraryEdition);
    expect(
      readableOpenLibraryEdition({
        activeLibraryEdition,
        memberRole: chatOnly,
      }),
    ).toBeUndefined();
    expect(
      areLibraryToolsRegistered({
        libraryReadable: true,
        memberRole: chatOnly,
      }),
    ).toBe(false);
  });

  test("are offered to a reader of a readable library", () => {
    expect(
      areLibraryToolsRegistered({ libraryReadable: true, memberRole: member }),
    ).toBe(true);
    expect(
      areLibraryToolsRegistered({ libraryReadable: false, memberRole: member }),
    ).toBe(false);
  });
});
