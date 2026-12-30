import { describe, expect, test } from "bun:test";

import {
  ACTION_ADMISSION_CODES,
  ACTION_ADMISSION_REFUSALS,
} from "@stll/api-contract/action-admission";
import { BROWSER_CONTROL_TOOL_NAME } from "@stll/api-contract/browser-control";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { CHAT_LOCAL_RUN_TOOL_NAMES } from "@stll/api-contract/chat-local-run-tool";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import { isGrantableChatTool } from "@stll/api-contract/chat-tool-grants";
import { BUILT_IN_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract/chat-tool-policy";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { FOLIO_AGENT_TOOL_NAMES } from "@stll/folio-agents";

import {
  consumeDocumentDeletionToolCalls,
  consumePlaybookSaveToolCalls,
  consumeSkillSaveToolCalls,
  getApprovalToolName,
  getAwaitedAssistantMessageId,
  getChatAssistantTurnError,
  getChatToolIcon,
  getChatToolTitleKey,
  getChatWorkAwaitedAtOpen,
  getCurrentApprovalPendingMessageId,
  getToolApprovalGrant,
  getUserMessageHistory,
  hasApprovalResponseAwaitingModelStep,
  hasRunningToolCallInLatestAssistantMessage,
  isApprovalOnceChatToolName,
  isApprovalPart,
  isChatTurnInFlight,
  isExternalInputChatToolName,
  isNonPersistentGrantChatToolName,
  isRegistryWriteSummaryToolName,
  isRunningToolPart,
  isToolApprovedByGrant,
  isUnresolvedFolioAgentDocToolCallPart,
  projectCanonicalChatUIMessages,
  resolveChatAssistantTurnOutcome,
  sanitizeRunningToolCalls,
  selectIdleFolioAgentDocToolCallParts,
  selectUnresolvedFolioAgentDocToolCallParts,
  UNKNOWN_CHAT_TOOL_TITLE_KEY,
} from "@/components/chat/chat-ui-tools";
import type {
  ChatMessage,
  ChatPart,
  DocumentDeletionMessage,
  PersistedChatMessage,
  PlaybookSaveMessage,
} from "@/components/chat/chat-ui-tools";
import { MCP_CHAT_TOOL_GRANT_POLICIES } from "@/lib/api-contract";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { toSafeId } from "@/lib/safe-id";

test("every step the user can allow for good has a readable title", () => {
  const grantable = Object.keys(BUILT_IN_CHAT_TOOL_POLICY_KINDS).filter(
    (name) => isGrantableChatTool(name),
  );
  expect(grantable.length).toBeGreaterThan(0);
  expect(
    grantable.filter(
      (name) => getChatToolTitleKey(name) === UNKNOWN_CHAT_TOOL_TITLE_KEY,
    ),
  ).toEqual([]);
});

describe("playbook save consumption", () => {
  test("a reverse completion refreshes caches without following the older call", () => {
    const handledToolCallIds = new Set<string>();
    const saves = (olderState: "complete" | "input-complete") =>
      [
        {
          id: "assistant-saves",
          role: "assistant",
          parts: [
            {
              type: "tool-call",
              name: "save_playbook",
              id: "save-a",
              state: olderState,
              output: { playbookId: "playbook-a" },
            },
            {
              type: "tool-call",
              name: "save_playbook",
              id: "save-b",
              state: "complete",
              output: { playbookId: "playbook-b" },
            },
          ],
        },
      ] satisfies PlaybookSaveMessage[];
    expect(
      consumePlaybookSaveToolCalls({
        handledToolCallIds,
        messages: saves("input-complete"),
      }),
    ).toEqual({ target: { playbookId: "playbook-b", source: "live" } });
    expect(
      consumePlaybookSaveToolCalls({
        handledToolCallIds,
        messages: saves("complete"),
      }),
    ).toEqual({ target: null });
    expect(handledToolCallIds).toEqual(new Set(["save-a", "save-b"]));
    expect(
      consumePlaybookSaveToolCalls({
        handledToolCallIds,
        messages: saves("complete"),
      }),
    ).toBeNull();
  });
});

describe("skill save consumption", () => {
  const call = (
    id: string,
    output: unknown,
    state: "complete" | "input-complete" = "complete",
  ) =>
    ({
      type: "tool-call",
      id,
      name: "save_skill_package",
      arguments: "{}",
      state,
      output,
    }) as const;
  const consume = (
    parts: ReturnType<typeof call>[],
    handledToolCallIds = new Set<string>(),
  ) =>
    consumeSkillSaveToolCalls({
      handledToolCallIds,
      messages: [
        { id: "assistant", role: "assistant", parts },
      ] satisfies DocumentDeletionMessage[],
    });

  test("answers the skill the newest save wrote, once", () => {
    const handled = new Set<string>();
    const parts = [
      call("save-1", { status: "saved", skillId: "skill-a" }),
      call("save-2", { status: "saved", skillId: "skill-b" }),
    ];
    expect(consume(parts, handled)).toBe("skill-b");
    expect(consume(parts, handled)).toBeNull();
  });

  test("a call that wrote nothing names no skill", () => {
    expect(
      consume([
        call("taken", { status: "name_taken", skillId: "skill-a" }),
        call("rejected", { status: "rejected", diagnostics: [] }),
        call("running", undefined, "input-complete"),
      ]),
    ).toBeNull();
  });
});

describe("assistant turn outcomes", () => {
  test("reloads every stored refusal with its canonical recovery actions", () => {
    for (const code of Object.values(ACTION_ADMISSION_CODES)) {
      const metadata = ACTION_ADMISSION_REFUSALS[code];
      const message = {
        id: "assistant-refused",
        role: "assistant",
        parts: [],
        metadata: {
          turnOutcome: {
            type: "failed",
            error: "unknown",
            refusal: {
              code,
              ...metadata,
              contactUrl: "https://example.test/contact",
            },
          },
        },
      } satisfies ChatMessage;
      expect(
        actionAdmissionOutcome(getChatAssistantTurnError(message)),
      ).toMatchObject({
        code,
        retryable: metadata.retryable,
        contactUrl:
          metadata.status === 403 ? "https://example.test/contact" : undefined,
      });
    }
  });

  test("resolves server-owned failures for reload error rendering", () => {
    const failed = {
      id: "assistant-failed",
      metadata: {
        turnOutcome: { type: "failed", error: "provider_unavailable" },
      },
      parts: [{ type: "text", content: "Partial answer" }],
      role: "assistant",
    } satisfies ChatMessage;

    expect(resolveChatAssistantTurnOutcome(failed)).toEqual({
      type: "failed",
      error: "provider_unavailable",
    });
    expect(getChatAssistantTurnError(failed)?.message).toBe(
      "provider_unavailable",
    );
  });

  test("does not invent completion for an empty legacy assistant turn", () => {
    const emptyLegacy = {
      id: "assistant-empty",
      parts: [],
      role: "assistant",
    } satisfies ChatMessage;
    const nonEmptyLegacy = {
      ...emptyLegacy,
      parts: [{ type: "text", content: "Legacy answer" }],
    } satisfies ChatMessage;

    expect(resolveChatAssistantTurnOutcome(emptyLegacy)).toEqual({
      type: "incomplete",
    });
    expect(resolveChatAssistantTurnOutcome(nonEmptyLegacy)).toEqual({
      type: "legacy-completed",
    });
  });

  test("does not turn a persisted human interaction into an error", () => {
    const awaitingUser = {
      id: "assistant-awaiting-user",
      metadata: {
        turnOutcome: {
          type: "awaiting-user",
          interaction: { type: "ask-user", toolCallId: "ask-1" },
        },
      },
      parts: [
        {
          type: "tool-call",
          id: "ask-1",
          name: "ask-user",
          state: "input-complete",
          arguments: "{}",
        },
      ],
      role: "assistant",
    } satisfies ChatMessage;

    expect(resolveChatAssistantTurnOutcome(awaitingUser)).toMatchObject({
      type: "awaiting-user",
    });
    expect(getChatAssistantTurnError(awaitingUser)).toBeUndefined();
  });

  test("does not turn a persisted cancellation into an error", () => {
    const cancelled = {
      id: "assistant-cancelled",
      metadata: {
        turnOutcome: { type: "cancelled", reason: "user-stop" },
      },
      parts: [{ type: "text", content: "Partial answer" }],
      role: "assistant",
    } satisfies ChatMessage;

    expect(resolveChatAssistantTurnOutcome(cancelled)).toEqual({
      type: "cancelled",
      reason: "user-stop",
    });
    expect(getChatAssistantTurnError(cancelled)).toBeUndefined();
  });
});

describe("canonical chat UI projection", () => {
  test("consumes canonical built-in input without parsing arguments", () => {
    const message = {
      id: "assistant-canonical-input",
      parts: [
        {
          arguments: "not valid JSON",
          id: "ask-1",
          input: {
            analysis: "The user must choose a jurisdiction.",
            questions: [
              {
                question: "Which jurisdiction applies?",
                reason: "The governing law changes the draft.",
              },
            ],
          },
          name: "ask-user",
          state: "input-complete",
          type: "tool-call",
        },
      ],
      role: "assistant",
    } satisfies PersistedChatMessage;

    const projected = projectCanonicalChatUIMessages([message]);

    expect(projected.at(0)).toBe(message);
  });

  test("refuses to reconstruct missing canonical input from arguments", () => {
    const message = {
      id: "assistant-missing-canonical-input",
      parts: [
        {
          arguments: JSON.stringify({
            analysis: "The user must choose a jurisdiction.",
            questions: [
              {
                question: "Which jurisdiction applies?",
                reason: "The governing law changes the draft.",
              },
            ],
          }),
          id: "ask-1",
          name: "ask-user",
          state: "input-complete",
          type: "tool-call",
        },
      ],
      role: "assistant",
    } satisfies PersistedChatMessage;

    expect(() => projectCanonicalChatUIMessages([message])).toThrow(
      "Chat runtime produced a non-canonical tool call",
    );
  });

  test("preserves protocol-partial built-in calls without input", () => {
    const message = {
      id: "assistant-partial-input",
      parts: [
        {
          arguments: '{"analysis":',
          id: "ask-1",
          name: "ask-user",
          state: "input-streaming",
          type: "tool-call",
        },
      ],
      role: "assistant",
    } satisfies PersistedChatMessage;

    expect(projectCanonicalChatUIMessages([message]).at(0)).toBe(message);
  });

  test("preserves protocol-partial built-in calls with progressive input", () => {
    const message = {
      id: "assistant-progressive-input",
      parts: [
        {
          arguments: '{"name":"Contract',
          id: "create-document-1",
          input: { name: "Contract", source: "@title Contract" },
          name: "create-document",
          state: "input-streaming",
          type: "tool-call",
        },
      ],
      role: "assistant",
    } satisfies PersistedChatMessage;

    expect(projectCanonicalChatUIMessages([message]).at(0)).toBe(message);
  });
});

describe("chat tool icons", () => {
  test("every tool titled as the browser step leads with the browser glyph", () => {
    expect(getChatToolTitleKey(CHAT_LOCAL_RUN_TOOL_NAMES.browser)).toBe(
      getChatToolTitleKey(BROWSER_CONTROL_TOOL_NAME),
    );
    expect(getChatToolIcon(BROWSER_CONTROL_TOOL_NAME)).toBe("browser");
    expect(getChatToolIcon(CHAT_LOCAL_RUN_TOOL_NAMES.browser)).toBe("browser");
  });

  test("saving and looking up a memory lead with the memory glyph", () => {
    expect(getChatToolIcon("remember")).toBe("memory");
    expect(getChatToolIcon("search_memory")).toBe("memory");
    expect(getChatToolIcon("search-memory")).toBe("memory");
  });

  test("web lookups lead with the web glyph, other tools with the edit glyph", () => {
    expect(getChatToolIcon("web_search")).toBe("web");
    expect(getChatToolIcon("fetch_url")).toBe("web");
    expect(getChatToolIcon(CHAT_LOCAL_RUN_TOOL_NAMES.webSearch)).toBe("web");
    expect(getChatToolIcon("save_matter")).toBe("edit");
    expect(getChatToolIcon("mcp__example__create_issue")).toBe("edit");
  });
});

describe("chat tool titles", () => {
  test("maps stella API tools to translation keys", () => {
    expect(getChatToolTitleKey("describe-stella-api")).toBe(
      "chat.tool.describe-stella-api",
    );
    expect(getChatToolTitleKey("run-stella-query")).toBe(
      "chat.tool.run-stella-query",
    );
  });

  test("preserves labels for legacy persisted tool parts", () => {
    expect(getChatToolTitleKey("describe-stella-function")).toBe(
      "chat.tool.describe-stella-function",
    );
    expect(getChatToolTitleKey("execute-typescript")).toBe(
      "chat.tool.execute-typescript",
    );
    expect(getChatToolTitleKey("search-across-matters")).toBe(
      "chat.tool.search-across-matters",
    );
    expect(getChatToolTitleKey("read-content-across-matters")).toBe(
      "chat.tool.read-content-across-matters",
    );
    expect(getChatToolTitleKey("read-contact")).toBe("chat.tool.read-contact");
    expect(getChatToolTitleKey("compare_versions")).toBe(
      "chat.tool.compare_versions",
    );
  });

  test("maps the folio-agents comment and changes tools", () => {
    expect(getChatToolTitleKey("read_changes")).toBe("chat.tool.read_changes");
    expect(getChatToolTitleKey("read_comments")).toBe(
      "chat.tool.read_comments",
    );
    expect(getChatToolTitleKey("add_comment")).toBe("chat.tool.add_comment");
    expect(getChatToolTitleKey("reply_comment")).toBe(
      "chat.tool.reply_comment",
    );
    expect(getChatToolTitleKey("resolve_comment")).toBe(
      "chat.tool.resolve_comment",
    );
  });

  test("uses the translated unknown fallback for unknown tools", () => {
    expect(getChatToolTitleKey("searchCaseLaw")).toBe("chat.tool.unknown");
  });
});

describe("consumeDocumentDeletionToolCalls", () => {
  test("consumes a completed whole-document deletion once", () => {
    const messages: DocumentDeletionMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ document_id: "entity_ref_1" }),
            id: "tool-call-1",
            input: { document_id: "entity_ref_1" },
            name: "delete_document",
            output: { deleted: true },
            state: "complete",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ];
    const handledToolCallIds = new Set<string>();

    expect(
      consumeDocumentDeletionToolCalls({
        handledToolCallIds,
        messages,
      }),
    ).toEqual({
      hasVersionDeletion: false,
      hasWholeDocumentDeletion: true,
    });
    expect(
      consumeDocumentDeletionToolCalls({
        handledToolCallIds,
        messages,
      }),
    ).toEqual({
      hasVersionDeletion: false,
      hasWholeDocumentDeletion: false,
    });
  });

  test("reports completed version-only deletions for cache revalidation", () => {
    const messages: DocumentDeletionMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({
              document_id: "entity_ref_1",
              version_id: "version-1",
            }),
            id: "tool-call-1",
            input: {
              document_id: "entity_ref_1",
              version_id: "version-1",
            },
            name: "delete_document",
            output: { deleted: true },
            state: "complete",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ];

    expect(
      consumeDocumentDeletionToolCalls({
        handledToolCallIds: new Set(),
        messages,
      }),
    ).toEqual({
      hasVersionDeletion: true,
      hasWholeDocumentDeletion: false,
    });
  });

  test("ignores completed calls without a successful deletion result", () => {
    const messages: DocumentDeletionMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ document_id: "entity_ref_1" }),
            id: "tool-call-1",
            input: { document_id: "entity_ref_1" },
            name: "delete_document",
            output: { deleted: false },
            state: "complete",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ];

    expect(
      consumeDocumentDeletionToolCalls({
        handledToolCallIds: new Set(),
        messages,
      }),
    ).toEqual({
      hasVersionDeletion: false,
      hasWholeDocumentDeletion: false,
    });
  });
});

