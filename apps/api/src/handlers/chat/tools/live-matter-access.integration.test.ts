import type { AnyTextAdapter } from "@tanstack/ai";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import {
  DOCX_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";
import { createTestState } from "@stll/test-state";

import {
  chatSubagentRuns,
  chatThreads,
  entities,
  entityVersions,
  fields,
  userFiles,
  workspaceMembers,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { CREATE_MATTER_DOCUMENT_TOOL_NAME } from "@/api/handlers/chat/tools/create-workspace-document-tools";
import { REVIEW_FOLDER_CONSISTENCY_TOOL_NAME } from "@/api/handlers/chat/tools/folder-consistency-review-tool";
import { SUGGEST_CHANGES_TOOL_NAME } from "@/api/handlers/chat/tools/folio-agent-tools";
import { UPDATE_ENTITY_FIELDS_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  FEATURE_REGISTRY,
  GENERATED_VIEWS_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { createUserFileKey } from "@/api/lib/file-key";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { VisualPreviewError } from "@/api/lib/visual-preview";
import { createScriptedTextAdapter } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { chatSkillToolContext } from "@/api/tests/helpers/chat-skill-tool-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// The tools of one turn, built once as a turn builds them, on the handles a
// request opens: the chat's matter is among their validated matters. Each test
// runs a tool while the sender is a member of the matter, ends the membership,
// and runs it again.

// timeout: each test drives the whole tool set on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;
let s3: FakeS3;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

beforeEach(() => {
  s3 = startFakeS3();
});

afterEach(async () => {
  s3.stop();
  await testDb
    .insert(workspaceMembers)
    .values({
      id: ids.memberA1wsA1,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    })
    .onConflictDoNothing();
});

afterAll(async () => {
  await releaseRlsFixture();
});

const endMembership = async () => {
  await testDb
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, ids.userA1),
      ),
    );
};

type TurnTools = Parameters<typeof getChatTools>[0];

const turnTools = (overrides: Partial<TurnTools> = {}) => {
  const database = markRlsDatabase(executeRowsDatabase(testDb));
  const identity = {
    organizationId: ids.orgA,
    serverValidatedWorkspaceIds: [ids.wsA1],
    userId: ids.userA1,
  };
  const refRegistry = createChatRefRegistry();
  const tools = getChatTools({
    ...chatSkillToolContext({
      memberRole: sessionMemberRole("member"),
      organizationId: ids.orgA,
      refRegistry,
      requestWorkspaceId: ids.wsA1,
      safeDb: createMembershipSafeDb(database, identity),
      scopedDb: createMembershipScopedDb(database, identity),
      toolWorkspaceIds: resolveToolWorkspaceIds({
        accessibleWorkspaceIds: [ids.wsA1],
        pinnedIds: [],
      }),
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      workspaceStatusById: new Map([[ids.wsA1, "active"]]),
    }),
    downloadSource: { kind: "background", reason: "test" },
    managedAIResidency: "eu",
    modelAdmission: testModelAdmission(ids.orgA),
    orgAIConfig: null,
    ...overrides,
  });
  const run = async (name: string, input: unknown) => {
    const execute =
      tools[name]?.execute ?? panic(`The turn offers no ${name} to run`);
    return await Result.tryPromise({
      try: async (): Promise<unknown> =>
        await execute(input, {
          emitCustomEvent: () => undefined,
          toolCallId: Bun.randomUUIDv7(),
        }),
      catch: (error: unknown) => error,
    });
  };
  return { refRegistry, run };
};

/** What the tool answered; its refusal, when it ran into one, fails here. */
const answerOf = (outcome: Result<unknown, unknown>): unknown =>
  outcome.isErr()
    ? panic("The tool refused a member of the matter", { cause: outcome.error })
    : outcome.value;

const documentNames = async () =>
  (
    await testDb
      .select({ name: entities.name })
      .from(entities)
      .where(eq(entities.workspaceId, ids.wsA1))
  ).map(({ name }) => name);

/** A folder of the matter with one document in it. */
const seedFolder = async (documentName: string) => {
  const folderId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: folderId,
    kind: "folder",
    name: "Contracts",
    workspaceId: ids.wsA1,
  });
  await testDb.insert(entities).values({
    id: createSafeId<"entity">(),
    kind: "document",
    name: documentName,
    parentId: folderId,
    workspaceId: ids.wsA1,
  });
  return folderId;
};

/** The text cell of the seeded document; a write replaces its row. */
const storedCell = async () =>
  (
    await testDb
      .select({ content: fields.content, id: fields.id })
      .from(fields)
      .where(
        and(
          eq(fields.entityVersionId, ids.entityVersionA1),
          eq(fields.propertyId, ids.propertyA1),
        ),
      )
  ).at(0) ?? panic("The document has no value for the property");

