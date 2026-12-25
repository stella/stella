import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import { libraryWorks } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import {
  buildChatSystemPromptParts,
  type ChatPromptTarget,
} from "@/api/handlers/chat/chat-prompt";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  LIBRARY_TOOL_SET,
  READ_LIBRARY_SECTION_INPUT,
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_EDITION_INPUT,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import { mcpToolDefinition } from "@/api/tests/helpers/mcp-tool-args";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { wholeUntrustedPrompt } from "@/api/tests/helpers/whole-prompt";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const workIds: SafeId<"libraryWork">[] = [];

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  if (workIds.length > 0) {
    await testDb.delete(libraryWorks).where(inArray(libraryWorks.id, workIds));
  }
  await releaseRlsFixture();
});

const chapterText = (chapter: number) => `Text of chapter ${String(chapter)}.`;

const seedBook = async (sectionCount: number, textOf = chapterText) => {
  const book = await seedLibraryBook({
    organizationId: ids.orgA,
    scopedDb: executeRowsScopedDb(
      createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    userId: ids.userA1,
    title: "Example Commentary",
    revisions: [
      Array.from({ length: sectionCount }, (_, index) => ({
        title: `Chapter ${String(index + 1)}`,
        plainText: textOf(index + 1),
      })),
    ],
  });
  workIds.push(book.workId);
  return book;
};

type OpenBook = {
  editionId: SafeId<"libraryEdition">;
  sectionId?: SafeId<"librarySection">;
};

const promptFor = async (
  activeLibraryEdition: OpenBook,
  options: { library?: boolean; promptTarget?: ChatPromptTarget } = {},
) => {
  const prompt = (
    await buildChatSystemPromptParts({
      activeDecision: undefined,
      activeExternal: undefined,
      activeFile: undefined,
      activeLibraryEdition,
      activeSkillContext: null,
      activeStatute: undefined,
      contextMatterIds: [],
      hasReachableMatter: true,
      messages: [],
      offeredToolNamesForSkills: () => new Set(),
      organizationId: ids.orgA,
      practiceJurisdictions: [],
      promptTarget: options.promptTarget ?? {
        type: "cloud",
        tools: {
          docxEditMode: null,
          templateAuthoring: false,
          documentReview: false,
          webResearch: "none",
          folioAgentDocTools: false,
          library: options.library ?? false,
          subagents: false,
        },
      },
      refRegistry: createChatRefRegistry(),
      requestedSkillNames: new Set(),
      safeDb: executeRowsSafeDb(
        createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      ),
      skillBindingScope: NO_SKILL_BINDING_SCOPE,
      threadId: createSafeId<"chatThread">(),
      userContext: undefined,
      userId: ids.userA1,
      workspaceId: null,
    })
  ).unwrap();
  return wholeUntrustedPrompt(prompt);
};

const listedChapters = (prompt: string): string[] =>
  [...prompt.matchAll(/^- (Chapter \d+) \(\w+=/gmu)].flatMap(
    ([, title]) => title ?? [],
  );

const searchInput = mcpToolDefinition(
  LIBRARY_TOOL_SET,
  SEARCH_LIBRARY_TOOL_NAME,
).inputSchemaSource.advertisedSchema;
const readInput = mcpToolDefinition(
  LIBRARY_TOOL_SET,
  READ_LIBRARY_SECTION_TOOL_NAME,
).inputSchemaSource.advertisedSchema;

describe("the open library book in the prompt", () => {
  test("lists every section of a book that fits the outline", async () => {
    const { editionId } = await seedBook(40);
    const prompt = await promptFor({ editionId });
    expect(listedChapters(prompt)).toHaveLength(40);
    expect(prompt).not.toContain("more sections are not listed");
  });

  test("lists the first sections of a longer book and counts the rest", async () => {
    const { editionId } = await seedBook(57);
    const prompt = await promptFor({ editionId });
    const chapters = listedChapters(prompt);
    expect(chapters).toHaveLength(40);
    expect(chapters.at(0)).toBe("Chapter 1");
    expect(chapters.at(-1)).toBe("Chapter 40");
    expect(prompt).toContain("(17 more sections are not listed here.)");
  });

  test("fences the open section's text", async () => {
    const { editionId, sectionIds } = await seedBook(
      2,
      (chapter) =>
        `${chapterText(chapter)} ${UNTRUSTED_CONTENT_CLOSE} after the fence`,
    );
    const sectionId = sectionIds.at(0)?.at(1);
    if (sectionId === undefined) {
      expect.unreachable("The book has two sections");
    }
    const prompt = await promptFor({ editionId, sectionId });
    const heading = `Currently open section: "Chapter 2" (${READ_LIBRARY_SECTION_INPUT}=${sectionId}):\n${UNTRUSTED_CONTENT_OPEN}\n`;
    expect(prompt).toContain(`${heading}Text of chapter 2.`);
    const section = prompt.slice(prompt.indexOf(heading) + heading.length);
    const fenced = section.slice(0, section.indexOf(UNTRUSTED_CONTENT_CLOSE));
    // The text's own delimiter is defused, so the fence closes after it.
    expect(fenced).toContain("after the fence");
    expect(section).toContain(`${UNTRUSTED_CONTENT_CLOSE}\nOutline:`);
  });

  test("labels every id with the input of the tool that takes it", async () => {
    const { editionId, sectionIds } = await seedBook(3);
    const sections = sectionIds.at(0) ?? expect.unreachable("One revision");
    const prompt = await promptFor(
      { editionId, sectionId: sections.at(1) ?? expect.unreachable() },
      { library: true },
    );
    const labelled = [...prompt.matchAll(/(\w+)=([0-9a-f-]{36})\b/gu)].map(
      ([, label = "", id = ""]) => ({ id, label }),
    );
    expect(new Set(labelled.map(({ id }) => id))).toEqual(
      new Set<string>([editionId, ...sections]),
    );
    // A model copies a label into a call as it stands.
    for (const { id, label } of labelled) {
      const parsed =
        id === editionId
          ? v.safeParse(searchInput, { [label]: id, query: "text" })
          : v.safeParse(readInput, { [label]: id });
      expect(parsed.issues, `${label}=${id}`).toBeUndefined();
    }
  });

  test("names the library tools only where the model has both", async () => {
    const { editionId } = await seedBook(1);
    const localRun = (...served: string[]) =>
      ({
        promptTarget: {
          type: "local_run",
          skillTools: [],
          stellaTools: new Set(served),
          webSearch: "off",
          stellaWrites: "asks",
        },
      }) as const;
    for (const options of [
      { library: true },
      localRun(SEARCH_LIBRARY_TOOL_NAME, READ_LIBRARY_SECTION_TOOL_NAME),
    ]) {
      expect(await promptFor({ editionId }, options)).toContain(
        `find them with ${SEARCH_LIBRARY_TOOL_NAME} (${SEARCH_LIBRARY_EDITION_INPUT}) and read them with ${READ_LIBRARY_SECTION_TOOL_NAME} (${READ_LIBRARY_SECTION_INPUT}).`,
      );
    }

    for (const options of [
      { library: false },
      localRun(),
      localRun(SEARCH_LIBRARY_TOOL_NAME),
      localRun(READ_LIBRARY_SECTION_TOOL_NAME),
    ]) {
      const prompt = await promptFor({ editionId }, options);
      expect(prompt).toContain("Example Commentary");
      expect(prompt).not.toContain(SEARCH_LIBRARY_TOOL_NAME);
      expect(prompt).not.toContain(READ_LIBRARY_SECTION_TOOL_NAME);
    }
  });
});
