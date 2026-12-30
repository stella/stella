/** Which version the tools of one turn read, and what its prompt says of it. */
import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { createTestState } from "@stll/test-state";

import { entityVersions, workspaceMembers } from "@/api/db/schema";
import { env } from "@/api/env";
import {
  buildChatSystemPromptParts,
  CLOUD_PROMPT_TARGET,
} from "@/api/handlers/chat/chat-prompt";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { recordCurrentVersion } from "@/api/handlers/chat/tools/registry-adapter/version-read-note";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { STELLA_TOOL_SET } from "@/api/mcp/stella-tools";
import { TEMPLATE_TOOL_SET } from "@/api/mcp/template-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import {
  createShownVersionChats,
  holds,
  NOT_CURRENT,
  PERSON,
} from "@/api/tests/helpers/shown-version-chats";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// timeout: each test reads stored files on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const {
  fixture,
  openTurn,
  saveNewVersion,
  scopes,
  seedDocument,
  shownVersionOf,
} = createShownVersionChats(testState);

const SAVED_SINCE =
  "This is version 3 (the current one), saved after the question was asked with version 2 on screen.";

describe("a read by the tools of the turn", () => {
  test.each(
    Object.values(CHAT_SEND_MODE).flatMap((sendMode) => [
      { delegationDepth: 0, reader: "the chat", sendMode },
      { delegationDepth: 1, reader: "a sub-agent", sendMode },
    ]),
  )(
    "$reader reads the version on screen ($sendMode)",
    async ({ delegationDepth, sendMode }) => {
      const turn = await openTurn({
        delegationDepth,
        onScreen: "earlier",
        sendMode,
      });
      expect(turn.shownVersionReads()).toBe(0);
      const read = await turn.read();

      expect(turn.shownVersionReads()).toBe(1);
      expect(holds(read)).toEqual({ earlier: true, current: false });
      expect(read).toContain(NOT_CURRENT);
      expect(read.includes(PERSON)).toBe(
        sendMode !== CHAT_SEND_MODE.anonymized,
      );
    },
  );

  test.each([
    { currentStates: false, name: "alone", options: "" },
    {
      currentStates: true,
      name: "with the list of versions",
      options: ", include_versions: true",
    },
  ])("the document's own fields, $name", async ({ currentStates, options }) => {
    const { document, read: readWith } = await openTurn({
      onScreen: "earlier",
    });
    const read = await readWith(
      (ref) =>
        `return await external_read_document({ document_id: "${ref}"${options} });`,
    );

    expect(read).toContain(document.fieldIds.earlier);
    expect(read).not.toContain(document.fieldIds.current);
    expect(read).toContain(NOT_CURRENT);
    expect(read.includes("searchIndexState are the current version's")).toBe(
      currentStates,
    );
  });

  test.each([
    { reader: "its text", script: undefined },
    {
      reader: "its fields",
      script: (ref: string) =>
        `return await external_read_document({ document_id: "${ref}" });`,
    },
  ])(
    "the read of $reader, read before, says the version is gone and gives no other",
    async ({ script }) => {
      const turn = await openTurn({ onScreen: "earlier" });
      expect(await turn.read(script)).toContain(NOT_CURRENT);
      await fixture()
        .testDb.update(entityVersions)
        .set({ deletedAt: sql`now()` })
        .where(eq(entityVersions.id, turn.document.versionIds.earlier));
      const read = await turn.read(script);

      expect(read).toContain("on screen no longer exists");
      expect(holds(read)).toEqual({ earlier: false, current: false });
    },
  );

  test("the text of an earlier PDF is read once and keeps its note on a page without text", async () => {
    const turn = await openTurn({
      format: "pdfWithPicture",
      onScreen: "earlier",
    });
    const downloads = () =>
      fixture().s3.requests.filter(({ method }) => method === "GET").length;
    const first = await turn.read();
    const downloadsOfFirst = downloads();
    const second = await turn.read();

    expect(downloadsOfFirst).toBeGreaterThan(0);
    expect(downloads()).toBe(downloadsOfFirst);
    for (const read of [first, second]) {
      expect(holds(read)).toEqual({ earlier: true, current: false });
      expect(read).toContain("No text was recognized on these pages: 2.");
    }
  });

  test.each([{ format: "word" }, { format: "pdf" }] as const)(
    "a member removed from the matter gets nothing of a text read before ($format)",
    async ({ format }) => {
      const { ids, testDb } = fixture();
      const turn = await openTurn({ format, onScreen: "earlier" });
      expect(holds(await turn.read()).earlier).toBe(true);

      const membership = and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, ids.userA1),
      );
      const removed = await testDb
        .delete(workspaceMembers)
        .where(membership)
        .returning();
      expect(removed).toHaveLength(1);
      try {
        const read = await turn.read();

        expect(read).toContain("not_found");
        expect(holds(read)).toEqual({ earlier: false, current: false });
      } finally {
        await testDb.insert(workspaceMembers).values(removed);
      }
    },
  );

  test("a version saved after the question is named by the read", async () => {
    const turn = await openTurn({ onScreen: "current" });
    await saveNewVersion(turn.document);
    const read = await turn.read();

    expect(holds(read)).toEqual({ earlier: true, current: false });
    expect(read).toContain(SAVED_SINCE);
  });
});

