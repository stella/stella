/**
 * The library's one search and one section read against a real (PGlite)
 * database through the scoped role: the registry handler itself, a cloud chat
 * turn that gets it through the projection, and a run of a coding agent that
 * calls it over the transport.
 */
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_WITHOUT_TEXT_CODE,
} from "@stll/api-contract/library";
import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatThreads,
  desktopRunnerRuns,
  desktopRunners,
  libraryRevisions,
  libraryWorks,
  organizationSettings,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import {
  libraryToolsOffered,
  readableOpenLibraryEdition,
} from "@/api/handlers/chat/tools/library-tool-availability";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { loadTurnOrganization } from "@/api/handlers/chat/turn-organization";
import searchLibraryEdition from "@/api/handlers/library/editions/search";
import listLibraryWorks from "@/api/handlers/library/list";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import {
  authorizedMemberRole,
  SESSION_CREDENTIAL,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { agentRunScopes } from "@/api/mcp/agent-run-token";
import { extractMcpSession } from "@/api/mcp/auth";
import { AGENT_RUN_TOKEN_PURPOSE } from "@/api/mcp/constants";
import type { McpMode } from "@/api/mcp/constants";
import {
  LIBRARY_TOOL_SET,
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import { listMcpTools } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import { libraryActor } from "@/api/tests/helpers/library-rls-actor";
import { callMcpToolOverHttp } from "@/api/tests/helpers/mcp-http-tool-call";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import type { McpToolSetInput } from "@/api/tests/helpers/mcp-tool-args";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { buildMcpSecurityPrincipal } from "@/api/tests/security/principal";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: Boot the shared PGlite engine and complete schema before assertions.
setDefaultTimeout(120_000);

type SearchInput = McpToolSetInput<
  typeof LIBRARY_TOOL_SET,
  typeof SEARCH_LIBRARY_TOOL_NAME
>;
type ReadInput = McpToolSetInput<
  typeof LIBRARY_TOOL_SET,
  typeof READ_LIBRARY_SECTION_TOOL_NAME
>;

let testDb: TestDatabase;
let ids: TestIds;
/** The books `seed` made since they were last removed. */
const seededWorkIds: SafeId<"libraryWork">[] = [];
/** The books of `beforeAll`, which every test sees. */
const sharedWorkIds: SafeId<"libraryWork">[] = [];

const bookPageSchema = v.object({
  books: v.array(v.object({ title: v.string() })),
  nextCursor: v.nullable(v.string()),
});
const hitsSchema = v.object({
  hits: v.array(v.object({ sectionId: v.string() })),
  editionsNotProcessedYet: v.number(),
  editionsWithoutText: v.number(),
});
const sectionPartSchema = v.looseObject({
  text: v.string(),
  nextCursor: v.nullable(v.string()),
});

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
  "revisions" | "state" | "stateHoursAgo" | "title"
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
  seededWorkIds.push(book.workId);
  return book;
};

const removeBooks = async (workIds: readonly SafeId<"libraryWork">[]) => {
  if (workIds.length > 0) {
    await testDb.delete(libraryWorks).where(inArray(libraryWorks.id, workIds));
  }
};

type LibraryContext = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
};

const errorOf = (result: object): unknown =>
  "error" in result
    ? result.error
    : expect.unreachable("The call should have failed");

const dataOf = (result: object): unknown =>
  "data" in result
    ? result.data
    : expect.unreachable(`The call failed: ${JSON.stringify(result)}`);

/** The registry handlers, as a call that passed the server's gates runs them. */
const handlersFor = (libraryContext: LibraryContext) => {
  const context = asTestRaw<AuthorizedMcpRequestContext>(libraryContext);
  const search = async (args: SearchInput) =>
    await mcpToolHandler(
      LIBRARY_TOOL_SET,
      SEARCH_LIBRARY_TOOL_NAME,
    )({ args, context });
  const read = async (args: ReadInput) =>
    await mcpToolHandler(
      LIBRARY_TOOL_SET,
      READ_LIBRARY_SECTION_TOOL_NAME,
    )({ args, context });
  return {
    search,
    read,
    found: async (args: SearchInput) => dataOf(await search(args)),
    section: async (args: ReadInput) => dataOf(await read(args)),
  };
};