describe("isApprovalPart", () => {
  test("identifies built-in tools whose external request needs a preview", () => {
    expect(isExternalInputChatToolName("web_search")).toBe(true);
    expect(isExternalInputChatToolName("fetch_url")).toBe(true);
    expect(isExternalInputChatToolName("boe_search_legislation")).toBe(true);
    // Official public registries receive model-chosen arguments too.
    expect(isExternalInputChatToolName("boe_get_law")).toBe(true);
    expect(isExternalInputChatToolName("business_registry_lookup")).toBe(true);
    expect(isExternalInputChatToolName("lookup_court_proceeding")).toBe(true);
    expect(isExternalInputChatToolName("save_clause")).toBe(false);
  });

  test("treats DOCX comment mutation tools as approval parts", () => {
    const part = {
      approval: { id: engineApprovalId("tool-call-1"), needsApproval: true },
      arguments: JSON.stringify({ blockId: "b-1", text: "Note" }),
      id: "tool-call-1",
      input: { blockId: "b-1", text: "Note" },
      state: "approval-requested",
      name: "add_comment",
      type: "tool-call",
    } satisfies ChatPart;

    expect(isApprovalPart(part)).toBe(true);
  });

  test("treats external MCP tools as approval parts", () => {
    const part = {
      approval: { id: engineApprovalId("tool-call-1"), needsApproval: true },
      arguments: JSON.stringify({ query: "civil code" }),
      id: "tool-call-1",
      input: { query: "civil code" },
      state: "approval-requested",
      name: "mcp__salvia__search_decisions",
      type: "tool-call",
    } satisfies ChatPart;

    expect(isApprovalPart(part)).toBe(true);
  });

  test("extracts approval tool names from external MCP approval requests", () => {
    const part = {
      approval: { id: engineApprovalId("tool-call-1"), needsApproval: true },
      arguments: JSON.stringify({ query: "protección de datos" }),
      id: "tool-call-1",
      input: { query: "protección de datos" },
      state: "approval-requested",
      name: "mcp__legal-data-hunter__search",
      type: "tool-call",
    } satisfies ChatPart;

    expect(isApprovalPart(part)).toBe(true);
    if (!isApprovalPart(part)) {
      throw new Error("Expected MCP approval part");
    }

    expect(getApprovalToolName(part)).toBe("mcp__legal-data-hunter__search");
  });

  test("does not treat legacy dynamic tool parts as approval parts", () => {
    const part = {
      approval: { id: engineApprovalId("tool-call-1") },
      input: { ico: "99000008" },
      providerExecuted: false,
      state: "approval-requested",
      toolCallId: "tool-call-1",
      type: "tool-ares_lookup_company",
    };

    expect(isApprovalPart(part)).toBe(false);
  });

  test("does not treat legacy public ARES output as an approval part", () => {
    const part = {
      input: { ico: "99000008" },
      output: { ico: "99000008", name: "Lhotická energetika a.s." },
      state: "output-available",
      toolCallId: "tool-call-1",
      type: "tool-ares_lookup_company",
    };

    expect(isApprovalPart(part)).toBe(false);
  });

  test("does not treat ask-user as an approval part", () => {
    const part = {
      arguments: JSON.stringify({
        analysis: "Need the user's answer.",
        questions: [],
      }),
      id: "tool-call-1",
      input: { analysis: "Need the user's answer.", questions: [] },
      state: "input-complete",
      name: "ask-user",
      type: "tool-call",
    } satisfies ChatPart;

    expect(isApprovalPart(part)).toBe(false);
  });
});