describe("a version saved while a read runs", () => {
  const readContext = (shownVersion: ShownVersion) => {
    const { ids } = fixture();
    return buildMcpContextFromChat({
      ...scopes(),
      memberRole: sessionMemberRole("owner"),
      organizationId: ids.orgA,
      shownVersion,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [],
        accessibleWorkspaceIds: [ids.wsA1],
      }),
      userEmail: "owner@example.test",
      userId: ids.userA1,
      workspaceStatusById: new Map([[ids.wsA1, "active"]]),
    });
  };

  test("never lends its name to the text read before it", async () => {
    const document = await seedDocument("word");
    const refRegistry = createChatRefRegistry();
    const answer = Result.unwrap(
      await runRegistryReadTool({
        args: {
          document_id: refRegistry.toEntityRef({
            entityId: document.entityId,
            workspaceId: fixture().ids.wsA1,
          }),
        },
        context: readContext(await shownVersionOf(document, "current")),
        handler: async ({ context }) => {
          const read = await mcpToolHandler(
            STELLA_TOOL_SET,
            "read_content_across_matters",
          )({ args: { document_id: document.entityId }, context });
          await saveNewVersion(document);
          return read;
        },
        refRegistry,
        toolName: "read_content_across_matters",
      }),
    );
    const read = JSON.stringify(answer);

    expect(holds(read)).toEqual({ earlier: false, current: true });
    expect(read).not.toContain("versionRead");
  });

  type DirectRead = {
    context: AuthorizedMcpRequestContext;
    documentId: SafeId<"entity">;
  };

  // The reformat names a template that does not exist: it has read its source
  // by then, which is all that names the version.
  test.each([
    {
      toolName: "read_content_across_matters",
      readWith: async ({ context, documentId }: DirectRead) =>
        await mcpToolHandler(
          STELLA_TOOL_SET,
          "read_content_across_matters",
        )({ args: { document_id: documentId }, context }),
    },
    {
      toolName: "read_document",
      readWith: async ({ context, documentId }: DirectRead) =>
        await mcpToolHandler(
          DOCUMENT_TOOL_SET,
          "read_document",
        )({ args: { document_id: documentId }, context }),
    },
    {
      toolName: "reformat_into_template_download",
      readWith: async ({ context, documentId }: DirectRead) =>
        await mcpToolHandler(
          TEMPLATE_TOOL_SET,
          "reformat_into_template_download",
        )({
          args: {
            document_id: documentId,
            template_id: createSafeId<"template">(),
          },
          context,
        }),
    },
  ])("$toolName reports the version it read itself", async ({ readWith }) => {
    const document = await seedDocument("word");
    const shown = await shownVersionOf(document, "current");
    const noteOfRead = async () => {
      const recorded = recordCurrentVersion(
        asTestRaw<AuthorizedMcpRequestContext>(readContext(shown)),
      );
      await readWith({
        context: recorded.context,
        documentId: document.entityId,
      });
      return recorded.savedSinceNote;
    };

    const before = await noteOfRead();
    await saveNewVersion(document);
    const after = await noteOfRead();

    expect(before()).toBeUndefined();
    expect(after()).toBe(SAVED_SINCE);
  });
});

