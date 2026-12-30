import { EventType, StreamProcessor } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { panic } from "better-result";
import {
  afterAll,
  describe,
  expect,
  type Test,
  test as bunTest,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import path from "node:path";

import { getOutputTokenLimit } from "@stll/ai-catalog";
import {
  approvedCallEndingOf,
  endedApprovedCallOutput,
} from "@stll/api-contract/chat-approved-call";
import { CHAT_SEND_QUEUES_INSTEAD_CODE } from "@stll/api-contract/chat-queue";
import type { ChatToolGrantScope } from "@stll/api-contract/chat-tool-grants";
import type { ChatUserAction } from "@stll/api-contract/chat-user-actions";
import { propertyTestTimeout } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import { lifecycleIs } from "@/api/db/literal-comparison";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatThreads,
  chatToolGrants,
  chatTurns,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { processChatTurnOwnership } from "@/api/handlers/chat/chat-turn-run";
import { createForkThread } from "@/api/handlers/chat/fork/create";
import type { CreateDocumentToolOutput } from "@/api/handlers/chat/tools/create-document-tool";
import {
  ASK_USER_TOOL_NAME,
  CREATE_DOCUMENT_TOOL_NAME,
} from "@/api/handlers/chat/tools/native-chat-tool-names";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { unwrapStatus } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { decodeChatModelSelection } from "@/api/lib/chat-model-selection";
import { NEWEST_CHAT_TURN_FIRST } from "@/api/lib/chat/turn-order";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  HARNESS_CHAT_MODEL_ID,
  HARNESS_SECOND_MODEL_ID,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { createChatHarnessProfile } from "@/api/tests/helpers/chat-harness-profile";
import { readClientStreamChunks } from "@/api/tests/helpers/chat-live-view";
import { CHAT_ORACLE, violationsOf } from "@/api/tests/helpers/chat-oracles";
import type { OracleViolation } from "@/api/tests/helpers/chat-oracles";
import type { ChatPageActionGap } from "@/api/tests/helpers/chat-page-action-gaps";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import {
  installScriptedProvider,
  type ScriptedProviderTestState,
} from "@/api/tests/helpers/chat-scripted-provider";
import { findOfferedInteractions } from "@/api/tests/helpers/chat-thread-invariants";
import { loadWebChat } from "@/api/tests/helpers/chat-web-client";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { liveReloadParityShardOf } from "@/api/tests/helpers/live-reload-parity-shards";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { withQueryLogger } from "@/api/tests/security/test-utils";
import { API_TEST_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// Whole conversations driven through the production path from both ends: the
// web app's own chat runtime posts what its live view holds and answers only
// the cards that view shows, the real `send-message` and `streamChat` serve
// it, and only the model is scripted. After every step the stored thread, the
// wire, and the live view against a reload must hold every oracle, and the
// conversation must match an independent ledger of what the model asked and
// what the user answered, so both views losing the same call still fails. A
// second tab on the same thread answers cards that went stale and races the
// first tab for the same approval.

let testState: ScriptedProviderTestState;
let testDb: TestDatabase;
let profile: ReturnType<typeof createChatHarnessProfile>;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];
/** The installed connector the approval tool comes from, which a stored
 *  grant covers. */
const APPROVAL_CONNECTOR_ID = toSafeId<"mcpConnector">(Bun.randomUUIDv7());

/** The test file whose fixture this process runs, once one registered. */
let fixtureFile: string | undefined;

/**
 * The live view's database fixture for the test file `file`: a test file
 * that runs the suite's conversations calls it once at module scope. The
 * fixture is the process's, so a second test file in the same process
 * fails at once instead of sharing it. A repeat of the same file sets the
 * fixture up again after the previous pass has closed it.
 */
export const registerLiveReloadParityFixture = (file: string) => {
  if (fixtureFile !== undefined && fixtureFile !== file) {
    throw new Error(
      `The live view fixture already runs for ${fixtureFile}; run ${file} in a process of its own`,
    );
  }
  fixtureFile = file;
  const fileState = createTestState({ file, config: env });
  testState = fileState;
  profile = createChatHarnessProfile(path.basename(file));
  fileState.beforeAll(
    async () =>
      await profile.measure("fixture", async () => {
        const fixture = await getRlsFixture();
        testDb = withQueryLogger(fixture.testDb, profile.logger);
        ids = fixture.ids;
        scopedDb = driverScopedDb(
          createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
        );
        safeDb = toSafeDbMock(scopedDb);
        await testDb.insert(mcpConnectors).values({
          id: APPROVAL_CONNECTOR_ID,
          organizationId: ids.orgA,
          // The approval tool is `mcp__external__delete`.
          slug: "external",
          displayName: "External",
          description: "",
          url: "https://external.example.test/mcp",
          authType: "bearer",
        });
        await testDb.insert(mcpUserConnections).values({
          organizationId: ids.orgA,
          connectorId: APPROVAL_CONNECTOR_ID,
          userId: ids.userA1,
          status: "connected",
          enabled: true,
          writePolicy: "allow_writes",
        });
      }),
  );

  afterAll(async () => {
    try {
      await profile.measure("close", async () => {
        if (seededThreadIds.length > 0) {
          await testDb
            .delete(chatThreads)
            .where(inArray(chatThreads.id, seededThreadIds.splice(0)));
        }
        // Its grants go with it.
        await testDb
          .delete(mcpConnectors)
          .where(eq(mcpConnectors.id, APPROVAL_CONNECTOR_ID));
        await releaseRlsFixture();
      });
    } finally {
      profile.report();
    }
  });
};

const newThread = (): SafeId<"chatThread"> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return threadId;
};

const ASK_USER_ARGUMENTS = JSON.stringify({
  analysis: "The draft depends on the side the user represents.",
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
});
const ASK_USER_ANSWER = {
  answers: [{ answer: "Buyer", question: "Which side?" }],
};
/** Arguments the plain tool's input schema rejects. */
const REJECTED_TOOL_ARGUMENTS = JSON.stringify({ template_id: 42 });
const DRAFT_ARGUMENTS = JSON.stringify({
  name: "Mutual NDA",
  source: "@title Mutual NDA\n\nThe parties keep each other's information.",
});
/** What the page posts once it has handed a drafted document to the user. */
const DRAFT_RESULT = {
  destination: "download",
  fileName: "Mutual NDA.docx",
  success: true,
} as const satisfies CreateDocumentToolOutput;

/**
 * What a model call asks for: a server call the loop runs at once, an
 * approval card, an ask-user card, a client call the page answers on its
 * own, with no card (a drafted document), or a server call whose input the
 * tool's schema rejects, which the loop answers at once with the error.
 */
type CallKind = "approval" | "ask-user" | "client" | "plain" | "rejected";
type StepShape = {
  calls: CallKind[];
  /** Read only on a step without calls: the answer hit the output limit. */
  cutOff: boolean;
  reasoning: boolean;
  text: boolean;
  /** Read only on a step with calls: the model writes on after them. */
  textAfterCalls: boolean;
};
/** How a provider call ends with no answer: it throws, it reports the error
 *  in the stream, or it stops normally having said nothing. */
type FailureShape = "empty" | "fail" | "report-error";
/** A model run: its steps, or a provider call that ends with no answer. */
type RunShape = StepShape[] | FailureShape;

const isFailure = (shape: RunShape): shape is FailureShape =>
  shape === "empty" || shape === "fail" || shape === "report-error";

const scriptedFailure = (shape: FailureShape): ScriptedTurn => {
  switch (shape) {
    case "empty": {
      // What a provider sends when the model stops without answering: an
      // empty text message, and completion tokens spent all the same.
      return {
        finishReason: "stop",
        text: "",
        type: "text",
        usage: { completionTokens: 4, promptTokens: 1, totalTokens: 5 },
      };
    }
    case "fail": {
      return {
        message: "Scripted provider failure",
        type: "fail-before-output",
      };
    }
    case "report-error": {
      return { message: "Scripted provider error", type: "error" };
    }
    default: {
      return shape satisfies never;
    }
  }
};
/**
 * How the user answers an approval card. `approve-all` approves it and then
 * every approval card that appears later in the conversation, each one
 * clicked on the page like any other approval. `allow-in-conversation` and
 * `always-allow` first store a grant of that scope on the tool, as the
 * page's buttons do, and then approve: the server runs the tool's later calls
 * without asking, and the page answers every card of it that still appears
 * on its own, which the harness clicks as `approve-all` does.
 */
type GrantDecision = "allow-in-conversation" | "always-allow";
type Decision = GrantDecision | "approve" | "approve-all" | "deny";

const GRANT_SCOPE_OF = {
  "allow-in-conversation": "conversation",
  "always-allow": "always",
} as const satisfies Record<GrantDecision, ChatToolGrantScope>;

const isInteraction = (kind: CallKind): boolean =>
  kind !== "plain" && kind !== "rejected";
/** Whether the call waits on a card the user answers. */
const hasCard = (kind: CallKind): boolean =>
  kind === "approval" || kind === "ask-user";

// --- The ledger ------------------------------------------------------------

type LedgerCall = {
  id: string;
  kind: CallKind;
  /** The user turn (and so the assistant message) the call belongs to. */
  turn: number;
};

/** The fixture's matters the user can open. */
type MatterPick = "wsA1" | "wsA2";

/** The settings the composer writes, as the thread stores them. */
type ThreadSettings = {
  matters: readonly TestIds[MatterPick][];
  model: string | null;
  webSearch: boolean;
};

const DEFAULT_SETTINGS: ThreadSettings = {
  matters: [],
  model: null,
  webSearch: false,
};

/**
 * What the conversation must look like, kept apart from every view of it:
 * the calls the thread holds, the interactions still open, the approved calls
 * whose effect must have run exactly once, how the latest turn ended, and
 * whether the user now approves every approval card as it appears.
 */
type Ledger = {
  /** What the server audited so far. */
  audits: unknown[];
  calls: LedgerCall[];
  effects: string[];
  /** Provider failures planned so far; each one is an error the page shows. */
  failures: number;
  approvesAll: boolean;
  /** The widest grant that covers the approval tool in this thread. */
  grant: ChatToolGrantScope | "none";
  /** How the latest turn ended; `cancelled` when the user stopped it
   *  or a fork settled what it awaited. */
  latest: "awaiting" | "cancelled" | "failed" | "none" | "text";
  /** How each turn stood when the conversation last settled. */
  outcomes: Map<number, Ledger["latest"]>;
  pending: string[];
  settings: {
    /** The matters picked on the page, not stored before the next request. */
    picked: ThreadSettings["matters"] | undefined;
    /** Undefined before anything creates the thread. */
    stored: ThreadSettings | undefined;
  };
  turn: number;
  /** The model the latest turn started on. */
  turnModel: string;
  /** Whether the second model answers the next request, after the first. */
  secondModel: "answers" | "not-asked";
  /** What each turn still waited on when the conversation last settled. */
  waiting: Map<number, CallKind[]>;
};

const newLedger = (): Ledger => ({
  audits: [],
  calls: [],
  effects: [],
  failures: 0,
  approvesAll: false,
  grant: "none",
  latest: "none",
  outcomes: new Map(),
  pending: [],
  settings: { picked: undefined, stored: undefined },
  turn: 0,
  turnModel: HARNESS_CHAT_MODEL_ID,
  secondModel: "not-asked",
  waiting: new Map(),
});

const TEXT_ANSWER: RunShape = [
  {
    calls: [],
    cutOff: false,
    reasoning: false,
    text: true,
    textAfterCalls: false,
  },
];

const scriptedCall = (kind: CallKind, toolCallId: string) => {
  switch (kind) {
    case "approval": {
      return {
        arguments: approvalToolArguments(toolCallId),
        toolCallId,
        toolName: APPROVAL_TOOL_NAME,
      };
    }
    case "ask-user": {
      return {
        arguments: ASK_USER_ARGUMENTS,
        toolCallId,
        toolName: ASK_USER_TOOL_NAME,
      };
    }
    case "client": {
      return {
        arguments: DRAFT_ARGUMENTS,
        toolCallId,
        toolName: CREATE_DOCUMENT_TOOL_NAME,
      };
    }
    case "plain": {
      return {
        arguments: PLAIN_TOOL_ARGUMENTS,
        toolCallId,
        toolName: PLAIN_TOOL_NAME,
      };
    }
    case "rejected": {
      return {
        arguments: REJECTED_TOOL_ARGUMENTS,
        toolCallId,
        toolName: PLAIN_TOOL_NAME,
      };
    }
    default: {
      return kind satisfies never;
    }
  }
};

/** What a request runs on: a message the user sent, or the answer to the
 *  cards a turn waited on. */
type RequestOrigin = "continuation" | "message";

/**
 * Scripts the model run of one accepted request and records both in the
 * ledger: the settings the request stores, and a step with only plain
 * calls runs them and calls the model again, a step with interactions ends the
 * run waiting on them, a step without calls answers in text, and a failing
 * run ends the turn failed. After an empty answer to a message the second
 * model answers in the same run, unless the member picked the model; a
 * continuation has no second model either, so there it fails the turn.
 */
