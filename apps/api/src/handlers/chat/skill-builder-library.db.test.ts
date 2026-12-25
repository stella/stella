import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { loadSkill, readSkillResource } from "@stll/skills";

import { chatThreads, libraryWorks } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { resolveActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { buildChatSystemPromptParts } from "@/api/handlers/chat/chat-prompt";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { libraryToolsOffered } from "@/api/handlers/chat/tools/library-tool-availability";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import {
  createSubagentProposalBuffer,
  projectToolMapForSubagent,
} from "@/api/handlers/chat/tools/subagent-tools";
import { loadTurnOrganization } from "@/api/handlers/chat/turn-organization";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { SKILL_BUILDER_SKILL_NAME } from "@/api/lib/skill-builds/store";
import {
  READ_LIBRARY_SECTION_INPUT,
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_EDITION_INPUT,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import {
  handlerFailure,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { wholeChatPrompt } from "@/api/tests/helpers/whole-prompt";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const LIBRARY_TOOL_NAMES = [
  SEARCH_LIBRARY_TOOL_NAME,
  READ_LIBRARY_SECTION_TOOL_NAME,
] as const;
const LIBRARY_REFERENCE = "references/skill-library.md";
const memberRole = sessionMemberRole("member");
const threadId = createSafeId<"chatThread">();

let testDb: TestDatabase;
let ids: TestIds;
let book: Awaited<ReturnType<typeof seedLibraryBook>>;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  book = await seedLibraryBook({
    organizationId: ids.orgA,
    scopedDb: executeRowsScopedDb(
      createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    userId: ids.userA1,
    title: "Example Commentary",
    revisions: [[{ title: "Chapter 1", plainText: "Text of chapter 1." }]],
  });
});

afterAll(async () => {
  await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  await testDb.delete(libraryWorks).where(eq(libraryWorks.id, book.workId));
  await releaseRlsFixture();
});

type Author = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};
const withBook = (): Author => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
  workspaceId: ids.wsA1,
});
const withoutBook = (): Author => ({
  organizationId: ids.orgB,
  userId: ids.userB1,
  workspaceId: ids.wsB1,
});

