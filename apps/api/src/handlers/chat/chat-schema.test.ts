import { ChatClient, fetchServerSentEvents } from "@tanstack/ai-client";
import { PROTOCOL_VERSION } from "@tanstack/ai/client";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_EXTENSION_STATUS,
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
  CHAT_RICH_PART_LIMITS,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";
import {
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
  chatToolExecutor,
  isServerChatToolCall,
} from "@stll/api-contract/chat";
import type {
  AskUserAnswer,
  AskUserPick,
} from "@stll/api-contract/chat-ask-user";
import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE } from "@stll/api-contract/chat-unsupported-part";
import { LEGAL_FILE_FORMATS } from "@stll/api-contract/legal-file-formats";
import { XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { FOLIO_AGENT_TOOL_NAMES } from "@stll/folio-agents";
import { assertProperty } from "@stll/property-testing";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  decodeStoredChatContent,
  encodeStoredChatContent,
} from "@/api/db/stored-chat-part-codec";
import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  createChatAttachmentPart,
  isChatPart,
  normalizePersistedChatMessageContent,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { chatRefsWrittenIn } from "@/api/handlers/chat/chat-refs-shown";
import {
  ACTIVE_CONTEXT_SCHEMAS,
  activeDecisionSchema,
  activeDraftSchema,
  activeExternalSchema,
  activeFileSchema,
  activeLibraryEditionSchema,
  activeSkillSchema,
  activeStatuteSchema,
  activeTemplateSchema,
  agUiSendMessageBodySchema,
  hasAgUiEnvelopeCorrelationMismatch,
  parseMessage,
  queuedChatSendSchema,
  requireUserMessageContent,
  resolveBrowserExtensionCapability,
  resolveEditedUserMessageId,
  sendMessageBodySchema,
  validateMessage as validateChatMessage,
  validateToolCallParts as validateChatToolCallParts,
} from "@/api/handlers/chat/chat-schema";
import { normalizeStoredChatToolExecutor } from "@/api/handlers/chat/legacy-tool-compat";
import { UPDATE_ENTITY_FIELDS_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { createOrgTools } from "@/api/handlers/chat/tools/org-tools";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type {
  ChatPart,
  PersistedChatMessageContentV3,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { createGeneratedDocumentActiveDraftContext } from "@/api/lib/chat/active-draft-context";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { CHAT_REF_ENCODING } from "@/api/lib/chat/ref-token";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { richChatParts, unsafeScriptUrl } from "./__fixtures__/rich-chat-parts";
import type { StoredChatFile, StoredFileRef } from "./attachment-validation";
import {
  validateChatFileParts,
  validateStoredFileRefs,
} from "./attachment-validation";
import type { ChatMessage, ChatMessageMetadata } from "./types";

type ChatParts = ChatMessage["parts"];

const userFileId = (id: string) => toSafeId<"userFile">(id);
const chatThreadId = (id: string) => toSafeId<"chatThread">(id);
const userId = (id: string) => toSafeId<"user">(id);
const chatMessageId = (id: string) => toSafeId<"chatMessage">(id);
const noDbReads: SafeDb = async () => {
  throw new Error("This validation path should not read the database");
};
const noTools = {} satisfies ChatToolMap;
/** Every case here validates a cloud turn's calls unless it names an owner. */
type CloudByDefault<TInput, TKey extends keyof TInput> = Omit<TInput, TKey> &
  Partial<Pick<TInput, TKey>>;
const validateMessageWithPersistence = async (
  input: CloudByDefault<
    Parameters<typeof validateChatMessage>[0],
    "toolCallOwnership"
  >,
) => await validateChatMessage({ toolCallOwnership: "cloud", ...input });
const validateToolCallParts = (
  input: CloudByDefault<
    Parameters<typeof validateChatToolCallParts>[0],
    "ownership"
  >,
) => validateChatToolCallParts({ ownership: "cloud", ...input });
const validateMessage = async (
  input: Omit<
    Parameters<typeof validateMessageWithPersistence>[0],
    "persistedMessage" | "refRegistry"
  >,
) =>
  await validateMessageWithPersistence({
    refRegistry: createChatRefRegistry(),
    ...input,
    persistedMessage: null,
  });
const searchTools = {
  "search-documents": {
    name: "search-documents",
    description: "Search documents",
    inputSchema: toTanStackToolSchema(
      v.strictObject({
        query: v.string(),
      }),
    ),
    outputSchema: toTanStackToolSchema(
      v.strictObject({
        text: v.string(),
      }),
    ),
  },
} satisfies ChatToolMap;
const createDocumentTools = {
  "create-document": {
    name: "create-document",
    description: "Create a document",
    inputSchema: toTanStackToolSchema(
      v.strictObject({
        name: v.string(),
        source: v.string(),
      }),
    ),
    outputSchema: toTanStackToolSchema(
      v.strictObject({
        fileName: v.string(),
      }),
    ),
  },
} satisfies ChatToolMap;
const snapshotApprovalTools = {
  mcp__external__create_document: {
    name: "mcp__external__create_document",
    description: "Create a document",
    inputSchema: createDocumentTools["create-document"].inputSchema,
    outputSchema: createDocumentTools["create-document"].outputSchema,
  },
} satisfies ChatToolMap;
const askUserTools = {
  "ask-user": {
    name: "ask-user",
    description: "Ask a user for missing information",
  },
} satisfies ChatToolMap;
/** The registered ask-user tool, schema and all, not a stand-in for it. */
const registeredAskUserTools = createOrgTools({
  accessibleWorkspaceIds: [],
  organizationId: toSafeId<"organization">("org_registered_ask_user"),
  scopedDb: (async () => {
    throw new Error("The ask-user tool schema needs no database");
  }) satisfies ScopedDb,
});
const suggestChangesTools = {
  suggest_changes: {
    name: "suggest_changes",
    description: "Propose document edits for review",
    // The optionals a strict provider schema widens with `null`, declared as
    // the real tool declares them: absent allowed, `null` refused.
    inputSchema: toTanStackToolSchema(
      v.looseObject({
        documentVersion: v.optional(v.looseObject({})),
        operations: v.array(
          v.looseObject({
            type: v.string(),
            comment: v.optional(v.string()),
            moveId: v.optional(v.string()),
            precondition: v.optional(v.looseObject({})),
          }),
        ),
      }),
    ),
  },
} satisfies ChatToolMap;
/** A client tool with a field that holds `null` and one that refuses it. */
const noteTools = {
  mcp__external__set_note: {
    name: "mcp__external__set_note",
    description: "Set a note",
    inputSchema: toTanStackToolSchema(
      v.strictObject({
        label: v.optional(v.string()),
        note: v.nullable(v.string()),
        query: v.string(),
      }),
    ),
  },
} satisfies ChatToolMap;

const createUserFilePart = ({
  fileId,
  mediaType,
}: {
  fileId: string;
  mediaType: string;
}) =>
  [
    createChatAttachmentPart({
      filename: "attachment",
      mimeType: mediaType,
      url: toUserFileUrl(userFileId(fileId)),
    }),
  ] satisfies ChatParts;

describe("active draft request context", () => {
  const identity = {
    fileName: "Agreement.docx",
    originChatMessageId: "019fc771-8b17-7000-b85e-559afc54cfe5",
    originChatThreadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
    toolCallId: "create-document-1",
  };

  test("requires the live document snapshot it advertises to the model", () => {
    expect(v.is(activeDraftSchema, identity)).toBe(false);
    expect(
      v.is(activeDraftSchema, {
        ...identity,
        docxEditSnapshot: {
          blocks: [
            {
              id: "block-1",
              kind: "paragraph",
              text: "Confidential information",
            },
          ],
        },
      }),
    ).toBe(true);
  });
});

describe("active statute request context", () => {
  const documentId = "019fc771-8b17-7000-b85e-559afc54cfe5";
  const request = {
    threadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
    runId: "run-statute-1",
    sendMode: CHAT_SEND_MODE.rawOverride,
    message: {
      id: "019fc771-8b17-7000-b85e-559afc54cfe5",
      role: "user",
      parts: [{ type: "text", content: "What does this section say?" }],
    },
  };

  test("carries the open consolidation by id and nothing else", () => {
    expect(v.is(activeStatuteSchema, { documentId })).toBe(true);
    expect(v.is(activeStatuteSchema, {})).toBe(false);
    expect(v.is(activeStatuteSchema, { documentId: "89/2012 Sb." })).toBe(
      false,
    );
    // Wording is resolved from the corpus, never dictated by the client.
    expect(
      v.is(activeStatuteSchema, {
        documentId,
        fulltext: "fabricated statutory text",
      }),
    ).toBe(false);
  });

  test("the send body accepts a statute as the active document", () => {
    expect(
      v.is(sendMessageBodySchema, {
        ...request,
        activeStatute: { documentId },
      }),
    ).toBe(true);
  });

  test("every declared active document is a field of the send body", () => {
    const declared = Object.keys(ACTIVE_CONTEXT_SCHEMAS).toSorted();
    for (const branch of sendMessageBodySchema.options) {
      const onBody = Object.keys(branch.entries)
        .filter((key) => key.startsWith("active"))
        .toSorted();
      expect(onBody).toEqual(declared);
    }
  });
});

type ActiveContextSchema =
  (typeof ACTIVE_CONTEXT_SCHEMAS)[keyof typeof ACTIVE_CONTEXT_SCHEMAS];

/**
 * One valid body per active document, and the schema the send body validates
 * it with. Total over `ACTIVE_CONTEXT_SCHEMAS`, so a new kind arrives as a type
 * error here rather than as a schema nothing exercises.
 *
 * The sample has to be accepted on its own, or the closure assertion proves
 * nothing: a body rejected for being invalid looks exactly like a body
 * rejected for carrying an extra property.
 */
const ACTIVE_CONTEXT_CASES = {
  activeDecision: {
    schema: activeDecisionSchema,
    sample: { decisionId: "019fc771-8b17-7000-b85e-559afc54cfe5" },
  },
  activeDraft: {
    schema: activeDraftSchema,
    sample: {
      docxEditSnapshot: {
        blocks: [{ id: "block-1", kind: "paragraph", text: "Clause" }],
      },
      fileName: "Agreement.docx",
      originChatMessageId: "019fc771-8b17-7000-b85e-559afc54cfe5",
      originChatThreadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
      toolCallId: "create-document-1",
    },
  },
  activeExternal: {
    schema: activeExternalSchema,
    sample: { title: "Source", url: "https://example.com" },
  },
  activeFile: {
    schema: activeFileSchema,
    sample: {
      entityId: "019fc771-8b17-7000-b85e-559afc54cfe5",
      fileFieldId: "019fc771-8b17-7000-b85e-559afc54cfe6",
      fileName: "message.eml",
    },
  },
  activeLibraryEdition: {
    schema: activeLibraryEditionSchema,
    sample: { editionId: "019fc771-8b17-7000-b85e-559afc54cfe5" },
  },
  activeSkill: {
    schema: activeSkillSchema,
    sample: {
      skillId: "019fc771-8b17-7000-b85e-559afc54cfe5",
      skillName: "Review",
    },
  },
  activeStatute: {
    schema: activeStatuteSchema,
    sample: { documentId: "019fc771-8b17-7000-b85e-559afc54cfe5" },
  },
  activeTemplate: {
    schema: activeTemplateSchema,
    sample: {
      fileName: "Template.docx",
      templateId: "019fc771-8b17-7000-b85e-559afc54cfe5",
    },
  },
} as const satisfies Record<
  keyof typeof ACTIVE_CONTEXT_SCHEMAS,
  { schema: ActiveContextSchema; sample: Record<string, unknown> }
>;

describe("active document schemas", () => {
  for (const [kind, { schema, sample }] of Object.entries(
    ACTIVE_CONTEXT_CASES,
  )) {
    test(`${kind} rejects content the client made up`, () => {
      expect(v.is(schema, sample)).toBe(true);

      // Every kind is resolved server-side from the ids it carries, so an
      // extra property is the client telling the model something the server
      // never looked up: a fabricated email citation, wording of its own.
      expect(
        v.is(schema, {
          ...sample,
          emailCitationSnapshot: {
            blocks: [{ id: "body-0001", text: "fabricated source text" }],
          },
        }),
      ).toBe(false);
    });
  }

  test("the cases and the send body's schemas are the same set", () => {
    expect(Object.keys(ACTIVE_CONTEXT_CASES).toSorted()).toEqual(
      Object.keys(ACTIVE_CONTEXT_SCHEMAS).toSorted(),
    );
    expect(
      new Set(Object.values(ACTIVE_CONTEXT_CASES).map(({ schema }) => schema)),
    ).toEqual(new Set(Object.values(ACTIVE_CONTEXT_SCHEMAS)));
  });
});

describe("the matters a send names", () => {
  const FIRST = "019fc771-8b17-7001-b85e-559afc54cfe5";
  const SECOND = "019fc771-8b17-7002-b85e-559afc54cfe5";

  test("a matter named twice is one matter, in the order first named", () => {
    expect(
      v.parse(sendMessageBodySchema, {
        threadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
        runId: "run-matters-1",
        sendMode: CHAT_SEND_MODE.rawOverride,
        contextMatterIds: [SECOND, FIRST, SECOND],
        message: {
          id: "019fc771-8b17-7000-b85e-559afc54cfe5",
          role: "user",
          parts: [{ type: "text", content: "Shrň nájemní smlouvu" }],
        },
      }).contextMatterIds,
    ).toEqual([toSafeId<"workspace">(SECOND), toSafeId<"workspace">(FIRST)]);
  });
});

describe("chat turn intent", () => {
  const request = {
    threadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
    runId: "run-regenerate-1",
    sendMode: CHAT_SEND_MODE.rawOverride,
    message: {
      id: "019fc771-8b17-7000-b85e-559afc54cfe5",
      role: "user",
      parts: [{ type: "text", content: "Try again" }],
    },
  };

  test("accepts only the shared explicit regeneration discriminator", () => {
    expect(
      v.is(sendMessageBodySchema, {
        ...request,
        turnIntent: CHAT_TURN_INTENT.regenerate,
      }),
    ).toBe(true);
    expect(
      v.is(sendMessageBodySchema, {
        ...request,
        turnIntent: "retry",
      }),
    ).toBe(false);
  });

  test("accepts every shared turn intent", () => {
    for (const turnIntent of Object.values(CHAT_TURN_INTENT)) {
      expect(
        v.is(sendMessageBodySchema, {
          ...request,
          truncateAfterMessageId: request.message.id,
          turnIntent,
        }),
      ).toBe(true);
    }
  });
});

describe("edited user message target", () => {
  const messageId = toSafeId<"chatMessage">(
    "019fc771-8b17-7000-b85e-559afc54cfe5",
  );
  const otherMessageId = toSafeId<"chatMessage">(
    "019fc771-8b17-7001-b85e-559afc54cfe5",
  );
  const userMessage = {
    id: messageId,
    role: "user" as const,
    parts: [{ type: "text", content: "Draft the NDA again" }],
  };

  test("names the incoming user message an edit replaces", () => {
    const resolved = resolveEditedUserMessageId({
      message: userMessage,
      truncateAfterMessageId: messageId,
      turnIntent: CHAT_TURN_INTENT.edit,
    });
    expect(Result.isOk(resolved) && resolved.value).toBe(messageId);
  });

  test.each([
    {
      case: "a different truncation target",
      body: { message: userMessage, truncateAfterMessageId: otherMessageId },
    },
    {
      case: "no truncation target",
      body: { message: userMessage },
    },
    {
      case: "an assistant message",
      body: {
        message: { ...userMessage, role: "assistant" as const },
        truncateAfterMessageId: messageId,
      },
    },
  ])("refuses an edit with $case", ({ body }) => {
    const resolved = resolveEditedUserMessageId({
      ...body,
      turnIntent: CHAT_TURN_INTENT.edit,
    });
    expect(Result.isError(resolved) && resolved.error.status).toBe(400);
  });

  test("refuses a user message that cuts history without the edit intent", () => {
    const resolved = resolveEditedUserMessageId({
      message: userMessage,
      truncateAfterMessageId: messageId,
    });
    expect(Result.isError(resolved) && resolved.error.message).toBe(
      "Replacing a stored user message requires the edit intent",
    );
  });

  test("leaves sends, regenerations and answer replays to their own checks", () => {
    for (const body of [
      { message: userMessage },
      {
        message: userMessage,
        turnIntent: CHAT_TURN_INTENT.regenerate,
      },
      {
        message: { ...userMessage, role: "assistant" as const },
        truncateAfterMessageId: messageId,
      },
    ]) {
      const resolved = resolveEditedUserMessageId(body);
      expect(Result.isOk(resolved) && resolved.value).toBeNull();
    }
  });
});

describe("browser client capability", () => {
  const request = {
    threadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
    runId: "run-browser-1",
    sendMode: CHAT_SEND_MODE.rawOverride,
    message: {
      id: "019fc771-8b17-7000-b85e-559afc54cfe5",
      role: "user",
      parts: [{ type: "text", content: "Read this page" }],
    },
  };

  test("accepts every known status on the current protocol", () => {
    for (const status of Object.values(BROWSER_EXTENSION_STATUS)) {
      expect(
        v.is(sendMessageBodySchema, {
          ...request,
          browserExtension: {
            protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
            status,
          },
        }),
      ).toBe(true);
    }
  });

  test.each([
    BROWSER_CONTROL_PROTOCOL_VERSION - 1,
    BROWSER_CONTROL_PROTOCOL_VERSION + 1,
  ])("accepts protocol version %s so chat can continue", (protocolVersion) => {
    const parsed = v.parse(sendMessageBodySchema, {
      ...request,
      browserExtension: { protocolVersion, status: "connected" },
    });
    expect(parsed.browserExtension).toEqual({
      protocolVersion,
      status: "connected",
    });
    expect(parsed.runId).toBe(request.runId);
  });

  test("rejects a malformed browser capability", () => {
    for (const protocolVersion of [0, 1.5, "3"]) {
      expect(
        v.is(sendMessageBodySchema, {
          ...request,
          browserExtension: { protocolVersion, status: "connected" },
        }),
      ).toBe(false);
    }
    expect(
      v.is(sendMessageBodySchema, {
        ...request,
        browserExtension: {
          protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
          status: "future-status",
        },
      }),
    ).toBe(false);
    expect(
      v.is(sendMessageBodySchema, {
        ...request,
        browserExtension: {
          protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
          status: "connected",
          arbitraryJavaScript: true,
        },
      }),
    ).toBe(false);
  });

  test("resolves the typed extension state and defaults non-web clients", () => {
    expect(
      resolveBrowserExtensionCapability({
        protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
        status: "connected",
      }),
    ).toEqual({
      protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      status: "connected",
    });
    expect(resolveBrowserExtensionCapability(undefined).status).toBe(
      "unsupported-device",
    );
  });
});

describe("native AG-UI request envelope", () => {
  const forwardedProps = {
    threadId: "019fc771-8b17-74bf-b85e-559afc54cfe5",
    runId: "run-1",
    sendMode: CHAT_SEND_MODE.rawOverride,
    message: {
      id: "019fc771-8b17-7000-b85e-559afc54cfe5",
      role: "user",
      parts: [{ type: "text", content: "Continue" }],
    },
  };
  const request = {
    threadId: forwardedProps.threadId,
    runId: forwardedProps.runId,
    state: {},
    messages: [forwardedProps.message],
    tools: [],
    context: [],
    forwardedProps,
    data: forwardedProps,
  };

  test("accepts v1 and older client envelopes but refuses invalid aliases and correlation drift", () => {
    const { data: _legacyData, ...current } = request;
    for (const input of [current, request]) {
      const parsed = v.parse(agUiSendMessageBodySchema, input);
      expect(hasAgUiEnvelopeCorrelationMismatch(parsed)).toBe(false);
      for (const mutation of [
        { threadId: "019fc771-8b17-74bf-b85e-559afc54cfe6" },
        { runId: "another-run" },
        { messages: [{ ...forwardedProps.message, id: "another-message" }] },
        { messages: [{ ...forwardedProps.message, role: "assistant" }] },
        { data: { ...forwardedProps, runId: "another-run" } },
      ]) {
        expect(
          hasAgUiEnvelopeCorrelationMismatch(
            v.parse(agUiSendMessageBodySchema, { ...input, ...mutation }),
          ),
        ).toBe(true);
      }
    }
    for (const data of [null, [], "wrong", 1, {}]) {
      expect(v.is(agUiSendMessageBodySchema, { ...current, data })).toBe(false);
    }
  });

  test("accepts an envelope that states a protocol version, and only a version", () => {
    const accepts = (protocolVersion: unknown) =>
      v.is(agUiSendMessageBodySchema, { ...request, protocolVersion });
    for (const protocolVersion of ["1.0", "1.1", "2.0"]) {
      expect(accepts(protocolVersion)).toBe(true);
    }
    for (const protocolVersion of [
      1,
      "",
      "1",
      "latest",
      null,
      "1.".padEnd(17, "0"),
    ]) {
      expect(accepts(protocolVersion)).toBe(false);
    }
  });

  test("accepts the envelope the installed SDK client posts", async () => {
    const posted: unknown[] = [];
    const client = new ChatClient({
      threadId: forwardedProps.threadId,
      connection: fetchServerSentEvents("https://chat.example/send", {
        fetchClient: Object.assign(
          async (_url: string | URL | Request, init?: RequestInit) => {
            posted.push(JSON.parse(v.parse(v.string(), init?.body)));
            return new Response(null, { status: 503 });
          },
          { preconnect: () => undefined },
        ),
      }),
    });
    client.attach();
    try {
      await client.sendMessage("Continue");
    } finally {
      client.detach();
    }
    const envelope = v.parse(v.looseObject({ runId: v.string() }), posted[0]);
    expect(envelope).toHaveProperty("protocolVersion", PROTOCOL_VERSION);
    // The page supplies the application input; every other field is the SDK's.
    const sent = {
      ...envelope,
      forwardedProps: { ...forwardedProps, runId: envelope.runId },
    };
    expect(v.is(agUiSendMessageBodySchema, sent)).toBe(true);
  });

  test("accepts the canonical envelope with a complete native resume batch", () => {
    const resume = [
      {
        interruptId: "approval_approval-1",
        status: "resolved" as const,
        payload: { approved: true },
      },
    ];
    const continuationForwardedProps = {
      ...forwardedProps,
      message: { ...forwardedProps.message, role: "assistant" as const },
      parentRunId: "run-parent",
      resume,
    };
    const { data: _legacyData, ...current } = request;
    for (const alias of [{}, { data: continuationForwardedProps }]) {
      const input = {
        ...current,
        messages: [continuationForwardedProps.message],
        parentRunId: "run-parent",
        resume,
        forwardedProps: continuationForwardedProps,
        ...alias,
      };
      const parsed = v.parse(agUiSendMessageBodySchema, input);
      expect(hasAgUiEnvelopeCorrelationMismatch(parsed)).toBe(false);
      expect(
        hasAgUiEnvelopeCorrelationMismatch({
          ...parsed,
          parentRunId: "other-parent",
        }),
      ).toBe(true);
      expect(
        hasAgUiEnvelopeCorrelationMismatch({
          ...parsed,
          resume: [
            {
              ...resume[0],
              interruptId: "other-interrupt",
              status: "resolved",
            },
          ],
        }),
      ).toBe(true);
    }
  });

  test("rejects untyped fields, incomplete resume items, and user-message resumes", () => {
    expect(
      v.is(agUiSendMessageBodySchema, {
        ...request,
        shadowPayload: {},
      }),
    ).toBe(false);
    expect(
      v.is(agUiSendMessageBodySchema, {
        ...request,
        parentRunId: "run-parent",
        resume: [{ interruptId: "approval_approval-1" }],
      }),
    ).toBe(false);
    expect(
      v.is(agUiSendMessageBodySchema, {
        ...request,
        parentRunId: "run-parent",
        resume: [
          {
            interruptId: "approval_approval-1",
            status: "resolved",
            payload: { approved: true },
          },
        ],
      }),
    ).toBe(false);
  });
});

describe("validateChatFileParts", () => {
  test.each(LEGAL_FILE_FORMATS)(
    "accepts a legal file with a generic wire MIME only when the data URL matches it",
    (format) => {
      const part = (url: string) =>
        createChatAttachmentPart({
          filename: `archive${format.extensions[0]}`,
          mimeType: "application/octet-stream",
          url,
        });
      expect(
        validateChatFileParts({
          parts: [part("data:application/octet-stream;base64,AA==")],
        }).isOk(),
      ).toBe(true);
      expect(
        validateChatFileParts({
          parts: [part("data:text/plain;base64,AA==")],
        }).isErr(),
      ).toBe(true);
    },
  );

  test("accepts XLSX attachments for server-side text extraction", () => {
    const result = validateChatFileParts({
      parts: createUserFilePart({
        fileId: "file_xlsx",
        mediaType: XLSX_MIME_TYPE,
      }),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value).toEqual([
      { id: userFileId("file_xlsx"), mediaType: XLSX_MIME_TYPE },
    ]);
  });

  test("rejects too many attachments in one message", () => {
    const parts = Array.from(
      { length: LIMITS.chatContextFilesPerMessage + 1 },
      (_, index) =>
        createChatAttachmentPart({
          filename: `attachment-${index}.txt`,
          mimeType: "text/plain",
          url: toUserFileUrl(userFileId(`file_${index}`)),
        }),
    ) satisfies ChatParts;

    const result = validateChatFileParts({ parts });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(400);
    expect(result.error.message).toBe(
      "Too many chat attachments in a single message",
    );
  });

  test("returns a safe error for invalid data URLs", () => {
    const result = validateChatFileParts({
      parts: [
        createChatAttachmentPart({
          filename: "attachment.txt",
          mimeType: "text/plain",
          url: "data:text/plain",
        }),
      ] satisfies ChatParts,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(400);
    expect(result.error.message).toBe("Invalid chat attachment data URL");
    expect(result.error.message).not.toContain("base64");
  });

  test("rejects unsupported attachment types", () => {
    const result = validateChatFileParts({
      parts: createUserFilePart({
        fileId: "file_test",
        mediaType: "application/x-7z-compressed",
      }),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(400);
    expect(result.error.message).toBe("Unsupported chat attachment type");
  });

  test("rejects unsupported attachment sources", () => {
    const parts = [
      createChatAttachmentPart({
        filename: "attachment.txt",
        mimeType: "text/plain",
        url: "https://example.com/attachment.txt",
      }),
    ] satisfies ChatParts;

    const result = validateChatFileParts({ parts });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(400);
    expect(result.error.message).toBe(
      "Chat attachments must use base64 data URLs or stella user-file URLs",
    );
  });
});

describe("parseMessage", () => {
  test("pasted text remains identical through parsing persistence and reload", async () => {
    await assertProperty(
      "pasted text remains identical through parsing persistence and reload",
      fc.property(fc.string(), (text) => {
        const part = createChatPastedTextPart(text);
        const { message, mentions } = parseMessage({
          accessibleWorkspaceIds: [],
          message: toPersistableChatMessage({
            id: chatMessageId("msg_pasted_text"),
            role: "user",
            parts: [part],
          }),
        });
        expect(mentions).toEqual([]);
        const reloaded = chatMessageFromPersisted({
          id: message.id,
          role: message.role,
          content: chatMessageContentFromMessage(message),
        });
        expect(reloaded.parts).toEqual([part]);
      }),
    );
  });

  test("pasted text preserves HTML literals and surrounding whitespace", () => {
    const text = " \r\n<p>literal &amp; text</p>\n\t ";
    const part = createChatPastedTextPart(text);
    const parsed = parseMessage({
      accessibleWorkspaceIds: [],
      message: toPersistableChatMessage({
        id: chatMessageId("msg_pasted_literal"),
        role: "user",
        parts: [part],
      }),
    });
    expect(parsed.message.parts).toEqual([part]);
    expect(parsed.mentions).toEqual([]);
  });

  test("caps mentions accumulated across text parts", () => {
    const accessibleWorkspaceId = toSafeId<"workspace">("workspace_1");
    const parts = Array.from(
      { length: CHAT_RICH_PART_LIMITS.mentionsMax + 1 },
      (_, index) => ({
        type: "text" as const,
        content: `<entity-mention data-id="entity_${index}" data-label="Document ${index}" data-category="entity" data-source-workspace-id="${accessibleWorkspaceId}"></entity-mention>`,
      }),
    );

    const parsed = parseMessage({
      accessibleWorkspaceIds: [accessibleWorkspaceId],
      message: toPersistableChatMessage({
        id: chatMessageId("msg_many_mentions"),
        role: "user",
        parts,
      }),
    });

    expect(parsed.mentions).toHaveLength(CHAT_RICH_PART_LIMITS.mentionsMax);
    expect(parsed.mentions.at(-1)?.id).toBe(
      `entity_${CHAT_RICH_PART_LIMITS.mentionsMax - 1}`,
    );
  });
});

describe("user message content", () => {
  const otherWorkspaceId = toSafeId<"workspace">("workspace_other");
  const userMessage = (...contents: string[]) =>
    toPersistableChatMessage({
      id: chatMessageId("msg_content"),
      role: "user",
      parts: contents.map((content) => ({ type: "text" as const, content })),
    });
  const contentOf = (...contents: string[]) =>
    requireUserMessageContent(
      parseMessage({
        accessibleWorkspaceIds: [],
        message: userMessage(...contents),
      }).message,
    );

  // Composer HTML the editor sends for a draft with nothing to read: its
  // own emptiness check counts spaces and line breaks as content.
  const BLANK_COMPOSER_HTML = [
    "<p> </p>",
    "<p><br></p>",
    "<p>&nbsp; </p>",
    "<p>  </p><p></p>",
    // A matter chip from a workspace the sender cannot read is dropped.
    `<p><entity-mention data-id="entity_1" data-label="Lease" data-category="entity" data-source-workspace-id="${otherWorkspaceId}"></entity-mention> </p>`,
  ];

  test.each(BLANK_COMPOSER_HTML)(
    "refuses %s before a provider sees an empty user message",
    (html) => {
      // The raw HTML is not blank; only the normalized text is.
      expect(html.trim()).not.toBe("");
      const refused = contentOf(html);
      expect(Result.isError(refused)).toBe(true);
      if (Result.isOk(refused)) {
        return;
      }
      expect(refused.error.status).toBe(422);
      expect(refused.error.code).toBe(CHAT_MESSAGE_EMPTY_ERROR_CODE);
    },
  );

  test("a message of chips alone is content: the quote and the decision", () => {
    const decisionId = "0190f2b4-6a1e-7c2d-9a3b-1c2d3e4f5a6b";
    const result = contentOf(
      `<p><pasted-text data-label="1 Afs 2/2020" data-source="paste">Quoted words</pasted-text> <entity-mention data-id="${decisionId}" data-label="1 Afs 2/2020" data-category="decision" data-kind="decision"></entity-mention> </p>`,
    );
    expect(Result.isOk(result)).toBe(true);
  });

  test("pasted text beside a blank paragraph is content", () => {
    const result = requireUserMessageContent(
      parseMessage({
        accessibleWorkspaceIds: [],
        message: toPersistableChatMessage({
          id: chatMessageId("msg_pasted_only"),
          role: "user",
          parts: [
            { type: "text", content: "<p> </p>" },
            createChatPastedTextPart("Clause 4.2"),
          ],
        }),
      }).message,
    );
    expect(Result.isOk(result)).toBe(true);
  });

  test("blank composer HTML is refused and any visible word is accepted", async () => {
    const blankFragment = fc.constantFrom(
      "<p>",
      "</p>",
      "<br>",
      " ",
      "\n",
      "\t",
      "&nbsp;",
      "<p><br></p>",
    );
    await assertProperty(
      "blank composer HTML is refused and any visible word is accepted",
      fc.property(
        fc.array(blankFragment, { minLength: 1, maxLength: 12 }),
        fc.stringMatching(/^[A-Za-z0-9]{1,12}$/u),
        fc.nat(),
        (fragments, word, at) => {
          const blank = fragments.join("");
          expect(Result.isError(contentOf(blank))).toBe(true);
          const index = at % (fragments.length + 1);
          const withWord = [
            ...fragments.slice(0, index),
            word,
            ...fragments.slice(index),
          ].join("");
          expect(Result.isOk(contentOf(withWord))).toBe(true);
        },
      ),
    );
  });

  test("assistant messages are not judged as user content", () => {
    const result = requireUserMessageContent(
      toPersistableChatMessage({
        id: chatMessageId("msg_assistant_blank"),
        role: "assistant",
        parts: [],
      }),
    );
    expect(Result.isOk(result)).toBe(true);
  });
});

describe("validateMessage", () => {
  test("approval inputs compare by resolved identity only in declared ref fields", async () => {
    await assertProperty(
      "approval inputs compare by resolved identity only in declared ref fields",
      fc.property(fc.uuid(), fc.string(), async (id, text) => {
        const workspaceId = toSafeId<"workspace">(`matter-${id}`);
        const entityId = toSafeId<"entity">(`entity-${id}`);
        const propertyId = toSafeId<"property">(`property-${id}`);
        const contactId = toSafeId<"contact">(`contact-${id}`);
        const refRegistry = createChatRefRegistry();
        const matterRef = refRegistry.toMatterRef(workspaceId);
        const entityRef = refRegistry.toEntityRef({ entityId, workspaceId });
        const propertyRef = refRegistry.toPropertyRef(propertyId);
        const contactRef = refRegistry.toContactRef(contactId);
        const reboundRegistry = createChatRefRegistry();
        reboundRegistry.toMatterRef(
          toSafeId<"workspace">(`other-matter-${id}`),
        );
        reboundRegistry.toEntityRef({
          entityId: toSafeId<"entity">(`other-entity-${id}`),
          workspaceId,
        });
        reboundRegistry.toPropertyRef(
          toSafeId<"property">(`other-property-${id}`),
        );
        reboundRegistry.toContactRef(
          toSafeId<"contact">(`other-contact-${id}`),
        );

        const cases = [
          {
            name: "save_matter",
            canonicalInput: {
              matter_id: workspaceId,
              client_id: contactId,
              name: matterRef,
            },
            echoedInput: {
              matter_id: matterRef,
              client_id: contactRef,
              name: matterRef,
            },
            tamperedInput: {
              matter_id: matterRef,
              client_id: contactRef,
              name: workspaceId,
            },
          },
          {
            name: UPDATE_ENTITY_FIELDS_TOOL_NAME,
            canonicalInput: {
              matterRef: workspaceId,
              entityRef: entityId,
              propertyRef: propertyId,
              value: {
                opaque: [matterRef, entityRef, propertyRef, contactRef, text],
              },
            },
            echoedInput: {
              matterRef,
              entityRef,
              propertyRef,
              value: {
                opaque: [matterRef, entityRef, propertyRef, contactRef, text],
              },
            },
            tamperedInput: {
              matterRef,
              entityRef,
              propertyRef,
              value: {
                opaque: [workspaceId, entityRef, propertyRef, contactRef, text],
              },
            },
          },
          {
            name: "save_playbook",
            canonicalInput: {
              positions: [{ sources: [entityId], text: entityRef }],
            },
            echoedInput: {
              positions: [{ sources: [entityRef], text: entityRef }],
            },
            tamperedInput: {
              positions: [{ sources: [entityRef], text: entityId }],
            },
          },
        ] as const;
        for (const {
          name,
          canonicalInput,
          echoedInput,
          tamperedInput,
        } of cases) {
          expect(echoedInput).not.toEqual(canonicalInput);
          const canonicalCall = {
            type: "tool-call",
            id: "approval-ref-call",
            name,
            input: canonicalInput,
            arguments: JSON.stringify(canonicalInput),
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
            approval: {
              id: engineApprovalId("approval-ref-call"),
              needsApproval: true,
            },
            state: "approval-requested",
          } satisfies ChatParts[number];
          const request = {
            refRegistry,
            message: {
              id: chatMessageId("approval-ref-message"),
              role: "assistant",
              parts: [
                {
                  ...canonicalCall,
                  input: echoedInput,
                  arguments: JSON.stringify(echoedInput),
                  approval: { ...canonicalCall.approval, approved: true },
                  state: "approval-responded",
                },
              ],
            },
            persistedMessage: {
              role: "assistant",
              content: toPersistedChatMessageContentV3({
                data: [canonicalCall],
              }),
            },
            safeDb: noDbReads,
            threadId: chatThreadId("approval-ref-thread"),
            tools: {
              [name]: { name, description: "Update the selected resource" },
            },
            userId: userId("approval-ref-user"),
          } as const satisfies Parameters<
            typeof validateMessageWithPersistence
          >[0];
          const accepted = await validateMessageWithPersistence(request);
          expect(Result.isOk(accepted)).toBe(true);
          if (Result.isOk(accepted)) {
            expect(accepted.value.message.parts.at(0)).toMatchObject({
              input: canonicalInput,
              arguments: JSON.stringify(canonicalInput),
            });
          }
          const rebound = await validateMessageWithPersistence({
            ...request,
            refRegistry: reboundRegistry,
          });
          expect(Result.isError(rebound)).toBe(true);
          if (Result.isError(rebound)) {
            expect(rebound.error).toMatchObject({
              code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            });
          }
          const tampered = await validateMessageWithPersistence({
            ...request,
            message: {
              ...request.message,
              parts: request.message.parts.map((part) => ({
                ...part,
                input: tamperedInput,
                arguments: JSON.stringify(tamperedInput),
              })),
            },
          });
          expect(Result.isError(tampered)).toBe(true);
          if (Result.isError(tampered)) {
            expect(tampered.error).toMatchObject({
              code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
            });
          }
        }
      }),
    );
  });

  test("defers invalid server input only while a generated turn waits for approval", () => {
    const gate = {
      arguments: "{}",
      input: {},
      id: "gate",
      name: "mcp__external__gate",
      state: "approval-requested",
      type: "tool-call",
      approval: { id: engineApprovalId("gate"), needsApproval: true },
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    } as const;
    const call = {
      arguments: '{"unexpected":true}',
      id: "tool-call-deferred",
      name: "list_templates",
      state: "input-complete",
      type: "tool-call",
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    } satisfies ChatParts[number];
    const message = {
      id: chatMessageId("msg_deferred_server_input"),
      role: "assistant",
      parts: [gate, call],
    } satisfies ChatMessage;
    const clientTool = {
      name: "list_templates",
      description: "List templates",
      inputSchema: toTanStackToolSchema(v.strictObject({})),
    };
    const serverTools = {
      mcp__external__gate: {
        name: "mcp__external__gate",
        description: "Approval gate",
      },
      list_templates: { ...clientTool, execute: async () => [] },
    } satisfies ChatToolMap;

    const deferred = validateToolCallParts({
      allowDeferredServerInput: true,
      message,
      tools: serverTools,
    });
    expect(Result.isOk(deferred)).toBe(true);
    if (Result.isOk(deferred)) {
      expect(deferred.value).toEqual(message.parts);
    }
    expect(
      Result.isError(validateToolCallParts({ message, tools: serverTools })),
    ).toBe(true);
    expect(
      Result.isError(
        validateToolCallParts({
          allowDeferredServerInput: true,
          message: {
            ...message,
            parts: [
              gate,
              {
                ...call,
                metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              },
            ],
          },
          tools: {
            mcp__external__gate: serverTools.mcp__external__gate,
            list_templates: clientTool,
          },
        }),
      ),
    ).toBe(true);
    for (const parts of [
      [call],
      [call, gate],
      [gate, { ...call, output: [] }],
      [gate, { ...call, input: { unexpected: false } }],
    ]) {
      expect(
        Result.isError(
          validateToolCallParts({
            allowDeferredServerInput: true,
            message: { ...message, parts },
            tools: serverTools,
          }),
        ),
      ).toBe(true);
    }
  });

  test("a stored call under a retired tool name neither blocks nor changes with the turn that continues it", async () => {
    const gate = {
      type: "tool-call",
      id: "gate",
      name: "mcp__external__gate",
      arguments: "{}",
      input: {},
      state: "approval-requested",
      approval: { id: engineApprovalId("gate"), needsApproval: true },
    } as const;
    // Written by an earlier release: no current tool type has this name.
    const stored = asTestRaw<ChatPart>({
      type: "tool-call",
      id: "stored-search",
      name: "search-memory",
      arguments: '{"query":"memo"}',
      input: { query: "memo" },
      state: "complete",
      output: { query: "memo" },
    });
    const content = toPersistedChatMessageContentV3({
      data: [stored, gate].map(normalizeStoredChatToolExecutor),
    });
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id: chatMessageId("msg_retired_tool"),
        role: "assistant",
        parts: [
          stored,
          {
            ...gate,
            state: "approval-responded",
            approval: { ...gate.approval, approved: true },
          },
        ],
      },
      persistedMessage: { role: "assistant", content },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_retired_tool"),
      userId: userId("user_retired_tool"),
      tools: {
        mcp__external__gate: { name: gate.name, description: "Approval" },
      },
    });
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value.message.parts.at(0)).toEqual(
      expect.objectContaining(stored),
    );
  });

  test("legacy history and continuation keep the same owners across tool registrations", async () => {
    const gate = {
      type: "tool-call",
      id: "gate",
      name: "mcp__external__gate",
      arguments: "{}",
      input: {},
      state: "approval-requested",
      approval: { id: engineApprovalId("gate"), needsApproval: true },
    } as const;
    const completed = {
      type: "tool-call",
      id: "completed-server",
      name: "list_templates",
      arguments: "{}",
      input: {},
      state: "complete",
      output: { templates: [] },
    } as const;
    const pending = {
      type: "tool-call",
      id: "legacy-client",
      name: FOLIO_AGENT_TOOL_NAMES.readDocument,
      arguments: "{}",
      input: {},
      state: "input-complete",
    } as const;
    const content = toPersistedChatMessageContentV3({
      data: [gate, completed, pending].map(normalizeStoredChatToolExecutor),
    });
    const id = chatMessageId("msg_legacy_owners");
    const history = chatMessageFromPersisted({
      id,
      role: "assistant",
      content,
    });
    const read = normalizePersistedChatMessageContent(content).parts;
    expect(history.parts).toEqual(read);
    expect(read.map(chatToolExecutor)).toEqual(["server", "server", "client"]);
    expect(memberWaitsOf(history)).toEqual([
      { toolCallId: gate.id, type: "approval" },
      { toolCallId: pending.id, type: "client-tool" },
    ]);
    const beforeRefs = chatRefsWrittenIn({
      parts: history.parts,
      isServerTool: isServerChatToolCall,
    });
    expect(beforeRefs.values).toContainEqual(completed.output);
    for (const serverDefinition of [true, false]) {
      const result = await validateMessageWithPersistence({
        refRegistry: createChatRefRegistry(),
        message: {
          id,
          role: "assistant",
          parts: [
            {
              ...gate,
              state: "approval-responded",
              approval: { ...gate.approval, approved: true },
            },
            completed,
            { ...pending, state: "complete", output: { content: "Document" } },
          ],
        },
        persistedMessage: { role: "assistant", content },
        safeDb: noDbReads,
        threadId: chatThreadId("thread_legacy_owners"),
        userId: userId("user_legacy_owners"),
        tools: {
          mcp__external__gate: { name: gate.name, description: "Approval" },
          list_templates: {
            name: completed.name,
            description: "Templates",
            ...(serverDefinition
              ? { execute: async () => ({ templates: [] }) }
              : {}),
          },
          [pending.name]: {
            name: pending.name,
            description: "Document",
            ...(serverDefinition
              ? { execute: async () => ({ content: "Document" }) }
              : {}),
          },
        },
      });
      expect(Result.isOk(result)).toBe(true);
      if (Result.isOk(result)) {
        expect(result.value.message.parts.map(chatToolExecutor)).toEqual([
          "server",
          "server",
          "client",
        ]);
        expect(memberWaitsOf(result.value.message)).toEqual([]);
        expect(
          chatRefsWrittenIn({
            parts: result.value.message.parts,
            isServerTool: isServerChatToolCall,
          }),
        ).toEqual(beforeRefs);
      }
    }
  });

  test("retains server-owned calls during an approval continuation", async () => {
    const gate = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "gate",
      name: "mcp__external__gate",
      arguments: "{}",
      input: {},
      state: "approval-requested",
      approval: { id: engineApprovalId("gate"), needsApproval: true },
    } as const;
    const call = {
      type: "tool-call",
      id: "server",
      name: "list_templates",
      arguments: "{}",
      input: {},
      state: "input-complete",
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    } as const;
    const id = chatMessageId("msg_server_continuation");
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          {
            ...gate,
            state: "approval-responded",
            approval: { ...gate.approval, approved: true },
          },
          { ...call, state: "complete", output: [] },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({ data: [gate, call] }),
      },
      resume: [
        {
          interruptId: gate.approval.id,
          status: "resolved",
          payload: { approved: true },
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_server_continuation"),
      userId: userId("user_server_continuation"),
      tools: {
        mcp__external__gate: {
          name: "mcp__external__gate",
          description: "Approval gate",
        },
        list_templates: {
          name: "list_templates",
          description: "List templates",
          execute: async () => [],
        },
      },
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.message).toBe(
        "Chat continuation does not match its awaited interaction",
      );
    }
  });

  test("accepts a stored client answer beside an approval after the tool definition changes", async () => {
    const id = chatMessageId("msg_client_approval_continuation");
    const gate = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "gate",
      name: "mcp__external__gate",
      arguments: "{}",
      input: {},
      state: "approval-requested",
      approval: { id: engineApprovalId("gate"), needsApproval: true },
    } as const;
    const client = {
      type: "tool-call",
      id: "client",
      name: "list_templates",
      arguments: "{}",
      input: {},
      state: "input-complete",
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
    } as const;
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          {
            ...gate,
            state: "approval-responded",
            approval: { ...gate.approval, approved: true },
          },
          { ...client, state: "complete", output: [] },
          {
            type: "tool-result",
            toolCallId: client.id,
            content: "[]",
            state: "complete",
          },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: [gate, client],
          metadata: {
            turnOutcome: {
              type: "awaiting-user",
              interaction: { type: "approval", toolCallId: gate.id },
            },
          },
        }),
      },
      resume: [
        {
          interruptId: gate.approval.id,
          status: "resolved",
          payload: { approved: true },
        },
        {
          interruptId: `client_tool_${client.id}`,
          status: "resolved",
          payload: [],
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_client_approval_continuation"),
      userId: userId("user_client_approval_continuation"),
      tools: {
        mcp__external__gate: {
          name: "mcp__external__gate",
          description: "Approval gate",
        },
        list_templates: {
          name: "list_templates",
          description: "List templates",
          execute: async () => [],
        },
      },
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.message.parts).toContainEqual({
        ...client,
        state: "complete",
        output: [],
      });
      expect(result.value.message.parts).toContainEqual({
        type: "tool-result",
        toolCallId: client.id,
        content: "[]",
        state: "complete",
      });
    }
  });

  test("requires a pending interaction for a client continuation", async () => {
    const id = chatMessageId("msg_non_awaited_answer");
    const call = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "client",
      name: "list_templates",
      arguments: "{}",
      input: {},
      state: "input-complete",
    } as const;
    for (const nativeResume of [true, false]) {
      const result = await validateMessageWithPersistence({
        refRegistry: createChatRefRegistry(),
        message: {
          id,
          role: "assistant",
          parts: [{ ...call, state: "complete", output: [] }],
        },
        persistedMessage: {
          role: "assistant",
          content: toPersistedChatMessageContentV3({
            data: [call],
            metadata: { turnOutcome: { type: "completed" } },
          }),
        },
        ...(nativeResume
          ? {
              resume: [
                {
                  interruptId: "client_tool_client",
                  status: "resolved",
                  payload: [],
                },
              ],
            }
          : {}),
        safeDb: noDbReads,
        threadId: chatThreadId("thread_non_awaited_answer"),
        userId: userId("user_non_awaited_answer"),
        tools: {
          list_templates: {
            name: "list_templates",
            description: "Client tool",
          },
        },
      });
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.message).toBe(
          "Chat continuation does not match its awaited interaction",
        );
      }
    }
  });

  test("accepts malformed partial tool input only for interrupted persistence", () => {
    const message = {
      id: chatMessageId("msg_interrupted_partial_tool"),
      role: "assistant",
      parts: [
        {
          arguments: '{"question":"Which',
          id: "tool-call-1",
          name: "ask-user",
          state: "input-streaming",
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
          type: "tool-call",
        },
      ],
    } as const satisfies ChatMessage;

    expect(
      Result.isOk(
        validateToolCallParts({
          allowPartialInput: true,
          message,
          tools: askUserTools,
        }),
      ),
    ).toBe(true);
    expect(
      Result.isError(validateToolCallParts({ message, tools: askUserTools })),
    ).toBe(true);
  });

  test("validates the adapter's folded input, not a strict provider's null-widened text", () => {
    const input = {
      analysis: "The side and governing law are not in the request.",
      questions: [
        { question: "Which side are you on?", reason: "Sets the tiers." },
      ],
    };
    // What a strict provider schema streams: every optional spelled as null.
    const widenedArguments = JSON.stringify({
      ...input,
      questions: input.questions.map((question) => ({
        ...question,
        options: null,
        default: null,
      })),
    });
    const call = {
      arguments: widenedArguments,
      id: "ask-user-widened",
      input,
      name: "ask-user",
      state: "input-complete",
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
    } as const satisfies ChatMessage["parts"][number];
    const messageWith = (part: ChatMessage["parts"][number]): ChatMessage => ({
      id: chatMessageId("msg_widened_ask_user"),
      role: "assistant",
      parts: [part],
    });

    // The text alone does not meet the schema: `optional` admits absence,
    // not null. A part with only the text (rebuilt by a client, or persisted
    // before adapters attached `input`) is folded the same way the adapter
    // folds, so it validates and persists the one canonical spelling.
    const { input: _omitted, ...textOnlyCall } = call;
    const textOnly = validateToolCallParts({
      message: messageWith(textOnlyCall),
      tools: registeredAskUserTools,
    });
    expect(Result.isOk(textOnly) && textOnly.value).toEqual([
      { ...call, arguments: JSON.stringify(input) },
    ]);

    const validated = validateToolCallParts({
      message: messageWith(call),
      tools: registeredAskUserTools,
    });
    expect(Result.isOk(validated)).toBe(true);
    if (Result.isError(validated)) {
      return;
    }
    // One spelling is persisted: the folded input, and the text derived from it.
    expect(validated.value).toEqual([
      { ...call, arguments: JSON.stringify(input) },
    ]);

    // Folding nulls never admits a different call.
    const drifted = validateToolCallParts({
      message: messageWith({
        ...call,
        arguments: widenedArguments.replace("Which side", "Which law"),
      }),
      tools: registeredAskUserTools,
    });
    expect(Result.isError(drifted) && drifted.error.message).toBe(
      "Chat tool input does not match arguments for ask-user",
    );
  });

  describe("ask-user answers", () => {
    const input = {
      analysis: "The builder needs its sources.",
      questions: [
        {
          question: "Which documents should I read?",
          reason: "Only picked documents are read.",
          options: ["Lease A (Matter 1)", "Lease B (Matter 2)", "NDA C"],
          selection: "multiple",
        },
        {
          question: "Which side are you on?",
          reason: "Sets the tiers.",
          options: ["Landlord", "Tenant"],
        },
      ],
    } as const;
    const validateAnswers = (
      answers: (AskUserAnswer | AskUserPick)[],
      callInput: unknown = input,
      reply?: string,
    ) =>
      validateToolCallParts({
        message: {
          id: chatMessageId("msg_ask_user_answers"),
          role: "assistant",
          parts: [
            {
              arguments: JSON.stringify(callInput),
              id: "ask-user-answers",
              input: callInput,
              name: "ask-user",
              output: reply === undefined ? { answers } : { answers, reply },
              state: "complete",
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              type: "tool-call",
            },
          ],
        },
        tools: registeredAskUserTools,
      });
    const side = { question: "Which side are you on?", answer: "Tenant" };
    const documents = (selected: string[]) => ({
      question: "Which documents should I read?",
      selected,
    });

    test("accepts ticked options and answers stored before selections existed", () => {
      expect(
        Result.isOk(
          validateAnswers([documents(["NDA C", "Lease A (Matter 1)"]), side]),
        ),
      ).toBe(true);
      // Stored threads hold one string per question, blank when skipped.
      expect(
        Result.isOk(
          validateAnswers([
            { question: "Which documents should I read?", answer: "" },
            side,
          ]),
        ),
      ).toBe(true);
    });

    const refusal = (answers: AskUserAnswer[], callInput: unknown = input) => {
      const result = validateAnswers(answers, callInput);
      return Result.isError(result) ? result.error.message : null;
    };

    test("refuses answers that are not one per question, in order", () => {
      expect(refusal([])).toBe(
        "Invalid answers for ask-user: Expected 2 answers, got 0.",
      );
      expect(
        refusal([
          documents(["NDA C"]),
          side,
          { question: "Anything else?", answer: "No" },
        ]),
      ).toBe("Invalid answers for ask-user: Expected 2 answers, got 3.");
      expect(refusal([side, documents(["NDA C"])])).toBe(
        "Invalid answers for ask-user: Answer 1 is for a different question.",
      );
    });

    test("accepts a reply to the whole card with only the options picked beside it", () => {
      const read = (selected: string[]) => ({
        index: 0,
        ...documents(selected),
      });
      const tenant = {
        index: 1,
        question: side.question,
        selected: ["Tenant"],
      };
      for (const answers of [[], [read(["NDA C"])], [tenant]]) {
        expect(
          Result.isOk(validateAnswers(answers, input, "Tenant, only the NDA")),
        ).toBe(true);
      }
      for (const refused of [
        read(["Lease D"]),
        { ...tenant, selected: ["Landlord", "Tenant"] },
        { ...tenant, index: 0 },
        // Typed words are never an option picked.
        side,
        documents(["NDA C"]),
      ]) {
        expect(Result.isOk(validateAnswers([refused], input, "Both"))).toBe(
          false,
        );
      }
      expect(Result.isOk(validateAnswers([], input, "  "))).toBe(false);
    });

    test("refuses a question that offers the same option twice", () => {
      const [documentsQuestion, sideQuestion] = input.questions;
      expect(
        refusal([documents(["NDA C"]), side], {
          ...input,
          questions: [
            { ...documentsQuestion, options: ["NDA C", "NDA C"] },
            sideQuestion,
          ],
        }),
      ).toBe("Invalid chat tool input for ask-user");
    });

    test("refuses a selection that is not exactly the question's options", () => {
      expect(
        refusal([documents(["Lease A (Matter 1)", "Lease D"]), side]),
      ).toBe(
        "Invalid answers for ask-user: Question 1 was answered with a value that is not one of its options.",
      );
      expect(refusal([documents(["NDA C", "NDA C"]), side])).toBe(
        "Invalid answers for ask-user: Question 1 was answered with the same option twice.",
      );
      expect(
        refusal([
          documents(["NDA C"]),
          { question: "Which side are you on?", selected: ["Tenant"] },
        ]),
      ).toBe(
        "Invalid answers for ask-user: Question 2 takes one answer, not a selection.",
      );
      expect(refusal([documents([]), side])).toBe(
        "Invalid chat tool output for ask-user",
      );
    });
  });

  test("accepts TanStack text parts at the live boundary", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_tanstack_text"),
        role: "user",
        parts: [{ type: "text", content: "Ahoj" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_tanstack_text"),
      tools: noTools,
      userId: userId("user_tanstack_text"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }

    expect(result.value.message.parts).toEqual([
      { type: "text", content: "Ahoj" },
    ]);
  });

  test("preserves client-owned assistant metadata on continuations", async () => {
    const metadata = {
      anonRestorations: {
        pairs: [{ placeholder: "[PERSON_1]", original: "Ada Lovelace" }],
      },
      mentions: {
        mentions: [
          {
            category: "entity",
            id: "entity_1",
            label: "Source memo",
            resource: resourceRef({
              type: RESOURCE_TYPE.ENTITY,
              id: toSafeId<"entity">("entity_1"),
            }),
            workspaceId: "workspace_1",
          },
        ],
      },
      usage: {
        completionTokens: 3,
        promptTokens: 2,
        totalTokens: 5,
        completionTokensDetails: { reasoningTokens: 1 },
      },
    } satisfies ChatMessageMetadata;

    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_metadata_continuation"),
        role: "assistant",
        metadata,
        parts: [{ type: "text", content: "Done" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_metadata_continuation"),
      tools: noTools,
      userId: userId("user_metadata_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }

    expect(result.value.message.metadata).toEqual(metadata);
  });

  test("upgrades legacy mention metadata to canonical resource identity", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_legacy_mention"),
        role: "assistant",
        metadata: {
          mentions: {
            mentions: [
              {
                category: "workspace",
                id: "workspace_1",
                label: "Matter",
              },
            ],
          },
        },
        parts: [{ type: "text", content: "Done" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_legacy_mention"),
      tools: noTools,
      userId: userId("user_legacy_mention"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.metadata?.mentions).toEqual({
      mentions: [
        {
          category: "workspace",
          id: "workspace_1",
          label: "Matter",
          resource: resourceRef({
            type: RESOURCE_TYPE.WORKSPACE,
            id: toSafeId<"workspace">("workspace_1"),
          }),
        },
      ],
    });
  });

  test("rejects mention metadata whose legacy and canonical identities drift", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_drifted_mention"),
        role: "assistant",
        metadata: {
          mentions: {
            mentions: [
              {
                category: "entity",
                id: "entity_1",
                label: "Source memo",
                resource: { type: "entity", id: "entity_2" },
                workspaceId: "workspace_1",
              },
            ],
          },
        },
        parts: [{ type: "text", content: "Done" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_drifted_mention"),
      tools: noTools,
      userId: userId("user_drifted_mention"),
    });

    expect(Result.isError(result)).toBe(true);
  });

  test("rejects unsafe legacy mention identifiers as invalid metadata", async () => {
    const invalidMentions = [
      {
        category: "workspace",
        id: "",
        label: "Matter",
      },
      {
        category: "entity",
        id: "entity_1",
        label: "Source memo",
        workspaceId: "",
      },
      {
        category: "workspace",
        id: "workspace_\uD800",
        label: "Matter",
      },
      {
        category: "entity",
        id: "entity_\uD800",
        label: "Source memo",
        workspaceId: "workspace_1",
      },
      {
        category: "entity",
        id: "entity_1",
        label: "Source memo",
        workspaceId: "workspace_\uD800",
      },
    ] as const;

    const results = await Promise.all(
      invalidMentions.map(async (mention, index) =>
        validateMessage({
          message: {
            id: chatMessageId(`msg_empty_legacy_mention_${index}`),
            role: "assistant",
            metadata: { mentions: { mentions: [mention] } },
            parts: [{ type: "text", content: "Done" }],
          },
          safeDb: noDbReads,
          threadId: chatThreadId(`thread_empty_legacy_mention_${index}`),
          tools: noTools,
          userId: userId(`user_empty_legacy_mention_${index}`),
        }),
      ),
    );

    for (const result of results) {
      expect(Result.isError(result)).toBe(true);
      if (Result.isOk(result)) {
        continue;
      }
      expect(result.error).toBeInstanceOf(HandlerError);
      if (!(result.error instanceof HandlerError)) {
        continue;
      }
      expect(result.error.status).toBe(400);
      expect(result.error.message).toBe("Invalid chat message metadata");
    }
  });

  test("restores server-owned rich parts on assistant continuations", async () => {
    const id = chatMessageId("msg_rich_continuation");
    const trustedAudio = richChatParts[0];
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          { type: "text", content: "Done" },
          {
            type: "audio",
            source: {
              type: "url",
              value: unsafeScriptUrl,
              mimeType: "audio/mpeg",
            },
          },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: "Done" }, trustedAudio],
        }),
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_rich_continuation"),
      tools: noTools,
      userId: userId("user_rich_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.parts).toEqual([
      { type: "text", content: "Done" },
      trustedAudio,
    ]);
  });

  test("restores the exact stored row when a continuation echoes a neutral unknown-part marker", async () => {
    const id = chatMessageId("msg_future_continuation");
    const stored = {
      version: 3,
      data: [
        { type: "text", content: "Stored answer", later: "future-field" },
        { type: "citation", note: "future-part" },
      ],
    };
    const persistedMessage = {
      role: "assistant" as const,
      content: asTestRaw<PersistedChatMessageContentV3>(
        decodeStoredChatContent(stored),
      ),
    };
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          { type: "text", content: "Forged client text" },
          {
            type: "activity",
            activityType: UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE,
            content: {},
          },
        ],
      },
      persistedMessage,
      safeDb: noDbReads,
      threadId: chatThreadId("thread_future_continuation"),
      tools: noTools,
      userId: userId("user_future_continuation"),
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.parts.at(0)).toEqual({
      type: "text",
      content: "Stored answer",
    });
    expect(
      encodeStoredChatContent(
        chatMessageContentFromMessage(result.value.message),
      ),
    ).toEqual(stored);
  });

  test("rebuilds assistant continuations from persisted content and validated transitions", async () => {
    const id = chatMessageId("msg_immutable_continuation");
    const completedAskUserCall = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "ask-user-complete",
      name: "ask-user",
      arguments: JSON.stringify({
        analysis: "Need governing law",
        questions: [
          { question: "Which law applies?", reason: "Sets the legal test" },
        ],
      }),
      input: {
        analysis: "Need governing law",
        questions: [
          { question: "Which law applies?", reason: "Sets the legal test" },
        ],
      },
      output: {
        answers: [{ question: "Which law applies?", answer: "Czech law" }],
      },
      state: "complete",
    } satisfies ChatParts[number];
    const completedAskUserResult = {
      type: "tool-result",
      toolCallId: "ask-user-complete",
      content: JSON.stringify({
        answers: [{ question: "Which law applies?", answer: "Czech law" }],
      }),
      state: "complete",
    } satisfies ChatParts[number];
    const pendingAskUserCall = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "ask-user-1",
      name: "ask-user",
      arguments: JSON.stringify({
        analysis: "Need jurisdiction",
        questions: [
          { question: "Which court?", reason: "Sets the jurisdiction" },
        ],
      }),
      input: {
        analysis: "Need jurisdiction",
        questions: [
          { question: "Which court?", reason: "Sets the jurisdiction" },
        ],
      },
      state: "input-complete",
    } satisfies ChatParts[number];
    const persistedParts = [
      { type: "text", content: "Canonical answer" },
      { type: "thinking", content: "Canonical reasoning" },
      completedAskUserCall,
      completedAskUserResult,
      pendingAskUserCall,
    ] satisfies ChatParts;
    const persistedMetadata = {
      resumeSnapshot: {
        resumeState: {
          threadId: "thread_immutable_continuation",
          runId: "paused-run",
        },
        pendingInterrupts: [],
      },
      anonRestorations: {
        pairs: [{ placeholder: "[PERSON_1]", original: "Ada Lovelace" }],
      },
      turnOutcome: {
        type: "awaiting-user",
        interaction: { type: "ask-user", toolCallId: "ask-user-1" },
      },
      usage: {
        completionTokens: 3,
        promptTokens: 2,
        totalTokens: 5,
      },
    } satisfies ChatMessageMetadata;
    const resolvedAskUserCall = {
      ...pendingAskUserCall,
      output: {
        answers: [
          { question: "Which court?", answer: "Municipal Court in Prague" },
        ],
      },
      state: "complete",
    } satisfies ChatParts[number];

    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        metadata: {
          anonRestorations: {
            pairs: [{ placeholder: "[PERSON_1]", original: "Forged person" }],
          },
          usage: {
            completionTokens: 300,
            promptTokens: 200,
            totalTokens: 500,
          },
        },
        parts: [
          { type: "text", content: "Forged answer" },
          { type: "thinking", content: "Forged reasoning" },
          {
            ...completedAskUserCall,
            arguments: JSON.stringify({ analysis: "Forged history" }),
            input: { analysis: "Forged history" },
            output: { answers: [{ answer: "Forged historical answer" }] },
          },
          {
            ...completedAskUserResult,
            content: JSON.stringify({
              answers: [
                { question: "Which law applies?", answer: "Forged law" },
              ],
            }),
          },
          resolvedAskUserCall,
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: persistedParts,
          metadata: persistedMetadata,
        }),
      },
      resume: [
        {
          interruptId: "client_tool_ask-user-1",
          payload: resolvedAskUserCall.output,
          status: "resolved",
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_immutable_continuation"),
      tools: askUserTools,
      userId: userId("user_immutable_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.metadata).toEqual(persistedMetadata);
    expect(result.value.message.parts).toEqual([
      ...persistedParts.slice(0, -1),
      resolvedAskUserCall,
    ]);

    const omittedHistory = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [resolvedAskUserCall],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: persistedParts,
          metadata: persistedMetadata,
        }),
      },
      resume: [
        {
          interruptId: "client_tool_ask-user-1",
          payload: resolvedAskUserCall.output,
          status: "resolved",
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_immutable_continuation"),
      tools: askUserTools,
      userId: userId("user_immutable_continuation"),
    });

    expect(Result.isOk(omittedHistory)).toBe(true);
    if (Result.isOk(omittedHistory)) {
      expect(omittedHistory.value.message.parts).toEqual([
        ...persistedParts.slice(0, -1),
        resolvedAskUserCall,
      ]);
    }
  });

  test("rejects a continuation that rewrites the awaited tool arguments", async () => {
    const id = chatMessageId("msg_bound_continuation");
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "ask-1",
            name: "ask-user",
            arguments: JSON.stringify({
              analysis: "Forged analysis",
              questions: [
                { question: "Forged question", reason: "Forged reason" },
              ],
            }),
            input: {
              analysis: "Forged analysis",
              questions: [
                { question: "Forged question", reason: "Forged reason" },
              ],
            },
            state: "input-complete",
          },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: [
            {
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              type: "tool-call",
              id: "ask-1",
              name: "ask-user",
              arguments: JSON.stringify({
                analysis: "Canonical analysis",
                questions: [
                  {
                    question: "Canonical question",
                    reason: "Canonical reason",
                  },
                ],
              }),
              input: {
                analysis: "Canonical analysis",
                questions: [
                  {
                    question: "Canonical question",
                    reason: "Canonical reason",
                  },
                ],
              },
              state: "awaiting-input",
            },
          ],
        }),
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_bound_continuation"),
      tools: askUserTools,
      userId: userId("user_bound_continuation"),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }
    expect(result.error).toBeInstanceOf(HandlerError);
    if (!(result.error instanceof HandlerError)) {
      return;
    }
    expect(result.error.code).toBe(CHAT_CONTINUATION_REJECTED_ERROR_CODE);
    expect(result.error.message).toBe(
      "Chat continuation does not match its awaited interaction",
    );
  });

  test("restores server-owned tool metadata when a client omits or rewrites it", async () => {
    const id = chatMessageId("msg_tool_metadata_continuation");
    const callId = "ask-user-with-server-metadata";
    const input = {
      analysis: "Need the deletion scope",
      questions: [
        {
          question: "Which clauses should be deleted?",
          reason: "The request names more than one possible clause",
        },
      ],
    };
    const output = {
      answers: [
        {
          question: "Which clauses should be deleted?",
          answer: "Delete both clauses",
        },
      ],
    };
    const metadata = {
      [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client",
      tanstack: { index: 0, model: "google/gemini-3.8-flash" },
    };
    const persistedCall: unknown = {
      type: "tool-call",
      approval: { id: engineApprovalId(callId), needsApproval: true },
      id: callId,
      name: "ask-user",
      arguments: JSON.stringify(input),
      input,
      metadata,
      state: "input-complete",
    };
    if (!isChatPart(persistedCall) || persistedCall.type !== "tool-call") {
      throw new Error("The regression fixture is not a valid tool call");
    }
    const persistedContent = chatMessageContentFromMessage(
      toPersistableChatMessage({
        id,
        role: "assistant",
        parts: [persistedCall],
      }),
    );

    const clientMetadataCases = [
      undefined,
      { tanstack: { index: 99, model: "client-controlled" } },
    ];
    for (const clientMetadata of clientMetadataCases) {
      const clientCall: unknown = {
        type: "tool-call",
        id: callId,
        name: "ask-user",
        arguments: JSON.stringify(input),
        input,
        output,
        state: "complete",
        ...(clientMetadata === undefined ? {} : { metadata: clientMetadata }),
      };
      if (!isChatPart(clientCall) || clientCall.type !== "tool-call") {
        throw new Error("The client fixture is not a valid tool call");
      }
      const result = await validateMessageWithPersistence({
        refRegistry: createChatRefRegistry(),
        message: {
          id,
          role: "assistant",
          parts: [
            clientCall,
            {
              type: "tool-result",
              toolCallId: callId,
              content: JSON.stringify(output),
              state: "complete",
            },
          ],
        },
        persistedMessage: { role: "assistant", content: persistedContent },
        resume: [
          {
            interruptId: `client_tool_${callId}`,
            payload: output,
            status: "resolved",
          },
        ],
        safeDb: noDbReads,
        threadId: chatThreadId("thread_tool_metadata_continuation"),
        tools: askUserTools,
        userId: userId("user_tool_metadata_continuation"),
      });

      expect(Result.isOk(result)).toBe(true);
      if (Result.isOk(result)) {
        const transitionedCall = result.value.message.parts.at(0);
        expect(transitionedCall).toMatchObject({ metadata });
        expect(transitionedCall).not.toHaveProperty("approval");
      }
    }
  });

  test("accepts a client-tool continuation that echoes the provider's raw arguments", async () => {
    const id = chatMessageId("msg_suggest_changes_continuation");
    const callId = "call_suggest_changes";
    // OpenAI-style strict tool schemas force every property into `required`
    // and widen optionals with `null`, so this is what the model streams.
    const rawArguments = JSON.stringify({
      documentVersion: null,
      operations: [
        {
          type: "deleteBlock",
          blockId: "b_42",
          severity: "medium",
          area: "Profiling",
          comment: null,
          moveId: null,
          precondition: null,
        },
      ],
    });
    // What the adapter hands the server on TOOL_CALL_END: the same call with
    // the provider-synthesized nulls undone.
    const canonicalInput = {
      operations: [
        {
          type: "deleteBlock",
          blockId: "b_42",
          severity: "medium",
          area: "Profiling",
        },
      ],
    };
    const output = {
      ok: true,
      result: {
        version: 1,
        applied: [],
        queued: [{ id: "op-1" }],
        skipped: [],
        issues: [],
        receipts: [],
        normalizations: [],
      },
    };
    const persistedContent = chatMessageContentFromMessage(
      toPersistableChatMessage({
        id,
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: callId,
            name: "suggest_changes",
            arguments: rawArguments,
            input: canonicalInput,
            state: "input-complete",
          },
        ],
      }),
    );

    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        // TanStack rebuilds the call from MESSAGES_SNAPSHOT, which carries the
        // provider's raw `arguments` string and re-parses `input` from it.
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: callId,
            name: "suggest_changes",
            arguments: rawArguments,
            input: JSON.parse(rawArguments),
            output,
            state: "complete",
          },
          {
            type: "tool-result",
            toolCallId: callId,
            content: JSON.stringify(output),
            state: "complete",
          },
        ],
      },
      persistedMessage: { role: "assistant", content: persistedContent },
      resume: [
        {
          interruptId: `client_tool_${callId}`,
          payload: output,
          status: "resolved",
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_suggest_changes_continuation"),
      tools: suggestChangesTools,
      userId: userId("user_suggest_changes_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
  });

  // Resuming an approval hands an approved client call to the client, which
  // answers it with the call's result. Nothing else answers an approved call.
  test.each([
    { approved: true, executor: "client", accepted: true },
    { approved: true, executor: "server", accepted: false },
    { approved: false, executor: "client", accepted: false },
  ] as const)(
    "the client answers an approved call only when it runs it ($executor, approved: $approved)",
    async ({ accepted, approved, executor }) => {
      const id = chatMessageId("msg_approved_client_call");
      const callId = "call_approved_note";
      const input = { note: null, query: "NDA" };
      const output = { ok: true };
      const approvedCall = {
        approval: {
          approved,
          id: engineApprovalId(callId),
          needsApproval: true,
        },
        arguments: JSON.stringify(input),
        id: callId,
        input,
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: executor },
        name: "mcp__external__set_note",
        state: "approval-responded",
        type: "tool-call",
      } satisfies ChatParts[number];
      const result = await validateMessageWithPersistence({
        refRegistry: createChatRefRegistry(),
        message: {
          id,
          role: "assistant",
          parts: [
            { ...approvedCall, output, state: "complete" },
            {
              type: "tool-result",
              toolCallId: callId,
              content: JSON.stringify(output),
              state: "complete",
            },
          ],
        },
        persistedMessage: {
          role: "assistant",
          content: chatMessageContentFromMessage(
            toPersistableChatMessage({
              id,
              role: "assistant",
              parts: [approvedCall],
            }),
          ),
        },
        resume: [
          {
            interruptId: `client_tool_${callId}`,
            payload: output,
            status: "resolved",
          },
        ],
        safeDb: noDbReads,
        threadId: chatThreadId("thread_approved_client_call"),
        tools: noteTools,
        userId: userId("user_approved_client_call"),
      });

      expect(Result.isOk(result)).toBe(accepted);
      if (Result.isOk(result)) {
        expect(result.value.message.parts.at(0)).toMatchObject({
          approval: approvedCall.approval,
          output,
          state: "complete",
        });
      }
    },
  );

  describe("a continuation's input is folded by its tool's schema", () => {
    const continueSetNote = async ({
      canonicalInput,
      echoedInput,
      tools = noteTools,
    }: {
      canonicalInput: Record<string, unknown>;
      echoedInput: Record<string, unknown>;
      tools?: ChatToolMap;
    }) => {
      const id = chatMessageId("msg_set_note_continuation");
      const callId = "call_set_note";
      const output = { ok: true };
      const persistedContent = chatMessageContentFromMessage(
        toPersistableChatMessage({
          id,
          role: "assistant",
          parts: [
            {
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              type: "tool-call",
              id: callId,
              name: "mcp__external__set_note",
              arguments: JSON.stringify(canonicalInput),
              input: canonicalInput,
              state: "input-complete",
            },
          ],
        }),
      );
      return await validateMessageWithPersistence({
        refRegistry: createChatRefRegistry(),
        message: {
          id,
          role: "assistant",
          parts: [
            {
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              type: "tool-call",
              id: callId,
              name: "mcp__external__set_note",
              arguments: JSON.stringify(echoedInput),
              input: echoedInput,
              output,
              state: "complete",
            },
            {
              type: "tool-result",
              toolCallId: callId,
              content: JSON.stringify(output),
              state: "complete",
            },
          ],
        },
        persistedMessage: { role: "assistant", content: persistedContent },
        resume: [
          {
            interruptId: `client_tool_${callId}`,
            payload: output,
            status: "resolved",
          },
        ],
        safeDb: noDbReads,
        threadId: chatThreadId("thread_set_note_continuation"),
        tools,
        userId: userId("user_set_note_continuation"),
      });
    };

    const parsedRecord = (text: string): Record<string, unknown> => {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) {
        throw new Error("The fixture text must spell a JSON object");
      }
      return parsed;
    };

    // `JSON.parse` keeps `__proto__` as an own key; folding must too, with
    // the tool's schema and without one (a tool this request does not
    // register).
    for (const [label, tools] of [
      ["with its schema", noteTools],
      ["without a registered schema", {}],
    ] as const) {
      test(`an own __proto__ key is a changed call ${label}`, async () => {
        for (const [canonicalText, echoedText] of [
          ['{"a":1}', '{"a":1,"__proto__":{"x":1}}'],
          ['{"a":1,"__proto__":{"x":1}}', '{"a":1}'],
        ] as const) {
          const result = await continueSetNote({
            canonicalInput: parsedRecord(canonicalText),
            echoedInput: parsedRecord(echoedText),
            tools,
          });

          if (Result.isOk(result)) {
            throw new Error("expected the changed call to be refused");
          }
          expect(result.error.message).toBe(
            "Chat continuation does not match its awaited interaction",
          );
        }
      });
    }

    test("a null a nullable field holds is the same call when echoed", async () => {
      const input = { note: null, query: "scope" };
      const result = await continueSetNote({
        canonicalInput: input,
        echoedInput: input,
      });

      expect(Result.isOk(result)).toBe(true);
    });

    test("dropping a null a nullable field holds is a changed call", async () => {
      const result = await continueSetNote({
        canonicalInput: { note: null, query: "scope" },
        echoedInput: { query: "scope" },
      });

      if (Result.isOk(result)) {
        throw new Error("expected the changed call to be refused");
      }
      expect(result.error.message).toBe(
        "Chat continuation does not match its awaited interaction",
      );
    });

    test("a null the field refuses still reads as absent", async () => {
      const result = await continueSetNote({
        canonicalInput: { note: "kept", query: "scope" },
        echoedInput: { label: null, note: "kept", query: "scope" },
      });

      expect(Result.isOk(result)).toBe(true);
    });
  });

  test("a refused call without a parsed input keeps none through a continuation", async () => {
    const id = chatMessageId("msg_unparsed_call_continuation");
    const refused = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "refused-1",
      name: "mcp__external__create_document",
      arguments: '{"name":"First',
      output: { error: "The call's input is not valid" },
      state: "error",
    } as const;
    const refusedResult = {
      type: "tool-result",
      toolCallId: "refused-1",
      content: JSON.stringify({ error: "The call's input is not valid" }),
      error: "The call's input is not valid",
      state: "error",
    } as const;
    const asked = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      approval: { id: engineApprovalId("approval-1"), needsApproval: true },
      id: "approval-1",
      name: "create-document",
      arguments: JSON.stringify({ name: "First", source: "First source" }),
      input: { name: "First", source: "First source" },
      state: "approval-requested",
    } as const;

    const accepted = await validateMessageWithPersistence({
      message: {
        id,
        role: "assistant",
        parts: [
          refused,
          refusedResult,
          {
            ...asked,
            approval: { ...asked.approval, approved: true },
            state: "approval-responded",
          },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: [refused, refusedResult, asked],
        }),
      },
      refRegistry: createChatRefRegistry(),
      resume: [
        {
          interruptId: "approval_approval-1",
          payload: { approved: true },
          status: "resolved",
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_unparsed_call_continuation"),
      tools: createDocumentTools,
      userId: userId("user_unparsed_call_continuation"),
    });

    const call = accepted.unwrap().message.parts.at(0) ?? {};
    expect(call).toMatchObject({ id: "refused-1", state: "error" });
    expect(Object.hasOwn(call, "input")).toBe(false);
  });

  test("allows only an unchanged second pending approval to continue", async () => {
    const id = chatMessageId("msg_second_approval_continuation");
    const canonicalParts = [
      {
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        type: "tool-call",
        approval: { id: engineApprovalId("approval-1"), needsApproval: true },
        id: "approval-1",
        name: "create-document",
        arguments: JSON.stringify({ name: "First", source: "First source" }),
        input: { name: "First", source: "First source" },
        state: "approval-requested",
      },
      {
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        type: "tool-call",
        approval: { id: engineApprovalId("approval-2"), needsApproval: true },
        id: "approval-2",
        name: "create-document",
        arguments: JSON.stringify({ name: "Second", source: "Second source" }),
        input: { name: "Second", source: "Second source" },
        state: "approval-requested",
      },
    ] as const;
    const persistedMessage = {
      role: "assistant" as const,
      content: toPersistedChatMessageContentV3({ data: [...canonicalParts] }),
    };
    const continuationParts = [
      canonicalParts[0],
      {
        ...canonicalParts[1],
        approval: { ...canonicalParts[1].approval, approved: true },
        state: "approval-responded" as const,
      },
    ];
    const sharedProps = {
      persistedMessage,
      safeDb: noDbReads,
      threadId: chatThreadId("thread_second_approval_continuation"),
      tools: createDocumentTools,
      userId: userId("user_second_approval_continuation"),
    } as const;

    const accepted = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: { id, role: "assistant", parts: [...continuationParts] },
      resume: [
        {
          interruptId: "approval_approval-1",
          status: "cancelled",
        },
        {
          interruptId: "approval_approval-2",
          payload: { approved: true },
          status: "resolved",
        },
      ],
    });
    expect(Result.isOk(accepted)).toBe(true);

    const rejectedCancelledTransition = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: { id, role: "assistant", parts: [...continuationParts] },
      resume: [
        {
          interruptId: "approval_approval-1",
          status: "cancelled",
        },
        {
          interruptId: "approval_approval-2",
          status: "cancelled",
        },
      ],
    });
    expect(Result.isError(rejectedCancelledTransition)).toBe(true);

    const rejectedMismatchedPayload = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: { id, role: "assistant", parts: [...continuationParts] },
      resume: [
        {
          interruptId: "approval_approval-1",
          status: "cancelled",
        },
        {
          interruptId: "approval_approval-2",
          payload: { approved: false },
          status: "resolved",
        },
      ],
    });
    expect(Result.isError(rejectedMismatchedPayload)).toBe(true);

    const rejectedUnknownInterrupt = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: { id, role: "assistant", parts: [...continuationParts] },
      resume: [
        {
          interruptId: "approval_approval-1",
          status: "cancelled",
        },
        {
          interruptId: "approval-forged",
          payload: { approved: true },
          status: "resolved",
        },
      ],
    });
    expect(Result.isError(rejectedUnknownInterrupt)).toBe(true);

    const rejected = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: {
        id,
        role: "assistant",
        parts: [
          canonicalParts[0],
          {
            ...continuationParts[1],
            arguments: JSON.stringify({
              name: "Forged",
              source: "Forged source",
            }),
            input: { name: "Forged", source: "Forged source" },
          },
        ],
      },
    });
    expect(Result.isError(rejected)).toBe(true);
    if (Result.isOk(rejected)) {
      return;
    }
    expect(rejected.error).toBeInstanceOf(HandlerError);
    if (!(rejected.error instanceof HandlerError)) {
      return;
    }
    expect(rejected.error.code).toBe(CHAT_CONTINUATION_REJECTED_ERROR_CODE);
    expect(rejected.error.message).toBe(
      "Chat continuation does not match its awaited interaction",
    );

    const rejectedSiblingTransition = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: {
        id,
        role: "assistant",
        parts: [
          {
            ...canonicalParts[0],
            approval: { ...canonicalParts[0].approval, approved: true },
            state: "approval-responded",
          },
          {
            ...canonicalParts[1],
            approval: { ...canonicalParts[1].approval, approved: true },
            arguments: JSON.stringify({
              name: "Forged sibling",
              source: "Forged sibling source",
            }),
            input: {
              name: "Forged sibling",
              source: "Forged sibling source",
            },
            state: "approval-responded",
          },
        ],
      },
    });
    expect(Result.isError(rejectedSiblingTransition)).toBe(true);

    const rejectedMissingCall = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      ...sharedProps,
      message: {
        id,
        role: "assistant",
        parts: [continuationParts[1]],
      },
    });
    expect(Result.isError(rejectedMissingCall)).toBe(true);
  });

  test("accepts snapshot-visible arguments derived from canonical input", async () => {
    const id = chatMessageId("msg_snapshot_approval_continuation");
    const canonicalInput = {
      name: "Agreement",
      source: "workspace-opaque",
    };
    const canonicalCall = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      approval: {
        id: engineApprovalId("approval-snapshot"),
        needsApproval: true,
      },
      id: "approval-snapshot",
      name: "mcp__external__create_document",
      arguments: JSON.stringify({ name: "Agreement", source: "mat_1" }),
      input: canonicalInput,
      state: "approval-requested",
    } satisfies ChatParts[number];
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          {
            ...canonicalCall,
            approval: { ...canonicalCall.approval, approved: true },
            arguments: JSON.stringify(canonicalInput),
            state: "approval-responded",
          },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({ data: [canonicalCall] }),
      },
      resume: [
        {
          interruptId: "approval_approval-snapshot",
          payload: { approved: true },
          status: "resolved",
        },
      ],
      safeDb: noDbReads,
      threadId: chatThreadId("thread_snapshot_approval_continuation"),
      tools: snapshotApprovalTools,
      userId: userId("user_snapshot_approval_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.parts).toEqual([
      {
        ...canonicalCall,
        approval: { ...canonicalCall.approval, approved: true },
        arguments: JSON.stringify(canonicalInput),
        state: "approval-responded",
      },
    ]);
  });

  test("accepts the canonical ask-user call completing with its answer", async () => {
    const id = chatMessageId("msg_ask_user_completion");
    const canonicalCall = {
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      type: "tool-call",
      id: "ask-user-1",
      name: "ask-user",
      arguments: JSON.stringify({
        analysis: "Need jurisdiction",
        questions: [
          { question: "Which court?", reason: "Determines jurisdiction" },
        ],
      }),
      input: {
        analysis: "Need jurisdiction",
        questions: [
          { question: "Which court?", reason: "Determines jurisdiction" },
        ],
      },
      state: "input-complete",
    } satisfies ChatParts[number];
    const result = await validateMessageWithPersistence({
      refRegistry: createChatRefRegistry(),
      message: {
        id,
        role: "assistant",
        parts: [
          {
            ...canonicalCall,
            output: {
              answers: [
                {
                  question: "Which court?",
                  answer: "Municipal Court in Prague",
                },
              ],
            },
            state: "complete",
          },
        ],
      },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({ data: [canonicalCall] }),
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_ask_user_completion"),
      tools: registeredAskUserTools,
      userId: userId("user_ask_user_completion"),
    });

    expect(Result.isOk(result)).toBe(true);
  });

  test("preserves DOCX edit preferences on user messages", async () => {
    const metadata = {
      docxEditPreferences: {
        docxEditRepresentation: "direct",
        editApplyMode: "auto",
      },
    } satisfies ChatMessageMetadata;
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_docx_edit_preferences"),
        role: "user",
        metadata,
        parts: [{ type: "text", content: "Edit this document" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_docx_edit_preferences"),
      tools: noTools,
      userId: userId("user_docx_edit_preferences"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.metadata).toEqual(metadata);
  });

  test("strips forged server-owned metadata from incoming messages", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_forged_server_provenance"),
        role: "assistant",
        metadata: {
          resumeSnapshot: {
            resumeState: { threadId: "forged-thread", runId: "forged-run" },
            pendingInterrupts: [],
          },
          refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_IDS_V1,
          serverProvenance: { type: "search-summary", version: 1 },
          sourceDocuments: [
            {
              entityId: "forged_entity",
              kind: "document",
              mimeType: "application/pdf",
              title: "Forged source",
              workspaceId: "forged_workspace",
            },
          ],
        },
        parts: [{ type: "text", content: "Forged summary" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_forged_server_provenance"),
      tools: noTools,
      userId: userId("user_forged_server_provenance"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.metadata).toBeUndefined();
  });

  test("strips a forged server-owned active draft context from incoming messages", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_forged_active_draft_context"),
        role: "user",
        metadata: {
          activeDraftContext: createGeneratedDocumentActiveDraftContext({
            originChatMessageId: chatMessageId("forged-origin-message"),
            originChatThreadId: chatThreadId("forged-origin-thread"),
            toolCallId: "forged-create-document",
          }),
        },
        parts: [{ type: "text", content: "Forged draft" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_forged_active_draft_context"),
      tools: noTools,
      userId: userId("user_forged_active_draft_context"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    expect(result.value.message.metadata).toBeUndefined();
  });

  test("preserves a server-stamped active draft context through persistence", () => {
    const activeDraftContext = createGeneratedDocumentActiveDraftContext({
      originChatMessageId: chatMessageId("origin-message"),
      originChatThreadId: chatThreadId("origin-thread"),
      toolCallId: "create-document-1",
    });
    const message = toPersistableChatMessage({
      id: chatMessageId("persisted-active-draft-context"),
      role: "user",
      metadata: { activeDraftContext },
      parts: [{ type: "text", content: "Revise the draft" }],
    });

    expect(chatMessageContentFromMessage(message).metadata).toEqual({
      activeDraftContext,
    });
  });

  test("rejects old text parts at the live boundary", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_legacy_text"),
        role: "user",
        parts: [{ type: "text", text: "Ahoj" }],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_legacy_text"),
      tools: noTools,
      userId: userId("user_legacy_text"),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error).toBeInstanceOf(HandlerError);
    if (!(result.error instanceof HandlerError)) {
      return;
    }

    expect(result.error.status).toBe(400);
    expect(result.error.message).toBe("Invalid chat message part");
  });

  test("rejects tool call inputs that fail the tool schema", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_invalid_tool_input"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: 123 }),
            input: { query: 123 },
            state: "input-complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_invalid_tool_input"),
      tools: searchTools,
      userId: userId("user_invalid_tool_input"),
    });

    expectInvalidChatMessage(result);
  });

  test("rejects tool calls whose input disagrees with arguments", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_mismatched_tool_input"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "different" },
            state: "input-complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_mismatched_tool_input"),
      tools: searchTools,
      userId: userId("user_mismatched_tool_input"),
    });

    expectInvalidChatMessage(result);
  });

  test("accepts an input-complete tool call that carries only arguments", async () => {
    // TanStack may send a valid `arguments` string without `input`. The live
    // boundary accepts that wire shape and returns canonical parsed input.
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_arguments_only_tool_call"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            state: "input-complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_arguments_only_tool_call"),
      tools: searchTools,
      userId: userId("user_arguments_only_tool_call"),
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    const part = result.value.message.parts.at(0);
    expect(part?.type).toBe("tool-call");
    if (part?.type !== "tool-call") {
      return;
    }
    expect(part.input).toEqual({ query: "contract" });
  });

  test("rejects an input-complete tool call whose arguments fail the tool schema", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_arguments_only_invalid"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: 123 }),
            state: "input-complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_arguments_only_invalid"),
      tools: searchTools,
      userId: userId("user_arguments_only_invalid"),
    });

    expectInvalidChatMessage(result);
  });

  test("rejects tool call outputs that fail the tool schema", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_invalid_tool_output"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "contract" },
            output: { text: 123 },
            state: "complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_invalid_tool_output"),
      tools: searchTools,
      userId: userId("user_invalid_tool_output"),
    });

    expectInvalidChatMessage(result);
  });

  test("accepts a failed tool call and its error result during continuation", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_failed_tool_continuation"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "contract" },
            output: { error: "Search is temporarily unavailable" },
            state: "error",
          },
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            content: "null",
            error: "Search is temporarily unavailable",
            state: "error",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_failed_tool_continuation"),
      tools: searchTools,
      userId: userId("user_failed_tool_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
  });

  test("round-trips TanStack's persisted server-tool error result", async () => {
    const error = "Search is temporarily unavailable";
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_server_tool_error_continuation"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "contract" },
            output: { error },
            state: "error",
          },
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            content: JSON.stringify({ error }),
            error,
            state: "error",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_server_tool_error_continuation"),
      tools: searchTools,
      userId: userId("user_server_tool_error_continuation"),
    });

    expect(Result.isOk(result)).toBe(true);
  });

  test("keeps how an approved call that was not made ended", async () => {
    const error = "This call was not made";
    const ended = { ended: "not-started", error } as const;
    const withContent = async (content: unknown) =>
      await validateMessage({
        message: {
          id: chatMessageId("msg_call_not_made"),
          role: "assistant",
          parts: [
            {
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              type: "tool-call",
              id: "tool-call-1",
              name: "search-documents",
              arguments: JSON.stringify({ query: "contract" }),
              input: { query: "contract" },
              output: ended,
              state: "error",
            },
            {
              type: "tool-result",
              toolCallId: "tool-call-1",
              content: JSON.stringify(content),
              error,
              state: "error",
            },
          ],
        },
        safeDb: noDbReads,
        threadId: chatThreadId("thread_call_not_made"),
        tools: searchTools,
        userId: userId("user_call_not_made"),
      });

    const kept = Result.unwrap(await withContent(ended));
    expect(kept.message.parts.at(0)).toMatchObject({
      output: ended,
      state: "error",
    });
    for (const other of [
      { ...ended, error: "Another error" },
      { ...ended, ended: "completed" },
      { ...ended, note: "more" },
    ]) {
      expect(Result.isError(await withContent(other))).toBe(true);
    }
  });

  const snapshotDenial = {
    id: chatMessageId("msg_snapshot_denial"),
    role: "assistant",
    parts: [
      {
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        type: "tool-call",
        id: "tool-call-1",
        name: "mcp__external__create_document",
        arguments: JSON.stringify({ name: "Draft", source: "Text" }),
        input: { name: "Draft", source: "Text" },
        output: { approved: false, message: "Action declined" },
        state: "error",
        approval: {
          id: engineApprovalId("tool-call-1"),
          needsApproval: true,
          approved: false,
        },
      },
      {
        type: "tool-result",
        toolCallId: "tool-call-1",
        content: JSON.stringify({
          approved: false,
          message: "Action declined",
        }),
        outcome: "denied",
        state: "error",
      },
    ],
  } as const satisfies ChatMessage;

  test("accepts a matching snapshot decision", () => {
    const result = validateToolCallParts({
      message: snapshotDenial,
      tools: snapshotApprovalTools,
    });
    expect(Result.isOk(result)).toBe(true);
  });

  test("rejects a snapshot decision without a matching approval", () => {
    const [call, result] = snapshotDenial.parts;
    expect(
      Result.isOk(
        validateToolCallParts({
          message: {
            ...snapshotDenial,
            parts: [
              { ...call, approval: { ...call.approval, approved: true } },
              result,
            ],
          },
          tools: snapshotApprovalTools,
        }),
      ),
    ).toBe(false);
  });

  test("rejects a snapshot decision without a denial outcome", () => {
    const [call, result] = snapshotDenial.parts;
    expect(
      Result.isOk(
        validateToolCallParts({
          message: {
            ...snapshotDenial,
            parts: [call, { ...result, outcome: "cancelled" }],
          },
          tools: snapshotApprovalTools,
        }),
      ),
    ).toBe(false);
  });

  test("rejects a malformed snapshot decision", () => {
    const [call, result] = snapshotDenial.parts;
    expect(
      Result.isOk(
        validateToolCallParts({
          message: {
            ...snapshotDenial,
            parts: [
              call,
              { ...result, content: JSON.stringify({ approved: false }) },
            ],
          },
          tools: snapshotApprovalTools,
        }),
      ),
    ).toBe(false);
  });

  test("rejects a snapshot decision that disagrees with the call output", () => {
    const [call, result] = snapshotDenial.parts;
    expect(
      Result.isOk(
        validateToolCallParts({
          message: {
            ...snapshotDenial,
            parts: [
              call,
              {
                ...result,
                content: JSON.stringify({
                  approved: false,
                  message: "Different decision",
                }),
              },
            ],
          },
          tools: snapshotApprovalTools,
        }),
      ),
    ).toBe(false);
  });

  test("rejects a snapshot decision that disagrees with the result error", () => {
    const [call, result] = snapshotDenial.parts;
    expect(
      Result.isOk(
        validateToolCallParts({
          message: {
            ...snapshotDenial,
            parts: [call, { ...result, error: "Different decision" }],
          },
          tools: snapshotApprovalTools,
        }),
      ),
    ).toBe(false);
  });

  test("rejects a malformed failed tool-call output", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_malformed_failed_tool"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            output: { error: 123 },
            state: "error",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_malformed_failed_tool"),
      tools: searchTools,
      userId: userId("user_malformed_failed_tool"),
    });

    expectInvalidChatMessage(result);
  });

  test.each([
    [
      "input the tool's schema rejects",
      "search-documents",
      '{"query":123}',
      { input: { query: 123 } },
    ],
    ["arguments that are not JSON", "search-documents", '{"query":', {}],
    ["arguments that are a JSON primitive", "search-documents", "42", {}],
    [
      "rejected input spaced unlike its JSON",
      "search-documents",
      '{ "query": 123 }',
      { input: { query: 123 } },
    ],
    [
      "a tool the run does not register",
      "made-up-tool",
      '{"query":"contract"}',
      { input: { query: "contract" } },
    ],
  ] as const)(
    "keeps a call the engine answered with an error for %s, as the model sent it",
    (_label, name, sentArguments, stored) => {
      const error = "Input validation failed";
      const sentCall: unknown = {
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        type: "tool-call",
        id: "tool-call-1",
        name,
        arguments: sentArguments,
        output: { error },
        state: "error",
      };
      const result = validateToolCallParts({
        message: {
          id: chatMessageId("msg_rejected_tool_input"),
          role: "assistant",
          parts: [
            isChatPart(sentCall)
              ? sentCall
              : expect.unreachable("The sent call must be a chat part"),
            {
              type: "tool-result",
              toolCallId: "tool-call-1",
              content: JSON.stringify({ error }),
              error,
              state: "error",
            },
          ],
        },
        tools: searchTools,
      });
      const parts = Result.isOk(result)
        ? result.value
        : expect.unreachable(result.error.message);
      // A name outside the registered catalog is not a typed chat part, so
      // the stored calls are compared as plain values.
      const expected: unknown = {
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        type: "tool-call",
        id: "tool-call-1",
        name,
        arguments: sentArguments,
        ...stored,
        output: { error },
        state: "error",
      };
      const validatedCall: unknown = parts[0];
      expect(validatedCall).toEqual(expected);

      // Stored and read back, the call still says what the model sent.
      const message = toPersistableChatMessage({
        id: chatMessageId("msg_rejected_tool_input"),
        role: "assistant",
        parts,
      });
      const content = chatMessageContentFromMessage(message);
      if (sentArguments === '{ "query": 123 }') {
        // The parsed view must not erase the provider's noncanonical bytes.
        expect(content.data[0]).toMatchObject({
          input: {
            status: "parsed",
            value: { query: 123 },
            rawArguments: sentArguments,
          },
        });
      }
      const reloadedCall: unknown = chatMessageFromPersisted({
        content,
        id: message.id,
        role: message.role,
      }).parts[0];
      expect(reloadedCall).toEqual(expected);
    },
  );

  test("accepts tool results that match the paired tool output", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_valid_tool_result"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "contract" },
            output: { text: "Found contract" },
            state: "complete",
          },
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            content: JSON.stringify({ text: "Found contract" }),
            state: "complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_valid_tool_result"),
      tools: searchTools,
      userId: userId("user_valid_tool_result"),
    });

    expect(Result.isOk(result)).toBe(true);
  });

  test("rejects tool results without a paired tool call", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_unpaired_tool_result"),
        role: "assistant",
        parts: [
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            content: JSON.stringify({ text: "Found contract" }),
            state: "complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_unpaired_tool_result"),
      tools: searchTools,
      userId: userId("user_unpaired_tool_result"),
    });

    expectInvalidChatMessage(result);
  });

  test("rejects tool results that fail the paired tool output schema", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_invalid_tool_result"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "contract" },
            output: { text: "Found contract" },
            state: "complete",
          },
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            content: JSON.stringify({ text: 123 }),
            state: "complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_invalid_tool_result"),
      tools: searchTools,
      userId: userId("user_invalid_tool_result"),
    });

    expectInvalidChatMessage(result);
  });

  test("rejects tool results that disagree with the paired tool output", async () => {
    const result = await validateMessage({
      message: {
        id: chatMessageId("msg_mismatched_tool_result"),
        role: "assistant",
        parts: [
          {
            metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
            type: "tool-call",
            id: "tool-call-1",
            name: "search-documents",
            arguments: JSON.stringify({ query: "contract" }),
            input: { query: "contract" },
            output: { text: "Found contract" },
            state: "complete",
          },
          {
            type: "tool-result",
            toolCallId: "tool-call-1",
            content: JSON.stringify({ text: "Different result" }),
            state: "complete",
          },
        ],
      },
      safeDb: noDbReads,
      threadId: chatThreadId("thread_mismatched_tool_result"),
      tools: searchTools,
      userId: userId("user_mismatched_tool_result"),
    });

    expectInvalidChatMessage(result);
  });
});