const planRun = (
  ledger: Ledger,
  shape: RunShape,
  nextId: () => string,
  origin: RequestOrigin,
): ScriptedTurn[] => {
  storePickedMatters(ledger);
  if (origin === "message") {
    startOnChosenModel(ledger);
  }
  // Until a grant covers it, the approval tool asks; after, it still asks on
  // a request that answers one of its approvals, which resumes on its gate.
  // Otherwise its calls run at once.
  const approvalAsks =
    ledger.grant === "none" ||
    (origin === "continuation" &&
      ledger.pending.some((id) => kindOf(ledger, id) === "approval"));
  const waitsOnUser = (kind: CallKind): boolean =>
    isInteraction(kind) && (kind !== "approval" || approvalAsks);
  if (
    shape === "empty" &&
    origin === "message" &&
    (ledger.settings.stored?.model ?? null) === null
  ) {
    ledger.pending = [];
    ledger.latest = "text";
    ledger.secondModel = "answers";
    return [
      scriptedFailure(shape),
      { type: "step", text: `Answer ${nextId()}`, toolCalls: [] },
    ];
  }
  if (isFailure(shape)) {
    ledger.failures += 1;
    ledger.pending = [];
    ledger.latest = "failed";
    return [scriptedFailure(shape)];
  }
  const steps: ScriptedTurn[] = [];
  for (const step of shape) {
    const label = nextId();
    const toolCalls = step.calls.map((kind) => {
      const toolCallId = nextId();
      ledger.calls.push({ id: toolCallId, kind, turn: ledger.turn });
      if (kind === "approval" && !approvalAsks) {
        ledger.effects.push(toolCallId);
      }
      return scriptedCall(kind, toolCallId);
    });
    const answers = toolCalls.length === 0;
    steps.push({
      type: "step",
      ...(step.reasoning ? { reasoning: `Thinking ${label}` } : {}),
      ...(step.text || answers ? { text: `Answer ${label}` } : {}),
      ...(answers && step.cutOff ? { finishReason: "length" } : {}),
      ...(!answers && step.textAfterCalls
        ? { textAfterCalls: `After ${label}` }
        : {}),
      toolCalls,
    });
    if (step.calls.some(waitsOnUser)) {
      ledger.pending = toolCalls.flatMap(({ toolCallId }, index) =>
        waitsOnUser(step.calls[index] ?? "plain") ? [toolCallId] : [],
      );
      ledger.latest = "awaiting";
      return steps;
    }
    if (answers) {
      ledger.pending = [];
      ledger.latest = "text";
      return steps;
    }
  }
  steps.push({ type: "step", text: `Answer ${nextId()}`, toolCalls: [] });
  ledger.pending = [];
  ledger.latest = "text";
  return steps;
};

const kindOf = (ledger: Ledger, id: string): CallKind =>
  ledger.calls.find((call) => call.id === id)?.kind ??
  expect.unreachable(`The ledger has no call ${id}`);

/**
 * Whether, after `approve-all` or a grant, the user approves every open card
 * at once, which sends the next request: when every open card is an approval.
 * A page that also waits on an ask-user is completed by the next resolve
 * step. Under a grant these clicks stand in for the page's own answers to a
 * granted tool's cards (`AutomaticApprovalResponse` in the web approval
 * card), which run in the React layer this harness does not render.
 */
const approvesAllOpen = (ledger: Ledger): boolean =>
  ledger.approvesAll &&
  ledger.pending.length > 0 &&
  ledger.pending.every((id) => kindOf(ledger, id) === "approval");

/** The page wrote `change` to the thread's settings. */
const storeSettings = (
  { settings }: Ledger,
  change: Partial<ThreadSettings>,
): void => {
  settings.stored = { ...(settings.stored ?? DEFAULT_SETTINGS), ...change };
};

/** A turn keeps the model it starts on through every continuation. */
const startOnChosenModel = (ledger: Ledger): void => {
  const choice = ledger.settings.stored?.model ?? null;
  ledger.turnModel =
    choice === null
      ? HARNESS_CHAT_MODEL_ID
      : (decodeChatModelSelection(choice)?.modelId ??
        panic(`${choice} names no model`));
};

/** An accepted request stores the matters the page names with it. */
const storePickedMatters = (ledger: Ledger): void => {
  const { picked } = ledger.settings;
  storeSettings(ledger, picked === undefined ? {} : { matters: picked });
};

/**
 * Plans the requests one user step leads to: the first answers with `runs[0]`,
 * then one more for every round `approve-all` approves at once.
 * A request the step brought no run for answers in text.
 */
const planRequests = (
  ledger: Ledger,
  runs: readonly RunShape[],
  nextId: () => string,
  origin: RequestOrigin,
): ScriptedTurn[][] => {
  const planned = [planRun(ledger, runs[0] ?? TEXT_ANSWER, nextId, origin)];
  while (approvesAllOpen(ledger)) {
    ledger.effects.push(...ledger.pending);
    planned.push(
      planRun(
        ledger,
        runs[planned.length] ?? TEXT_ANSWER,
        nextId,
        "continuation",
      ),
    );
  }
  return planned;
};

// --- The system under test ------------------------------------------------

type Real = {
  client: WebChatClient;
  harness: ChatHarness;
  ledger: Ledger;
  nextId: () => string;
  threadId: SafeId<"chatThread">;
};

/** Shows the thread on a page loaded now, which holds nothing the user had
 *  picked but not sent. */
const showLoadedPage = async (
  real: Real,
  threadId: SafeId<"chatThread"> = real.threadId,
): Promise<void> => {
  real.ledger.settings.picked = undefined;
  real.client = await real.harness.openWebClient(threadId);
};

/** What command preconditions read: the ledger, never a (possibly broken)
 *  view. */
type Model = {
  latest: Ledger["latest"];
  pendingKinds: CallKind[];
  /** The user turns so far, each with its one answer. */
  turn: number;
  /** What each turn still waited on when the conversation last settled. */
  waiting: ReadonlyMap<number, readonly CallKind[]>;
};

/** A client call the page still runs keeps the turn running: the composer
 *  shows Stop and queues what the user sends. */
const isBusy = (model: Readonly<Model>): boolean =>
  model.pendingKinds.includes("client");

/** After `approve-all`, approves the approval cards on screen, one click
 *  each, round after round, until the round the ledger leaves open: one that
 *  also waits on an ask-user card or a client call. */
const approveCardsOnScreen = async (real: Real) => {
  const { ledger } = real;
  const openCards = ledger.pending.filter((id) => hasCard(kindOf(ledger, id)));
  for (let round = 0; round < 10; round += 1) {
    const cards = real.client.cards();
    if (
      !ledger.approvesAll ||
      cards.length === 0 ||
      !cards.every((card) => card.kind === "approval") ||
      sorted(cards.map(({ toolCallId }) => toolCallId)) === sorted(openCards)
    ) {
      return;
    }
    for (const card of cards) {
      await real.client.approve(card.toolCallId, true);
    }
  }
};

const toolCallIdsOf = (messages: readonly UIMessage[]): string[] =>
  messages.flatMap(({ parts }) =>
    parts.flatMap((part) => (part.type === "tool-call" ? [part.id] : [])),
  );

const sorted = (values: readonly string[]) => JSON.stringify(values.toSorted());

const settingsText = (settings: ThreadSettings | undefined) =>
  settings === undefined
    ? "no thread"
    : JSON.stringify({ ...settings, matters: settings.matters.toSorted() });

const storedSettingsOf = async (threadId: SafeId<"chatThread">) => {
  const thread = await testDb.query.chatThreads.findFirst({
    where: { id: { eq: threadId } },
    columns: {
      chatModel: true,
      contextMatterIds: true,
      webSearchEnabled: true,
    },
  });
  return settingsText(
    thread === undefined
      ? undefined
      : {
          matters: thread.contextMatterIds,
          model: thread.chatModel,
          webSearch: thread.webSearchEnabled,
        },
  );
};

/** The ledger's oracles for the conversation as it now stands. */
const findLedgerViolations = async (real: Real): Promise<OracleViolation[]> => {
  const { harness, ledger, threadId } = real;
  const [offered, reload, storedSettings] = await Promise.all([
    findOfferedInteractions({ db: testDb, threadId }),
    harness.reloadView(threadId),
    storedSettingsOf(threadId),
  ]);
  const expectedSettings = settingsText(ledger.settings.stored);
  const onScreen = real.client.cards().map(({ toolCallId }) => toolCallId);
  const stored = offered.map(({ toolCallId }) => toolCallId);
  const expectedCalls = ledger.calls.map(({ id }) => id);
  const expectedCards = ledger.pending.filter((id) =>
    hasCard(kindOf(ledger, id)),
  );
  const live = toolCallIdsOf(real.client.messages());
  const reloaded = toolCallIdsOf(reload);
  const pendingMatches =
    JSON.stringify(onScreen) === JSON.stringify(expectedCards) &&
    sorted(stored) === sorted(ledger.pending);
  const callsMatch =
    JSON.stringify(live) === JSON.stringify(expectedCalls) &&
    JSON.stringify(reloaded) === JSON.stringify(expectedCalls);
  const askedModels = harness.takeModels(threadId);
  const expectedModels =
    ledger.secondModel === "answers"
      ? [ledger.turnModel, HARNESS_SECOND_MODEL_ID]
      : askedModels.map(() => ledger.turnModel);
  ledger.secondModel = "not-asked";
  return [
    ...violationsOf(
      CHAT_ORACLE.ledgerPending,
      pendingMatches ? [] : [{ expected: ledger.pending, onScreen, stored }],
    ),
    ...violationsOf(
      CHAT_ORACLE.ledgerCallsPresent,
      callsMatch ? [] : [{ expected: expectedCalls, live, reloaded }],
    ),
    ...violationsOf(
      CHAT_ORACLE.ledgerSettingsStored,
      storedSettings === expectedSettings
        ? []
        : [{ expected: expectedSettings, stored: storedSettings }],
    ),
    ...violationsOf(
      CHAT_ORACLE.providerModelChosen,
      askedModels.join(",") === expectedModels.join(",")
        ? []
        : [{ asked: askedModels, expected: expectedModels }],
    ),
    ...violationsOf(
      CHAT_ORACLE.ledgerEffectsAuthorized,
      sorted(harness.executions) === sorted(ledger.effects)
        ? []
        : [{ executed: harness.executions, expected: ledger.effects }],
    ),
  ];
};

/** `chat.provider.prefix-stable` over a thread's model calls, in order. */
const prefixBreaksOf = (
  prompts: readonly (readonly string[])[],
): OracleViolation[] =>
  violationsOf(
    CHAT_ORACLE.providerPrefixStable,
    prompts.slice(1).flatMap((prompt, index) => {
      const previous = prompts[index] ?? [];
      const offset = previous.findIndex(
        (message, at) => prompt[at] !== message,
      );
      return offset === -1
        ? []
        : [{ call: index + 1, next: prompt, offset, previous }];
    }),
  );

const syncModel = (model: Model, ledger: Ledger) => {
  const pendingKinds = ledger.pending.map((id) => kindOf(ledger, id));
  ledger.outcomes.set(ledger.turn, ledger.latest);
  ledger.waiting.set(ledger.turn, pendingKinds);
  model.latest = ledger.latest;
  model.pendingKinds = pendingKinds;
  model.turn = ledger.turn;
  model.waiting = new Map(ledger.waiting);
};

/**
 * Every oracle after a step, with the signals the step is meant to raise;
 * the model then mirrors the ledger.
 */
const verify = async (
  model: Model,
  real: Real,
  expected: { failuresBefore: number },
) => {
  const violations = [
    ...(await real.harness.checkWebClient({
      client: real.client,
      expected: { runFailure: real.ledger.failures > expected.failuresBefore },
      threadId: real.threadId,
    })),
    ...(await findLedgerViolations(real)),
  ];
  expect(violations).toEqual([]);
  syncModel(model, real.ledger);
  expect(await findUncoveredActions(model, real)).toEqual([]);
};

/** The oracles a page left behind by another tab still owes: its own
 *  request refused, and nothing stored or run on its account. */
const STALE_PAGE_ORACLES = new Set<string>([
  CHAT_ORACLE.clientNoErrors,
  CHAT_ORACLE.clientRequestsAccepted,
  CHAT_ORACLE.persistedCallsSettled,
  CHAT_ORACLE.persistedPendingOwned,
  CHAT_ORACLE.persistedTurnSettles,
  CHAT_ORACLE.providerResultsStable,
  CHAT_ORACLE.providerScriptsConsumed,
  CHAT_ORACLE.wireResultsStored,
  CHAT_ORACLE.wireSnapshotIdentity,
  CHAT_ORACLE.wireSnapshotServed,
]);

/**
 * Checks `page` for what a refused page owes. `refusedElsewhere` is set when
 * another page reported the refusal instead, as the loser of a race may be
 * either page.
 */
const checkStalePage = async (
  real: Real,
  page: WebChatClient,
  refusedElsewhere = false,
) => {
  const findings = await real.harness.checkWebClient({
    client: page,
    expected: { refusal: true },
    threadId: real.threadId,
  });
  expect(
    findings.filter(
      ({ detail, oracle }) =>
        STALE_PAGE_ORACLES.has(oracle) &&
        !(
          refusedElsewhere &&
          oracle === CHAT_ORACLE.clientNoErrors &&
          typeof detail === "object" &&
          detail !== null &&
          "expectedError" in detail
        ),
    ),
  ).toEqual([]);
};

// --- Commands --------------------------------------------------------------