describe("tool approval grants", () => {
  test("keeps sensitive and update-capable write approvals per call", () => {
    expect(isApprovalOnceChatToolName("suggest_changes")).toBe(true);
    expect(isApprovalOnceChatToolName("update_organization_settings")).toBe(
      true,
    );
    expect(
      isNonPersistentGrantChatToolName("update_organization_settings"),
    ).toBe(true);
    expect(isApprovalOnceChatToolName("save_clause")).toBe(true);
  });

  test("rejects persistent grants for every projected approve-once write", () => {
    const approveOnceTools = Object.entries(
      MCP_CHAT_TOOL_GRANT_POLICIES,
    ).filter(([, policy]) => policy === "approve-once");
    expect(approveOnceTools.length).toBeGreaterThan(0);
    for (const [name] of approveOnceTools) {
      expect(isNonPersistentGrantChatToolName(name)).toBe(true);
    }
  });

  test("keeps a create-only mutation grantable", () => {
    expect(isApprovalOnceChatToolName("create_reader_annotation")).toBe(false);
    expect(isNonPersistentGrantChatToolName("create_reader_annotation")).toBe(
      false,
    );
  });

  test("renders the registry-write summary only for tools opted into it", () => {
    expect(isRegistryWriteSummaryToolName("save_clause")).toBe(true);
    expect(isRegistryWriteSummaryToolName("web_search")).toBe(false);
  });

  test("keeps the retired save_template card's write summary", () => {
    expect(isRegistryWriteSummaryToolName("save_template")).toBe(true);
  });

  test("treats external MCP approvals as connector-level grants", () => {
    const grants = new Set([
      getToolApprovalGrant("mcp__salvia__search_decisions"),
    ]);

    expect(isToolApprovedByGrant(grants, "mcp__salvia__fetch_document")).toBe(
      true,
    );
    expect(isToolApprovedByGrant(grants, "mcp__krajta__fetch_document")).toBe(
      false,
    );
  });
});