const listedSchema = v.object({
  books: v.array(
    v.object({
      editions: v.array(
        v.object({ editionId: v.string(), status: v.string() }),
      ),
    }),
  ),
});
const listedPageSchema = v.object({
  items: v.array(
    v.object({
      editions: v.array(
        v.object({
          id: v.string(),
          reading: v.object({ status: v.string() }),
        }),
      ),
    }),
  ),
});

/** An edition's state in the tool's list and in the list the web page reads. */
const listedStates = async ({
  editionId,
}: {
  editionId: SafeId<"libraryEdition">;
}) => {
  const { books } = v.parse(
    listedSchema,
    await handlersFor(contextOf("A")).found({}),
  );
  const { items } = v.parse(
    listedPageSchema,
    await listLibraryWorks.handler(
      createTestHandlerContext<Parameters<typeof listLibraryWorks.handler>[0]>({
        ...libraryActor({ testDb, ids }).context({
          role: "owner",
          method: "GET",
          route: "/v1/library/works",
        }),
        query: {},
      }),
    ),
  );
  return {
    tool: books
      .flatMap(({ editions }) => editions)
      .find((edition) => edition.editionId === editionId)?.status,
    page: items
      .flatMap(({ editions }) => editions)
      .find((edition) => edition.id === editionId)?.reading.status,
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
    title: "Contract Commentary",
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
  sharedWorkIds.push(...seededWorkIds.splice(0));
});

// Tests run in any order, so a test's own books go with it.
afterEach(async () => {
  await removeBooks(seededWorkIds.splice(0));
});

afterAll(async () => {
  await removeBooks(sharedWorkIds);
  await releaseRlsFixture();
});