class SendUserMessage implements fc.AsyncCommand<Model, Real> {
  static readonly allows = (model: Readonly<Model>) =>
    model.pendingKinds.length === 0;
  readonly runs: readonly RunShape[];
  readonly text: string;
  constructor(runs: readonly RunShape[], text: string) {
    this.runs = runs;
    this.text = text;
  }
  check = SendUserMessage.allows;
  run = async (model: Model, real: Real) => {
    const failuresBefore = real.ledger.failures;
    real.ledger.turn += 1;
    real.harness.script(
      real.threadId,
      ...planRequests(real.ledger, this.runs, real.nextId, "message"),
    );
    await real.client.sendUserMessage(Bun.randomUUIDv7(), this.text);
    await approveCardsOnScreen(real);
    await verify(model, real, { failuresBefore });
  };
  toString = () => `SendUserMessage(${JSON.stringify(this.runs)})`;
}

/** Records the user's answers to the open cards in the ledger, and the
 *  page's own results for its client calls. */
const decideBatch = (ledger: Ledger, decisions: readonly Decision[]) =>
  ledger.pending.map((id, index) => {
    if (kindOf(ledger, id) === "ask-user") {
      return { decision: "answer" as const, id };
    }
    if (kindOf(ledger, id) === "client") {
      return { decision: "run" as const, id };
    }
    const decision = ledger.approvesAll
      ? "approve"
      : (decisions[index % decisions.length] ?? "approve");
    if (decision === "approve-all") {
      ledger.approvesAll = true;
    }
    if (decision === "allow-in-conversation" || decision === "always-allow") {
      ledger.approvesAll = true;
      ledger.grant =
        ledger.grant === "always" ? "always" : GRANT_SCOPE_OF[decision];
    }
    if (decision !== "deny") {
      ledger.effects.push(id);
    }
    return { decision, id };
  });

/** Stores a grant on the approval tool, as the page's grant buttons do
 *  before they approve the card. */
const storeApprovalGrant = async (
  threadId: SafeId<"chatThread">,
  scope: ChatToolGrantScope,
) => {
  await testDb.insert(chatToolGrants).values({
    id: toSafeId<"chatToolGrant">(Bun.randomUUIDv7()),
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope,
    chatThreadId: scope === "conversation" ? threadId : null,
    toolName: null,
    mcpConnectorId: APPROVAL_CONNECTOR_ID,
  });
};

/** Answers every open card on `page` of `threadId` as `batch` decided. */
const answerBatch = async (
  page: WebChatClient,
  threadId: SafeId<"chatThread">,
  batch: ReturnType<typeof decideBatch>,
) => {
  for (const { decision, id } of batch) {
    switch (decision) {
      case "answer": {
        await page.answer(id, ASK_USER_ANSWER);
        break;
      }
      case "run": {
        await page.runClientTool(id, CREATE_DOCUMENT_TOOL_NAME, DRAFT_RESULT);
        break;
      }
      case "allow-in-conversation":
      case "always-allow": {
        await storeApprovalGrant(threadId, GRANT_SCOPE_OF[decision]);
        await page.approve(id, true);
        break;
      }
      case "approve":
      case "approve-all":
      case "deny": {
        await page.approve(id, decision !== "deny");
        break;
      }
      default: {
        decision satisfies never;
      }
    }
  }
};

/** Resolves the open cards on the first tab and scripts what follows. */
const resolveOnFirstTab = async (
  real: Real,
  decisions: readonly Decision[],
  continuations: readonly RunShape[],
) => {
  const batch = decideBatch(real.ledger, decisions);
  real.harness.script(
    real.threadId,
    ...planRequests(real.ledger, continuations, real.nextId, "continuation"),
  );
  await answerBatch(real.client, real.threadId, batch);
  await approveCardsOnScreen(real);
  return batch;
};

class ResolveCards implements fc.AsyncCommand<Model, Real> {
  static readonly allows = (model: Readonly<Model>) =>
    model.pendingKinds.length > 0;
  readonly continuations: readonly RunShape[];
  readonly decisions: readonly Decision[];
  constructor(
    decisions: readonly Decision[],
    continuations: readonly RunShape[],
  ) {
    this.continuations = continuations;
    this.decisions = decisions;
  }
  check = ResolveCards.allows;
  run = async (model: Model, real: Real) => {
    const failuresBefore = real.ledger.failures;
    await resolveOnFirstTab(real, this.decisions, this.continuations);
    await verify(model, real, { failuresBefore });
  };
  toString = () =>
    `ResolveCards(${JSON.stringify(this.decisions)}, ${JSON.stringify(this.continuations)})`;
}

/**
 * The user types a new message while cards still wait. A plain message never
 * replaces what a turn waits on: the server refuses it as waiting on the
 * member and stores nothing, and the page queues it instead (the queue is
 * the server's, sent once the turn has ended; the harness runs no queue
 * sender). So the cards still wait, the page is as it was, and the thread
 * keeps its settings whatever the page has picked. A client call still
 * waiting keeps the page busy, so the composer queues at once.
 */
class MessagePastCards implements fc.AsyncCommand<Model, Real> {
  static readonly allows = (model: Readonly<Model>) =>
    model.pendingKinds.length > 0 && !isBusy(model);
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  check = MessagePastCards.allows;
  run = async (model: Model, real: Real) => {
    const failuresBefore = real.ledger.failures;
    const storedIds = async () =>
      (await real.harness.readThreadMessages(real.threadId)).map(
        ({ id }) => id,
      );
    const before = await storedIds();
    const audited = real.ledger.audits.length;
    const { picked, stored } = real.ledger.settings;
    const answer = await real.harness.sendUnchecked(
      real.harness.sendContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: this.text, type: "text" }],
          role: "user",
        },
        contextMatterIds: [...(picked ?? stored?.matters ?? [])],
        runId: webChatRunId(),
        threadId: real.threadId,
      }),
    );
    const { code: status, value } = unwrapStatus(answer);
    expect({
      code:
        typeof value === "object" && value !== null && "code" in value
          ? value.code
          : undefined,
      status,
    }).toEqual({
      code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnAwaitingMember,
      status: 409,
    });
    expect(await storedIds()).toEqual(before);
    // The ledger still holds the settings from before the refused request.
    expect(real.ledger.audits.slice(audited)).toEqual([]);
    await verify(model, real, { failuresBefore });
  };
  toString = () => `MessagePastCards(${JSON.stringify(this.text)})`;
}

/** The thread's answers, oldest first: one per user turn. */
const answerIdsOf = async (real: Real): Promise<SafeId<"chatMessage">[]> =>
  (await real.harness.readThreadMessages(real.threadId)).flatMap(
    ({ id, role }) =>
      role === "assistant" ? [toSafeId<"chatMessage">(id)] : [],
  );

/** The conversation up to `turn`: later turns and open cards are gone. */
const rewindTo = (ledger: Ledger, turn: number): void => {
  ledger.calls = ledger.calls.filter((call) => call.turn <= turn);
  for (const later of [...ledger.waiting.keys()].filter((t) => t > turn)) {
    ledger.waiting.delete(later);
  }
  ledger.pending = [];
  ledger.turn = turn;
};