describe("hasApprovalResponseAwaitingModelStep", () => {
  test("recognizes dynamic MCP approval responses", () => {
    expect(
      hasApprovalResponseAwaitingModelStep({
        messages: [
          {
            id: "message-1",
            parts: [
              {
                approval: {
                  approved: true,
                  id: engineApprovalId("tool-call-1"),
                  needsApproval: true,
                },
                arguments: JSON.stringify({ query: "protección de datos" }),
                id: "tool-call-1",
                input: { query: "protección de datos" },
                state: "approval-responded",
                name: "mcp__legal-data-hunter__search",
                type: "tool-call",
              } satisfies ChatPart,
            ],
            role: "assistant",
          },
        ],
      }),
    ).toBe(true);
  });
});

describe("hasRunningToolCallInLatestAssistantMessage", () => {
  test("treats in-flight tool input as an active assistant response", () => {
    const messages = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ query: "consumer credit" }),
            id: "tool-call-1",
            input: { query: "consumer credit" },
            state: "input-complete",
            name: "mcp__salvia__search_decisions",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ] satisfies Parameters<
      typeof hasRunningToolCallInLatestAssistantMessage
    >[0]["messages"];

    expect(hasRunningToolCallInLatestAssistantMessage({ messages })).toBe(true);
  });

  test("ignores completed tool output", () => {
    const messages = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ query: "consumer credit" }),
            id: "tool-call-1",
            input: { query: "consumer credit" },
            output: { content: [] },
            state: "complete",
            name: "mcp__salvia__search_decisions",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ] satisfies Parameters<
      typeof hasRunningToolCallInLatestAssistantMessage
    >[0]["messages"];

    expect(hasRunningToolCallInLatestAssistantMessage({ messages })).toBe(
      false,
    );
  });

  test("ignores ask-user prompts waiting for a user answer", () => {
    const messages = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({
              analysis: "Need the user's answer.",
              questions: [],
            }),
            id: "tool-call-1",
            input: { analysis: "Need the user's answer.", questions: [] },
            state: "input-complete",
            name: "ask-user",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ] satisfies Parameters<
      typeof hasRunningToolCallInLatestAssistantMessage
    >[0]["messages"];

    expect(hasRunningToolCallInLatestAssistantMessage({ messages })).toBe(
      false,
    );
  });

  test("keeps the turn running until a create-document draft is settled", () => {
    const messages = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({
              name: "Engagement letter",
              source: "@title Engagement letter",
            }),
            id: "tool-call-1",
            input: {
              name: "Engagement letter",
              source: "@title Engagement letter",
            },
            state: "input-complete",
            name: "create-document",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
    ] satisfies Parameters<
      typeof hasRunningToolCallInLatestAssistantMessage
    >[0]["messages"];

    expect(hasRunningToolCallInLatestAssistantMessage({ messages })).toBe(true);
  });

  test("ignores stale running tool parts from older messages", () => {
    const messages = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ query: "consumer credit" }),
            id: "tool-call-1",
            input: { query: "consumer credit" },
            state: "input-complete",
            name: "mcp__salvia__search_decisions",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        id: "message-2",
        parts: [{ content: "new prompt", type: "text" }],
        role: "user",
      },
    ] satisfies Parameters<
      typeof hasRunningToolCallInLatestAssistantMessage
    >[0]["messages"];

    expect(hasRunningToolCallInLatestAssistantMessage({ messages })).toBe(
      false,
    );
  });
});

