import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic } from "better-result";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { CHAT_RESOURCE_HREF_PREFIX } from "@stll/api-contract";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
} from "@stll/api-contract/chat-run-target";
import { toSafeId } from "@stll/api-contract/safe-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";

import { dockedChatLegalPayloads } from "../../../e2e/helpers/docked-chat-legal-payloads";

// The citation check on the thread page, through the page's own runtime and
// thread query over a fake server: what the server last said about the thread
// decides whether an answer's citation offers one.

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const originalFetch = globalThis.fetch;
let routeRequest: ((request: Request) => Promise<Response>) | undefined;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) =>
    routeRequest === undefined
      ? Response.json({ message: "No server" }, { status: 503 })
      : await routeRequest(new Request(input, init)),
  { preconnect: () => undefined },
);

const { cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { openChatThreadDomPage } =
  await import("@/components/chat/chat-thread-dom-page");
const { citationCheckCatalog } =
  await import("@/features/case-law/citation-check/citation-check-catalog");
const { decisionOptions } =
  await import("@/features/case-law/queries/decisions");
const { THREAD_MESSAGE } = await import("@/features/chat/chat-question-reply");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(async () => {
  // The server answers on its own schedule, not inside a test's `act()`.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  citationCheckCatalog.preload("en");
  await import("@/features/case-law/citation-check/i18n/langs/en.json");
  await import("./linked-citation-check");
});
afterEach(() => {
  cleanup();
  routeRequest = undefined;
  __resetChatRequestStateForTests();
});
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";
/** The member `openChatThreadDomPage` signs in as. */
const USER_ID = "00000000-0000-7000-8000-00000000fffe";
const THREAD_ID = "00000000-0000-7000-8000-0000000000d1";
const QUESTION_ID = "00000000-0000-7000-8000-0000000000c1";
const ANSWER_ID = "00000000-0000-7000-8000-0000000000c2";
const NEXT_QUESTION_ID = "00000000-0000-7000-8000-0000000000c3";
const NEXT_ANSWER_ID = "00000000-0000-7000-8000-0000000000c4";
const TIMESTAMP = 1_767_225_600_000;

const cited = {
  ...dockedChatLegalPayloads.decision,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000301"),
} satisfies PublicCaseLawDecision;

const SUPPORTED = {
  status: "checked",
  decision: {
    id: cited.id,
    caseNumber: cited.caseNumber,
    ecli: null,
    court: "Example Court",
    decisionDate: null,
    decisionTypeKind: "judgment",
    country: "CZE",
    slug: null,
  },
  relation: "supports",
  probability: 0.9,
  confidence: 0.9,
  passage: { anchor: "p-1", text: "The debtor acknowledged the debt." },
};

const answerText = (name: string) =>
  `${name} acknowledged the debt, so the period runs anew ([${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})).`;

const stored = (id: string, role: "user" | "assistant", content: string) => ({
  createdAt: "2026-01-01T00:00:10.000Z",
  edited: false,
  id,
  metadata: role === "user" ? {} : { turnOutcome: { type: "completed" } },
  parts: [{ type: "text", content }],
  revision: 0,
  role,
});

const FIRST_TURN = [
  stored(QUESTION_ID, "user", "Does the period run anew?"),
  stored(ANSWER_ID, "assistant", answerText("The first debtor")),
];

type StoredThread = {
  messages: ReturnType<typeof stored>[];
  usedAnonymization: boolean;
};

const FIRST_READ = { messages: FIRST_TURN, usedAnonymization: false };
const afterSecondTurn = (usedAnonymization: boolean): StoredThread => ({
  messages: [
    ...FIRST_TURN,
    stored(NEXT_QUESTION_ID, "user", "And the second one?"),
    stored(NEXT_ANSWER_ID, "assistant", answerText("The second debtor")),
  ],
  usedAnonymization,
});

const threadPage = ({ messages, usedAnonymization }: StoredThread) =>
  Response.json({
    activeSkill: null,
    activeTurnId: null,
    attachedFiles: { fileCount: 0, files: [] },
    context: null,
    contextMatterIds: [],
    forkProvenance: { type: "none" },
    lastActivityAt: `2026-01-01T00:00:${10 + messages.length}.000Z`,
    messages,
    model: null,
    olderCursor: null,
    reasoningEffort: null,
    access: { type: "owner" as const, sharing: "private" as const },
    authorship: { type: "owner" as const },
    threadExists: true,
    threadRevision: `revision-${messages.length}`,
    usedAnonymization,
    runTarget: CHAT_CLOUD_RUN_TARGET,
    runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
    webSearchAvailable: false,
    webSearchEnabled: false,
  });

/** The second turn's answer, as the server streams it. */
const answerStream = () => {
  const events: StreamChunk[] = [
    {
      type: EventType.RUN_STARTED,
      runId: "run",
      threadId: THREAD_ID,
      timestamp: TIMESTAMP,
    },
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: NEXT_ANSWER_ID,
      role: "assistant",
      timestamp: TIMESTAMP,
    },
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: NEXT_ANSWER_ID,
      delta: answerText("The second debtor"),
      timestamp: TIMESTAMP,
    },
    {
      type: EventType.TEXT_MESSAGE_END,
      messageId: NEXT_ANSWER_ID,
      timestamp: TIMESTAMP,
    },
    {
      type: EventType.RUN_FINISHED,
      runId: "run",
      threadId: THREAD_ID,
      finishReason: "stop",
      timestamp: TIMESTAMP,
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
};

/**
 * The page on a thread stored as `first`. Every read of the thread after the
 * page opened is answered by `reread`.
 */
const openPage = async (
  first: StoredThread,
  reread: () => Promise<Response> = async () =>
    await Promise.resolve(threadPage(first)),
) => {
  let opened = false;
  let isFetching = () => 0;
  let rereads = 0;
  let checks = 0;
  routeRequest = async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/v1/chat") {
      return answerStream();
    }
    if (pathname === `/v1/chat/threads/${THREAD_ID}/messages`) {
      if (!opened) {
        return threadPage(first);
      }
      rereads += 1;
      return await reread();
    }
    if (pathname === "/v1/case/citations/check") {
      checks += 1;
      return Response.json(SUPPORTED);
    }
    if (pathname === `/v1/chat/threads/${THREAD_ID}/queue`) {
      return Response.json({ hold: null, items: [] });
    }
    return Response.json({ message: "Not served" }, { status: 404 });
  };
  const page = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
    seedQueries: (queryClient) => {
      isFetching = () => queryClient.isFetching();
      queryClient.setQueryData(decisionOptions(cited.id).queryKey, cited);
      queryClient.setQueryData(
        organizationSettingsOptions({
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
        }).queryKey,
        citationCheckSettings("enabled"),
      );
    },
  });
  opened = true;
  const citations = () => [
    ...page.view.container.querySelectorAll("[data-decision-citation]"),
  ];
  return {
    citations,
    checks: () => checks,
    rereads: () => rereads,
    rereadLanded: async () => await waitFor(() => expect(isFetching()).toBe(0)),
    sendSecondTurn: async () => {
      await page.session().sendMessage(
        {
          content: "And the second one?",
          id: toSafeId<"chatMessage">(NEXT_QUESTION_ID),
        },
        THREAD_MESSAGE,
      );
      await waitFor(() => {
        if (citations().length < 2 || page.session().isGenerating) {
          panic("The second answer has not finished");
        }
      });
    },
  };
};