/** Forks the thread at the answer of `turn` and continues on the fork. */
const forkFrom = async (turn: number, model: Model, real: Real) => {
  const { ledger } = real;
  const failuresBefore = ledger.failures;
  const answers = await answerIdsOf(real);
  // The fixture must reach the fault: one answer per turn.
  expect(answers).toHaveLength(ledger.turn);
  const upToMessageId =
    answers.at(turn - 1) ?? expect.unreachable(`No answer for turn ${turn}`);
  const forkThreadId = newThread();
  const forked = await createForkThread({
    flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  }).handler(
    asTestRaw<Parameters<ReturnType<typeof createForkThread>["handler"]>[0]>({
      body: { newThreadId: forkThreadId, upToMessageId },
      getWorkspaceAccess: async () => null,
      memberRole: sessionMemberRole("owner"),
      params: { threadId: real.threadId },
      query: {},
      recordAuditEvent: async () => undefined,
      request: new Request("http://localhost/v1/chat/threads/fork"),
      route: "/v1/chat/threads/:threadId/fork" satisfies ApiRoutePath,
      safeDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
  expect(forked).toMatchObject({ threadId: forkThreadId });
  const outcome =
    turn === ledger.turn ? ledger.latest : ledger.outcomes.get(turn);
  rewindTo(ledger, turn);
  ledger.latest =
    outcome === undefined || outcome === "awaiting" ? "cancelled" : outcome;
  // A conversation grant stays with the thread it was given in.
  if (ledger.grant === "conversation") {
    ledger.grant = "none";
  }
  real.client.dispose();
  real.threadId = forkThreadId;
  await showLoadedPage(real, forkThreadId);
  await verify(model, real, { failuresBefore });
};

/**
 * "Fork from here" on an answer, which the page offers on every answer but
 * a running latest one. The fork holds the thread up to that answer, with
 * whatever it still awaited settled, and the user continues there.
 */
class ForkFrom implements fc.AsyncCommand<Model, Real> {
  static readonly allows = (model: Readonly<Model>) =>
    model.turn > (isBusy(model) ? 1 : 0);
  readonly pick: number;
  constructor(pick: number) {
    this.pick = pick;
  }
  check = ForkFrom.allows;
  /** The turn whose answer the fork is taken from. */
  targetTurn = (model: Readonly<Model>): number =>
    (this.pick % (isBusy(model) ? model.turn - 1 : model.turn)) + 1;
  run = async (model: Model, real: Real) => {
    await forkFrom(this.targetTurn(model), model, real);
  };
  toString = () => `ForkFrom(${String(this.pick)})`;
}

/**
 * The composer's Stop while the page still runs a client call: the call is
 * cancelled and the turn ends.
 */
class StopRunningCall implements fc.AsyncCommand<Model, Real> {
  static readonly allows = isBusy;
  check = StopRunningCall.allows;
  run = async (model: Model, real: Real) => {
    real.ledger.pending = [];
    real.ledger.latest = "cancelled";
    await real.client.stop();
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () => "StopRunningCall";
}

/**
 * The user leaves the thread for a new chat while the page may still run a
 * client call, and comes back: leaving asks the server for nothing, so the
 * conversation is as it was and still waits on whatever it waited on.
 */
class LeaveThread implements fc.AsyncCommand<Model, Real> {
  static readonly allows = () => true;
  check = LeaveThread.allows;
  run = async (model: Model, real: Real) => {
    await real.client.leave();
    real.client.dispose();
    await showLoadedPage(real);
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () => "LeaveThread";
}

/**
 * The user sends a message and stops the answer while it streams: after its
 * server call has streamed, or while the call's input still streams. The
 * call stays in the answer and nothing waits on the user.
 */
class StopMidStream implements fc.AsyncCommand<Model, Real> {
  static readonly allows = SendUserMessage.allows;
  readonly quietAt: "after-tool-end" | "before-tool-end";
  constructor(quietAt: "after-tool-end" | "before-tool-end") {
    this.quietAt = quietAt;
  }
  check = StopMidStream.allows;
  run = async (model: Model, real: Real) => {
    const { harness, ledger, threadId } = real;
    ledger.turn += 1;
    const toolCallId = real.nextId();
    ledger.calls.push({ id: toolCallId, kind: "plain", turn: ledger.turn });
    ledger.pending = [];
    ledger.latest = "cancelled";
    storePickedMatters(ledger);
    startOnChosenModel(ledger);
    harness.streamLive(threadId);
    try {
      harness.script(threadId, [
        {
          quietUntilAborted: this.quietAt,
          text: "Checking the register",
          // 28 text chunks plus start/end and tool start/args flush the SDK batch
          // while the tool input is still open.
          textChunks: [
            "Checking the register",
            ...Array.from({ length: 27 }, () => " "),
          ],
          toolCalls: [
            {
              arguments: PLAIN_TOOL_ARGUMENTS,
              toolCallId,
              toolName: PLAIN_TOOL_NAME,
            },
          ],
          type: "step",
        },
      ]);
      await real.client.startUserMessage(
        Bun.randomUUIDv7(),
        "Check the register",
        (messages) =>
          messages.some(({ parts }) =>
            parts.some(
              (part) => part.type === "tool-call" && part.id === toolCallId,
            ),
          ),
      );
      await real.client.stop();
    } finally {
      harness.streamWhole(threadId);
    }
    await verify(model, real, { failuresBefore: ledger.failures });
  };
  toString = () => `StopMidStream(${this.quietAt})`;
}

/**
 * Any step, taken in a second tab on the thread: the first tab's view goes
 * stale, and the page rebuilds it from the server when the user returns to
 * it.
 */
class OnSecondTab implements fc.AsyncCommand<Model, Real> {
  readonly step: fc.AsyncCommand<Model, Real>;
  constructor(step: fc.AsyncCommand<Model, Real>) {
    this.step = step;
  }
  check = (model: Readonly<Model>) => this.step.check(model);
  run = async (model: Model, real: Real) => {
    const first = real.client;
    await showLoadedPage(real);
    try {
      await this.step.run(model, real);
    } finally {
      real.client.dispose();
      first.dispose();
      await showLoadedPage(real);
    }
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () => `OnSecondTab(${String(this.step)})`;
}

class ReloadPage implements fc.AsyncCommand<Model, Real> {
  static readonly allows = () => true;
  check = ReloadPage.allows;
  run = async (model: Model, real: Real) => {
    real.client.dispose();
    await showLoadedPage(real);
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () => "ReloadPage";
}

/**
 * Retry on the latest answer, which the page offers whenever the thread ends
 * with an answer and no turn runs, cards waiting or not.
 */
class ResendLatest implements fc.AsyncCommand<Model, Real> {
  static readonly allows = (model: Readonly<Model>) =>
    model.turn > 0 && !isBusy(model);
  readonly runs: readonly RunShape[];
  constructor(runs: readonly RunShape[]) {
    this.runs = runs;
  }
  check = ResendLatest.allows;
  run = async (model: Model, real: Real) => {
    const { ledger } = real;
    const failuresBefore = ledger.failures;
    // The regenerated answer replaces the latest turn's message, and with it
    // the cards it still showed; what its approved calls did stays done.
    ledger.calls = ledger.calls.filter(({ turn }) => turn !== ledger.turn);
    ledger.pending = [];
    real.harness.script(
      real.threadId,
      ...planRequests(ledger, this.runs, real.nextId, "message"),
    );
    await real.client.resend();
    await approveCardsOnScreen(real);
    await verify(model, real, { failuresBefore });
  };
  toString = () => `ResendLatest(${JSON.stringify(this.runs)})`;
}

/**
 * A second tab loads while the approvals are open; the first tab resolves
 * them, then the user answers the same cards in the second tab. The second
 * tab's continuation is refused, nothing runs again, and the first tab stays
 * sound.
 */
class AnswerOnStaleTab implements fc.AsyncCommand<Model, Real> {
  readonly approved: boolean;
  readonly continuations: readonly RunShape[];
  readonly decisions: readonly Decision[];
  constructor(
    decisions: readonly Decision[],
    continuations: readonly RunShape[],
    approved: boolean,
  ) {
    this.approved = approved;
    this.continuations = continuations;
    this.decisions = decisions;
  }
  check = (model: Readonly<Model>) =>
    model.pendingKinds.length > 0 && model.pendingKinds.every(hasCard);
  run = async (model: Model, real: Real) => {
    const failuresBefore = real.ledger.failures;
    const cards = real.ledger.pending.map((id) => ({
      id,
      kind: kindOf(real.ledger, id),
    }));
    const stale = await real.harness.openWebClient(real.threadId);
    try {
      await resolveOnFirstTab(real, this.decisions, this.continuations);
      await verify(model, real, { failuresBefore });
      for (const { id, kind } of cards) {
        await (kind === "ask-user"
          ? stale.answer(id, ASK_USER_ANSWER)
          : stale.approve(id, this.approved));
      }
      await checkStalePage(real, stale);
    } finally {
      stale.dispose();
    }
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () =>
    `AnswerOnStaleTab(${JSON.stringify(this.decisions)}, ${JSON.stringify(this.continuations)}, ${String(this.approved)})`;
}

/**
 * Two tabs show the same open approvals and the user approves them in both at
 * once: the approved calls run exactly once, one tab's continuation is
 * refused, and a page loaded afterwards is sound.
 */
class RaceApprovals implements fc.AsyncCommand<Model, Real> {
  check = (model: Readonly<Model>) =>
    model.pendingKinds.length > 0 &&
    model.pendingKinds.every((kind) => kind === "approval");
  run = async (model: Model, real: Real) => {
    const { ledger } = real;
    const failuresBefore = ledger.failures;
    const cards = [...ledger.pending];
    const other = await real.harness.openWebClient(real.threadId);
    try {
      ledger.effects.push(...cards);
      real.harness.script(
        real.threadId,
        ...planRequests(ledger, [TEXT_ANSWER], real.nextId, "continuation"),
      );
      const approveAll = async (page: WebChatClient) => {
        for (const id of cards) {
          await page.approve(id, true);
        }
      };
      await Promise.all([approveAll(real.client), approveAll(other)]);
      // Either page may lose; the first page's report counts for the pair.
      const firstPageErrors = real.client.takeErrors();
      await checkStalePage(real, other, firstPageErrors.length > 0);
    } finally {
      other.dispose();
    }
    // Whichever tab lost holds a refused view; the user reloads it.
    real.client.dispose();
    await showLoadedPage(real);
    await verify(model, real, { failuresBefore });
  };
  toString = () => "RaceApprovals";
}

/** A model the harness's organization offers beside its default. */
const OTHER_MODEL = `openai::${HARNESS_SECOND_MODEL_ID}`;

/** The user picks the matters the chat draws from: the thread stores them
 *  with the next request the server accepts, and not before. */
class SelectMatters implements fc.AsyncCommand<Model, Real> {
  static readonly allows = () => true;
  readonly picks: readonly MatterPick[];
  constructor(picks: readonly MatterPick[]) {
    this.picks = picks;
  }
  check = SelectMatters.allows;
  run = async (model: Model, real: Real) => {
    const { ledger } = real;
    ledger.settings.picked = this.picks.map((pick) => ids[pick]);
    real.client.selectMatters(ledger.settings.picked);
    await verify(model, real, { failuresBefore: ledger.failures });
  };
  toString = () => `SelectMatters(${JSON.stringify(this.picks)})`;
}

/** The user picks the thread's model, or Auto: stored at once, before the
 *  first message too. */
class SelectModel implements fc.AsyncCommand<Model, Real> {
  static readonly allows = () => true;
  readonly choice: string | null;
  constructor(choice: string | null) {
    this.choice = choice;
  }
  check = SelectModel.allows;
  run = async (model: Model, real: Real) => {
    storeSettings(real.ledger, { model: this.choice });
    await real.client.selectModel(this.choice);
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () => `SelectModel(${JSON.stringify(this.choice)})`;
}

/** The user turns web search on or off: stored at once, before the first
 *  message too. */
class SetWebSearch implements fc.AsyncCommand<Model, Real> {
  static readonly allows = () => true;
  readonly enabled: boolean;
  constructor(enabled: boolean) {
    this.enabled = enabled;
  }
  check = SetWebSearch.allows;
  run = async (model: Model, real: Real) => {
    storeSettings(real.ledger, { webSearch: this.enabled });
    await real.client.setWebSearch(this.enabled);
    await verify(model, real, { failuresBefore: real.ledger.failures });
  };
  toString = () => `SetWebSearch(${String(this.enabled)})`;
}

/**
 * The user replaces one of their own messages: it and every later turn leave
 * the thread, with whatever they still waited on, and the edited message is
 * answered in its place.
 */
class EditMessage implements fc.AsyncCommand<Model, Real> {
  static readonly allows = (model: Readonly<Model>) =>
    model.turn > 0 && !isBusy(model);
  readonly pick: number;
  readonly runs: readonly RunShape[];
  constructor(pick: number, runs: readonly RunShape[]) {
    this.pick = pick;
    this.runs = runs;
  }
  check = EditMessage.allows;
  run = async (model: Model, real: Real) => {
    const { harness, ledger, threadId } = real;
    const failuresBefore = ledger.failures;
    const target = (this.pick % model.turn) + 1;
    const questions = (await harness.readThreadMessages(threadId)).filter(
      ({ role }) => role === "user",
    );
    // The fixture must reach the fault: one question per turn.
    expect(questions).toHaveLength(ledger.turn);
    const { id } = questions[target - 1] ?? panic(`No question ${target}`);
    rewindTo(ledger, target - 1);
    ledger.turn = target;
    harness.script(
      threadId,
      ...planRequests(ledger, this.runs, real.nextId, "message"),
    );
    expect(await real.client.editUserMessage(id, "Draft the lease")).toEqual({
      type: "accepted",
    });
    await approveCardsOnScreen(real);
    await verify(model, real, { failuresBefore });
  };
  toString = () =>
    `EditMessage(${String(this.pick)}, ${JSON.stringify(this.runs)})`;
}

// --- Every action the page offers ------------------------------------------

type CommandCoverage = {
  allows: (model: Readonly<Model>) => boolean;
  commands: string;
  type: "commands";
};
type ReadingCoverage = { act: (real: Real) => Promise<void>; type: "reading" };
type TestCoverage = {
  action: keyof WebChatClient;
  file: string;
  type: "test";
};

/**
 * Where each action the chat thread page offers (`CHAT_USER_ACTIONS` in
 * `apps/web/src/components/chat/chat-user-actions.ts`) runs through the web
 * client against the server: by the commands whose preconditions `allows`
 * joins, which may not be stricter than the page, or in an integration test
 * that calls the client's `action`. An action that only reads, or changes
 * the page alone, is taken before and after a grant and must send no write.
 * An action that runs nowhere yet is in `CHAT_PAGE_ACTION_GAPS`; one in
 * neither place, or in both, does not compile.
 */
type ActionCoverage = CommandCoverage | ReadingCoverage | TestCoverage;

const byCommands = (
  commands: string,
  allows: (model: Readonly<Model>) => boolean,
): CommandCoverage => ({ allows, commands, type: "commands" });
const byReading = (act: (real: Real) => Promise<void>): ReadingCoverage => ({
  act,
  type: "reading",
});
/** `file` is relative to `apps/api`. */
const byTest = (file: string, action: keyof WebChatClient): TestCoverage => ({
  action,
  file,
  type: "test",
});

const ACTION_COVERAGE = {
  "allow-in-conversation": byCommands(
    "ResolveCards (allow-in-conversation), AnswerOnStaleTab",
    ResolveCards.allows,
  ),
  "allow-once": byCommands(
    "ResolveCards, AnswerOnStaleTab, RaceApprovals",
    ResolveCards.allows,
  ),
  "always-allow": byCommands(
    "ResolveCards (always-allow), AnswerOnStaleTab",
    ResolveCards.allows,
  ),
  "answer-question": byCommands(
    "ResolveCards, AnswerOnStaleTab",
    ResolveCards.allows,
  ),
  deny: byCommands("ResolveCards, AnswerOnStaleTab", ResolveCards.allows),
  "edit-message": byCommands("EditMessage", EditMessage.allows),
  fork: byCommands("ForkFrom", ForkFrom.allows),
  "new-chat": byCommands("LeaveThread", LeaveThread.allows),
  retry: byCommands("ResendLatest", ResendLatest.allows),
  "run-client-tool": byCommands("ResolveCards", ResolveCards.allows),
  "select-matters": byCommands("SelectMatters", SelectMatters.allows),
  "select-model": byCommands("SelectModel", SelectModel.allows),
  stop: byCommands("StopRunningCall, StopMidStream", StopRunningCall.allows),
  "toggle-web-search": byCommands("SetWebSearch", SetWebSearch.allows),
  // Sends a message with a file part ready made: the picker and the upload
  // before it do not run.
  "attach-files": byTest(
    "src/handlers/chat/stored-parts-send-mode.integration.test.ts",
    "sendUserContent",
  ),
  "edit-answer": byTest(
    "src/handlers/chat/answer-again.integration.test.ts",
    "answerAgain",
  ),
  // While a turn runs, the composer queues the message; the queue is the
  // server's, whose sender the harness does not run.
  send: byCommands(
    "SendUserMessage, StopMidStream, MessagePastCards",
    (model) =>
      SendUserMessage.allows(model) ||
      MessagePastCards.allows(model) ||
      isBusy(model),
  ),
  "check-stored-grant": byReading(async ({ client, ledger }) => {
    expect(await client.checkStoredGrant(APPROVAL_TOOL_NAME)).toBe(
      ledger.grant !== "none",
    );
  }),
} satisfies Record<Exclude<ChatUserAction, ChatPageActionGap>, ActionCoverage>;
type DrivenAction = keyof typeof ACTION_COVERAGE;
/** The actions commands drive: each states when the page offers it. */
type CommandAction = {
  [A in DrivenAction]: (typeof ACTION_COVERAGE)[A] extends CommandCoverage
    ? A
    : never;
}[DrivenAction];

/** The keys of a total record, as the union they are. */
const kindsOf = <K extends string>(record: Record<K, unknown>): K[] =>
  Object.keys(record).filter((key): key is K => Object.hasOwn(record, key));

/**
 * The actions the page offers on the live view that the model's commands do
 * not allow: a precondition stricter than the page's.
 */
const findUncoveredActions = async (
  model: Readonly<Model>,
  real: Real,
): Promise<OracleViolation[]> => {
  const web = await loadWebChat();
  const messages = real.client.messages();
  const { error, hasError, requestActive, stopStatus } =
    real.client.runtimeState();
  const isGenerating = web.isChatTurnGenerating({
    hasError:
      hasError ||
      web.getChatAssistantTurnError(messages.at(-1) ?? null) !== undefined,
    messages,
    requestActive,
    sessionGenerating: false,
    stopStatus,
  });
  const answers = messages.filter(({ role }) => role === "assistant");
  const offeredOnAnswer = (gate: typeof web.canForkAssistantMessage): boolean =>
    answers.some(({ id }) =>
      gate({ error, isGenerating, messageId: id, messages }),
    );
  const cards = real.client.cards();
  const hasApproval = cards.some(({ kind }) => kind === "approval");
  const offered: Record<CommandAction, boolean> = {
    "allow-in-conversation": hasApproval,
    "allow-once": hasApproval,
    "always-allow": hasApproval,
    "answer-question": cards.some(({ kind }) => kind === "answer"),
    deny: hasApproval,
    // The Send of a sent message's open editor.
    "edit-message":
      !isGenerating && messages.some(({ role }) => role === "user"),
    fork: offeredOnAnswer(web.canForkAssistantMessage),
    "new-chat": true,
    retry: offeredOnAnswer(web.canRetryAssistantMessage),
    // Between commands only a client call the page still runs keeps it busy.
    "run-client-tool": isGenerating,
    "select-matters": true,
    "select-model": true,
    send: true,
    stop: isGenerating,
    "toggle-web-search": true,
  };
  return violationsOf(
    CHAT_ORACLE.modelCoversPageActions,
    kindsOf(offered).flatMap((action) => {
      const { allows, commands } = ACTION_COVERAGE[action];
      return offered[action] && !allows(model)
        ? [{ action, commands, model }]
        : [];
    }),
  );
};

// --- Generators -----------------------------------------------------------

/** A step's calls: server calls the loop runs or rejects at once, calls that
 *  wait on the user, or client calls the page answers on its own. */
const callsArb = fc.oneof(
  fc.array(fc.constantFrom<CallKind>("plain", "rejected"), { maxLength: 4 }),
  fc.array(fc.constantFrom<CallKind>("approval", "ask-user"), {
    maxLength: 4,
    minLength: 1,
  }),
  fc.array(fc.constant<CallKind>("client"), { maxLength: 2, minLength: 1 }),
);
/** A step's calls in any mix, as a model may make them. */
export const mixedCallsArb = fc.array(
  fc.constantFrom<CallKind>(
    "plain",
    "rejected",
    "approval",
    "ask-user",
    "client",
  ),
  { maxLength: 4, minLength: 1 },
);

/** The runs a step's requests answer with, built from steps whose calls
 *  `calls` shapes: its own, then the ones `approve-all` sends. */
export const runsOf = (
  calls: fc.Arbitrary<CallKind[]>,
): fc.Arbitrary<RunShape[]> => {
  const stepArb: fc.Arbitrary<StepShape> = fc.record({
    calls,
    cutOff: fc.boolean(),
    reasoning: fc.boolean(),
    text: fc.boolean(),
    textAfterCalls: fc.boolean(),
  });
  const stepsArb: fc.Arbitrary<StepShape[]> = fc.array(stepArb, {
    maxLength: 3,
    minLength: 1,
  });
  // A model run: steps, or now and then a provider call that fails before
  // it answers.
  const runArb: fc.Arbitrary<RunShape> = fc.oneof(
    { arbitrary: stepsArb, weight: 5 },
    { arbitrary: fc.constantFrom<RunShape>("empty", "fail"), weight: 1 },
  );
  return fc.array(runArb, { maxLength: 3, minLength: 1 });
};
const decisionsArb = fc.array(
  fc.constantFrom<Decision>(
    "allow-in-conversation",
    "always-allow",
    "approve",
    "approve-all",
    "deny",
  ),
  { maxLength: 4, minLength: 4 },
);

/** The steps of a conversation in one tab, and the races a second tab
 *  brings. */
const conversationCommandsOf = (runsArb: fc.Arbitrary<RunShape[]>) => [
  fc
    .tuple(runsArb, fc.constantFrom("Draft the NDA", "Continue"))
    .map(([runs, text]) => new SendUserMessage(runs, text)),
  fc
    .tuple(decisionsArb, runsArb)
    .map(
      ([decisions, continuations]) =>
        new ResolveCards(decisions, continuations),
    ),
  fc.constant(new ReloadPage()),
  runsArb.map((runs) => new ResendLatest(runs)),
  fc
    .tuple(decisionsArb, runsArb, fc.boolean())
    .map(
      ([decisions, continuations, approved]) =>
        new AnswerOnStaleTab(decisions, continuations, approved),
    ),
  fc.constant(new RaceApprovals()),
];
export const conversationCommands = conversationCommandsOf(runsOf(callsArb));

/**
 * Every step the page offers: the conversation's own, over steps of any mix
 * of calls, and a fork, a Stop, a new message typed past waiting cards, and
 * any step taken in a second tab.
 */
export const pageActionCommandsOf = (runsArb: fc.Arbitrary<RunShape[]>) => [
  ...conversationCommandsOf(runsArb),
  fc.nat({ max: 5 }).map((pick) => new ForkFrom(pick)),
  fc.constant(new StopRunningCall()),
  fc.constant(new LeaveThread()),
  fc
    .tuple(fc.nat({ max: 5 }), runsArb)
    .map(([pick, runs]) => new EditMessage(pick, runs)),
  fc
    .subarray<MatterPick>(["wsA1", "wsA2"])
    .map((picks) => new SelectMatters(picks)),
  fc.constantFrom(null, OTHER_MODEL).map((choice) => new SelectModel(choice)),
  fc.boolean().map((enabled) => new SetWebSearch(enabled)),
  fc
    .constantFrom<"after-tool-end" | "before-tool-end">(
      "after-tool-end",
      "before-tool-end",
    )
    .map((quietAt) => new StopMidStream(quietAt)),
  fc
    .constantFrom("Use the buyer's form", "Start over")
    .map((text) => new MessagePastCards(text)),
  fc
    .oneof(
      fc
        .tuple(runsArb, fc.constantFrom("Draft the NDA", "Continue"))
        .map(([runs, text]) => new SendUserMessage(runs, text)),
      fc
        .tuple(decisionsArb, runsArb)
        .map(
          ([decisions, continuations]) =>
            new ResolveCards(decisions, continuations),
        ),
      runsArb.map((runs) => new ResendLatest(runs)),
    )
    .map((step) => new OnSecondTab(step)),
];

export const messagePastCardsCommand = fc
  .constantFrom("Use the buyer's form", "Start over")
  .map((text) => new MessagePastCards(text));

const openConversation = async () => {
  // An `always` grant an earlier conversation stored would cover this one.
  await testDb
    .delete(chatToolGrants)
    .where(eq(chatToolGrants.mcpConnectorId, APPROVAL_CONNECTOR_ID));
  const ledger = newLedger();
  const harness = createApprovalHarness({
    model: installScriptedProvider({ testState }),
    grantableApprovalConnectorId: APPROVAL_CONNECTOR_ID,
    ids,
    profile,
    recordAuditEvent: async (_tx, event) => {
      ledger.audits.push(event);
      await Promise.resolve();
    },
    safeDb,
    scopedDb,
    testDb,
  });
  const threadId = newThread();
  let idCount = 0;
  const real: Real = {
    client: await harness.openWebClient(threadId),
    harness,
    ledger,
    nextId: () => {
      idCount += 1;
      return `call-${String(idCount)}`;
    },
    threadId,
  };
  const model: Model = {
    latest: "none",
    pendingKinds: [],
    turn: 0,
    waiting: new Map(),
  };
  return { model, real };
};

const closeConversation = async ({ real }: { real: Real }) => {
  real.client.dispose();
  await real.harness.close();
};

export const conversationsProperty = (
  commands: fc.Arbitrary<Iterable<fc.AsyncCommand<Model, Real>>>,
) =>
  fc.property(commands, async (sequence) => {
    const conversation = await openConversation();
    try {
      await fc.asyncModelRun(() => conversation, sequence);
    } finally {
      await closeConversation(conversation);
    }
  });

// --- Example cases----------------------------------------------------------

/** Runs `steps` on a fresh conversation. */
const inConversation = async (
  steps: (model: Model, real: Real) => Promise<void>,
) => {
  const conversation = await openConversation();
  try {
    await steps(conversation.model, conversation.real);
  } finally {
    await closeConversation(conversation);
  }
};

/**
 * A message typed while cards wait leaves them waiting, as stored and on
 * screen, and a reload reads the same.
 */
const keepWaitingPastAMessage = async (
  calls: CallKind[],
  reasoning: boolean,
) => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [[{ ...STEP, calls, reasoning }]],
      "Draft the NDA",
    ).run(model, real);
    // The fixture must reach the fault: every call still waits.
    expect(real.ledger.pending).toHaveLength(calls.length);
    await new MessagePastCards("Use the buyer's form").run(model, real);
    expect(real.ledger.pending).toHaveLength(calls.length);
    await new ReloadPage().run(model, real);
  });
};

const stopWhileStreaming = async (
  quietAt: "after-tool-end" | "before-tool-end",
) => {
  await inConversation(async (model, real) => {
    await new StopMidStream(quietAt).run(model, real);
    await new ReloadPage().run(model, real);
  });
};

const forkWhileAQuestionWaits = async () => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [[{ ...STEP, calls: ["ask-user"] }]],
      "Draft the NDA",
    ).run(model, real);
    await new ForkFrom(0).run(model, real);
    // The fixture must reach the fault: the fork settled the question.
    expect(model.pendingKinds).toEqual([]);
    await new SendUserMessage([TEXT_ANSWER], "Use the buyer's form").run(
      model,
      real,
    );
  });
};

/** One of two approvals denied, and the run goes on past their step: the
 *  next message's request answers the denial right after the step. */
const denyBeforeLaterSteps = async () => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [[{ ...STEP, calls: ["approval", "approval"] }]],
      "Draft the NDA",
    ).run(model, real);
    await new ResolveCards(
      ["deny", "approve"],
      [
        [
          { ...STEP, calls: ["plain"] },
          { ...STEP, text: true },
        ],
      ],
    ).run(model, real);
    await new SendUserMessage([TEXT_ANSWER], "Use the buyer's form").run(
      model,
      real,
    );
  });
};