describe("isUnresolvedFolioAgentDocToolCallPart", () => {
  test("idle watchers select client folio calls and never deferred server calls", () => {
    for (const name of [
      FOLIO_AGENT_TOOL_NAMES.readDocument,
      FOLIO_AGENT_TOOL_NAMES.suggestChanges,
    ]) {
      const client = {
        arguments: "{}",
        id: `client-${name}`,
        input: {},
        state: "input-complete",
        name,
        type: "tool-call",
      } as const;
      const server = {
        ...client,
        id: `server-${name}`,
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
      } as const;
      expect(isUnresolvedFolioAgentDocToolCallPart(server)).toBe(false);
      if (!isUnresolvedFolioAgentDocToolCallPart(client)) {
        expect.unreachable("The client fixture must be actionable");
      }
      expect(
        selectUnresolvedFolioAgentDocToolCallParts([server, client], new Set()),
      ).toEqual([client]);
    }
  });
  test("matches a completed read_document call awaiting a result", () => {
    const part = {
      arguments: "{}",
      id: "tool-call-1",
      input: {},
      state: "input-complete",
      name: "read_document",
      type: "tool-call",
    };

    expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(true);
  });

  test("matches a completed find_text call awaiting a result", () => {
    const part = {
      arguments: JSON.stringify({ query: "termination" }),
      id: "tool-call-2",
      input: { query: "termination" },
      state: "input-complete",
      name: "find_text",
      type: "tool-call",
    };

    expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(true);
  });

  test("matches completed read_changes and read_comments calls (auto-run)", () => {
    for (const name of ["read_changes", "read_comments"]) {
      const part = {
        arguments: "{}",
        id: `tool-call-${name}`,
        input: {},
        state: "input-complete",
        name,
        type: "tool-call",
      };
      expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(true);
    }
  });

  test("ignores the comment-mutation tools (approval-gated, not auto-run)", () => {
    for (const name of ["add_comment", "reply_comment", "resolve_comment"]) {
      const part = {
        arguments: "{}",
        id: `tool-call-${name}`,
        input: {},
        state: "input-complete",
        name,
        type: "tool-call",
      };
      expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(false);
    }
  });

  test("ignores a read_document call still streaming its input", () => {
    const part = {
      arguments: "{",
      id: "tool-call-1",
      state: "input-streaming",
      name: "read_document",
      type: "tool-call",
    };

    expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(false);
  });

  test("ignores an already-resolved read_document call", () => {
    const part = {
      arguments: "{}",
      id: "tool-call-1",
      input: {},
      output: { ok: true, result: [] },
      state: "complete",
      name: "read_document",
      type: "tool-call",
    };

    expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(false);
  });

  test("ignores unrelated tool calls", () => {
    const part = {
      arguments: JSON.stringify({ query: "consumer credit" }),
      id: "tool-call-1",
      input: { query: "consumer credit" },
      state: "input-complete",
      name: "mcp__salvia__search_decisions",
      type: "tool-call",
    };

    expect(isUnresolvedFolioAgentDocToolCallPart(part)).toBe(false);
  });

  test("ignores non-tool-call parts", () => {
    expect(
      isUnresolvedFolioAgentDocToolCallPart({
        content: "hello",
        type: "text",
      }),
    ).toBe(false);
    expect(isUnresolvedFolioAgentDocToolCallPart(null)).toBe(false);
    expect(isUnresolvedFolioAgentDocToolCallPart("read_document")).toBe(false);
  });
});

const NOTHING_AWAITED_AT_OPEN = {
  approvalIds: new Set<string>(),
  clientToolCallIds: new Set<string>(),
};

describe("selectUnresolvedFolioAgentDocToolCallParts", () => {
  // Core decision loop behind the file overlay's folio-agents doc-tool
  // auto-run watcher (`file-chat-overlay.tsx`): given the latest
  // assistant message's parts and the ids the watcher already dispatched
  // itself, which parts still need a client-executed result.
  const readDocumentPart = {
    arguments: "{}",
    id: "tool-call-read",
    input: {},
    state: "input-complete",
    name: "read_document",
    type: "tool-call",
  } satisfies ChatPart;

  const findTextPart = {
    arguments: JSON.stringify({ query: "termination" }),
    id: "tool-call-find",
    input: { query: "termination" },
    state: "input-complete",
    name: "find_text",
    type: "tool-call",
  } satisfies ChatPart;

  test("selects input-complete folio tool parts once", () => {
    const result = selectUnresolvedFolioAgentDocToolCallParts(
      [readDocumentPart, findTextPart],
      new Set(),
    );

    expect(result.map((part) => part.id)).toEqual([
      "tool-call-read",
      "tool-call-find",
    ]);
  });

  test("skips ids already recorded as executed", () => {
    const result = selectUnresolvedFolioAgentDocToolCallParts(
      [readDocumentPart, findTextPart],
      new Set(["tool-call-read"]),
    );

    expect(result.map((part) => part.id)).toEqual(["tool-call-find"]);
  });

  test("dispatches an unresolved client tool after the response stream ends", () => {
    expect(
      hasRunningToolCallInLatestAssistantMessage({
        messages: [
          {
            id: "assistant-1",
            parts: [findTextPart],
            role: "assistant",
          },
        ],
      }),
    ).toBe(true);

    const result = selectIdleFolioAgentDocToolCallParts({
      awaitedAtOpen: NOTHING_AWAITED_AT_OPEN,
      clientStatus: "ready",
      executedIds: new Set(),
      messageParts: [findTextPart],
    });

    expect(result.map((part) => part.id)).toEqual(["tool-call-find"]);
  });

  test("a thread opened with a document read waiting runs nothing until the user acts", () => {
    // The page opens the thread as a turn left it: find_text waits on the
    // browser's result.
    const opened = [
      {
        id: "assistant-1",
        parts: [findTextPart],
        role: "assistant",
      },
    ] satisfies PersistedChatMessage[];
    const awaitedAtOpen = getChatWorkAwaitedAtOpen(opened);
    // The fixture must reach the fault: the read is one the overlay would run.
    expect(
      selectIdleFolioAgentDocToolCallParts({
        awaitedAtOpen: NOTHING_AWAITED_AT_OPEN,
        clientStatus: "ready",
        executedIds: new Set(),
        messageParts: [findTextPart],
      }).map((part) => part.id),
    ).toEqual(["tool-call-find"]);

    expect(awaitedAtOpen.clientToolCallIds).toEqual(
      new Set(["tool-call-find"]),
    );
    expect(
      selectIdleFolioAgentDocToolCallParts({
        awaitedAtOpen,
        clientStatus: "ready",
        executedIds: new Set(),
        messageParts: [findTextPart],
      }),
    ).toEqual([]);

    // A read the server asks for while the page is open still runs.
    expect(
      selectIdleFolioAgentDocToolCallParts({
        awaitedAtOpen,
        clientStatus: "ready",
        executedIds: new Set(),
        messageParts: [findTextPart, readDocumentPart],
      }).map((part) => part.id),
    ).toEqual(["tool-call-read"]);
  });

  test("waits while the response stream can still claim the tool", () => {
    const result = selectIdleFolioAgentDocToolCallParts({
      awaitedAtOpen: NOTHING_AWAITED_AT_OPEN,
      clientStatus: "streaming",
      executedIds: new Set(),
      messageParts: [findTextPart],
    });

    expect(result).toEqual([]);
  });

  test("skips other tools and non-input-complete states", () => {
    const askUserPart = {
      arguments: JSON.stringify({ analysis: "", questions: [] }),
      id: "tool-call-ask",
      input: { analysis: "", questions: [] },
      state: "input-complete",
      name: "ask-user",
      type: "tool-call",
    } satisfies ChatPart;
    const streamingReadDocumentPart = {
      arguments: "{",
      id: "tool-call-streaming",
      state: "input-streaming",
      name: "read_document",
      type: "tool-call",
    } satisfies ChatPart;
    const resolvedFindTextPart = {
      arguments: JSON.stringify({ query: "termination" }),
      id: "tool-call-resolved",
      input: { query: "termination" },
      output: { ok: true, matches: [] },
      state: "complete",
      name: "find_text",
      type: "tool-call",
    } satisfies ChatPart;

    const result = selectUnresolvedFolioAgentDocToolCallParts(
      [askUserPart, streamingReadDocumentPart, resolvedFindTextPart],
      new Set(),
    );

    expect(result).toEqual([]);
  });

  // The Template Studio hang this watcher guards against never reaches
  // this pure selector at all: `read_document` / `find_text` tool-call
  // parts only ever appear in a message when the server registered the
  // tools (gated by `hasActiveDocxFileClient`, file-overlay-only). That
  // registration gate is server-side and is covered by
  // `tool-schema.test.ts`'s "registers the folio-agents read_document/
  // find_text tools only when the file-overlay docx client is active" —
  // there is no meaningful client-only regression to exercise here.
});

