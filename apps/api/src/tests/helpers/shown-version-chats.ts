/**
 * Documents whose two versions each hold a sentence the other lacks, and the
 * chats and tool sets that read them with one of the two on screen: every
 * place a version reaches the model can be told apart.
 */
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { sha256Hex } from "@stll/sha256/bun";

import {
  anonymizationBlacklistEntries,
  chatThreads,
  entities,
  entityVersions,
  fields,
  properties,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  createChatThirdPartyBoundary,
  prepareToolsForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { awaitSandboxAdmissionIdle } from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { resolveShownVersion } from "@/api/lib/entity-versions/shown-version";
import { createFileKey } from "@/api/lib/file-key";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { sseResponse } from "@/api/lib/sse";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import {
  loadReloadPage,
  readClientStreamChunks,
} from "@/api/tests/helpers/chat-live-view";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** The organization's catalog lists this person, so an anonymized message
 *  never names them. */
export const PERSON = "Jaromir Vrbicky";
export const SENTENCE = {
  earlier: `The tenant ${PERSON} repairs the roof.`,
  current: `The landlord ${PERSON} repairs the roof.`,
} as const;
export type Version = keyof typeof SENTENCE;

const pdfOf = (sentence: string) => {
  const pdf = new PdfFixture();
  pdf.addPage().drawText(sentence, { x: 72, y: 700, size: 12 });
  return pdf;
};

const FILE_OF = {
  word: {
    fileName: "lease.docx",
    mimeType: DOCX_MIME_TYPE,
    write: async (sentence: string) =>
      await minimalDocx(`<w:p><w:r><w:t>${sentence}</w:t></w:r></w:p>`),
  },
  pdf: {
    fileName: "lease.pdf",
    mimeType: PDF_MIME_TYPE,
    write: (sentence: string) => pdfOf(sentence).bytes(),
  },
  /** Its second page shows something and holds no text. */
  pdfWithPicture: {
    fileName: "lease-with-plan.pdf",
    mimeType: PDF_MIME_TYPE,
    write: (sentence: string) => {
      const pdf = pdfOf(sentence);
      pdf.addPage().operators("0.3 g 60 60 480 680 re f");
      return pdf.bytes();
    },
  },
} as const;
export type Format = keyof typeof FILE_OF;

export const holds = (text: string) => ({
  earlier: text.includes("The tenant "),
  current: text.includes("The landlord "),
});
export const NOT_CURRENT = "This is version 1 (not the current one)";

/** The document as the prompt names it: the first one the thread refers to. */
export const DOCUMENT_REF = "ent_1";
const readTextOf = (ref: string) =>
  `return await external_read_content_across_matters({ document_id: "${ref}" });`;

const ASKING_CALL_ID = "call-asks-first";

type Send = {
  onScreen: Version;
  sendMode: ChatSendMode;
  /** A page whose reader may edit the Word file sends the text it shows. */
  edits:
    "none" | (typeof CHAT_EDIT_APPLY_MODE)[keyof typeof CHAT_EDIT_APPLY_MODE];
  /** What the model runs before it answers; it reads the document by default. */
  script?: string | undefined;
  answer?: string;
  /** The answer stops at a call the member is asked about; see `approve`. */
  waitsForApproval?: boolean;
};

type SeededDocument = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  versionIds: Record<Version, SafeId<"entityVersion">>;
  fieldIds: Record<Version, SafeId<"field">>;
};

type ShownVersionTestState = Parameters<
  typeof installScriptedProvider
>[0]["testState"] & {
  beforeAll: (setup: () => Promise<void>) => void;
};