/** A turn that thinks before a call and again before its answer: the next
 *  message's request replays each signed thinking block on its own step. */
const replayThinkingPerStep = async () => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [
        [
          { ...STEP, calls: ["plain"], reasoning: true },
          { ...STEP, reasoning: true, text: true },
        ],
      ],
      "Draft the NDA",
    ).run(model, real);
    await new SendUserMessage([TEXT_ANSWER], "Use the buyer's form").run(
      model,
      real,
    );
  });
};

const stopARunningClientCall = async () => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [[{ ...STEP, calls: ["client"] }]],
      "Draft the NDA",
    ).run(model, real);
    // The fixture must reach the fault: the page still runs the call.
    expect(model.pendingKinds).toEqual(["client"]);
    await new StopRunningCall().run(model, real);
    await new ReloadPage().run(model, real);
  });
};

const leaveARunningClientCall = async () => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [[{ ...STEP, calls: ["client"] }]],
      "Draft the NDA",
    ).run(model, real);
    // The fixture must reach the fault: the page still runs the call.
    expect(model.pendingKinds).toEqual(["client"]);
    await new LeaveThread().run(model, real);
    // Leaving stopped nothing: the turn still waits on the call.
    expect(model.pendingKinds).toEqual(["client"]);
  });
};

const STEP: StepShape = {
  calls: [],
  cutOff: false,
  reasoning: false,
  text: false,
  textAfterCalls: false,
};

/** Takes `steps` in order on a fresh conversation, as the page offers them. */
const takeSteps = async (
  steps: readonly fc.AsyncCommand<Model, Real>[],
): Promise<void> =>
  await inConversation(async (model, real) => {
    for (const step of steps) {
      expect(step.check(model)).toBe(true);
      await step.run(model, real);
    }
  });

const WAITING_STEP: RunShape = [{ ...STEP, calls: ["approval"] }];

/** Conversations that take each settings and edit action where it matters:
 *  before the first message, around a refused request, and mid-thread. */
const SETTINGS_AND_EDITS: Record<
  string,
  readonly fc.AsyncCommand<Model, Real>[]
> = {
  "settings picked before the first message": [
    new SelectModel(OTHER_MODEL),
    new SetWebSearch(true),
    new SelectMatters(["wsA1"]),
    new SendUserMessage([TEXT_ANSWER], "Draft the NDA"),
    new ReloadPage(),
  ],
  "a model picked between turns and while one waits": [
    new SendUserMessage([TEXT_ANSWER], "Draft the NDA"),
    new SelectModel(OTHER_MODEL),
    new SendUserMessage([WAITING_STEP], "Continue"),
    new SelectModel(null),
    new ResolveCards(["approve"], [TEXT_ANSWER]),
    new SendUserMessage([TEXT_ANSWER], "Continue"),
  ],
  "matters picked for a message the server refuses": [
    new SelectMatters(["wsA1"]),
    new SendUserMessage([WAITING_STEP], "Draft the NDA"),
    new SelectMatters(["wsA2"]),
    new MessagePastCards("Start over"),
    new ResolveCards(["approve"], [TEXT_ANSWER]),
  ],
  // The prompt names the thread's matters, so it starts over once they change
  // and holds again from there.
  "matters picked between two messages": [
    new SendUserMessage([TEXT_ANSWER], "Draft the NDA"),
    new SelectMatters(["wsA1"]),
    new SendUserMessage([TEXT_ANSWER], "Continue"),
    new SendUserMessage([TEXT_ANSWER], "Continue"),
  ],
  "matters picked and never sent": [
    new SendUserMessage([TEXT_ANSWER], "Draft the NDA"),
    new SelectMatters(["wsA2"]),
    new ReloadPage(),
    new SendUserMessage([TEXT_ANSWER], "Continue"),
  ],
  "an edited message in the middle": [
    new SendUserMessage([TEXT_ANSWER], "Draft the NDA"),
    new SendUserMessage([TEXT_ANSWER], "Continue"),
    new SendUserMessage([WAITING_STEP], "Continue"),
    new EditMessage(1, [TEXT_ANSWER]),
    new SendUserMessage([TEXT_ANSWER], "Continue"),
  ],
  "an edited message whose answer waits": [
    new SendUserMessage([WAITING_STEP], "Draft the NDA"),
    new EditMessage(0, [WAITING_STEP]),
    new ResolveCards(["deny"], [TEXT_ANSWER]),
  ],
};

/** A table's test, called as bun's: no `.skip`, `.only` or other modifier. */
type ShardTestCall<T extends readonly unknown[]> = (
  ...args: Parameters<Test<T>>
) => void;