describe("library tools", () => {
  test("list books with their editions and processing state", async () => {
    const listed = await handlersFor(contextOf("A")).found({});
    expect(listed).toMatchObject({
      nextCursor: null,
      books: [
        { title: "Second Commentary" },
        {
          title: "Contract Commentary",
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
    const { found } = handlersFor(contextOf("A"));
    const titles = Array.from(
      { length: 30 },
      (_, index) => `Paged ${String(index)}`,
    );
    for (const title of titles) {
      await seed({ title, revisions: [[]], state: "queued" });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = v.parse(
        bookPageSchema,
        await found(cursor === undefined ? {} : { cursor }),
      );
      seen.push(...page.books.map(({ title }) => title));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen.toSorted()).toEqual(
      [
        "Contract Commentary",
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
    const { found, section } = handlersFor(contextOf("A"));
    const {
      hits: [hit],
    } = v.parse(
      v.object({
        hits: v.tuple([
          v.looseObject({
            readFrom: paginationCursorSchema(),
            snippet: v.string(),
          }),
        ]),
      }),
      await found({ query: "hvozdíkový posudek" }),
    );
    expect(hit.snippet).toContain("Hvozdíkový posudek je závazný.");
    const sectionId =
      book.sectionIds.at(0)?.at(1) ??
      expect.unreachable("The book has a section");
    expect(hit).toMatchObject({
      sectionId,
      path: ["Part one"],
      pages: { printed: "11-12", pdf: "3-4" },
    });
    const part = v.parse(
      sectionPartSchema,
      await section({ section_id: sectionId, cursor: hit.readFrom }),
    );
    const at = part.text.indexOf("Hvozdíkový posudek");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(1500);
  });

  test("search the current text, with accents and quotes, across books or in one", async () => {
    const { found } = handlersFor(contextOf("A"));
    for (const scope of [{}, { edition_id: current.editionId }]) {
      for (const query of ["„nařízení“ přílohách", `"nařízení" 'přílohách'`]) {
        expect(await found({ ...scope, query })).toMatchObject({
          hits: [
            {
              sectionId: sectionIdOf(1, 1),
              book: "Contract Commentary",
              editionId: current.editionId,
            },
          ],
          truncated: false,
        });
      }
      expect(await found({ ...scope, query: "zastaralý" })).toMatchObject({
        hits: [],
      });
    }
    const everywhere = v.parse(hitsSchema, await found({ query: "výklad" }));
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
    const { section } = handlersFor(contextOf("A"));
    let cursor: string | undefined;
    let text = "";
    let windows = 0;
    do {
      const part = v.parse(
        sectionPartSchema,
        await section({
          section_id: sectionIdOf(1, 1),
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      expect(part).toMatchObject({
        book: "Contract Commentary",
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
    const { section } = handlersFor(contextOf("A"));
    expect(await section({ section_id: sectionIdOf(1, 2) })).toMatchObject({
      pages: { printed: null, pdf: "3-4" },
    });
  });

  test("say why a book or section cannot be read", async () => {
    const { read, search, section } = handlersFor(contextOf("A"));
    const { nextCursor } = v.parse(
      sectionPartSchema,
      await section({ section_id: sectionIdOf(1, 1) }),
    );
    const cases = [
      {
        call: search({
          edition_id: createSafeId<"libraryEdition">(),
          query: "výklad",
        }),
        code: "not_found",
        message: "No library edition",
      },
      {
        call: search({ edition_id: current.editionId }),
        code: "validation_error",
        message: "needs a query",
      },
      {
        call: search({ query: "„“" }),
        code: "validation_error",
        message: "at least one letter or digit",
      },
      {
        call: search({ query: "výklad", cursor: "bm90LWEtY3Vyc29y" }),
        code: "validation_error",
        message: "Only the book list has pages",
      },
      {
        call: read({ section_id: createSafeId<"librarySection">() }),
        code: "not_found",
        message: "No library section",
      },
      {
        call: read({ section_id: sectionIdOf(0, 0) }),
        code: "not_found",
        message: "earlier version",
      },
      {
        call: read({
          section_id: sectionIdOf(1, 0),
          cursor: "bm90LWEtY3Vyc29y",
        }),
        code: "validation_error",
        message: "cursor",
      },
      {
        call: read({
          section_id: sectionIdOf(1, 0),
          cursor: nextCursor ?? expect.unreachable("The section is long"),
        }),
        code: "validation_error",
        message: "not from this section",
      },
    ];
    for (const { call, message, ...refusal } of cases) {
      expect(errorOf(await call)).toMatchObject({
        ...refusal,
        message: expect.stringContaining(message),
      });
    }
  });

  test.each([
    { state: "queued", hoursAgo: 0, being: "processed", listed: "queued" },
    {
      state: "processing",
      hoursAgo: 0,
      being: "processed",
      listed: "processing",
    },
    // Longer than a reading may take: it ended without saying so.
    {
      state: "queued",
      hoursAgo: 24,
      being: "without text",
      listed: "failed",
    },
    {
      state: "processing",
      hoursAgo: 24,
      being: "without text",
      listed: "failed",
    },
    {
      state: "incomplete",
      hoursAgo: 0,
      being: "without text",
      listed: "incomplete",
    },
    { state: "failed", hoursAgo: 0, being: "without text", listed: "failed" },
  ] as const)(
    "say of a book whose first reading is $state for $hoursAgo hours: being $being",
    async ({ state, hoursAgo, being, listed }) => {
      const context = contextOf("A");
      const { found, search } = handlersFor(context);
      const counts = async () => {
        const { editionsNotProcessedYet, editionsWithoutText } = v.parse(
          hitsSchema,
          await found({ query: "výklad" }),
        );
        return { read: editionsNotProcessedYet, without: editionsWithoutText };
      };
      const before = await counts();
      const book = await seed({
        title: `Unread Commentary ${state} ${String(hoursAgo)}`,
        revisions: [[{ title: "Only", plainText: "Odlišný výklad" }]],
        state,
        stateHoursAgo: hoursAgo,
      });
      const isRead = being === "processed";
      expect(await listedStates(book)).toEqual({ tool: listed, page: listed });
      expect(await counts()).toEqual({
        read: before.read + (isRead ? 1 : 0),
        without: before.without + (isRead ? 0 : 1),
      });
      expect(
        errorOf(await search({ edition_id: book.editionId, query: "výklad" })),
      ).toMatchObject({
        code: "conflict",
        message: expect.stringContaining(
          isRead ? "still being processed" : "is not being processed",
        ),
        hint: expect.stringContaining(
          isRead ? "states when it is ready" : "Do not repeat the call",
        ),
        retryable: isRead,
      });
      expect(
        await searchLibraryEdition.handler(
          createTestHandlerContext<
            Parameters<typeof searchLibraryEdition.handler>[0]
          >({
            ...libraryActor({ testDb, ids }).context({
              role: "owner",
              method: "GET",
              route: "/v1/library/editions/:editionId/search",
            }),
            params: { editionId: book.editionId },
            query: { query: "výklad" },
          }),
        ),
      ).toMatchObject({
        code: 409,
        response: {
          code: isRead
            ? LIBRARY_EDITION_BEING_READ_CODE
            : LIBRARY_EDITION_WITHOUT_TEXT_CODE,
        },
      });
    },
  );

  test("list an edition that has no revision as one without text", async () => {
    const book = await seed({ title: "Never Read", revisions: [] });
    expect(await listedStates(book)).toEqual({
      tool: "failed",
      page: "failed",
    });
    expect(
      errorOf(
        await handlersFor(contextOf("A")).search({
          edition_id: book.editionId,
          query: "výklad",
        }),
      ),
    ).toMatchObject({
      message: expect.stringContaining("is not being processed"),
    });
  });

  test("list an edition as being read while any of its revisions is", async () => {
    const book = await seed({
      title: "Read Twice",
      revisions: [[], []],
      state: "processing",
    });
    const setNewest = async (values: { parseStatus: "failed" | "queued" }) => {
      await testDb
        .update(libraryRevisions)
        .set(values)
        .where(
          and(
            eq(libraryRevisions.editionId, book.editionId),
            eq(libraryRevisions.revisionNumber, 2),
          ),
        );
      return await listedStates(book);
    };
    const reading = { tool: "processing", page: "processing" };
    expect(await setNewest({ parseStatus: "queued" })).toEqual(reading);
    expect(await setNewest({ parseStatus: "failed" })).toEqual(reading);
  });

  test("list a book people read as ready, whatever became of its next reading", async () => {
    const book = await seed({
      title: "Read Again",
      revisions: [[{ title: "Only", plainText: "Stálý výklad" }]],
    });
    await testDb.insert(libraryRevisions).values({
      id: createSafeId<"libraryRevision">(),
      organizationId: ids.orgA,
      editionId: book.editionId,
      revisionNumber: 2,
      parseStatus: "processing",
      updatedAt: sql`now() - make_interval(hours => 24)`,
    });
    expect(await listedStates(book)).toEqual({ tool: "ready", page: "failed" });
  });

  test("never show another organization's book", async () => {
    const context = contextOf("B");
    const { found, read, search } = handlersFor(context);
    expect(await found({})).toMatchObject({ books: [], nextCursor: null });
    expect(await found({ query: "výklad" })).toMatchObject({
      hits: [],
      editionsNotProcessedYet: 0,
      editionsWithoutText: 0,
    });
    expect(
      errorOf(await search({ edition_id: current.editionId, query: "výklad" })),
    ).toMatchObject({ code: "not_found" });
    expect(
      errorOf(await read({ section_id: sectionIdOf(1, 0) })),
    ).toMatchObject({
      code: "not_found",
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
    expect(await loadTurnOrganization(context)).toEqual(Result.err(failure));
    const { read, search } = handlersFor(context);
    for (const attempt of [
      search({}),
      search({ query: "výklad" }),
      read({ section_id: sectionIdOf(1, 0) }),
    ]) {
      expect(errorOf(await attempt)).toMatchObject({ code: "internal_error" });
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
      libraryToolsOffered({
        libraryReadable: true,
        memberRole: chatOnly,
        toolScope: undefined,
      }),
    ).toBe(false);
  });

  test("are offered to a reader of a readable library", () => {
    for (const libraryReadable of [true, false]) {
      expect(
        libraryToolsOffered({
          libraryReadable,
          memberRole: member,
          toolScope: undefined,
        }),
      ).toBe(libraryReadable);
    }
  });
});

type ChatTurnOptions = {
  libraryReadable?: boolean;
  memberRole?: AuthorizedMemberRole;
  organization?: "A" | "B";
};

/** The tools of one turn of the member's own cloud chat. */
const chatTurn = ({
  libraryReadable = true,
  memberRole = member,
  organization = "A",
}: ChatTurnOptions = {}) => {
  const { organizationId, userId, workspaceId } = memberOf(organization);
  const { safeDb } = contextOf(organization);
  const scopedDb = executeRowsScopedDb(
    createScopedDb(testDb, [workspaceId], organizationId, userId),
  );
  const userEmail = "member@example.test";
  const tools = getChatTools({
    docxSuggestionSurface: "file-overlay",
    downloadSource: { kind: "background", reason: "test" },
    hasActiveDocxEditClient: false,
    hasActiveDocxFileClient: false,
    libraryReadable,
    managedAIResidency: "eu",
    memberRole,
    orgAIConfig: null,
    organizationId,
    pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
    pinServerValidatedWorkspaceId: () => true,
    recordAuditEvent: async () => undefined,
    refRegistry: createChatRefRegistry(),
    registryDispatch: BUSINESS_REGISTRY_DISPATCH,
    requestWorkspaceId: null,
    resolveCurrentExecutionContext: async () =>
      await Promise.resolve(
        Result.ok({
          accessibleWorkspaces: [{ id: workspaceId, status: "active" }],
          billingAccess: false,
          featureAccessSnapshot: createFeatureAccessSnapshot({
            organizationId,
            userId,
            decisions: new Map(),
          }),
          pinServerValidatedWorkspaceId: () => true,
          role: "member",
          safeDb,
          scopedDb,
          userEmail,
        }),
      ),
    resolveMemorySourceWorkspaceIds: () => [],
    safeDb,
    scopedDb,
    thirdPartyBoundary: { type: "raw" },
    threadId: createSafeId<"chatThread">(),
    toolDefectMemo: createChatToolDefectMemo(),
    toolWorkspaceIds: resolveToolWorkspaceIds({
      accessibleWorkspaceIds: [workspaceId],
      pinnedIds: [],
    }),
    userEmail,
    userId,
    webSearchEnabled: false,
    webSearchProviders: { urlFetcher: null, webSearchProvider: null },
    workspaceId: null,
    workspaceStatusById: new Map([[workspaceId, "active"]]),
  });
  const call = async (name: string, input: unknown): Promise<unknown> =>
    await (tools[name]?.execute ?? panic(`The chat offers no ${name}`))(input);
  return {
    tools,
    search: async (input: SearchInput) =>
      await call(SEARCH_LIBRARY_TOOL_NAME, input),
    read: async (input: ReadInput) =>
      await call(READ_LIBRARY_SECTION_TOOL_NAME, input),
  };
};

describe("the library in a cloud chat", () => {
  test("reads through the projection what the registry handler answers", async () => {
    const chat = chatTurn();
    const { found, section } = handlersFor(contextOf("A"));
    for (const input of [
      {},
      { query: "výklad" },
      { query: "přílohách", edition_id: current.editionId },
    ]) {
      expect(await chat.search(input)).toEqual(await found(input));
    }
    const first = { section_id: sectionIdOf(1, 1) };
    const { nextCursor } = v.parse(sectionPartSchema, await section(first));
    const next = {
      ...first,
      cursor: nextCursor ?? expect.unreachable("The section is long"),
    };
    for (const input of [first, next, { section_id: sectionIdOf(1, 2) }]) {
      expect(await chat.read(input)).toEqual(await section(input));
    }
  });

  test("is offered only with a readable book and to a member who may read it", () => {
    for (const options of [
      { libraryReadable: false },
      { memberRole: chatOnly },
    ]) {
      const { tools } = chatTurn(options);
      expect(tools).not.toHaveProperty(SEARCH_LIBRARY_TOOL_NAME);
      expect(tools).not.toHaveProperty(READ_LIBRARY_SECTION_TOOL_NAME);
    }
  });

  test("tells the model why a call failed, by what it can do about it", async () => {
    const chat = chatTurn();
    const foreign = chatTurn({ organization: "B" });
    const missing = createSafeId<"librarySection">();
    for (const { call, kind } of [
      { call: chat.read({ section_id: missing }), kind: "not-found" },
      { call: chat.search({ query: "„“" }), kind: "invalid-input" },
      {
        call: chat.search({ edition_id: queued.editionId, query: "výklad" }),
        kind: "transient",
      },
      {
        call: foreign.search({
          edition_id: current.editionId,
          query: "výklad",
        }),
        kind: "not-found",
      },
      {
        call: foreign.read({ section_id: sectionIdOf(1, 0) }),
        kind: "not-found",
      },
    ]) {
      expect(await rejectionOf(call)).toMatchObject({ kind });
    }
  });
});

describe("the library in a run of a coding agent", () => {
  const desktopId = Bun.randomUUIDv7();
  const threadIds: SafeId<"chatThread">[] = [];

  beforeEach(async () => {
    for (const organization of ["A", "B"] as const) {
      await seedComputer(testDb, { desktopId, owner: memberOf(organization) });
    }
  });

  afterEach(async () => {
    await testDb
      .delete(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.desktopId, desktopId));
    await testDb
      .delete(desktopRunners)
      .where(eq(desktopRunners.desktopId, desktopId));
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
    threadIds.length = 0;
  });

  const claimsOf = (organization: "A" | "B", scopes: readonly string[]) => {
    const { organizationId, userId } = memberOf(organization);
    return { sub: userId, org_id: organizationId, scope: scopes.join(" ") };
  };

  type RunOptions = {
    kind?: "desktop_chat" | "standalone";
    organization?: "A" | "B";
    state?: "running" | "lost";
  };

  /** The claims of a token stella minted for a run of this kind. */
  const runClaims = async ({
    kind = "desktop_chat",
    organization = "A",
    state = "running",
  }: RunOptions = {}) => {
    const owner = memberOf(organization);
    const tokenMatterIds = [owner.workspaceId];
    const { runId, threadId } = await seedChatRun(testDb, {
      desktopId,
      owner,
      state,
      tokenMatterIds,
    });
    threadIds.push(threadId);
    if (kind === "standalone") {
      await testDb
        .update(desktopRunnerRuns)
        .set({ chatThreadId: null, chatTurnId: null })
        .where(eq(desktopRunnerRuns.runId, runId));
    }
    return {
      ...claimsOf(organization, agentRunScopes(kind)),
      purpose: AGENT_RUN_TOKEN_PURPOSE,
      run_id: runId,
      workspace_ids: tokenMatterIds,
    };
  };

  const outsideClaims = () => ({
    ...claimsOf("A", agentRunScopes("desktop_chat")),
    client_id: "outside-client",
    iat: 1_767_225_600,
  });

  type Claims =
    Awaited<ReturnType<typeof runClaims>> | ReturnType<typeof outsideClaims>;

  const connect = async (claims: Claims) => {
    const session = extractMcpSession(claims).unwrap();
    const context = await buildMcpSecurityPrincipal({
      credential: session.credential,
      db: testDb,
      grantedScopes: session.scopes,
      organizationId: toSafeId<"organization">(claims.org_id),
      tokenWorkspaceIds: session.workspaceIds?.map((id) =>
        toSafeId<"workspace">(id),
      ),
      userId: toSafeId<"user">(session.userId),
    });
    return { context, scopes: session.scopes };
  };

  type Connection = Awaited<ReturnType<typeof connect>>;

  const listedNames = async (
    { context, scopes }: Connection,
    mode: McpMode = "default",
  ) => {
    const listed = await listMcpTools(context, mode, scopes);
    return listed
      .map(({ name }) => name)
      .filter(
        (name) =>
          name === SEARCH_LIBRARY_TOOL_NAME ||
          name === READ_LIBRARY_SECTION_TOOL_NAME,
      );
  };

  const search = async (
    connection: Connection,
    args: SearchInput,
    mode: McpMode = "default",
  ) =>
    await callMcpToolOverHttp({
      ...connection,
      args,
      mode,
      toolName: SEARCH_LIBRARY_TOOL_NAME,
    });
  const read = async (
    connection: Connection,
    args: ReadInput,
    mode: McpMode = "default",
  ) =>
    await callMcpToolOverHttp({
      ...connection,
      args,
      mode,
      toolName: READ_LIBRARY_SECTION_TOOL_NAME,
    });

  type Answer = Awaited<ReturnType<typeof search>>;
  const answered = (result: Answer): unknown =>
    result.isError === true
      ? expect.unreachable(`The call failed: ${JSON.stringify(result.content)}`)
      : result.structuredContent;
  const refusal = (result: Answer) => {
    expect(result.isError).toBe(true);
    return JSON.stringify(result.content);
  };

  const BOTH = [
    SEARCH_LIBRARY_TOOL_NAME,
    READ_LIBRARY_SECTION_TOOL_NAME,
  ] as const;

  test("a chat's run lists both tools and reads the text the cloud chat reads", async () => {
    const run = await connect(await runClaims());
    expect(await listedNames(run)).toEqual([...BOTH]);

    const chat = chatTurn();
    for (const input of [{}, { query: "výklad" }]) {
      expect(answered(await search(run, input))).toEqual(
        await chat.search(input),
      );
    }
    const long = { section_id: sectionIdOf(1, 1) };
    const inRun = answered(await read(run, long));
    expect(inRun).toEqual(await chat.read(long));
    const { nextCursor, text } = v.parse(sectionPartSchema, inRun);
    expect(text).toContain("Smluvní pokuta podle „nařízení“ o přílohách.");
    const next = {
      ...long,
      cursor: nextCursor ?? expect.unreachable("The section is long"),
    };
    expect(answered(await read(run, next))).toEqual(await chat.read(next));
  });

  test("a run without an open chat is refused, with what to do instead", async () => {
    for (const options of [
      { kind: "standalone" },
      { state: "lost" },
    ] as const) {
      const run = await connect(await runClaims(options));
      for (const refused of [
        await search(run, {}),
        await search(run, { query: "výklad" }),
        await read(run, { section_id: sectionIdOf(1, 0) }),
      ]) {
        expect(refusal(refused)).toContain("Continue without the library");
        expect(refusal(refused)).not.toContain("výklad");
      }
    }
  });

  test("another organization's run finds nothing of the book", async () => {
    const run = await connect(await runClaims({ organization: "B" }));
    expect(answered(await search(run, {}))).toMatchObject({ books: [] });
    expect(answered(await search(run, { query: "výklad" }))).toMatchObject({
      hits: [],
      editionsNotProcessedYet: 0,
      editionsWithoutText: 0,
    });
    expect(
      refusal(
        await search(run, { edition_id: current.editionId, query: "výklad" }),
      ),
    ).toContain("No library edition");
    expect(
      refusal(await read(run, { section_id: sectionIdOf(1, 0) })),
    ).toContain("No library section");
  });

  test("a credential without the permission to read matters is refused", async () => {
    const { context, scopes } = await connect(await runClaims());
    const narrowed = {
      context: { ...context, credentialPermissions: { chat: ["create"] } },
      scopes,
    } satisfies Connection;
    expect(await listedNames(narrowed)).toEqual([]);
    expect(refusal(await search(narrowed, {}))).toContain("permission_denied");
    expect(
      refusal(await read(narrowed, { section_id: sectionIdOf(1, 0) })),
    ).toContain("permission_denied");
  });

  test("the default surface serves them to a run and to no outside client", async () => {
    const outside = await connect(outsideClaims());
    expect(await listedNames(outside)).toEqual([]);
    expect(refusal(await search(outside, {}))).toContain("unknown_tool");

    // Beside the library capabilities, which read the same text.
    expect(await listedNames(outside, "advanced")).toEqual([...BOTH]);
    expect(
      answered(
        await read(outside, { section_id: sectionIdOf(1, 0) }, "advanced"),
      ),
    ).toMatchObject({ book: "Contract Commentary", title: "First" });
  });
});