describe("what the prompt says of an earlier version", () => {
  const promptFor = async (
    place: "cloud" | "computer with the file" | "computer without the file",
  ) => {
    const { ids } = fixture();
    const document = await seedDocument("word");
    const shownVersion = await shownVersionOf(document, "earlier");
    const localRun = {
      type: "local_run",
      skillTools: [],
      stellaTools: new Set(["read_content_across_matters"]),
      stellaWrites: "asks",
      webSearch: "unasked",
    } as const;
    const prompt = Result.unwrap(
      await buildChatSystemPromptParts({
        activeDecision: undefined,
        activeExternal: undefined,
        activeFile: {
          entityId: document.entityId,
          fileFieldId: document.fieldIds.earlier,
          fileName: "as-the-page-calls-it.docx",
          shownVersion,
        },
        activeSkillContext: null,
        activeStatute: undefined,
        contextMatterIds: [ids.wsA1],
        hasReachableMatter: true,
        messages: [],
        offeredToolNamesForSkills: () => new Set(),
        organizationId: ids.orgA,
        practiceJurisdictions: [],
        promptTarget: {
          cloud: CLOUD_PROMPT_TARGET,
          "computer with the file": {
            ...localRun,
            openFile: {
              version: "historical",
              copy: {
                type: "in_folder",
                attachment: {
                  fileId: "11111111-1111-4111-8111-111111111111",
                  fileName: "lease.docx",
                  path: "attachments/lease.docx",
                  s3Key: "lease",
                },
              },
            },
          } as const,
          "computer without the file": { ...localRun, openFile: null },
        }[place],
        refRegistry: createChatRefRegistry(),
        requestedSkillNames: new Set(),
        safeDb: scopes().safeDb,
        skillBindingScope: NO_SKILL_BINDING_SCOPE,
        threadId: createSafeId<"chatThread">(),
        userContext: undefined,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    return (
      prompt.untrustedParts
        .find(({ section }) => section === "openFile")
        ?.fit(Number.POSITIVE_INFINITY) ??
      panic("The prompt has no section on the open file")
    );
  };

  const ABOUT_IT = "State in the answer that it is about version 1";
  const CURRENT_TEXT_ONLY =
    "stella's tools return the text of the current version only";
  const UNREADABLE = "Only the current version can be read in this run.";

  test.each([
    { place: "cloud", says: [ABOUT_IT], never: [CURRENT_TEXT_ONLY] },
    {
      place: "computer with the file",
      says: [ABOUT_IT, CURRENT_TEXT_ONLY],
      never: [UNREADABLE],
    },
    {
      place: "computer without the file",
      says: [UNREADABLE, CURRENT_TEXT_ONLY, "it is about the current version"],
      never: [ABOUT_IT],
    },
  ] as const)(
    "names the file as stored and the version read ($place)",
    async ({ never, place, says }) => {
      const prompt = await promptFor(place);

      expect(prompt).toContain("lease.docx");
      expect(prompt).not.toContain("as-the-page-calls-it");
      for (const sentence of says) {
        expect(prompt).toContain(sentence);
      }
      for (const sentence of never) {
        expect(prompt).not.toContain(sentence);
      }
    },
  );
});