describe("isChatTurnInFlight", () => {
  const messagesWithRunningToolCall = [
    {
      id: "message-1",
      parts: [
        {
          arguments: JSON.stringify({ query: "consumer credit" }),
          id: "tool-call-1",
          input: { query: "consumer credit" },
          name: "mcp__salvia__search_decisions",
          state: "input-streaming",
          type: "tool-call",
        },
      ],
      role: "assistant",
    },
  ] satisfies Parameters<typeof isChatTurnInFlight>[0]["messages"];

  test("treats an active request as in flight regardless of the message tail", () => {
    expect(isChatTurnInFlight({ status: "submitted", messages: [] })).toBe(
      true,
    );
    expect(isChatTurnInFlight({ status: "streaming", messages: [] })).toBe(
      true,
    );
  });

  test("keeps a ready chat with a running tool call in flight (between-steps window)", () => {
    expect(
      isChatTurnInFlight({
        status: "ready",
        messages: messagesWithRunningToolCall,
      }),
    ).toBe(true);
  });

  test("never treats an errored turn as in flight, even with a stuck running tool part", () => {
    // A stream that dies mid tool call leaves the part in a running
    // state while the SDK flips to "error" and never continues the
    // turn; counting that tail as in-flight wedges the session.
    expect(
      isChatTurnInFlight({
        status: "error",
        messages: messagesWithRunningToolCall,
      }),
    ).toBe(false);
  });

  test("does not treat an abandoned turn as in flight despite a stuck running tool part", () => {
    expect(
      isChatTurnInFlight({
        status: "ready",
        messages: messagesWithRunningToolCall,
        turnAbandoned: true,
      }),
    ).toBe(false);
  });

  test("is idle without an active request or running tool call", () => {
    expect(isChatTurnInFlight({ status: "ready", messages: [] })).toBe(false);
  });
});

describe("isRunningToolPart", () => {
  test("classifies every tool-call state", () => {
    type ToolCallState = Extract<ChatPart, { type: "tool-call" }>["state"];

    const isRunningForState = (state: ToolCallState) =>
      isRunningToolPart({
        name: "web_search",
        state,
        type: "tool-call",
      });

    expect({
      "approval-requested": isRunningForState("approval-requested"),
      "approval-responded": isRunningForState("approval-responded"),
      "awaiting-input": isRunningForState("awaiting-input"),
      complete: isRunningForState("complete"),
      error: isRunningForState("error"),
      "input-complete": isRunningForState("input-complete"),
      "input-streaming": isRunningForState("input-streaming"),
    } satisfies Record<ToolCallState, boolean>).toEqual({
      "approval-requested": false,
      "approval-responded": false,
      "awaiting-input": true,
      complete: false,
      error: false,
      "input-complete": true,
      "input-streaming": true,
    } as const satisfies Record<ToolCallState, boolean>);
  });

  test("rejects unknown runtime states", () => {
    expect(
      isRunningToolPart({
        name: "web_search",
        state: "future-sdk-state",
        type: "tool-call",
      }),
    ).toBe(false);
  });
});