/** A turn of the author's own chat, running the shipped skill builder. */
const builderTurn = async ({ organizationId, userId, workspaceId }: Author) => {
  const safeDb = executeRowsSafeDb(
    createSafeDb(testDb, [workspaceId], organizationId, userId),
  );
  const scopedDb = executeRowsScopedDb(
    createScopedDb(testDb, [workspaceId], organizationId, userId),
  );
  const userEmail = "standard@example.test";
  const { libraryReadable } = (
    await loadTurnOrganization({ organizationId, safeDb })
  ).unwrap();
  const activeSkillContext = (
    await resolveActiveChatSkillContext({
      activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
      memberRole,
      organizationId,
      safeDb,
      userId,
    })
  ).unwrap();
  const refRegistry = createChatRefRegistry();
  const tools = getChatTools({
    activeSkillContext,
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
    refRegistry,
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
    threadId,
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
  const prompt = (
    await buildChatSystemPromptParts({
      activeDecision: undefined,
      activeExternal: undefined,
      activeFile: undefined,
      activeLibraryEdition: undefined,
      activeSkillContext,
      activeStatute: undefined,
      contextMatterIds: [],
      hasReachableMatter: true,
      messages: [],
      offeredToolNamesForSkills: () => new Set(Object.keys(tools)),
      organizationId,
      practiceJurisdictions: [],
      refRegistry,
      requestedSkillNames: new Set(),
      safeDb,
      skillBindingScope: NO_SKILL_BINDING_SCOPE,
      threadId,
      promptTarget: {
        type: "cloud",
        tools: {
          documentReview: false,
          docxEditMode: null,
          folioAgentDocTools: false,
          library: libraryToolsOffered({
            libraryReadable,
            memberRole,
            toolScope: undefined,
          }),
          subagents: true,
          templateAuthoring: false,
          webResearch: "none",
        },
      },
      userContext: undefined,
      userId,
      workspaceId: null,
    })
  ).unwrap();
  return { prompt: wholeChatPrompt(prompt), tools };
};

const { body, resources } = loadSkill(SKILL_BUILDER_SKILL_NAME);

describe("the skill builder and the organization's books", () => {
  test("a readable book brings both tools, to sub-agents too, and instructions that name them", async () => {
    const { prompt, tools } = await builderTurn(withBook());
    const forSubagent = projectToolMapForSubagent(tools, {
      proposalSink: createSubagentProposalBuffer().sink,
      reads: { markUnattributable: () => {}, observe: () => {} },
    });
    for (const name of LIBRARY_TOOL_NAMES) {
      expect(tools).toHaveProperty(name);
      expect(forSubagent).toHaveProperty(name);
      expect(prompt).toContain(name);
    }
    expect(prompt).toContain(LIBRARY_REFERENCE);
  });

  test("without a book neither tool is offered, and the skill names them only under that condition", async () => {
    const { prompt, tools } = await builderTurn(withoutBook());
    for (const name of LIBRARY_TOOL_NAMES) {
      expect(tools).not.toHaveProperty(name);
    }
    // Nothing but the skill's own text names them, and there each mention
    // opens with the condition the reader can check in its tool list.
    const mentions = body
      .split(/\n{2,}|\n(?=- )/u)
      .filter((block) =>
        LIBRARY_TOOL_NAMES.some((name) => block.includes(name)),
      );
    expect(mentions.length).toBeGreaterThan(0);
    for (const block of mentions) {
      expect(block).toMatch(/^(?:- )?If (?:you have )?`search_library`/u);
    }
    for (const name of LIBRARY_TOOL_NAMES) {
      expect(prompt.split(name)).toHaveLength(body.split(name).length);
      expect(
        resources
          .map(({ path }) => path)
          .filter((resourcePath) =>
            readSkillResource({
              resourcePath,
              skillId: SKILL_BUILDER_SKILL_NAME,
            })?.content.includes(name),
          ),
      ).toEqual([LIBRARY_REFERENCE]);
    }
  });

  test("the books reference names the tools' own id inputs", () => {
    const reference =
      readSkillResource({
        resourcePath: LIBRARY_REFERENCE,
        skillId: SKILL_BUILDER_SKILL_NAME,
      })?.content ?? expect.unreachable("The skill has a books reference");
    const named = [...reference.matchAll(/`(\w+_id)`/gu)].map(
      ([, input = ""]) => input,
    );
    expect(named).toContain(SEARCH_LIBRARY_EDITION_INPUT);
    const inputs: readonly string[] = [
      SEARCH_LIBRARY_EDITION_INPUT,
      READ_LIBRARY_SECTION_INPUT,
    ];
    expect(named.filter((input) => !inputs.includes(input))).toEqual([]);
  });

  test("a book the search lists is recorded with its edition and date", async () => {
    const { tools } = await builderTurn(withBook());
    const run = async (name: string, input: unknown): Promise<unknown> =>
      await (tools[name]?.execute ?? expect.unreachable(`No ${name}`))(input);

    expect(await run(SEARCH_LIBRARY_TOOL_NAME, {})).toMatchObject({
      books: [
        { editions: [{ editionId: book.editionId, lawAsOf: "2025-01-01" }] },
      ],
    });
    expect(
      await run("skill_build", {
        sources: [
          {
            kind: "book",
            title: "Example Commentary",
            referenceType: "library_edition",
            reference: book.editionId,
            lawAsOf: "2025-01-01",
          },
        ],
      }),
    ).toMatchObject({ status: "updated" });

    const { organizationId, userId } = withBook();
    const stored = await getSkillBuildByThread.handler({
      ...skillHandlerContext({
        testDb,
        organizationId,
        userId,
        params: { threadId },
      }),
      request: new Request("https://example.test/skill-builds"),
    });
    expect(handlerFailure(stored)).toBeNull();
    expect(stored).toMatchObject({
      build: {
        sources: [
          {
            kind: "book",
            lawAsOf: "2025-01-01",
            reference: { type: "library_edition", editionId: book.editionId },
          },
        ],
      },
    });
  });
});