export const createShownVersionChats = (testState: ShownVersionTestState) => {
  let testDb: TestDatabase;
  let ids: TestIds;
  let s3: FakeS3;
  const documents: SeededDocument[] = [];
  const threadIds: SafeId<"chatThread">[] = [];
  const catalogEntryId = createSafeId<"anonymizationBlacklistEntry">();

  testState.beforeAll(async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
    await testDb.insert(anonymizationBlacklistEntries).values({
      canonical: PERSON,
      id: catalogEntryId,
      label: "person",
      organizationId: ids.orgA,
    });
  });

  beforeEach(() => {
    s3 = startFakeS3();
  });

  afterEach(async () => {
    s3.stop();
    const seeded = documents.splice(0);
    await testDb.delete(entities).where(
      inArray(
        entities.id,
        seeded.map(({ entityId }) => entityId),
      ),
    );
    await testDb.delete(properties).where(
      inArray(
        properties.id,
        seeded.map(({ propertyId }) => propertyId),
      ),
    );
  });

  afterAll(async () => {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
    await testDb
      .delete(anonymizationBlacklistEntries)
      .where(eq(anonymizationBlacklistEntries.id, catalogEntryId));
    await releaseRlsFixture();
  });

  const storeFile = async (format: Format, version: Version) => {
    const id = allocateFileObject();
    const { fileName, mimeType, write } = FILE_OF[format];
    const bytes = await write(SENTENCE[version]);
    s3.put(
      env.S3_BUCKET,
      createFileKey({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        fileId: id,
        mimeType,
      }),
      bytes,
      mimeType,
    );
    return {
      type: "file" as const,
      version: 1 as const,
      id,
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256Hex: sha256Hex(bytes),
      encrypted: false,
      pdfFileId: null,
    };
  };

  const seedDocument = async (format: Format): Promise<SeededDocument> => {
    const entityId = createSafeId<"entity">();
    const propertyId = createSafeId<"property">();
    const versionIds = {
      earlier: createSafeId<"entityVersion">(),
      current: createSafeId<"entityVersion">(),
    };
    const fieldIds = {
      earlier: createSafeId<"field">(),
      current: createSafeId<"field">(),
    };
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      name: "Lease",
      kind: "document",
    });
    await testDb.insert(properties).values({
      id: propertyId,
      workspaceId: ids.wsA1,
      name: "Lease file",
      content: { type: "file", version: 1 },
      tool: { type: "manual-input", version: 1 },
      status: "fresh",
      kinds: ["document"],
    });
    await testDb.insert(entityVersions).values([
      {
        id: versionIds.earlier,
        entityId,
        workspaceId: ids.wsA1,
        versionNumber: 1,
      },
      {
        id: versionIds.current,
        entityId,
        workspaceId: ids.wsA1,
        versionNumber: 2,
      },
    ]);
    await testDb
      .update(entities)
      .set({ currentVersionId: versionIds.current })
      .where(eq(entities.id, entityId));
    await testDb.insert(fields).values([
      {
        id: fieldIds.earlier,
        entityVersionId: versionIds.earlier,
        workspaceId: ids.wsA1,
        propertyId,
        content: await storeFile(format, "earlier"),
      },
      {
        id: fieldIds.current,
        entityVersionId: versionIds.current,
        workspaceId: ids.wsA1,
        propertyId,
        content: await storeFile(format, "current"),
      },
    ]);
    const seeded = { entityId, propertyId, versionIds, fieldIds };
    documents.push(seeded);
    return seeded;
  };

  /** Saves version 3, which says what version 1 said, as someone else would. */
  const saveNewVersion = async ({ entityId, propertyId }: SeededDocument) => {
    const id = createSafeId<"entityVersion">();
    await testDb.insert(entityVersions).values({
      id,
      entityId,
      workspaceId: ids.wsA1,
      versionNumber: 3,
    });
    await testDb.insert(fields).values({
      id: createSafeId<"field">(),
      entityVersionId: id,
      workspaceId: ids.wsA1,
      propertyId,
      content: await storeFile("word", "earlier"),
    });
    await testDb
      .update(entities)
      .set({ currentVersionId: id })
      .where(eq(entities.id, entityId));
    return id;
  };

  const scopes = () => {
    const database = markRlsDatabase(executeRowsDatabase(testDb));
    const identity = {
      organizationId: ids.orgA,
      serverValidatedWorkspaceIds: [ids.wsA1],
      userId: ids.userA1,
    };
    return {
      safeDb: createMembershipSafeDb(database, identity),
      scopedDb: createMembershipScopedDb(database, identity),
    };
  };

  const shownVersionOf = async (document: SeededDocument, onScreen: Version) =>
    await scopes().scopedDb(
      async (tx) =>
        await resolveShownVersion(tx, {
          entityId: document.entityId,
          fieldId: document.fieldIds[onScreen],
          workspaceId: ids.wsA1,
        }),
    );

  /** A chat about one document, asked question by question. */
  const openChat = async (format: Format) => {
    const document = await seedDocument(format);
    const threadId = createSafeId<"chatThread">();
    threadIds.push(threadId);
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      title: "Lease",
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });
    const model = installScriptedProvider({ testState });
    const harness = createApprovalHarness({
      ...scopes(),
      ids,
      model,
      sources: { contextMatterIds: [ids.wsA1] },
      testDb,
      workspaceId: ids.wsA1,
    });

    const ask = async ({
      answer = "It is in the lease.",
      edits,
      onScreen,
      script = readTextOf(DOCUMENT_REF),
      sendMode,
      waitsForApproval = false,
    }: Send) => {
      const callsBefore = model.handedOverTo(threadId).length;
      const toolCallId = `call-read-${callsBefore}`;
      const runId = `run-${Bun.randomUUIDv7()}`;
      harness.script(threadId, [
        {
          type: "step",
          toolCalls: [
            {
              arguments: JSON.stringify({ typescriptCode: script }),
              toolCallId,
              toolName: CODE_MODE_EXECUTE_TOOL_NAME,
            },
          ],
        },
        {
          type: "step",
          text: answer,
          toolCalls: waitsForApproval
            ? [
                {
                  arguments: approvalToolArguments("Lease"),
                  toolCallId: ASKING_CALL_ID,
                  toolName: APPROVAL_TOOL_NAME,
                },
              ]
            : [],
        },
      ]);
      let streamed = "";
      const sent = await harness.send(
        harness.sendContext({
          activeFile: {
            entityId: document.entityId,
            fileFieldId: document.fieldIds[onScreen],
            fileName: FILE_OF[format].fileName,
            ...(edits === "none"
              ? { supportsDocxEdits: false }
              : {
                  supportsDocxEdits: true,
                  docxEditSnapshot: {
                    canApplyEdits: true,
                    blocks: [
                      { id: "b1", kind: "paragraph", text: SENTENCE[onScreen] },
                    ],
                  },
                }),
          },
          editApplyMode: edits === "none" ? undefined : edits,
          message: {
            id: createSafeId<"chatMessage">(),
            parts: [{ content: "Who repairs the roof?", type: "text" }],
            role: "user",
          },
          runId,
          sendMode,
          threadId,
        }),
        {
          onStreamed: (body) => {
            streamed = body;
          },
        },
      );
      if (sent.status !== "streamed") {
        return panic(`The send was refused: ${JSON.stringify(sent)}`);
      }
      const [given, seen] = model.handedOverTo(threadId).slice(callsBefore);
      if (given === undefined || seen === undefined) {
        return panic("The model was not asked twice");
      }
      const { metadata, parts } = await harness.lastAssistant(threadId);
      const read: unknown =
        parts
          .filter((part) => part.type === "tool-call")
          .find(({ id }) => id === toolCallId)?.output ??
        panic("The document was not read");
      return {
        /** The earlier version stored with the answer as what it went by. */
        answeredFromVersion: metadata?.answeredFromVersion,
        /** Everything the model holds before it reads anything itself. */
        given,
        /** The tools the model was offered with the question. */
        offered:
          model.toolsOfferedTo(threadId).at(callsBefore) ??
          panic("The model was offered nothing"),
        /** What its read gave the member's own chat, names included. */
        read: JSON.stringify(read),
        runId,
        /** Everything the model holds once it has read. */
        seen,
        /** The live answer, as the page receives it. */
        streamed,
        text: parts
          .flatMap((part) => (part.type === "text" ? [part.content] : []))
          .join(""),
      };
    };

    /** The member says yes to the answer `asked` stopped at, which goes on in
     *  a new turn on the page that shows it. */
    const approve = async (
      asked: { runId: string },
      sendMode: ChatSendMode,
    ) => {
      const waiting = await harness.lastAssistant(threadId);
      const { messages } = await loadReloadPage({
        safeDb: scopes().safeDb,
        threadId,
        userId: ids.userA1,
      });
      harness.script(threadId, [
        { type: "step", text: "Deleted.", toolCalls: [] },
      ]);
      const approval = harness.approveContext({
        call: pendingApprovalCallOf(waiting.parts),
        interruptedRunId: asked.runId,
        messageId: waiting.id,
        parts: waiting.parts,
        sendMode,
        threadId,
      });
      let streamed = "";
      const sent = await harness.send(approval, {
        onStreamed: (body) => {
          streamed = body;
        },
      });
      if (sent.status !== "streamed") {
        return panic(`The approval was refused: ${JSON.stringify(sent)}`);
      }
      const page = createStreamMessageCapture({
        initialMessages: messages,
        capture: (message) => message,
      });
      for (const chunk of await readClientStreamChunks({
        response: sseResponse(
          new Blob([streamed]).stream(),
          HELD_TEST_STREAM_BINDING,
        ),
        runId: approval.body.runId,
        threadId,
      })) {
        page.processor.processChunk(chunk);
      }
      page.processor.finalizeStream();
      return {
        shown: page.message(),
        stored: await harness.lastAssistant(threadId),
      };
    };
    return { approve, ask, close: harness.close, document, threadId };
  };

  const askAbout = async ({ format, ...send }: Send & { format: Format }) => {
    const chat = await openChat(format);
    try {
      return { document: chat.document, ...(await chat.ask(send)) };
    } finally {
      await chat.close();
    }
  };

  type OpenTurnOptions = {
    delegationDepth?: number;
    format?: Format;
    onScreen: Version;
    sendMode?: Send["sendMode"];
  };

  /** The tools of one turn, or of a sub-agent it started, on one version. */
  const openTurn = async ({
    delegationDepth = 0,
    format = "word",
    onScreen,
    sendMode = CHAT_SEND_MODE.rawOverride,
  }: OpenTurnOptions) => {
    const document = await seedDocument(format);
    const { entityId } = document;
    const { safeDb, scopedDb } = scopes();
    const threadId = createSafeId<"chatThread">();
    const thirdPartyBoundary = createChatThirdPartyBoundary({
      anonymizationScopeId: threadId,
      organizationId: ids.orgA,
      placeholderStore: { type: "none" },
      scopedDb,
      sendMode,
      threadRestorations: [],
      workspaceId: ids.wsA1,
    });
    const refRegistry = createChatRefRegistry();
    const ref = refRegistry.toEntityRef({ entityId, workspaceId: ids.wsA1 });
    let shownVersionReads = 0;
    const tools = getChatTools({
      activeFile: {
        entityId,
        shownVersion: await shownVersionOf(document, onScreen),
      },
      activeSkillContext: null,
      delegationDepth,
      docxSuggestionSurface: "file-overlay",
      downloadSource: { kind: "background" as const, reason: "test" },
      editApplyMode: CHAT_EDIT_APPLY_MODE.manual,
      hasActiveDocxEditClient: false,
      hasActiveDocxFileClient: false,
      managedAIResidency: "eu" as const,
      memberRole: sessionMemberRole("owner"),
      memoryEnabled: false,
      onShownVersionRead: () => {
        shownVersionReads += 1;
      },
      organizationId: ids.orgA,
      orgAIConfig: null,
      pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      pinServerValidatedWorkspaceId: () => true,
      refRegistry,
      registryDispatch: BUSINESS_REGISTRY_DISPATCH,
      requestWorkspaceId: ids.wsA1,
      resolveMemorySourceWorkspaceIds: () => [],
      safeDb,
      scopedDb,
      thirdPartyBoundary,
      threadId,
      toolDefectMemo: createChatToolDefectMemo(),
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [],
        accessibleWorkspaceIds: [ids.wsA1],
      }),
      userEmail: "owner@example.test",
      userId: ids.userA1,
      webSearchEnabled: false,
      webSearchProviders: { webSearchProvider: null, urlFetcher: null },
      workspaceId: ids.wsA1,
      workspaceStatusById: new Map([[ids.wsA1, "active"]]),
    });
    // What the model of the turn, or of the sub-agent, is handed.
    const handed = prepareToolsForThirdParty({
      boundary: thirdPartyBoundary,
      tools,
    });
    const execute =
      handed[CODE_MODE_EXECUTE_TOOL_NAME]?.execute ??
      panic("The turn has no script tool");
    const read = async (script = readTextOf) => {
      const output: unknown = await execute({ typescriptCode: script(ref) });
      await awaitSandboxAdmissionIdle();
      return JSON.stringify(output);
    };
    return { document, read, shownVersionReads: () => shownVersionReads };
  };

  return {
    askAbout,
    /** The database, its rows and the stored files, once a test runs. */
    fixture: () => ({ ids, s3, testDb }),
    openChat,
    openTurn,
    saveNewVersion,
    scopes,
    seedDocument,
    shownVersionOf,
  };
};