describe("sanitizeRunningToolCalls", () => {
  const runningToolPart = {
    arguments: JSON.stringify({ query: "consumer credit" }),
    id: "tool-call-1",
    input: { query: "consumer credit" },
    name: "mcp__salvia__search_decisions",
    state: "input-complete",
    type: "tool-call",
  } satisfies ChatPart;

  test("server calls waiting behind approval remain resumable only on an awaiting-user turn", () => {
    const part = {
      ...runningToolPart,
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    };
    const message = {
      id: "deferred-message",
      role: "assistant",
      parts: [part],
    } as const satisfies PersistedChatMessage;
    const waiting = {
      ...message,
      metadata: {
        turnOutcome: {
          type: "awaiting-user",
          interaction: { type: "approval", toolCallId: "approval-call" },
        },
      },
    } as const satisfies PersistedChatMessage;
    expect(
      sanitizeRunningToolCalls({ activeTurnId: null, messages: [waiting] }),
    ).toEqual([waiting]);
    expect(isChatTurnInFlight({ status: "ready", messages: [waiting] })).toBe(
      false,
    );
    expect(
      isChatTurnInFlight({ status: "streaming", messages: [waiting] }),
    ).toBe(true);
    expect(
      sanitizeRunningToolCalls({ activeTurnId: null, messages: [message] })
        .at(0)
        ?.parts.at(0),
    ).toMatchObject({
      state: "error",
    });
  });

  test("the active turn's answer keeps the call its log goes on to finish, and an earlier answer does not", () => {
    const call = {
      ...runningToolPart,
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" },
    } as const satisfies ChatPart;
    const earlier = {
      id: "earlier",
      parts: [call],
      role: "assistant",
    } as const satisfies PersistedChatMessage;
    const newest = {
      ...earlier,
      id: "newest",
    } as const satisfies PersistedChatMessage;
    const loaded = sanitizeRunningToolCalls({
      activeTurnId: toSafeId<"chatTurn">("turn"),
      messages: [earlier, newest],
    });
    expect(loaded.at(0)?.parts.at(0)).toMatchObject({ state: "error" });
    expect(loaded.at(1)).toBe(newest);
    // A page that cannot follow the turn is not left generating.
    expect(isChatTurnInFlight({ status: "ready", messages: loaded })).toBe(
      false,
    );
  });

  test("rewrites a dead running tool call in the last assistant message to the terminal error state", () => {
    const messages: PersistedChatMessage[] = [
      { id: "message-1", parts: [runningToolPart], role: "assistant" },
    ];

    const sanitized = sanitizeRunningToolCalls({
      activeTurnId: null,
      messages,
    });
    const part = sanitized[0]?.parts[0];
    if (part?.type !== "tool-call") {
      throw new Error("Expected a tool-call part");
    }

    expect(part.state).toBe("error");
    // The wedge driver now reads the freshly loaded thread as idle.
    expect(
      hasRunningToolCallInLatestAssistantMessage({ messages: sanitized }),
    ).toBe(false);
  });

  test("also sanitizes a dead running tool call in an earlier assistant message", () => {
    const messages: PersistedChatMessage[] = [
      { id: "message-1", parts: [runningToolPart], role: "assistant" },
      {
        id: "message-2",
        parts: [{ content: "follow-up prompt", type: "text" }],
        role: "user",
      },
    ];

    const sanitized = sanitizeRunningToolCalls({
      activeTurnId: null,
      messages,
    });
    const part = sanitized[0]?.parts[0];
    if (part?.type !== "tool-call") {
      throw new Error("Expected a tool-call part");
    }

    expect(part.state).toBe("error");
    // The trailing user message is untouched (reference preserved).
    expect(sanitized[1]).toBe(messages[1]);
  });

  test("leaves ask-user prompts awaiting a user answer untouched", () => {
    const messages: PersistedChatMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ analysis: "", questions: [] }),
            id: "tool-call-1",
            input: { analysis: "", questions: [] },
            name: "ask-user",
            state: "input-complete",
            type: "tool-call",
          } satisfies ChatPart,
        ],
        role: "assistant",
      },
    ];

    // Long-lived by design: the message keeps its reference (no change).
    expect(sanitizeRunningToolCalls({ activeTurnId: null, messages })[0]).toBe(
      messages[0],
    );
  });

  test("leaves a resumable create-document draft untouched", () => {
    const messages: PersistedChatMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({
              name: "Engagement letter",
              source: "@title Engagement letter",
            }),
            id: "tool-call-1",
            input: {
              name: "Engagement letter",
              source: "@title Engagement letter",
            },
            name: "create-document",
            state: "input-complete",
            type: "tool-call",
          } satisfies ChatPart,
        ],
        role: "assistant",
      },
    ];

    expect(sanitizeRunningToolCalls({ activeTurnId: null, messages })[0]).toBe(
      messages[0],
    );
    expect(isChatTurnInFlight({ status: "ready", messages })).toBe(true);
  });

  test("leaves an approval-requested tool call untouched", () => {
    const messages: PersistedChatMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            approval: {
              id: engineApprovalId("tool-call-1"),
              needsApproval: true,
            },
            arguments: JSON.stringify({ query: "civil code" }),
            id: "tool-call-1",
            input: { query: "civil code" },
            name: "mcp__salvia__search_decisions",
            state: "approval-requested",
            type: "tool-call",
          } satisfies ChatPart,
        ],
        role: "assistant",
      },
    ];

    expect(sanitizeRunningToolCalls({ activeTurnId: null, messages })[0]).toBe(
      messages[0],
    );
  });

  test.each(["", "   \n\t"])(
    "terminalizes a create-document draft with non-resumable source %j",
    (source) => {
      const messages: PersistedChatMessage[] = [
        {
          id: "message-1",
          parts: [
            {
              arguments: JSON.stringify({ name: "Empty draft", source }),
              id: "tool-call-1",
              input: { name: "Empty draft", source },
              name: "create-document",
              state: "input-complete",
              type: "tool-call",
            } satisfies ChatPart,
          ],
          role: "assistant",
        },
      ];

      const part = sanitizeRunningToolCalls({ activeTurnId: null, messages })[0]
        ?.parts[0];
      expect(part).toMatchObject({ state: "error", type: "tool-call" });
      expect(
        hasRunningToolCallInLatestAssistantMessage({
          messages: sanitizeRunningToolCalls({ activeTurnId: null, messages }),
        }),
      ).toBe(false);
    },
  );

  test("leaves a completed tool call untouched", () => {
    const messages: PersistedChatMessage[] = [
      {
        id: "message-1",
        parts: [
          {
            arguments: JSON.stringify({ query: "consumer credit" }),
            id: "tool-call-1",
            input: { query: "consumer credit" },
            output: { content: [] },
            name: "mcp__salvia__search_decisions",
            state: "complete",
            type: "tool-call",
          } satisfies ChatPart,
        ],
        role: "assistant",
      },
    ];

    expect(sanitizeRunningToolCalls({ activeTurnId: null, messages })[0]).toBe(
      messages[0],
    );
  });

  test("is a no-op for an empty thread or a user-last transcript", () => {
    expect(
      sanitizeRunningToolCalls({ activeTurnId: null, messages: [] }),
    ).toEqual([]);

    const messages: PersistedChatMessage[] = [
      {
        id: "message-1",
        parts: [{ content: "Assistant reply", type: "text" }],
        role: "assistant",
      },
      {
        id: "message-2",
        parts: [{ content: "Latest prompt", type: "text" }],
        role: "user",
      },
    ];

    const sanitized = sanitizeRunningToolCalls({
      activeTurnId: null,
      messages,
    });
    // Nothing running anywhere: every message keeps its reference.
    expect(sanitized[0]).toBe(messages[0]);
    expect(sanitized[1]).toBe(messages[1]);
  });
});