/** A Word document of the matter, its bytes in storage. */
const seedWordDocument = async (text: string) => {
  const docx = (await markdownToStellaDocx(text)).unwrap();
  const file = {
    entityId: createSafeId<"entity">(),
    fieldId: createSafeId<"field">(),
    fileId: Bun.randomUUIDv7(),
    versionId: createSafeId<"entityVersion">(),
  };
  await testDb.insert(entities).values({
    id: file.entityId,
    kind: "document",
    name: "agreement",
    workspaceId: ids.wsA1,
  });
  await testDb.insert(entityVersions).values({
    entityId: file.entityId,
    id: file.versionId,
    workspaceId: ids.wsA1,
  });
  await testDb.insert(fields).values({
    content: {
      encrypted: false,
      fileName: "agreement.docx",
      id: file.fileId,
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
      sha256Hex: "c".repeat(64),
      sizeBytes: docx.byteLength,
      type: "file",
      version: 1,
    },
    entityVersionId: file.versionId,
    id: file.fieldId,
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: file.versionId })
    .where(eq(entities.id, file.entityId));
  s3.put(
    envBase.S3_BUCKET,
    `${ids.orgA}/${ids.wsA1}/${file.fileId}.docx`,
    new Uint8Array(docx),
    DOCX_MIME_TYPE,
  );
  const reviewer = await FolioDocxReviewer.fromBuffer(docx);
  const block =
    reviewer.snapshot().blocks.find(isFolioAIContentBlock) ??
    panic("The document has no text block");
  return { ...file, blockId: block.id };
};

const versionCount = async (entityId: SafeId<"entity">) =>
  await testDb.$count(entityVersions, eq(entityVersions.entityId, entityId));

