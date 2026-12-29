import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { validateMessage } from "@/api/handlers/chat/chat-schema";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { createBoeTools } from "@/api/handlers/chat/tools/boe-tools";
import {
  createCalendarTools,
  loadCalendarTools,
} from "@/api/handlers/chat/tools/calendar-tools";
import {
  getChatTools,
  getChatValidationTools,
} from "@/api/handlers/chat/tools/chat-tools";
import { COUNTERPARTY_CHECK_TOOL_NAME } from "@/api/handlers/chat/tools/counterparty-check-tools";
import { createCourtProceedingTools } from "@/api/handlers/chat/tools/court-proceeding-tools";
import { REVIEW_FOLDER_CONSISTENCY_TOOL_NAME } from "@/api/handlers/chat/tools/folder-consistency-review-tool";
import {
  READ_DOCUMENT_TOOL_NAME,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/api/handlers/chat/tools/folio-agent-tools";
import { createNormattivaTools } from "@/api/handlers/chat/tools/normattiva-tools";
import {
  PAST_CHAT_SCOPE_TYPE,
  SEARCH_ALL_PAST_CHATS_TOOL_NAME,
} from "@/api/handlers/chat/tools/past-chat-tools";
import type { PastChatScope } from "@/api/handlers/chat/tools/past-chat-tools";
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/subagent-tool-shared";
import {
  FETCH_URL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "@/api/handlers/chat/tools/web-search-tools";
import type { ChatPart } from "@/api/handlers/chat/types";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import { UNBOUND } from "@/api/lib/agent-skills/binding";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { ChatToolError, HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
  GENERATED_VIEWS_FEATURE_ID,
  REMEMBER_TOOL_NAME,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import {
  authorizedMemberRole,
  roleForDisplay,
  SESSION_CREDENTIAL,
} from "@/api/lib/permission-authorization";
import type { UrlFetcher, WebSearchProvider } from "@/api/lib/web-search/types";
import {
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import { offeredSkillCatalog } from "@/api/tests/helpers/offered-skills";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

type RunToolsProps = Parameters<typeof getChatTools>[0];

const organizationId = toSafeId<"organization">(
  "11111111-1111-4111-8111-111111111111",
);
const userId = toSafeId<"user">("22222222-2222-4222-8222-222222222222");
const workspaceId = toSafeId<"workspace">(
  "33333333-3333-4333-8333-333333333333",
);
const threadId = toSafeId<"chatThread">("55555555-5555-4555-8555-555555555555");

const unusedScopedDb: ScopedDb = async () => {
  throw new Error("This test only constructs tool sets.");
};
const unusedSafeDb: SafeDb = async () => {
  throw new Error("This test only constructs tool sets.");
};
const noopAuditRecorder: AuditRecorder = async () => undefined;

const webSearchProvider: WebSearchProvider = {
  name: "tavily",
  search: async () => ({ results: [] }),
};
const urlFetcher: UrlFetcher = {
  name: "jina",
  fetch: async () => ({
    status: "ok",
    url: "",
    content: "",
    truncated: false,
    provider: "jina",
  }),
};

const editableActiveSkillContext: ActiveChatSkillContext = {
  binding: UNBOUND,
  body: "# Instructions\nUse the checklist.",
  description: "Review closing files.",
  displayName: "Closing Review",
  editable: true,
  copyVersion: "working-1.0",
  documentedChatReads: [],
  excludedChatTools: [],
  id: toSafeId<"agentSkill">("66666666-6666-4666-8666-666666666666"),
  origin: "authored",
  requiredTools: [],
  resources: [{ path: "references/checklist.md" }],
  source: "installed",
  state: "published",
  unpublishedChanges: false,
  toolName: "closing-review",
  version: null,
};

const activeDocxFile = {
  entityId: toSafeId<"entity">("77777777-7777-4777-8777-777777777777"),
  currentVersionId: toSafeId<"entityVersion">(
    "99999999-9999-4999-8999-999999999998",
  ),
  fileFieldId: toSafeId<"field">("88888888-8888-4888-8888-888888888888"),
  supportsDocxEdits: true,
} as const;

const SKILL_CATALOGS = {
  empty: offeredSkillCatalog([]),
  installed: offeredSkillCatalog([
    {
      description: "Installed workflow.",
      name: "installed-workflow",
      version: "1.0",
    },
  ]),
};

const DOCX_SURFACES = {
  none: {
    docxSuggestionSurface: "file-overlay",
    hasActiveDocxEditClient: false,
    hasActiveDocxFileClient: false,
  },
  fileOverlay: {
    docxSuggestionSurface: "file-overlay",
    hasActiveDocxEditClient: true,
    hasActiveDocxFileClient: true,
  },
  templateStudio: {
    docxSuggestionSurface: "template-studio",
    hasActiveDocxEditClient: true,
    hasActiveDocxFileClient: false,
  },
} as const satisfies Record<
  string,
  Pick<
    RunToolsProps,
    | "docxSuggestionSurface"
    | "hasActiveDocxEditClient"
    | "hasActiveDocxFileClient"
  >
>;

const PAST_CHAT_SCOPES = [
  { type: PAST_CHAT_SCOPE_TYPE.allChats },
  { type: PAST_CHAT_SCOPE_TYPE.matters, workspaceIds: [workspaceId] },
] as const satisfies readonly PastChatScope[];

const THIRD_PARTY_BOUNDARIES = [
  { type: "raw" },
  asTestRaw<ChatThirdPartyBoundary>({ type: "anonymized" }),
] as const satisfies readonly ChatThirdPartyBoundary[];

/**
 * The options a run adds on top of its request: exactly the inputs
 * `validationToolsFor` drops, so every run of one request shares one
 * validation set.
 */
const RUN_ONLY_OPTIONS = Object.values(SKILL_CATALOGS).flatMap(
  (skillMetadata) =>
    Object.values(DOCX_SURFACES).flatMap((surface) =>
      THIRD_PARTY_BOUNDARIES.map((thirdPartyBoundary) => ({
        ...surface,
        libraryReadable: true,
        skillMetadata,
        thirdPartyBoundary,
      })),
    ),
);

type RequestScenario = { runs: RunToolsProps[] };

/**
 * Every option that gates a tool group out of a run, crossed exhaustively:
 * each request, with every run the same request can start.
 */
const buildRequestScenarios = (): RequestScenario[] => {
  const requests: RequestScenario[] = [];
  for (const editApplyMode of ["auto", "manual"] as const) {
    for (const activeFile of [undefined, activeDocxFile]) {
      for (const webSearchEnabled of [true, false]) {
        for (const memoryEnabled of [true, false]) {
          for (const activeSkillContext of [null, editableActiveSkillContext]) {
            for (const role of ["owner", "intern"] as const) {
              const memberRole = authorizedMemberRole({
                role,
                credential: SESSION_CREDENTIAL,
              });
              for (const pastChatScope of PAST_CHAT_SCOPES) {
                requests.push({
                  runs: RUN_ONLY_OPTIONS.map(
                    ({ skillMetadata, thirdPartyBoundary, ...surface }) => ({
                      ...surface,
                      activeFile,
                      activeSkillContext,
                      editApplyMode,
                      memberRole,
                      memoryEnabled,
                      featureAccessSnapshot: createFeatureAccessSnapshot({
                        organizationId,
                        userId,
                        decisions: new Map([
                          [
                            AI_MEMORY_FEATURE_ID,
                            decideFeatureAccess({
                              registry: FEATURE_REGISTRY,
                              featureId: AI_MEMORY_FEATURE_ID,
                              organizationId,
                              userId,
                              membership: true,
                              user: {
                                email: "member@example.test",
                                emailVerified: true,
                              },
                              grants: {
                                [AI_MEMORY_FEATURE_ID]: [
                                  { type: "organization", organizationId },
                                ],
                              },
                            }),
                          ],
                        ]),
                      }),
                      organizationId,
                      orgAIConfig: null,
                      managedAIResidency: "eu" as const,
                      pinServerValidatedWorkspaceId: () => true,
                      recordAuditEvent: noopAuditRecorder,
                      refRegistry: createChatRefRegistry(),
                      registryDispatch: BUSINESS_REGISTRY_DISPATCH,
                      requestWorkspaceId: workspaceId,
                      resolveMemorySourceWorkspaceIds: () => [],
                      safeDb: unusedSafeDb,
                      scopedDb: unusedScopedDb,
                      skillMetadata,
                      thirdPartyBoundary,
                      threadId,
                      toolDefectMemo: createChatToolDefectMemo(),
                      downloadSource: {
                        kind: "background" as const,
                        reason: "test",
                      },
                      toolWorkspaceIds: resolveToolWorkspaceIds({
                        pinnedIds: [],
                        accessibleWorkspaceIds: [workspaceId],
                      }),
                      userId,
                      userEmail: "standard@example.test",
                      webSearchEnabled,
                      webSearchProviders: { webSearchProvider, urlFetcher },
                      workspaceId,
                      workspaceStatusById: new Map([[workspaceId, "active"]]),
                      pastChatScope,
                    }),
                  ),
                });
              }
            }
          }
        }
      }
    }
  }
  return requests;
};

const buildRunScenarios = (): RunToolsProps[] =>
  buildRequestScenarios().flatMap(({ runs }) => runs);

/**
 * The validation set the request path would build beside this run: the same
 * request inputs, minus everything `getChatValidationTools` fixes itself.
 */
const validationToolsFor = ({
  docxSuggestionSurface: _docxSuggestionSurface,
  hasActiveDocxEditClient: _hasActiveDocxEditClient,
  hasActiveDocxFileClient: _hasActiveDocxFileClient,
  libraryReadable: _libraryReadable,
  purpose: _purpose,
  skillMetadata: _skillMetadata,
  thirdPartyBoundary: _thirdPartyBoundary,
  ...requestInputs
}: RunToolsProps) =>
  getChatValidationTools({
    ...requestInputs,
    featureAccessSnapshot: requestInputs.featureAccessSnapshot,
  });

const registeredToolNames = (tools: ReturnType<typeof getChatTools>) =>
  Object.entries(tools).flatMap(([name, tool]) =>
    tool === undefined ? [] : [name],
  );

test("generated views follow general availability and explain deployment withholding in scripts", async () => {
  const run =
    buildRunScenarios().at(0) ?? expect.unreachable("No chat scenario");
  for (const deploymentEnabled of [false, true]) {
    const decision = decideFeatureAccess({
      registry: FEATURE_REGISTRY,
      grants: {},
      featureId: GENERATED_VIEWS_FEATURE_ID,
      organizationId,
      userId,
      user: { email: "member@example.test", emailVerified: true },
      membership: true,
      deploymentEnabled,
    });
    const tools = getChatTools({
      ...run,
      featureAccessSnapshot: createFeatureAccessSnapshot({
        organizationId,
        userId,
        decisions: new Map([[GENERATED_VIEWS_FEATURE_ID, decision]]),
      }),
      visualTools: {
        origin: createVisualResourceOrigin(),
        createStore: () => async () =>
          expect.unreachable("Visual storage is not invoked"),
        preview: async () =>
          expect.unreachable("Visual preview is not invoked"),
      },
    });
    expect(registeredToolNames(tools).includes(VISUAL_PREVIEW_TOOL_NAME)).toBe(
      deploymentEnabled,
    );
    if (deploymentEnabled) {
      continue;
    }
    const execute =
      tools["execute_typescript"]?.execute ??
      expect.unreachable("Script tool is absent");
    const output = await execute({ typescriptCode: "await show_visual({});" });
    expect(JSON.stringify(output)).toContain(
      "unavailable for this caller or deployment",
    );
  }
});

describe("chat validation tool set", () => {
  test("contains every tool any run of the same request can expose", () => {
    const exposedByRuns = new Set<string>();
    const missing = new Set<string>();
    for (const { runs } of buildRequestScenarios()) {
      const request = runs.at(0) ?? expect.unreachable("A request has no run");
      const validationNames = new Set(
        registeredToolNames(validationToolsFor(request)),
      );
      for (const run of runs) {
        for (const name of registeredToolNames(getChatTools(run))) {
          exposedByRuns.add(name);
          if (!validationNames.has(name)) {
            missing.add(name);
          }
        }
      }
    }

    // The matrix must reach each gated group, or the superset holds vacuously.
    for (const gatedToolName of [
      COUNTERPARTY_CHECK_TOOL_NAME,
      "load-skill",
      "read-skill-resource",
      "update-current-skill-resource",
      FETCH_URL_TOOL_NAME,
      READ_DOCUMENT_TOOL_NAME,
      REMEMBER_TOOL_NAME,
      SEARCH_MEMORY_TOOL_NAME,
      SEARCH_LIBRARY_TOOL_NAME,
      READ_LIBRARY_SECTION_TOOL_NAME,
      REVIEW_FOLDER_CONSISTENCY_TOOL_NAME,
      SEARCH_ALL_PAST_CHATS_TOOL_NAME,
      SPAWN_SUBAGENTS_TOOL_NAME,
      SUGGEST_CHANGES_TOOL_NAME,
      WEB_SEARCH_TOOL_NAME,
    ]) {
      expect(exposedByRuns, gatedToolName).toContain(gatedToolName);
    }
    expect([...missing]).toEqual([]);
  });

  test("a readable library adds its two tools and changes no other", () => {
    const described = (tools: ReturnType<typeof getChatTools>) =>
      Object.entries(tools).flatMap(([name, tool]) =>
        tool === undefined
          ? []
          : [
              JSON.stringify({
                name,
                description: tool.description,
                inputSchema: tool.inputSchema,
              }),
            ],
      );
    const libraryNames = [
      SEARCH_LIBRARY_TOOL_NAME,
      READ_LIBRARY_SECTION_TOOL_NAME,
    ];
    for (const { libraryReadable: _libraryReadable, ...run } of [
      buildRunScenarios().at(0) ?? expect.unreachable("No chat scenario"),
      buildRunScenarios().at(-1) ?? expect.unreachable("No chat scenario"),
    ]) {
      const before = described(getChatTools(run));
      expect(
        described(getChatTools({ ...run, libraryReadable: false })),
      ).toEqual(before);
      const offered = getChatTools({ ...run, libraryReadable: true });
      expect(registeredToolNames(offered)).toEqual(
        expect.arrayContaining(libraryNames),
      );
      expect(
        described(
          Object.fromEntries(
            Object.entries(offered).filter(
              ([name]) => !libraryNames.some((library) => library === name),
            ),
          ),
        ),
      ).toEqual(before);
    }
  });

  test("offers counterparty checks only across a raw boundary", () => {
    const scenarios = buildRunScenarios();
    for (const boundary of THIRD_PARTY_BOUNDARIES) {
      const scenario = scenarios.find(
        ({ thirdPartyBoundary }) => thirdPartyBoundary === boundary,
      );
      if (scenario === undefined) {
        throw new Error(`Expected a ${boundary.type} scenario`);
      }
      expect(
        registeredToolNames(getChatTools(scenario)).includes(
          COUNTERPARTY_CHECK_TOOL_NAME,
        ),
      ).toBe(boundary.type === "raw");
    }
  });

  // Known gaps, pinned so they can only shrink. These gates are read from
  // organization or thread state on every request, and the validation set
  // honors the current value: when one flips while a turn awaits an answer or
  // an approval, the continuation's persisted calls to the gated tools no
  // longer validate. Fixing a gate means deleting its entry here.
  test("loses only the tools of a gate that closed between two requests", () => {
    const run = buildRunScenarios().find(
      (scenario) =>
        scenario.webSearchEnabled &&
        roleForDisplay(scenario.memberRole) === "owner",
    );
    if (run === undefined) {
      throw new Error("Expected a web-search-enabled owner scenario");
    }
    const missingAfter = (laterRequest: Partial<RunToolsProps>) => {
      const validationNames = new Set(
        registeredToolNames(validationToolsFor({ ...run, ...laterRequest })),
      );
      return registeredToolNames(getChatTools(run))
        .filter((name) => !validationNames.has(name))
        .toSorted();
    };

    expect(missingAfter({ webSearchEnabled: false })).toEqual([
      FETCH_URL_TOOL_NAME,
      WEB_SEARCH_TOOL_NAME,
    ]);
    expect(
      missingAfter({
        webSearchProviders: { webSearchProvider: null, urlFetcher: null },
      }),
    ).toEqual([FETCH_URL_TOOL_NAME, WEB_SEARCH_TOOL_NAME]);
    expect(
      missingAfter({
        disabledNativeToolSlugs: ["boe", "infosoud", "normattiva"],
      }),
    ).toEqual(
      [
        ...Object.keys(createBoeTools()),
        ...Object.keys(createCourtProceedingTools("unobserved")),
        ...Object.keys(createNormattivaTools()),
      ].toSorted(),
    );
  });
});

test("pending feature-bound write approvals use current caller access for validation and execution tools", async () => {
  const featureId = "fixture-approval-feature";
  const toolName = "save_matter";
  const grantedEmail = "standard@example.test";
  const run = buildRunScenarios().find(
    (scenario) => roleForDisplay(scenario.memberRole) === "owner",
  );
  if (run === undefined) {
    throw new Error("Expected owner tool scenario");
  }
  const canonicalInput = { name: "Approval matter" };
  const canonicalCall = {
    type: "tool-call",
    id: "feature-write-call",
    name: toolName,
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    input: canonicalInput,
    arguments: JSON.stringify(canonicalInput),
    state: "approval-requested",
    approval: {
      id: engineApprovalId("feature-write-call"),
      needsApproval: true,
    },
  } satisfies ChatPart;
  const messageId = toSafeId<"chatMessage">(
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  );
  const bindings = {
    tools: new Map([[toolName, featureId]]),
    capabilities: new Map<string, string>(),
    resources: new Map<string, string>(),
  };
  const states = [
    "granted",
    "missing",
    "grant-removed",
    "membership-removed",
    "colleague",
  ] as const;
  for (const state of states) {
    const callerId =
      state === "colleague"
        ? toSafeId<"user">("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
        : userId;
    const decision = decideFeatureAccess({
      registry: { [featureId]: { enrolment: "invitation" } },
      grants:
        state === "grant-removed"
          ? {}
          : {
              [featureId]: [
                { type: "member", organizationId, email: grantedEmail },
              ],
            },
      featureId,
      organizationId,
      userId: callerId,
      user: {
        email: state === "colleague" ? "colleague@example.test" : grantedEmail,
        emailVerified: true,
      },
      membership: state !== "membership-removed",
    });
    const featureAccessSnapshot = createFeatureAccessSnapshot({
      organizationId,
      userId: callerId,
      decisions: new Map([[featureId, decision]]),
    });
    const currentRequest = {
      ...run,
      userId: callerId,
      ...(state === "missing" ? {} : { featureAccessSnapshot }),
      testDependencies: { featureAccessBindings: bindings },
    };
    const validationTools = validationToolsFor(currentRequest);
    const executionTools = getChatTools(currentRequest);
    expect(registeredToolNames(validationTools).includes(toolName)).toBe(
      state === "granted",
    );
    expect(registeredToolNames(executionTools).includes(toolName)).toBe(
      state === "granted",
    );
    const resumedCall = {
      ...canonicalCall,
      state: "approval-responded",
      approval: { ...canonicalCall.approval, approved: true },
    } satisfies ChatPart;
    const result = await validateMessage({
      toolCallOwnership: "cloud",
      message: { id: messageId, role: "assistant", parts: [resumedCall] },
      persistedMessage: {
        role: "assistant",
        content: toPersistedChatMessageContentV3({ data: [canonicalCall] }),
      },
      resume: [
        {
          interruptId: canonicalCall.approval.id,
          payload: { approved: true },
          status: "resolved",
        },
      ],
      safeDb: unusedSafeDb,
      refRegistry: createChatRefRegistry(),
      threadId,
      tools: validationTools,
      userId: callerId,
    });
    expect(Result.isOk(result), state).toBe(state === "granted");
    if (Result.isOk(result)) {
      expect(result.value.message.parts).toEqual([resumedCall]);
    } else {
      expect(result.error).toBeInstanceOf(HandlerError);
      if (!HandlerError.is(result.error)) {
        throw new Error("Expected chat validation boundary error");
      }
      expect(result.error.status).toBe(400);
      expect(result.error.message).toBe("Invalid chat message");
      expect(result.error.cause).toBeInstanceOf(HandlerError);
      if (!HandlerError.is(result.error.cause)) {
        throw new Error("Expected tool availability validation error");
      }
      expect(result.error.cause.status).toBe(400);
      expect(result.error.cause.message).toBe(`Unknown chat tool: ${toolName}`);
    }
  }
});

test("stored memory searches, finished or not, replay with memory off, and no turn is offered or runs one", async () => {
  const run =
    buildRunScenarios().find(
      ({ thirdPartyBoundary }) => thirdPartyBoundary.type === "raw",
    ) ?? expect.unreachable("No chat scenario");
  const memoryOff = {
    ...run,
    memoryEnabled: false,
    featureAccessSnapshot: createFeatureAccessSnapshot({
      organizationId,
      userId,
      decisions: new Map([
        [
          AI_MEMORY_FEATURE_ID,
          decideFeatureAccess({
            registry: FEATURE_REGISTRY,
            grants: {},
            featureId: AI_MEMORY_FEATURE_ID,
            organizationId,
            userId,
            user: { email: "member@example.test", emailVerified: true },
            membership: true,
            deploymentEnabled: false,
          }),
        ],
      ]),
    }),
  };
  expect(registeredToolNames(getChatTools(memoryOff))).not.toContain(
    SEARCH_MEMORY_TOOL_NAME,
  );
  const validationTools = validationToolsFor({
    ...memoryOff,
    resolveCurrentExecutionContext: async () =>
      await Promise.resolve(
        Result.ok({
          accessibleWorkspaces: [{ id: workspaceId, status: "active" }],
          billingAccess: false,
          featureAccessSnapshot: memoryOff.featureAccessSnapshot,
          pinServerValidatedWorkspaceId: () => true,
          role: "member",
          safeDb: unusedSafeDb,
          scopedDb: unusedScopedDb,
          userEmail: "member@example.test",
        }),
      ),
  });
  expect(registeredToolNames(validationTools)).toContain(
    SEARCH_MEMORY_TOOL_NAME,
  );

  const input = { query: "memo" };
  const search = {
    type: "tool-call",
    name: SEARCH_MEMORY_TOOL_NAME,
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    input,
    arguments: JSON.stringify(input),
  } as const;
  const finished = {
    ...search,
    id: "finished-search",
    state: "complete",
    output: { query: "memo", results: [], nextCursor: null },
  } satisfies ChatPart;
  const unfinished = {
    ...search,
    id: "unfinished-search",
    state: "input-complete",
  } satisfies ChatPart;
  const parts: ChatPart[] = [finished, unfinished];
  // `cloud` ownership with no persisted copy checks every call against the
  // tool set, which is the strictest reading a stored turn meets.
  const replayed = await validateMessage({
    toolCallOwnership: "cloud",
    message: {
      id: toSafeId<"chatMessage">("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
      role: "assistant",
      parts,
    },
    persistedMessage: null,
    resume: undefined,
    safeDb: unusedSafeDb,
    refRegistry: createChatRefRegistry(),
    threadId,
    tools: validationTools,
    userId,
  });
  expect(replayed.unwrap().message.parts).toEqual(parts);

  // Registration only: a call still meets the caller's access as it stands.
  expect(
    await rejectionOf(
      Promise.resolve(
        validationTools[SEARCH_MEMORY_TOOL_NAME]?.execute?.(input, {
          toolCallId: "off",
        }),
      ),
    ),
  ).toMatchObject({ _tag: "ChatToolError", kind: "unavailable" });
});

test("revoked calendar reads leave persisted calls valid without advertising or executing them", async () => {
  const run =
    buildRunScenarios().at(0) ?? expect.unreachable("No chat scenario");
  let calendarEnabled = true;
  const safeDb: SafeDb = async (read) =>
    Result.ok(
      await read(
        transactionDouble({
          query: {
            organizationSettings: {
              findFirst: async () => ({
                sharepointConnectionEnabled: false,
                microsoft365CalendarReadEnabled: calendarEnabled,
              }),
            },
            sharepointConnections: {
              findFirst: async () => ({
                organizationId,
                userId,
                status: "connected",
                scope: "Calendars.Read",
              }),
            },
          },
        }),
      ),
    );
  const context = {
    safeDb,
    organizationId,
    userId,
    recordAuditEvent: noopAuditRecorder,
    createAbortSignal: () => new AbortController().signal,
  };
  const offered = (await loadCalendarTools(context, () => true)).unwrap();
  expect(
    registeredToolNames(getChatTools({ ...run, calendarTools: offered })),
  ).toContain("calendar_list_events");

  calendarEnabled = false;
  const revoked = (await loadCalendarTools(context, () => true)).unwrap();
  expect(revoked).toBeUndefined();
  expect(
    registeredToolNames(getChatTools({ ...run, calendarTools: revoked })),
  ).not.toContain("calendar_list_events");
  const validationTools = validationToolsFor({
    ...run,
    calendarTools: createCalendarTools(context),
  });
  expect(registeredToolNames(validationTools)).toContain(
    "calendar_list_events",
  );

  const input = {
    start: "2026-10-01T00:00:00Z",
    end: "2026-10-02T00:00:00Z",
  };
  const original = {
    type: "tool-call",
    id: "calendar-approval-call",
    name: "calendar_list_events",
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    input,
    arguments: JSON.stringify(input),
    state: "approval-requested",
    approval: {
      id: engineApprovalId("calendar-approval-call"),
      needsApproval: true,
    },
  } satisfies ChatPart;
  const resumed = {
    ...original,
    state: "approval-responded",
    approval: { ...original.approval, approved: true },
  } satisfies ChatPart;
  const validated = await validateMessage({
    toolCallOwnership: "cloud",
    message: {
      id: toSafeId<"chatMessage">("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
      role: "assistant",
      parts: [resumed],
    },
    persistedMessage: {
      role: "assistant",
      content: toPersistedChatMessageContentV3({ data: [original] }),
    },
    resume: [
      {
        interruptId: original.approval.id,
        payload: { approved: true },
        status: "resolved",
      },
    ],
    safeDb: unusedSafeDb,
    refRegistry: createChatRefRegistry(),
    threadId,
    tools: validationTools,
    userId,
  });
  expect(Result.isOk(validated)).toBe(true);
  expect(
    await rejectionOf(
      Promise.resolve(
        validationTools["calendar_list_events"]?.execute?.(input, {
          toolCallId: "revoked",
        }),
      ),
    ),
  ).toBeInstanceOf(ChatToolError);
});
