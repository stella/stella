import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
} from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

// A drafted document on the thread page, through the page's own runtime over a
// fake server: once a correction of the answer is undone, the open page shows
// what the server stores about the draft, without a reload.

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const originalFetch = globalThis.fetch;
let routeRequest: ((request: Request) => Response) | undefined;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) =>
    await Promise.resolve(
      routeRequest === undefined
        ? Response.json({ message: "No server" }, { status: 503 })
        : routeRequest(new Request(input, init)),
    ),
  { preconnect: () => undefined },
);

const { cleanup, waitFor } = await import("@testing-library/react");
const { openChatThreadDomPage } =
  await import("@/components/chat/chat-thread-dom-page");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(() => {
  // The server answers on its own schedule, not inside a test's `act()`.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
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

const THREAD_ID = "00000000-0000-7000-8000-0000000000d2";
const ANSWER_ID = "00000000-0000-7000-8000-0000000000c2";

const DRAFT = { success: true, destination: "draft", fileName: "Lease.docx" };
const SAVED = {
  success: true,
  destination: "matter",
  entityId: "00000000-0000-7000-8000-0000000000e1",
  fileName: "Lease.docx",
  workspaceId: "00000000-0000-7000-8000-0000000000f1",
};

type AnswerOptions = {
  output: typeof DRAFT | typeof SAVED;
  revision: number;
  text: string;
};

const answerWith = ({ output, revision, text }: AnswerOptions) => ({
  createdAt: "2026-01-01T00:00:10.000Z",
  edited: revision > 0,
  id: ANSWER_ID,
  metadata: { turnOutcome: { type: "completed" } },
  parts: [
    { type: "text", content: text },
    {
      type: "tool-call",
      name: "create-document",
      id: "draft-call",
      state: "complete",
      arguments: JSON.stringify({ name: "Lease", source: "Lease" }),
      input: { name: "Lease", source: "Lease" },
      output,
    },
  ],
  revision,
  role: "assistant",
});

const threadPage = (answer: ReturnType<typeof answerWith>) =>
  Response.json({
    activeSkill: null,
    activeTurnId: null,
    attachedFiles: { fileCount: 0, files: [] },
    context: null,
    contextMatterIds: [],
    forkProvenance: { type: "none" },
    lastActivityAt: "2026-01-01T00:00:11.000Z",
    messages: [
      {
        createdAt: "2026-01-01T00:00:05.000Z",
        edited: false,
        id: "00000000-0000-7000-8000-0000000000c1",
        metadata: {},
        parts: [{ type: "text", content: "Draft a lease" }],
        revision: 0,
        role: "user",
      },
      answer,
    ],
    model: null,
    olderCursor: null,
    reasoningEffort: null,
    access: { type: "owner" as const, sharing: "private" as const },
    authorship: { type: "owner" as const },
    threadExists: true,
    threadRevision: `revision-${answer.revision}`,
    usedAnonymization: false,
    runTarget: CHAT_CLOUD_RUN_TARGET,
    runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
    webSearchAvailable: false,
    webSearchEnabled: false,
  });

test("a saved draft shows as saved once a correction is undone", async () => {
  let stored = answerWith({
    output: DRAFT,
    revision: 1,
    text: "The corrected answer.",
  });
  routeRequest = (request) => {
    const { pathname } = new URL(request.url);
    const messagesPath = `/v1/chat/threads/${THREAD_ID}/messages`;
    if (pathname === messagesPath) {
      return threadPage(stored);
    }
    if (pathname === `${messagesPath}/${ANSWER_ID}`) {
      return Response.json(stored);
    }
    if (pathname === `/v1/chat/threads/${THREAD_ID}/queue`) {
      return Response.json({ hold: null, items: [] });
    }
    return Response.json({ message: "Not served" }, { status: 404 });
  };
  const page = await openChatThreadDomPage({
    organizationId: "00000000-0000-7000-8000-00000000ffff",
    threadId: THREAD_ID,
  });
  const shown = () => page.view.container.textContent;
  const { created } = messages.chat.createDocument;
  await waitFor(() =>
    expect(shown().includes("The corrected answer.")).toBe(true),
  );
  expect(shown().includes(created)).toBe(false);

  stored = answerWith({
    output: SAVED,
    revision: 2,
    text: "The first answer.",
  });
  await page.session().refreshAnswers(ANSWER_ID);

  await waitFor(() => expect(shown().includes("The first answer.")).toBe(true));
  expect(shown().includes(created)).toBe(true);
  expect(shown().includes(SAVED.fileName)).toBe(true);
});