describe("a turn whose sender leaves the matter between two tool calls", () => {
  test("saves no further document into it", async () => {
    const { run } = turnTools();
    const save = async (title: string) =>
      await run(CREATE_MATTER_DOCUMENT_TOOL_NAME, {
        markdown: "The text.",
        title,
      });
    answerOf(await save("Saved as a member"));
    expect(await documentNames()).toContain("Saved as a member.docx");

    await endMembership();
    const refused = await save("Saved afterwards");

    expect(refused.isErr()).toBe(true);
    expect(await documentNames()).not.toContain("Saved afterwards.docx");
  });

  test("reads no further file of it", async () => {
    const folderId = await seedFolder("Lease.docx");
    const { refRegistry, run } = turnTools();
    const folderRef = refRegistry.toEntityRef({
      entityId: folderId,
      workspaceId: ids.wsA1,
    });
    const review = async () =>
      await run(REVIEW_FOLDER_CONSISTENCY_TOOL_NAME, { folderRef });
    expect(JSON.stringify(answerOf(await review()))).toContain("Lease.docx");

    await endMembership();
    const refused = await review();

    expect(refused).toMatchObject({
      error: { message: "The folder was not found in the authorized matter." },
      status: "error",
    });
  });

  test("stores no further view in its chat", async () => {
    const threadId = createSafeId<"chatThread">();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Views",
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });
    const { run } = turnTools({
      featureAccessSnapshot: createFeatureAccessSnapshot({
        decisions: new Map([
          [
            GENERATED_VIEWS_FEATURE_ID,
            decideFeatureAccess({
              deploymentEnabled: true,
              featureId: GENERATED_VIEWS_FEATURE_ID,
              grants: {},
              membership: true,
              organizationId: ids.orgA,
              registry: FEATURE_REGISTRY,
              user: { email: "member@example.test", emailVerified: true },
              userId: ids.userA1,
            }),
          ],
        ]),
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
      threadId,
      visualTools: {
        // The row a stored view leaves in the chat, without its bytes.
        createStore: (safeDb) => async (visual) => {
          const fileId = createSafeId<"userFile">();
          const stored = await safeDb(async (tx) => {
            await tx.insert(userFiles).values({
              fileName: visual.title,
              id: fileId,
              mimeType: PLAIN_TEXT_MIME_TYPE,
              s3Key: createUserFileKey({
                fileId,
                mimeType: PLAIN_TEXT_MIME_TYPE,
                organizationId: ids.orgA,
              }),
              sha256Hex: "0".repeat(64),
              sizeBytes: 1,
              threadId,
              userId: ids.userA1,
            });
          });
          return stored
            .map(() => ({ document: visual.html, fileId }))
            .mapError(
              (cause) =>
                new ChatToolError({
                  cause,
                  kind: "server-defect",
                  message: "The view was not stored.",
                }),
            );
        },
        origin: createVisualResourceOrigin(),
        preview: async () =>
          Result.err(
            new VisualPreviewError({
              code: "unavailable",
              message: "No preview here.",
            }),
          ),
      },
    });
    const show = async (title: string) =>
      await run(VISUAL_PREVIEW_TOOL_NAME, {
        data: {},
        html: "<p>Figures</p><script>stella.ready();</script>",
        title,
      });
    answerOf(await show("Shown as a member"));

    await endMembership();
    const refused = await show("Shown afterwards");

    expect(refused.isErr()).toBe(true);
    expect(
      await testDb
        .select({ fileName: userFiles.fileName })
        .from(userFiles)
        .where(eq(userFiles.threadId, threadId)),
    ).toEqual([{ fileName: "Shown as a member" }]);
  });

  test("changes no further field value in it", async () => {
    const { refRegistry, run } = turnTools();
    const write = async (value: string) =>
      await run(UPDATE_ENTITY_FIELDS_TOOL_NAME, {
        entityRef: refRegistry.toEntityRef({
          entityId: ids.entityA1,
          workspaceId: ids.wsA1,
        }),
        expectedFieldId: (await storedCell()).id,
        matterRef: refRegistry.toMatterRef(ids.wsA1),
        propertyRef: refRegistry.toPropertyRef(ids.propertyA1),
        value,
      });
    answerOf(await write("Written as a member"));
    const written = await storedCell();
    expect(written.content).toMatchObject({ value: "Written as a member" });

    await endMembership();
    const refused = await write("Written afterwards");

    expect(refused.isErr()).toBe(true);
    expect(await storedCell()).toEqual(written);
  });

  test("changes no further document text in it", async () => {
    // The tool edits the one document its turn has open, once per version, so
    // the edit after the removal has a turn and a document of its own.
    const openInTurn = async () => {
      const document = await seedWordDocument("The quick brown fox.");
      const { run } = turnTools({
        activeFile: {
          currentVersionId: document.versionId,
          entityId: document.entityId,
          fileFieldId: document.fieldId,
          supportsDocxEdits: true,
        },
        editApplyMode: CHAT_EDIT_APPLY_MODE.auto,
        hasActiveDocxEditClient: true,
        hasActiveDocxFileClient: true,
      });
      const edit = async () =>
        await run(SUGGEST_CHANGES_TOOL_NAME, {
          documentVersion: document.versionId,
          operations: [
            {
              blockId: document.blockId,
              find: "quick",
              replace: "slow",
              type: "replaceInBlock",
            },
          ],
        });
      return { edit, entityId: document.entityId };
    };
    const first = await openInTurn();
    const second = await openInTurn();
    answerOf(await first.edit());
    expect(await versionCount(first.entityId)).toBe(2);

    await endMembership();
    await second.edit();

    expect(await versionCount(second.entityId)).toBe(1);
  });

  test("lets a subagent read no file of it and still records how the run ended", async () => {
    const folderId = await seedFolder("Side letter.docx");
    const threadId = createSafeId<"chatThread">();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Review",
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });
    testState.setConfig("USAGE_ENFORCEMENT_ENABLED", false);
    const { refRegistry, run } = turnTools({ threadId });
    const folderRef = refRegistry.toEntityRef({
      entityId: folderId,
      workspaceId: ids.wsA1,
    });
    const scripted = createScriptedTextAdapter([
      {
        arguments: JSON.stringify({ folderRef }),
        toolCallId: "review-as-member",
        toolName: REVIEW_FOLDER_CONSISTENCY_TOOL_NAME,
        type: "tool-call",
      },
      {
        arguments: JSON.stringify({ folderRef }),
        toolCallId: "review-afterwards",
        toolName: REVIEW_FOLDER_CONSISTENCY_TOOL_NAME,
        type: "tool-call",
      },
      { finishReason: "stop", text: "Reviewed.", type: "text" },
    ]);
    const handed: string[] = [];
    const adapter: AnyTextAdapter = {
      ...scripted,
      async *chatStream(options) {
        handed.push(JSON.stringify(options.messages));
        if (handed.length === 2) {
          await endMembership();
        }
        yield* scripted.chatStream(options);
      },
    };
    const provider = installScriptedProvider({
      testState,
      textAdapterFactory: () => adapter,
    });
    try {
      answerOf(
        await run(SPAWN_SUBAGENTS_TOOL_NAME, {
          subagents: [{ task: "Review the folder.", title: "Review" }],
        }),
      );
    } finally {
      provider.restore();
    }

    expect(handed).toHaveLength(3);
    const timesNamed = handed.map(
      (messages) => messages.split("Side letter.docx").length - 1,
    );
    expect(timesNamed[1]).toBeGreaterThan(0);
    // The second review named the document no further time.
    expect(timesNamed[2]).toBe(timesNamed[1]);
    expect(handed[2]).toContain(
      "The folder was not found in the authorized matter.",
    );
    expect(
      await testDb
        .select({ status: chatSubagentRuns.status })
        .from(chatSubagentRuns)
        .where(eq(chatSubagentRuns.threadId, threadId)),
    ).toEqual([{ status: "completed" }]);
  });
});
