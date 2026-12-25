import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import type {
  ChatRunTarget,
  ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import type { WebApiRoutes } from "@/lib/api-contract";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const previousFetch = globalThis.fetch;

const { waitFor } = await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const { chatDraftMetaOptions, chatThreadOptions } =
  await import("@/features/chat/queries");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { assignUserStorage, userStorageKey } =
  await import("@/lib/account/user-scoped-storage");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");
const { APIError } = await import("@/lib/errors/api");

const BROWSER_CHOICES_KEY = "stella.chat.runOnPreference";
const ORGANIZATION = "00000000-0000-7000-8000-00000000ffff";
const OTHER_ORGANIZATION = "00000000-0000-7000-8000-00000000eeee";
const CLOUD = { kind: "cloud" } as const;
const IN_CLOUD: ChatRunTarget = { kind: "cloud", approvals: "ask" };

afterEach(() => {
  globalThis.fetch = previousFetch;
  mock.restore();
  browserStorage("local")?.clear();
  assignUserStorage(undefined);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];

const thread = (runTargetSource: ChatRunTargetSource): ThreadResponse => ({
  access: { type: "owner", sharing: "private" },
  authorship: { type: "owner" },
  activeSkill: null,
  activeTurnId: null,
  activeTurnSteering: "not_steerable",
  activeTurnApprovals: null,
  attachedFiles: { fileCount: 0, files: [] },
  context: EMPTY_CHAT_CONTEXT,
  contextMatterIds: [],
  forkProvenance: { type: "none" },
  lastActivityAt: null,
  messages: [],
  model: null,
  olderCursor: null,
  reasoningEffort: null,
  runTarget: IN_CLOUD,
  runTargetSource,
  lastRunOn: null,
  threadExists: runTargetSource === "chat",
  threadRevision: null,
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
});

/** The server, and what it was asked in order: a choice, or a chat's read. */
const serve = ({
  runTargetSource = "available",
  takesChoice = async () => await Promise.resolve(true),
}: {
  runTargetSource?: ChatRunTargetSource;
  takesChoice?: () => Promise<boolean>;
} = {}) => {
  const asked: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") {
        asked.push("read");
        return Response.json(thread(runTargetSource));
      }
      asked.push(await request.json());
      return (await takesChoice())
        ? Response.json({ lastRunOn: CLOUD })
        : Response.json({ message: "Not now" }, { status: 503 });
    },
    { preconnect: previousFetch.preconnect },
  );
  return asked;
};

const HANDED_OVER = { lastRunOn: CLOUD, origin: "browser" };

const remember = (...organizations: string[]) => {
  browserStorage("local")?.setItem(
    userStorageKey(BROWSER_CHOICES_KEY),
    JSON.stringify({
      state: {
        byOrganization: Object.fromEntries(
          organizations.map((id) => [id, CLOUD]),
        ),
      },
      version: 1,
    }),
  );
};
const remembered = () =>
  browserStorage("local")?.getItem(userStorageKey(BROWSER_CHOICES_KEY)) ?? null;

const openThread = async (activeOrganizationId = ORGANIZATION) =>
  await new QueryClient().query(
    chatThreadOptions({
      activeOrganizationId,
      context: { allowMissingThread: true },
      key: { scope: "global", threadId: createChatThreadId() },
    }),
  );
const openDraft = async (activeOrganizationId = ORGANIZATION) =>
  await new QueryClient().query(
    chatDraftMetaOptions({
      activeOrganizationId,
      threadRef: { scope: "global", threadId: createChatThreadId() },
    }),
  );

test("a chat with a place of its own waits for no choice", async () => {
  remember(ORGANIZATION);
  const asked = serve({
    runTargetSource: "chat",
    takesChoice: async () => await Promise.withResolvers<boolean>().promise,
  });
  await openThread();
  expect(asked).toEqual(["read"]);
  expect(remembered()).toContain(ORGANIZATION);
});

test("each organization's choice is handed over by its own chat", async () => {
  remember(ORGANIZATION, OTHER_ORGANIZATION);
  const asked = serve();
  await openDraft();
  expect(asked).toEqual([HANDED_OVER, "read"]);
  expect(remembered()).not.toContain(ORGANIZATION);
  expect(remembered()).toContain(OTHER_ORGANIZATION);

  await openDraft(OTHER_ORGANIZATION);
  expect(asked).toEqual([HANDED_OVER, "read", HANDED_OVER, "read"]);
  expect(remembered()).toBeNull();
});

test("one member's choice is never handed over or dropped for another", async () => {
  assignUserStorage("member-1");
  remember(ORGANIZATION);
  assignUserStorage("member-2");
  const none = serve();
  await openDraft();
  expect(none).toEqual(["read"]);

  // The second member signs in while the first one's choice is on its way.
  assignUserStorage("member-1");
  remember(ORGANIZATION);
  serve({
    takesChoice: async () => {
      assignUserStorage("member-2");
      remember(ORGANIZATION);
      return await Promise.resolve(true);
    },
  });
  await openDraft();
  expect(remembered()).toContain(ORGANIZATION);
});

// Last: from the first failure on, no chat of this page waits for a hand-over.
test("a hand-over that failed is reported, and tried again beside the next chat, which does not wait for it", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  remember(ORGANIZATION);
  const failed = serve({
    takesChoice: async () => await Promise.resolve(false),
  });
  expect((await openThread()).runTarget).toEqual(IN_CLOUD);
  expect(failed).toContainEqual(HANDED_OVER);
  expect(failed.at(-1)).toBe("read");
  expect(capture).toHaveBeenCalledTimes(1);
  const [error] = capture.mock.calls.at(0) ?? [];
  expect(APIError.is(error) && error.status).toBe(503);
  expect(remembered()).toContain(ORGANIZATION);

  for (const open of [openThread, openDraft]) {
    remember(ORGANIZATION);
    const taken = Promise.withResolvers<boolean>();
    const asked = serve({ takesChoice: async () => await taken.promise });
    // Opens while the server still holds the hand-over's answer.
    expect((await open()).runTarget).toEqual(IN_CLOUD);
    expect(asked).toContain("read");
    expect(remembered()).toContain(ORGANIZATION);

    taken.resolve(true);
    await waitFor(() => expect(remembered()).toBeNull());
    expect(asked).toContainEqual(HANDED_OVER);
  }
});