/** bun's `test.each` overloads, each returning a `ShardTestCall`. */
type ShardEach = {
  <T extends Readonly<[unknown, ...unknown[]]>>(
    table: readonly T[],
  ): ShardTestCall<T>;
  <T extends readonly unknown[]>(table: readonly T[]): ShardTestCall<T>;
  <const T>(table: readonly T[]): ShardTestCall<[T]>;
};

/**
 * bun's `test` for one shard: a test, or a table of tests, registers only
 * when `inShard` keeps its title.
 */
const shardedTest = (inShard: (title: string) => boolean) => {
  const shardTest = (...args: Parameters<typeof bunTest>) => {
    if (inShard(args[0])) {
      bunTest(...args);
    }
  };
  const each = asTestRaw<ShardEach>((table: readonly unknown[]) => {
    const registered = bunTest.each(table);
    return (...args: Parameters<typeof registered>) => {
      if (inShard(args[0])) {
        registered(...args);
      }
    };
  });
  return Object.assign(shardTest, { each });
};

/**
 * The live view suite of one shard file: the fixture, and the tests whose
 * title `liveReloadParityShardOf` gives `shard`.
 */
export const registerLiveReloadParity = ({
  file,
  shard,
}: {
  file: string;
  shard: number;
}) => {
  registerLiveReloadParityFixture(file);
  const test = shardedTest((title) => liveReloadParityShardOf(title) === shard);
  registerLiveView(test);
};

/** The last answer's text, calls and results, in the order it holds them. */
const partOrderOf = (messages: readonly UIMessage[]): string[] => {
  const answer = messages.findLast(({ role }) => role === "assistant");
  return (answer?.parts ?? []).flatMap((part) => {
    if (part.type === "text") {
      return [`text:${part.content}`];
    }
    if (part.type === "tool-call") {
      return [`call:${part.id}`];
    }
    return part.type === "tool-result" ? [`result:${part.toolCallId}`] : [];
  });
};

const expectPartOrder = async (real: Real, order: readonly string[]) => {
  expect({
    live: partOrderOf(real.client.messages()),
    reloaded: partOrderOf(await real.harness.reloadView(real.threadId)),
  }).toEqual({ live: [...order], reloaded: [...order] });
};

/** The model writes on after a call that waits: the text stays below the
 *  card, before and after the user answers it. */
const keepTextBelowWaitingCard = async ({
  call,
  decision,
  reloadFirst,
  text,
}: {
  call: CallKind;
  decision: Decision;
  /** Answer the card on a page that loaded it from the stored thread. */
  reloadFirst: boolean;
  text: boolean;
}) => {
  await inConversation(async (model, real) => {
    const waiting = [
      ...(text ? ["text:Answer call-1"] : []),
      "call:call-2",
      "text:After call-1",
    ];
    await new SendUserMessage(
      [[{ ...STEP, calls: [call], text, textAfterCalls: true }]],
      "Draft the NDA",
    ).run(model, real);
    await expectPartOrder(real, waiting);
    if (reloadFirst) {
      await new ReloadPage().run(model, real);
    }
    await new ResolveCards([decision], [TEXT_ANSWER]).run(model, real);
    await expectPartOrder(real, [
      ...waiting,
      "result:call-2",
      "text:Answer call-3",
    ]);
  });
};

/** Every mix of two calls, then text: answering the cards goes on with the
 *  turn, and the next message's request can be built from it. */
const continuePastTextAfterCalls = async (
  calls: CallKind[],
  decision: Decision,
) => {
  await inConversation(async (model, real) => {
    await new SendUserMessage(
      [[{ ...STEP, calls, textAfterCalls: true }]],
      "Draft the NDA",
    ).run(model, real);
    // The fixture must reach the fault: the text follows calls that wait.
    expect(partOrderOf(real.client.messages())).toContain("text:After call-1");
    expect(real.ledger.pending.length).toBeGreaterThan(0);
    await new ResolveCards([decision], [TEXT_ANSWER]).run(model, real);
    await new SendUserMessage([TEXT_ANSWER], "Use the buyer's form").run(
      model,
      real,
    );
  });
};

/** A second tab that joins the run once the text after the call has streamed
 *  shows the parts in the order the first tab does. */
const joinAfterTextBelowCard = async () => {
  await inConversation(async (_model, real) => {
    const { harness, threadId } = real;
    const joined = Promise.withResolvers<undefined>();
    const hasTextBelow = (messages: readonly UIMessage[]) =>
      partOrderOf(messages).some((part) => part.startsWith("text:Below"));
    harness.streamLive(threadId);
    let other: WebChatClient | undefined;
    try {
      harness.script(threadId, [
        {
          pause: {
            at: "after-tool-end",
            wait: async () => {
              await joined.promise;
            },
          },
          text: "Above",
          // Enough chunks to flush the SDK batch before the pause.
          textChunks: ["Above", ...Array.from({ length: 27 }, () => " ")],
          textAfterCalls: "Below",
          toolCalls: [scriptedCall("ask-user", "call-1")],
          type: "step",
        },
      ]);
      await real.client.startUserMessage(
        Bun.randomUUIDv7(),
        "Draft the NDA",
        (messages) => toolCallIdsOf(messages).includes("call-1"),
      );
      other = await harness.openWebClient(threadId);
      const joining = other;
      await joining.waitForMessages((messages) =>
        toolCallIdsOf(messages).includes("call-1"),
      );
      expect(joining.runtimeState().requestActive).toBe(true);
      joined.resolve(undefined);
      await Promise.all([
        real.client.waitForMessages(hasTextBelow),
        joining.waitForMessages(hasTextBelow),
      ]);
      await Promise.all([real.client.settle(), joining.settle()]);
      const order = [
        `text:Above${" ".repeat(27)}`,
        "call:call-1",
        "text:Below",
      ];
      await expectPartOrder(real, order);
      expect(partOrderOf(joining.messages())).toEqual(order);
    } finally {
      joined.resolve(undefined);
      other?.dispose();
      harness.streamWhole(threadId);
    }
  });
};