const checkButton = () =>
  [...document.querySelectorAll('[data-slot="reference-peek"] button')].find(
    (button) => button.textContent.trim() === "Check citation",
  );

const card = () => document.querySelector('[data-slot="reference-peek"]');

/** Opens the card of the page's last citation. No other card may be open. */
const openLastCard = async (citations: () => Element[]) => {
  const chip = await waitFor(
    () => citations().at(-1) ?? panic("The page drew no citation"),
  );
  expect(card() === null).toBe(true);
  fireEvent.click(chip);
  return await waitFor(() => card() ?? panic("The card is not open"));
};

test("a chat that never anonymized offers the check", async () => {
  const page = await openPage(FIRST_READ);
  await openLastCard(page.citations);
  await waitFor(() => expect(checkButton() !== undefined).toBe(true));
});

test("a new answer's open card gains the check when the chat is read again", async () => {
  const reread = Promise.withResolvers<Response>();
  const page = await openPage(FIRST_READ, async () => await reread.promise);
  await page.sendSecondTurn();
  const opened = await openLastCard(page.citations);
  const chip = page.citations().at(-1);
  expect(checkButton() === undefined).toBe(true);

  reread.resolve(threadPage(afterSecondTurn(false)));
  await waitFor(() => expect(checkButton() !== undefined).toBe(true));
  expect(card() === opened).toBe(true);
  expect(page.citations().at(-1) === chip).toBe(true);
});

test("an open card and its finding outlast the next question", async () => {
  const reread = Promise.withResolvers<Response>();
  const page = await openPage(FIRST_READ, async () => await reread.promise);
  const opened = await openLastCard(page.citations);
  const chip = page.citations().at(0);
  const button = await waitFor(
    () => checkButton() ?? panic("The card offers no check"),
  );
  fireEvent.click(button);
  await waitFor(() => expect(opened.textContent).toContain("Supports"));

  await page.sendSecondTurn();
  expect(card() === opened).toBe(true);
  reread.resolve(threadPage(afterSecondTurn(false)));
  await waitFor(() => expect(opened.textContent).toContain("Supports"));
  expect(card() === opened).toBe(true);
  expect(page.citations().at(0) === chip).toBe(true);
  expect(page.checks()).toBe(1);
});

test("an anonymized chat offers no check", async () => {
  const page = await openPage({ ...FIRST_READ, usedAnonymization: true });
  await openLastCard(page.citations);

  expect(checkButton() === undefined).toBe(true);
});

test("a finished answer offers no check until the chat is read again", async () => {
  const reread = Promise.withResolvers<Response>();
  const page = await openPage(FIRST_READ, async () => await reread.promise);
  await page.sendSecondTurn();
  await waitFor(() => expect(page.rereads()).toBeGreaterThan(0));
  const opened = await openLastCard(page.citations);
  expect(checkButton() === undefined).toBe(true);

  // The turn was anonymized, which only the read says.
  reread.resolve(threadPage(afterSecondTurn(true)));
  await page.rereadLanded();
  expect(card() === opened).toBe(true);
  expect(checkButton() === undefined).toBe(true);
});

test("a finished answer offers no check when the chat cannot be read again", async () => {
  const page = await openPage(
    FIRST_READ,
    async () =>
      await Promise.resolve(
        Response.json({ message: "Unavailable" }, { status: 503 }),
      ),
  );
  await page.sendSecondTurn();
  await waitFor(() => expect(page.rereads()).toBeGreaterThan(0));
  await openLastCard(page.citations);

  expect(checkButton() === undefined).toBe(true);
});