const expectInvalidChatMessage = (
  result: Awaited<ReturnType<typeof validateMessage>>,
): void => {
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    return;
  }

  expect(result.error).toBeInstanceOf(HandlerError);
  if (!(result.error instanceof HandlerError)) {
    return;
  }

  expect(result.error.status).toBe(400);
  expect(result.error.message).toBe("Invalid chat message");
};

describe("validateStoredFileRefs", () => {
  test("rejects missing stored files", () => {
    const refs = [
      { id: userFileId("file_test"), mediaType: "image/png" },
    ] satisfies StoredFileRef[];

    const result = validateStoredFileRefs({
      refs,
      files: [],
      threadId: chatThreadId("thread_test"),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(404);
    expect(result.error.message).toBe("Chat attachment file not found");
  });

  test("rejects stored files with mismatched MIME types", () => {
    const refs = [
      { id: userFileId("file_test"), mediaType: "image/png" },
    ] satisfies StoredFileRef[];
    const files = [
      {
        id: userFileId("file_test"),
        mimeType: "application/pdf",
        threadId: chatThreadId("thread_test"),
      },
    ] satisfies StoredChatFile[];

    const result = validateStoredFileRefs({
      refs,
      files,
      threadId: chatThreadId("thread_test"),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(400);
    expect(result.error.message).toBe(
      "Chat attachment MIME type does not match stored file",
    );
  });

  test("rejects stored files from a different thread", () => {
    const refs = [
      { id: userFileId("file_test"), mediaType: "image/png" },
    ] satisfies StoredFileRef[];
    const files = [
      {
        id: userFileId("file_test"),
        mimeType: "image/png",
        threadId: chatThreadId("thread_other"),
      },
    ] satisfies StoredChatFile[];

    const result = validateStoredFileRefs({
      refs,
      files,
      threadId: chatThreadId("thread_test"),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }

    expect(result.error.status).toBe(403);
    expect(result.error.message).toBe(
      "Chat attachment does not belong to this thread",
    );
  });
});

type SendField = keyof (typeof sendMessageBodySchema.options)[0]["entries"];

/**
 * What becomes of each field of a send that is queued instead of run: the
 * queued message keeps it, it is left out before `queuedChatSendSchema` reads
 * the send, or it makes the send one the queue does not take. The queued
 * schema is strict, so whoever queues a send leaves out exactly the `left_out`
 * ones; a new field does not compile until it is decided here.
 */
const SEND_FIELD_WHEN_QUEUED = {
  activeDecision: "kept",
  activeDraft: "kept",
  activeExternal: "kept",
  activeFile: "kept",
  activeLibraryEdition: "kept",
  activeSkill: "kept",
  activeStatute: "kept",
  activeTemplate: "kept",
  answerAgain: "not_queued",
  browserExtension: "kept",
  consult: "kept",
  contextMatterIds: "kept",
  devModelId: "kept",
  docxEditRepresentation: "kept",
  editApplyMode: "kept",
  expectedThread: "left_out",
  message: "kept",
  runId: "left_out",
  runMode: "kept",
  runTarget: "kept",
  sendMode: "kept",
  shownCallInputs: "not_queued",
  shownPlace: "kept",
  threadId: "left_out",
  toolScope: "kept",
  truncateAfterMessageId: "not_queued",
  turnIntent: "not_queued",
  userContext: "kept",
  workspaceId: "kept",
} as const satisfies Record<SendField, "kept" | "left_out" | "not_queued">;

describe("a send that is queued", () => {
  test("every field a send carries is decided for the queue, and its schema agrees", () => {
    const [send] = sendMessageBodySchema.options;
    expect(Object.keys(SEND_FIELD_WHEN_QUEUED).toSorted()).toEqual(
      Object.keys(send.entries).toSorted(),
    );
    expect(Object.keys(queuedChatSendSchema.entries).toSorted()).toEqual(
      Object.entries(SEND_FIELD_WHEN_QUEUED)
        .flatMap(([field, use]) => (use === "kept" ? [field] : []))
        .toSorted(),
    );
  });
});