describe("getUserMessageHistory", () => {
  test("recalls a just-sent message's markup without its pasted texts", () => {
    expect(
      getUserMessageHistory([
        {
          id: "message-1",
          parts: [
            { content: "<p>Review <strong>this</strong></p>", type: "text" },
            createChatPastedTextPart("Clause 4\nClause 5"),
          ],
          role: "user",
        },
      ]),
    ).toEqual(["<p>Review <strong>this</strong></p>"]);
  });

  test("returns user message texts from newest to oldest", () => {
    expect(
      getUserMessageHistory([
        {
          id: "message-1",
          parts: [{ content: "Older prompt", type: "text" }],
          role: "user",
        },
        {
          id: "message-2",
          parts: [{ content: "Assistant response", type: "text" }],
          role: "assistant",
        },
        {
          id: "message-3",
          parts: [{ content: "Latest prompt", type: "text" }],
          role: "user",
        },
      ]),
    ).toEqual(["Latest prompt", "Older prompt"]);
  });

  test("skips user messages without text", () => {
    expect(
      getUserMessageHistory([
        {
          id: "message-1",
          parts: [{ content: "Reusable prompt", type: "text" }],
          role: "user",
        },
        {
          id: "message-2",
          parts: [
            {
              metadata: { filename: "contract.pdf" },
              source: {
                mimeType: "application/pdf",
                type: "url",
                value: "https://example.com/contract.pdf",
              },
              type: "document",
            },
          ],
          role: "user",
        },
      ]),
    ).toEqual(["Reusable prompt"]);
  });

  test("trims history entries and skips whitespace-only text", () => {
    expect(
      getUserMessageHistory([
        {
          id: "message-1",
          parts: [{ content: "   ", type: "text" }],
          role: "user",
        },
        {
          id: "message-2",
          parts: [{ content: "\n<p>Clean prompt</p>\n", type: "text" }],
          role: "user",
        },
      ]),
    ).toEqual(["<p>Clean prompt</p>"]);
  });
});

describe("getCurrentApprovalPendingMessageId", () => {
  const approvalMessage = {
    id: "assistant-1",
    parts: [
      {
        approval: { id: engineApprovalId("tool-call-1"), needsApproval: true },
        arguments: JSON.stringify({ query: "civil code" }),
        id: "tool-call-1",
        input: { query: "civil code" },
        name: "web_search",
        state: "approval-requested",
        type: "tool-call",
      },
    ],
    role: "assistant",
  } satisfies PersistedChatMessage;
  const userMessage = (id: string) =>
    ({
      id,
      parts: [{ type: "text", content: "Next" }],
      role: "user",
    }) satisfies PersistedChatMessage;

  test("waits on the latest assistant message's approvals", () => {
    expect(
      getCurrentApprovalPendingMessageId([
        userMessage("user-1"),
        approvalMessage,
      ]),
    ).toBe("assistant-1");
  });

  test("stops waiting once a later user message supersedes the turn", () => {
    expect(
      getCurrentApprovalPendingMessageId([
        userMessage("user-1"),
        approvalMessage,
        userMessage("user-2"),
      ]),
    ).toBeNull();
  });

  test("stops waiting once a later assistant message has answered", () => {
    expect(
      getCurrentApprovalPendingMessageId([
        approvalMessage,
        userMessage("user-2"),
        {
          id: "assistant-2",
          parts: [{ type: "text", content: "Two titles." }],
          role: "assistant",
        },
      ]),
    ).toBeNull();
  });

  const askUserMessage = (
    state: "complete" | "input-complete",
  ): PersistedChatMessage => {
    const input = { questions: [{ question: "Which matter?" }] };
    return {
      id: "assistant-ask",
      parts: [
        {
          arguments: JSON.stringify(input),
          id: "tool-call-ask",
          input,
          name: "ask-user",
          type: "tool-call",
          ...(state === "complete"
            ? { output: { answers: [] }, state }
            : { state }),
        },
      ],
      role: "assistant",
    };
  };

  test("an approval is not the only wait: an open user-input card is one too", () => {
    const messages = [userMessage("user-1"), askUserMessage("input-complete")];

    expect(getCurrentApprovalPendingMessageId(messages)).toBeNull();
    expect(getAwaitedAssistantMessageId(messages)).toBe("assistant-ask");
  });

  test("an answered user-input card is not waited on", () => {
    expect(
      getAwaitedAssistantMessageId([
        userMessage("user-1"),
        askUserMessage("complete"),
      ]),
    ).toBeNull();
  });

  test("a later user message supersedes an open user-input card", () => {
    expect(
      getAwaitedAssistantMessageId([
        userMessage("user-1"),
        askUserMessage("input-complete"),
        userMessage("user-2"),
      ]),
    ).toBeNull();
  });

  test("a client-executed call awaiting no user is not waited on", () => {
    expect(
      getAwaitedAssistantMessageId([
        {
          id: "assistant-read",
          parts: [
            {
              arguments: "{}",
              id: "tool-call-read",
              input: {},
              name: "read_document",
              state: "input-complete",
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ]),
    ).toBeNull();
  });
});

describe("tool names a model or a newer server sends", () => {
  // A tool name is read off the wire; one that matches a name every object
  // inherits must read as the unknown tool it is.
  const INHERITED_NAMES = [
    ...Object.getOwnPropertyNames(Object.prototype),
    "__proto__",
  ];

  test("an inherited object name is no known tool", () => {
    const unknown = getChatToolTitleKey("no_such_tool");
    for (const name of INHERITED_NAMES) {
      expect(getChatToolTitleKey(name)).toBe(unknown);
      expect(isRegistryWriteSummaryToolName(name)).toBe(false);
      expect(
        isRunningToolPart({
          arguments: "{}",
          id: "call-inherited",
          name,
          state: "input-streaming",
          type: "tool-call",
        }),
      ).toBe(true);
    }
  });
});
