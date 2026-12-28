import { panic } from "better-result";
import { eq } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { libraryWorks } from "@/api/db/schema";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import {
  LIBRARY_TOOL_SET,
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

/** Sections the query matches; the rest of the library grows beside them. */
const MATCHING_SECTIONS = 10;
const QUERY = "zebrawood";

type SeededBook = Awaited<ReturnType<typeof seedLibraryBook>>;

type LibraryCall = {
  /** One call of the tool beside `size` sections it has no use for. */
  call: (options: {
    book: SeededBook;
    context: AuthorizedMcpRequestContext;
  }) => Promise<unknown>;
  rowsOf: (payload: Readonly<Record<string, unknown>>) => number;
};

const measureLibraryTool = async (
  { db, organizationId, safeDb, size, userId }: ReadFixture,
  { call, rowsOf }: LibraryCall,
) => {
  const scopedDb: ScopedDb = async (work) => (await safeDb(work)).unwrap();
  const seed = async (title: string, sections: number, text: string) =>
    await seedLibraryBook({
      organizationId,
      revisions: [
        Array.from({ length: sections }, (_, index) => ({
          title: `Chapter ${String(index)}`,
          plainText: `${text} in chapter ${String(index)}.`,
        })),
      ],
      scopedDb,
      title,
      userId,
    });
  try {
    const book = await seed(
      "Commentary on furniture",
      MATCHING_SECTIONS,
      "Rules for zebrawood",
    );
    await seed("Commentary on leases", size, "Rules for leases");
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await call({
        book,
        context: asTestRaw<AuthorizedMcpRequestContext>({
          organizationId,
          safeDb,
          userId,
        }),
      });
      const payload: unknown =
        isRecord(response) && response["status"] === "success"
          ? response["data"]
          : undefined;
      if (!isRecord(payload)) {
        return panic("Library tool scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(payload)),
        rows: rowsOf(payload),
      };
    });
  } finally {
    await db
      .delete(libraryWorks)
      .where(eq(libraryWorks.organizationId, organizationId));
  }
};

export const measureSearchLibraryTool = async (fixture: ReadFixture) =>
  await measureLibraryTool(fixture, {
    call: async ({ context }) =>
      await mcpToolHandler(
        LIBRARY_TOOL_SET,
        SEARCH_LIBRARY_TOOL_NAME,
      )({ args: { query: QUERY }, context }),
    rowsOf: ({ hits }) =>
      isUnknownArray(hits) ? hits.length : panic("A search answers hits"),
  });

export const measureReadLibrarySectionTool = async (fixture: ReadFixture) =>
  await measureLibraryTool(fixture, {
    call: async ({ book, context }) =>
      await mcpToolHandler(
        LIBRARY_TOOL_SET,
        READ_LIBRARY_SECTION_TOOL_NAME,
      )({
        args: {
          section_id:
            book.sectionIds.at(0)?.at(1) ?? panic("The book has sections"),
        },
        context,
      }),
    rowsOf: ({ text }) => (typeof text === "string" ? 1 : 0),
  });