const registerLiveView = (test: ReturnType<typeof shardedTest>) =>
  describe("a conversation's live view", () => {
    test.each([
      ["an answered question", "ask-user", "approve"],
      ["an approved call", "approval", "approve"],
      ["a denied call", "approval", "deny"],
    ] satisfies [string, CallKind, Decision][])(
      "keeps text written after a waiting call below its card: %s",
      async (_label, call, decision) => {
        for (const text of [false, true]) {
          await keepTextBelowWaitingCard({
            call,
            decision,
            reloadFirst: false,
            text,
          });
        }
      },
      API_TEST_TIMEOUT_MS,
    );

    test.each([
      ["an answered question", "ask-user", "approve"],
      ["an approved call", "approval", "approve"],
      ["a denied call", "approval", "deny"],
    ] satisfies [string, CallKind, Decision][])(
      "keeps text below a card answered on a reloaded page: %s",
      async (_label, call, decision) => {
        await keepTextBelowWaitingCard({
          call,
          decision,
          reloadFirst: true,
          text: false,
        });
      },
      API_TEST_TIMEOUT_MS,
    );

    test.each(
      (
        [
          ["approval", "ask-user"],
          ["ask-user", "approval"],
          ["plain", "approval"],
          ["approval", "plain"],
          ["approval", "client"],
          ["approval", "approval"],
        ] satisfies [CallKind, CallKind][]
      ).flatMap((calls) =>
        (["approve", "deny"] as const).map(
          (decision) => [calls.join(" and "), decision, calls] as const,
        ),
      ),
    )(
      "goes on after text follows two calls: %s, %s",
      async (_label, decision, calls) => {
        await continuePastTextAfterCalls(calls, decision);
      },
      API_TEST_TIMEOUT_MS,
    );

    test(
      "shows text below a waiting card in a tab that joins the run",
      joinAfterTextBelowCard,
      API_TEST_TIMEOUT_MS,
    );

    test.each([
      ["an approval", "approval", ["approve"]],
      ["a client call", "client", []],
    ] satisfies [string, CallKind, Decision[]][])(
      "keeps the first step's reasoning when the answer continues after %s",
      async (_label, call, decisions) => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: [call], reasoning: true }]],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: the answer the run continues
          // already holds a thinking part when the next step reasons again.
          expect(
            real.client
              .messages()
              .flatMap(({ parts }) =>
                parts.filter((part) => part.type === "thinking"),
              ),
          ).toHaveLength(1);
          expect(real.ledger.pending).toHaveLength(1);
          await new ResolveCards(decisions, [
            [{ ...STEP, reasoning: true }],
          ]).run(model, real);
          // Each step keeps its own text and provider signature on reload.
          const reloaded = (
            await real.harness.readThreadMessages(real.threadId)
          ).flatMap(({ parts }) =>
            parts.flatMap((part) => (part.type === "thinking" ? [part] : [])),
          );
          expect(reloaded.map(({ content }) => content)).toEqual([
            "Thinking call-1",
            "Thinking call-3",
          ]);
          const signatures = reloaded.map(({ signature }) => signature);
          expect(signatures).toEqual([expect.any(String), expect.any(String)]);
          expect(new Set(signatures).size).toBe(2);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );
    test(
      "keeps every card after an approval on a message that already holds a tool result",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [
              [
                { ...STEP, calls: ["plain"] },
                { ...STEP, calls: ["approval"], text: true },
              ],
            ],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: the owning message holds a tool
          // result before the approved call, so the engine splits it on replay.
          expect(real.ledger.pending).toHaveLength(1);

          await new ResolveCards(
            ["approve-all", "approve-all", "approve-all", "approve-all"],
            [[{ ...STEP, calls: ["approval"], text: true }]],
          ).run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "keeps a denied call denied when the model then asks for another approval",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval"] }]],
            "Delete the NDA",
          ).run(model, real);
          await new ResolveCards(
            ["deny"],
            [[{ ...STEP, calls: ["approval"], text: true }]],
          ).run(model, real);
          // The fixture must reach the fault: the denied call and the new request
          // share one message, which the next snapshot carries.
          expect(real.ledger.pending).toHaveLength(1);
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "accepts an approval of the call the model asks for after a denial",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval"] }]],
            "Delete the NDA",
          ).run(model, real);
          await new ResolveCards(
            ["deny"],
            [[{ ...STEP, calls: ["approval"], text: true }]],
          ).run(model, real);
          // The fixture must reach the fault: a card for the model's next call
          // sits on the message that holds the denial.
          expect(real.ledger.pending).toHaveLength(1);
          await new ResolveCards(["approve"], [TEXT_ANSWER]).run(model, real);
          expect(real.ledger.effects).toHaveLength(1);
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each(["allow-in-conversation", "always-allow"] as const)(
      "runs the approved calls once their tool is granted while the cards wait (%s)",
      async (decision) => {
        await inConversation(async (model, real) => {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval", "approval"] }]],
            "Delete the drafts",
          ).run(model, real);
          // The fixture must reach the fault: both cards wait when the first
          // one stores the grant, and the second is answered under it.
          expect(real.ledger.pending).toHaveLength(2);
          await new ResolveCards(
            [decision],
            [[{ ...STEP, calls: ["approval"], text: true }]],
          ).run(model, real);
          expect(real.ledger.grant).toBe(GRANT_SCOPE_OF[decision]);
          expect(real.harness.executions).toHaveLength(3);
          // The next message runs the tool without asking.
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval"] }]],
            "Delete the last one",
          ).run(model, real);
          expect(real.harness.executions).toHaveLength(4);
          // A fork keeps an `always` grant, and leaves a conversation grant
          // behind.
          await new ForkFrom(0).run(model, real);
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval"] }]],
            "Delete it in the copy",
          ).run(model, real);
          await new ReloadPage().run(model, real);
        });
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    const failsBeforeAnswering: [
      string,
      FailureShape,
      RunShape[] | null,
      Decision,
    ][] = [
      ["a new message", "fail", null, "approve"],
      ["an answer", "fail", [[{ ...STEP, calls: ["ask-user"] }]], "approve"],
      ["a new message", "report-error", null, "approve"],
      [
        "an answer",
        "report-error",
        [[{ ...STEP, calls: ["ask-user"] }]],
        "approve",
      ],
      ["an answer", "empty", [[{ ...STEP, calls: ["ask-user"] }]], "approve"],
      ["an approval", "empty", [[{ ...STEP, calls: ["approval"] }]], "approve"],
      ["a denial", "empty", [[{ ...STEP, calls: ["approval"] }]], "deny"],
      ["a denial", "fail", [[{ ...STEP, calls: ["approval"] }]], "deny"],
      [
        "a denial",
        "report-error",
        [[{ ...STEP, calls: ["approval"] }]],
        "deny",
      ],
    ];

    test.each(failsBeforeAnswering)(
      "keeps one message for the turn when the model fails before answering %s (%s)",
      async (_label, failure, first, decision) => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          if (first === null) {
            await new SendUserMessage([failure], "Draft the NDA").run(
              model,
              real,
            );
          } else {
            await new SendUserMessage(first, "Draft the NDA").run(model, real);
            await new ResolveCards([decision], [failure]).run(model, real);
          }
          // The fixture must reach the fault: the model call failed.
          expect(real.ledger.latest).toBe("failed");
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    // The model stopped with an empty message after the user answered its
    // question, and spent completion tokens doing it. The message it continued
    // already held the question, so neither the token count nor the message's
    // parts said the run had answered nothing.
    test(
      "fails the turn, retryably, when the model answers a question with nothing",
      async () => {
        await inConversation(async (model, real) => {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["ask-user"] }]],
            "Draft the NDA",
          ).run(model, real);
          await new ResolveCards(["approve"], ["empty"]).run(model, real);
          expect(
            await testDb.query.chatTurns.findMany({
              columns: {
                failureCode: true,
                failureRetryable: true,
                status: true,
              },
              where: { threadId: { eq: real.threadId } },
            }),
          ).toEqual([
            {
              failureCode: "empty-response",
              failureRetryable: true,
              status: "failed",
            },
          ]);
          // The question and its answer are still the thread's.
          const reload = await real.harness.reloadView(real.threadId);
          expect(
            reload.flatMap(({ parts }) =>
              parts.flatMap((part) =>
                part.type === "tool-call" ? [part.output as unknown] : [],
              ),
            ),
          ).toEqual([ASK_USER_ANSWER]);
        });
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "answers a message on the fallback model when the first answer is empty",
      async () => {
        await inConversation(async (model, real) => {
          await new SendUserMessage(["empty"], "Draft the NDA").run(
            model,
            real,
          );
          expect(real.ledger.latest).toBe("text");
          expect(
            await testDb.query.chatTurns.findMany({
              columns: { failureCode: true, status: true },
              where: { threadId: { eq: real.threadId } },
            }),
          ).toEqual([{ failureCode: null, status: "completed" }]);
          await new ReloadPage().run(model, real);
        });
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each(["approval", "ask-user"] as const)(
      "keeps a failed answer on screen when the next turn waits on %s",
      async (kind) => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(["fail"], "Draft the NDA").run(model, real);
          // The fixture must reach the fault: the next turn ends at a card,
          // whose snapshot rebuilds the page's messages.
          await new SendUserMessage(
            [[{ ...STEP, calls: [kind] }]],
            "Draft the NDA",
          ).run(model, real);
          expect(real.ledger.pending).toHaveLength(1);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each(["after-tool-end", "before-tool-end"] as const)(
      "rejoins an answer after a dropped connection without another producer (%s)",
      async (pauseAt) => {
        await inConversation(async (model, real) => {
          const { harness, ledger, threadId } = real;
          ledger.turn += 1;
          const gate = Promise.withResolvers<undefined>();
          const paused = Promise.withResolvers<undefined>();
          const steps = planRun(
            ledger,
            [{ ...STEP, calls: ["plain"] }],
            real.nextId,
            "message",
          );
          const first = steps.at(0);
          if (first?.type !== "step") {
            expect.unreachable(
              "The first planned provider step contains a plain tool call",
            );
          }
          const hasPartialAnswer = (messages: readonly UIMessage[]) =>
            messages.some(({ parts }) =>
              parts.some(
                (part) =>
                  part.type === "text" &&
                  part.content.includes("Checking the register"),
              ),
            );
          harness.streamLive(threadId);
          harness.script(threadId, [
            {
              ...first,
              text: "Checking the register",
              // 28 text chunks plus start/end and tool start/args flush the SDK batch
              // while the tool input is still open.
              textChunks: [
                "Checking the register",
                ...Array.from({ length: 27 }, () => " "),
              ],
              pause: {
                at: pauseAt,
                wait: async () => {
                  paused.resolve(undefined);
                  await gate.promise;
                },
              },
            },
            ...steps.slice(1),
          ]);
          try {
            await real.client.startUserMessage(
              Bun.randomUUIDv7(),
              "Check the register",
              hasPartialAnswer,
            );
            await paused.promise;
            harness.dropConnection(threadId);
            real.client.dispose();
            await showLoadedPage(real, threadId);
            await real.client.waitForMessages(hasPartialAnswer);
            expect(harness.modelOptionsOf(threadId)).toHaveLength(1);
            gate.resolve(undefined);
            await real.client.settle();
            expect(harness.modelOptionsOf(threadId)).toHaveLength(2);
            await verify(model, real, { failuresBefore: ledger.failures });
            await new ReloadPage().run(model, real);
          } finally {
            gate.resolve(undefined);
            harness.streamWhole(threadId);
          }
        });
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each(["after-tool-end", "before-tool-end"] as const)(
      "ends a stopped turn on the page with one Stop (%s)",
      async (quietAt) => {
        const conversation = await openConversation();
        const { real } = conversation;
        try {
          real.harness.streamLive(real.threadId);
          real.harness.script(real.threadId, [
            {
              quietUntilAborted: quietAt,
              text: "Checking the register",
              // Flush the SDK batch with the tool's input still open.
              textChunks: [
                "Checking the register",
                ...Array.from({ length: 27 }, () => " "),
              ],
              toolCalls: [
                {
                  arguments: PLAIN_TOOL_ARGUMENTS,
                  toolCallId: "call-1",
                  toolName: PLAIN_TOOL_NAME,
                },
              ],
              type: "step",
            },
          ]);
          await real.client.startUserMessage(
            Bun.randomUUIDv7(),
            "Check the register",
            (messages) =>
              messages.some(({ parts }) =>
                parts.some(({ type }) => type === "tool-call"),
              ),
          );
          await real.client.stop();
          const web = await loadWebChat();
          const messages = real.client.messages();
          expect(
            web.isChatTurnGenerating({
              hasError: false,
              messages,
              requestActive: real.client.runtimeState().requestActive,
              sessionGenerating: false,
              stopStatus: real.client.runtimeState().stopStatus,
            }),
          ).toBe(false);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "keeps a step's results in the order the page shows them",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["plain", "client"] }]],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: the server call's result is
          // stored before the page posts the client call's.
          expect(model.pendingKinds).toEqual(["client"]);
          await new ResolveCards(["approve"], [TEXT_ANSWER]).run(model, real);
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "keeps a turn whose model corrects a tool input the tool rejected",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [
              [
                { ...STEP, calls: ["rejected"] },
                { ...STEP, calls: ["plain"] },
                { ...STEP, text: true },
              ],
            ],
            "List the templates",
          ).run(model, real);
          // The fixture must reach the fault: the model saw the rejection as
          // the call's error result and went on to a stored answer.
          const [rejected] = real.ledger.calls;
          const stored = (
            await real.harness.readThreadMessages(real.threadId)
          ).flatMap(({ parts }) =>
            parts.filter(
              (part) => part.type === "tool-call" && part.id === rejected?.id,
            ),
          );
          expect(stored).toEqual([
            expect.objectContaining({
              output: { error: expect.stringContaining("Input validation") },
              state: "error",
            }),
          ]);
          await new ReloadPage().run(model, real);
          // The next request reads the rejected call and its error as stored.
          await new SendUserMessage([TEXT_ANSWER], "Anything else?").run(
            model,
            real,
          );
          const prompts = real.harness.promptsOf(real.threadId);
          // The fixture must reach the fault: three model calls in the turn
          // that recovered, then the next request's, which is handed the
          // rejection as the call's result.
          expect(prompts).toHaveLength(4);
          expect(
            prompts[3]?.filter(
              (message) =>
                message.includes(`"toolCallId":"${rejected?.id ?? ""}"`) &&
                message.includes("Input validation failed"),
            ),
          ).toHaveLength(1);
          expect(prefixBreaksOf(prompts)).toEqual([]);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "bounds every model call of a turn by the model's catalog output limit",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [
              [
                { ...STEP, calls: ["plain"] },
                { ...STEP, text: true },
              ],
            ],
            "Draft the NDA",
          ).run(model, real);
          const calls = real.harness.modelOptionsOf(real.threadId);
          // The fixture must reach the fault: a turn of two model calls.
          expect(calls).toHaveLength(2);
          // The harness's chat model is OpenAI's, which reads the allowance
          // from `max_output_tokens`.
          expect(
            calls.map((options) =>
              typeof options === "object" && options !== null
                ? (Reflect.get(options, "max_output_tokens") as unknown)
                : undefined,
            ),
          ).toEqual([
            getOutputTokenLimit(HARNESS_CHAT_MODEL_ID),
            getOutputTokenLimit(HARNESS_CHAT_MODEL_ID),
          ]);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "keeps a run's server call and the approval it then asks for",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [
              [
                { ...STEP, calls: ["plain"] },
                { ...STEP, calls: ["approval"] },
              ],
            ],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: two model steps in one run, the
          // second one tool calls only, ending at an interrupt.
          expect(real.ledger.calls.map(({ kind }) => kind)).toEqual([
            "plain",
            "approval",
          ]);
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "runs a server call at once when its model step also asks for an approval",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["plain", "approval"] }]],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: one model step holds a server
          // call and a call that waits on the user.
          expect(real.ledger.pending).toHaveLength(1);
          await new ReloadPage().run(model, real);

          await new ResolveCards(
            ["approve", "approve", "approve", "approve"],
            [[{ ...STEP, text: true }]],
          ).run(model, real);
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "accepts an approval whose model arguments spell absent fields as null",
      async () => {
        // Strict tool schemas make every optional field required and nullable,
        // so the provider sends `null` for one the model leaves out.
        const { real } = await openConversation();
        const { harness, threadId } = real;
        try {
          harness.script(threadId, [
            {
              toolCalls: [
                {
                  arguments: JSON.stringify({ name: "NDA", note: null }),
                  input: { name: "NDA" },
                  toolCallId: "call-strict",
                  toolName: APPROVAL_TOOL_NAME,
                },
              ],
              type: "step",
            },
          ]);
          await real.client.sendUserMessage(
            Bun.randomUUIDv7(),
            "Delete the NDA",
          );
          await harness.expectSoundWebClient({ client: real.client, threadId });

          harness.script(threadId, [
            { toolCalls: [], text: "Deleted.", type: "step" },
          ]);
          await real.client.approve("call-strict", true);
          await harness.expectSoundWebClient({ client: real.client, threadId });
          expect(harness.executions).toEqual(["NDA"]);
        } finally {
          await closeConversation({ real });
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "keeps every answer of a batch, and the approved call's result, when the model fails before answering",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval", "approval"], text: true }]],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: one step waits on two cards.
          expect(real.ledger.pending).toHaveLength(2);

          // One answer runs its call and one refuses it; the continuation that
          // carries both then fails. The server kept both answers, so the page
          // shows them, and the approved call's result, as a reload does.
          await new ResolveCards(["approve", "deny"], ["fail"]).run(
            model,
            real,
          );
          // The fixture must reach the fault: the tool ran and the turn failed.
          expect({
            executed: real.harness.executions,
            latest: real.ledger.latest,
          }).toEqual({ executed: real.ledger.effects, latest: "failed" });

          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "keeps every answer of a batch when its continuation fails before the model runs",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval", "approval"], text: true }]],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: one step waits on two cards.
          expect(real.ledger.pending).toHaveLength(2);

          // The resumed request fails after accepting the turn stored the
          // answers and before production: its stream refuses to open, and the
          // run stores the turn as failed.
          real.harness.refuseNextStream(real.threadId);
          const batch = decideBatch(real.ledger, ["approve", "deny"]);
          await answerBatch(real.client, real.threadId, batch);
          // The runtime the batch's last answer ran on, as the page last
          // showed it: it showed the refusal, so this is after the runtime's
          // error transition, when the SDK has settled what it keeps.
          const acted = real.client.actedRuntime();
          expect(acted.snapshot.error).toBeDefined();
          await approveCardsOnScreen(real);
          // The fixture must reach the fault: the route refused the
          // continuation, nothing ran, and the stored turn failed.
          expect(real.harness.executions).toEqual([]);
          expect(
            await testDb
              .select({
                failureCode: chatTurns.failureCode,
                status: chatTurns.status,
              })
              .from(chatTurns)
              .where(eq(chatTurns.threadId, real.threadId))
              .orderBy(...NEWEST_CHAT_TURN_FIRST)
              .limit(1),
          ).toEqual([{ failureCode: "unsupported-input", status: "failed" }]);

          // Every oracle holds: the page shows what a reload shows, with the
          // refusal reported once as the turn's failure.
          expect(
            await real.harness.checkWebClient({
              client: real.client,
              expected: { refusal: true, runFailure: true },
              threadId: real.threadId,
            }),
          ).toEqual([]);
          // The server kept both answers, so the page keeps them on their
          // cards instead of asking again, and says the approved one never
          // ran: its turn ended before production began.
          const callsOf = (messages: readonly UIMessage[]) =>
            messages.flatMap(({ parts }) =>
              parts.flatMap((part) =>
                part.type === "tool-call" ? [part] : [],
              ),
            );
          const answersOf = (messages: readonly UIMessage[]) =>
            callsOf(messages).map((part) => ({
              approved: part.approval?.approved,
              id: part.id,
              output: part.output,
              state: part.state,
            }));
          const atRefusal = answersOf(acted.snapshot.messages);
          real.client.dispose();
          await showLoadedPage(real);
          const reloaded = answersOf(real.client.messages());
          // The runtime the refusal reached kept every answer the server
          // kept. How the server ended an approved call it never started
          // comes with the page's next read of the stored thread, which
          // replaced that runtime: until then it holds the call as answered.
          expect(acted.replaced).toBe(true);
          expect(atRefusal).toEqual(
            reloaded.map((call) =>
              approvedCallEndingOf(call.output) === undefined
                ? call
                : { ...call, output: undefined, state: "approval-responded" },
            ),
          );
          const calls = callsOf(real.client.messages());
          expect(
            calls.map((part) => ({
              approved: part.approval?.approved,
              id: part.id,
            })),
          ).toEqual(
            expect.arrayContaining(
              batch.map(({ decision, id }) => ({
                approved: decision !== "deny",
                id,
              })),
            ),
          );
          const approved = batch.flatMap(({ decision, id }) =>
            decision === "deny" ? [] : [id],
          );
          expect(
            calls
              .filter(({ id }) => approved.includes(id))
              .map(({ output, state }) => ({ output, state })),
          ).toEqual(
            approved.map(() => ({
              output: endedApprovedCallOutput("not-started"),
              state: "error",
            })),
          );
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "runs an approved call once when the process serving it dies",
      async () => {
        const { real } = await openConversation();
        const { harness, threadId } = real;
        try {
          harness.script(threadId, [
            {
              type: "step",
              toolCalls: [
                {
                  arguments: approvalToolArguments("NDA"),
                  toolCallId: "call-nda",
                  toolName: APPROVAL_TOOL_NAME,
                },
              ],
            },
          ]);
          await real.client.sendUserMessage(
            Bun.randomUUIDv7(),
            "Delete the NDA",
          );
          harness.script(threadId, [{ type: "stall" }]);
          harness.crashDuringNextRequest(threadId);
          await real.client.approve("call-nda", true);
          real.client.dispose();
          // The fixture must reach the fault: the call ran before the process
          // died, so no result was stored.
          expect(harness.executions).toEqual(["NDA"]);

          await showLoadedPage(real, threadId);
          harness.script(threadId, [
            { toolCalls: [], text: "Anything else?", type: "step" },
          ]);
          await real.client.sendUserMessage(Bun.randomUUIDv7(), "Thanks");
          // This page loaded before the next turn settled the dead one, so only
          // a fresh load shows the settled call.
          real.client.dispose();
          await showLoadedPage(real, threadId);
          await harness.expectSoundWebClient({ client: real.client, threadId });

          expect(harness.executions).toEqual(["NDA"]);
        } finally {
          await closeConversation({ real });
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "settles a dead owner's turn without waiting for the next message",
      async () => {
        const { real } = await openConversation();
        const { harness, threadId } = real;
        try {
          harness.script(threadId, [
            {
              type: "step",
              toolCalls: [
                {
                  arguments: approvalToolArguments("NDA"),
                  toolCallId: "call-nda",
                  toolName: APPROVAL_TOOL_NAME,
                },
              ],
            },
          ]);
          await real.client.sendUserMessage(
            Bun.randomUUIDv7(),
            "Delete the NDA",
          );
          harness.script(threadId, [{ type: "stall" }]);
          harness.crashDuringNextRequest(threadId);
          await real.client.approve("call-nda", true);
          real.client.dispose();
          // The fixture must reach the fault: the call ran before the process
          // died, and the turn it ran in is still running.
          expect(harness.executions).toEqual(["NDA"]);

          await harness.reapOwnerlessTurns();

          await showLoadedPage(real, threadId);
          await harness.expectSoundWebClient({ client: real.client, threadId });
          expect(
            await testDb.query.chatTurns.findMany({
              columns: { interruptionReason: true, status: true },
              where: {
                threadId: { eq: threadId },
                RAW: (table) => lifecycleIs(table.status, "interrupted"),
              },
            }),
          ).toEqual([
            { interruptionReason: "owner-lost", status: "interrupted" },
          ]);
          expect(harness.executions).toEqual(["NDA"]);
        } finally {
          await closeConversation({ real });
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "asks again for an approval whose call id an interrupted turn used",
      async () => {
        // Some providers number tool calls per response, so a later turn can
        // reuse an earlier turn's call id.
        const reusedId = "call_0";
        const deleteCall = (name: string) => ({
          type: "step" as const,
          toolCalls: [
            {
              arguments: approvalToolArguments(name),
              toolCallId: reusedId,
              toolName: APPROVAL_TOOL_NAME,
            },
          ],
        });
        const { real } = await openConversation();
        const { harness, threadId } = real;
        try {
          harness.script(threadId, [deleteCall("first")]);
          await real.client.sendUserMessage(Bun.randomUUIDv7(), "Delete one");
          harness.script(threadId, [{ type: "stall" }]);
          harness.crashDuringNextRequest(threadId);
          await real.client.approve(reusedId, true);
          real.client.dispose();
          // The fixture must reach the fault: the first call ran before the
          // process died.
          expect(harness.executions).toEqual(["first"]);

          await showLoadedPage(real, threadId);
          harness.script(threadId, [deleteCall("second")]);
          await real.client.sendUserMessage(
            Bun.randomUUIDv7(),
            "Delete another",
          );

          const cards = real.client.cards();
          expect({
            cards: cards.map(({ kind }) => kind),
            renamed: cards.every(({ toolCallId }) => toolCallId !== reusedId),
            secondRan: harness.executions.includes("second"),
            violations: await harness.checkWebClient({
              client: real.client,
              threadId,
            }),
          }).toEqual({
            cards: ["approval"],
            renamed: true,
            secondRan: false,
            violations: [],
          });
        } finally {
          await closeConversation({ real });
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each([
      ["an approval", ["approval"]],
      ["an ask-user card", ["ask-user"]],
    ] satisfies [string, CallKind[]][])(
      "regenerates the latest answer while %s waits",
      async (_label, calls) => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls }]],
            "Draft the NDA",
          ).run(model, real);
          // The fixture must reach the fault: the answer still waits.
          expect(real.ledger.pending).toHaveLength(calls.length);
          await new ResendLatest([TEXT_ANSWER]).run(model, real);
          await new ReloadPage().run(model, real);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "forks an answer and continues there",
      async () => {
        const conversation = await openConversation();
        const { model, real } = conversation;
        try {
          await new SendUserMessage(
            [[{ ...STEP, calls: ["approval"] }]],
            "Delete the NDA",
          ).run(model, real);
          await new ResolveCards(["approve"], [TEXT_ANSWER]).run(model, real);
          await new SendUserMessage([TEXT_ANSWER], "Anything else?").run(
            model,
            real,
          );
          await new ForkFrom(0).run(model, real);
          // The fixture must reach the fault: the fork holds the first turn
          // and its approved call only.
          expect(real.ledger.calls).toHaveLength(1);
          await new SendUserMessage([TEXT_ANSWER], "Continue").run(model, real);
          expect(real.harness.executions).toHaveLength(1);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each([
      ["an approval", ["approval"], false],
      ["an ask-user card", ["ask-user"], false],
      ["a mixed batch", ["approval", "ask-user", "approval"], false],
      // Its signed thinking stays on the one message holding all its calls.
      ["a thought-out mixed batch", ["approval", "ask-user", "approval"], true],
    ] satisfies [string, CallKind[], boolean][])(
      "keeps %s waiting when a new message is typed",
      async (_label, calls, reasoning) => {
        await keepWaitingPastAMessage(calls, reasoning);
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each(["after-tool-end", "before-tool-end"] as const)(
      "stops an answer while it streams (%s)",
      async (quietAt) => {
        await stopWhileStreaming(quietAt);
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each([
      ["after-tool-end", "user-stop"],
      ["before-tool-end", "user-stop"],
      ["after-tool-end", "owner-lost"],
      ["before-tool-end", "owner-lost"],
    ] as const)(
      "a second live reader observes a cut turn without a failure (%s, %s)",
      async (quietAt, reason) => {
        const conversation = await openConversation();
        const { real } = conversation;
        const { harness, threadId } = real;
        try {
          harness.streamLive(threadId);
          harness.script(threadId, [
            {
              type: "step",
              quietUntilAborted: quietAt,
              text: "Checking the register",
              textChunks: [
                "Checking the register",
                ...Array.from({ length: 27 }, () => " "),
              ],
              toolCalls: [
                {
                  arguments: PLAIN_TOOL_ARGUMENTS,
                  toolCallId: "call-stopped",
                  toolName: PLAIN_TOOL_NAME,
                },
              ],
            },
          ]);
          await real.client.startUserMessage(
            Bun.randomUUIDv7(),
            "Check the register",
            (messages) =>
              messages.some(({ parts }) =>
                parts.some(
                  (part) =>
                    part.type === "tool-call" && part.id === "call-stopped",
                ),
              ),
          );
          const turn =
            (await testDb.query.chatTurns.findFirst({
              where: {
                threadId: { eq: threadId },
                RAW: (table) => lifecycleIs(table.status, "running"),
              },
            })) ?? panic("The second reader must join a running turn");
          const runId = turn.runId ?? panic("The running turn must have a run");
          const response = await fetch(
            `http://localhost/v1/chat/threads/${threadId}/turns/${turn.id}/join`,
            { signal: AbortSignal.timeout(10_000) },
          );
          expect(response.headers.get("Content-Type")).toContain(
            "text/event-stream",
          );
          const secondReader = readClientStreamChunks({
            response,
            runId,
            threadId,
          });
          if (reason === "user-stop") {
            await real.client.stop();
          } else {
            const run =
              processChatTurnOwnership.run(
                turn.executionId ??
                  panic("A running turn must have an execution"),
              ) ?? panic("The process must own the running turn");
            expect(await run.relinquish()).toBe("stored");
          }
          const chunks = await secondReader;
          // This reader stays attached when the stopping page disconnects.
          expect(
            chunks.some(({ type }) => type === EventType.RUN_STARTED),
          ).toBe(true);
          expect(
            chunks.filter(({ type }) => type === EventType.RUN_ERROR),
          ).toEqual([]);
          const processor = new StreamProcessor();
          for (const chunk of chunks) {
            processor.processChunk(chunk);
          }
          const liveAssistant = processor
            .getMessages()
            .findLast(({ role }) => role === "assistant");
          const reloadedAssistant = (
            await harness.reloadView(threadId)
          ).findLast(({ role }) => role === "assistant");
          expect(liveAssistant?.metadata?.["turnTiming"]).toMatchObject({
            status: "finished",
          });
          expect(liveAssistant?.metadata?.["turnTiming"]).toEqual(
            reloadedAssistant?.metadata?.["turnTiming"],
          );
          expect(reloadedAssistant?.metadata?.["turnOutcome"]).toEqual({
            type: reason === "user-stop" ? "cancelled" : "interrupted",
            reason,
          });
          const stoppedAssistant = real.client
            .messages()
            .findLast(({ role }) => role === "assistant");
          expect(stoppedAssistant?.metadata?.["turnOutcome"]).toEqual(
            reloadedAssistant?.metadata?.["turnOutcome"],
          );
          expect(
            liveAssistant?.parts.filter(({ type }) => type === "text"),
          ).toEqual(
            reloadedAssistant?.parts.filter(({ type }) => type === "text"),
          );
          expect(liveAssistant?.parts).toContainEqual({
            type: "text",
            content: `Checking the register${" ".repeat(27)}`,
          });
          expect(liveAssistant?.metadata?.["turnOutcome"]).toEqual(
            reloadedAssistant?.metadata?.["turnOutcome"],
          );
          expect(
            chunks.filter(({ type }) => type === EventType.RUN_FINISHED),
          ).toMatchObject([
            { runId, threadId, outcome: { type: "cancelled" } },
          ]);
        } finally {
          await closeConversation(conversation);
        }
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "continues a fork taken while a question waits",
      forkWhileAQuestionWaits,
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "replays a denied call's answer before the later steps of its message",
      denyBeforeLaterSteps,
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "replays each step's signed thinking on its own step",
      replayThinkingPerStep,
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "stops a client call the page still runs",
      stopARunningClientCall,
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "leaves a thread whose client call the page still runs",
      leaveARunningClientCall,
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test.each(Object.keys(SETTINGS_AND_EDITS))(
      "keeps the thread's settings and history through %s",
      async (name) => {
        await takeSteps(
          SETTINGS_AND_EDITS[name] ?? panic(`No conversation ${name}`),
        );
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test(
      "sends no write for an action that only reads or changes the page",
      async () => {
        const readings = Object.values(ACTION_COVERAGE).filter(
          (coverage) => coverage.type === "reading",
        );
        expect(readings.length).toBeGreaterThan(0);
        await inConversation(async (model, real) => {
          const { harness, threadId } = real;
          const takeReadings = async () => {
            harness.takeWrites();
            for (const { act } of readings) {
              await act(real);
              expect(harness.takeWrites()).toEqual([]);
              await verify(model, real, {
                failuresBefore: real.ledger.failures,
              });
            }
          };
          await new SendUserMessage([WAITING_STEP], "Draft the NDA").run(
            model,
            real,
          );
          await takeReadings();
          await new ResolveCards(["allow-in-conversation"], [TEXT_ANSWER]).run(
            model,
            real,
          );
          await takeReadings();
          // A write is seen, so an empty list means none was sent.
          await new SetWebSearch(true).run(model, real);
          expect(harness.takeWrites()).toEqual([
            `PATCH /v1/chat/threads/${threadId}`,
          ]);
        });
      },
      propertyTestTimeout(API_TEST_TIMEOUT_MS),
    );

    test("finds each named test calling its action on the web client", async () => {
      for (const coverage of Object.values(ACTION_COVERAGE)) {
        if (coverage.type !== "test") {
          continue;
        }
        const source = await Bun.file(
          path.join(import.meta.dir, "../../..", coverage.file),
        ).text();
        expect(source).toContain(".openWebClient(");
        expect(source).toContain(`.${coverage.action}(`);
      }
    });
  });
