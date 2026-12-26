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
const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
const { chatDraftMetaOptions, chatThreadOptions, refreshUnshownChatStarts } =
  await import("@/features/chat/queries");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { assignUserStorage, userStorageKey } =
  await import("@/lib/account/user-scoped-storage");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");
const { APIError } = await import("@/lib/errors/api");

const BROWSER_CHOICES_KEY = "stella.chat.runOnPreference";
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

const openThread = async (activeOrganizationId: string) =>
  await new QueryClient().query(
    chatThreadOptions({
      activeOrganizationId,
      context: { allowMissingThread: true },
      key: { scope: "global", threadId: createChatThreadId() },
    }),
  );
const openDraft = async (activeOrganizationId: string) =>
  await new QueryClient().query(
    chatDraftMetaOptions({
      activeOrganizationId,
      threadRef: { scope: "global", threadId: createChatThreadId() },
    }),
  );

test("a chat with a place of its own waits for no choice", async () => {
  const organization = Bun.randomUUIDv7();
  remember(organization);
  const asked = serve({
    runTargetSource: "chat",
    takesChoice: async () => await Promise.withResolvers<boolean>().promise,
  });
  await openThread(organization);
  expect(asked).toEqual(["read"]);
  expect(remembered()).toContain(organization);
});

test("a pick has every unopened new chat ask again where it starts, and no other", async () => {
  const organization = Bun.randomUUIDv7();
  const otherOrganization = Bun.randomUUIDv7();
  const client = new QueryClient();
  const open = async (activeOrganizationId: string) => {
    const options = chatThreadOptions({
      activeOrganizationId,
      context: { allowMissingThread: true },
      key: { scope: "global", threadId: createChatThreadId() },
    });
    await client.query(options);
    return { options, state: () => client.getQueryState(options.queryKey) };
  };
  serve();
  const [unopened, shown, elsewhere] = [
    await open(organization),
    await open(organization),
    await open(otherOrganization),
  ];
  serve({ runTargetSource: "chat" });
  const stored = await open(organization);
  const hide = new QueryObserver(client, {
    ...shown.options,
    enabled: false,
  }).subscribe(() => undefined);

  await refreshUnshownChatStarts(client, organization);

  expect(
    [unopened, shown, elsewhere, stored].map(
      ({ state }) => state()?.isInvalidated,
    ),
  ).toEqual([true, false, false, false]);
  hide();
});

test("a draft opened again asks again where it starts", async () => {
  const organization = Bun.randomUUIDv7();
  const client = new QueryClient();
  const options = chatDraftMetaOptions({
    activeOrganizationId: organization,
    threadRef: { scope: "global", threadId: createChatThreadId() },
  });
  const asked = serve();
  for (const reads of [1, 2]) {
    const close = new QueryObserver(client, options).subscribe(() => undefined);
    await waitFor(() =>
      expect(client.getQueryData(options.queryKey)).toBeDefined(),
    );
    expect(asked).toHaveLength(reads);
    close();
    await waitFor(() =>
      expect(client.getQueryData(options.queryKey)).toBeUndefined(),
    );
  }
});

test("each organization's choice is handed over by its own chat", async () => {
  const organization = Bun.randomUUIDv7();
  const otherOrganization = Bun.randomUUIDv7();
  remember(organization, otherOrganization);
  const asked = serve();
  await openDraft(organization);
  expect(asked).toEqual([HANDED_OVER, "read"]);
  expect(remembered()).not.toContain(organization);
  expect(remembered()).toContain(otherOrganization);

  await openDraft(otherOrganization);
  expect(asked).toEqual([HANDED_OVER, "read", HANDED_OVER, "read"]);
  expect(remembered()).toBeNull();
});

test("one member's choice is never handed over or dropped for another", async () => {
  const organization = Bun.randomUUIDv7();
  assignUserStorage("member-1");
  remember(organization);
  assignUserStorage("member-2");
  const none = serve();
  await openDraft(organization);
  expect(none).toEqual(["read"]);

  // The second member signs in while the first one's choice is on its way.
  assignUserStorage("member-1");
  remember(organization);
  serve({
    takesChoice: async () => {
      assignUserStorage("member-2");
      remember(organization);
      return await Promise.resolve(true);
    },
  });
  await openDraft(organization);
  expect(remembered()).toContain(organization);
});

test("a hand-over that failed is reported, and tried again beside the next chat, which does not wait for it", async () => {
  const organization = Bun.randomUUIDv7();
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  remember(organization);
  const failed = serve({
    takesChoice: async () => await Promise.resolve(false),
  });
  expect((await openThread(organization)).runTarget).toEqual(IN_CLOUD);
  expect(failed).toContainEqual(HANDED_OVER);
  expect(failed.at(-1)).toBe("read");
  expect(capture).toHaveBeenCalledTimes(1);
  const [error] = capture.mock.calls.at(0) ?? [];
  expect(APIError.is(error) && error.status).toBe(503);
  expect(remembered()).toContain(organization);

  for (const open of [openThread, openDraft]) {
    // Each has a hand-over of its own that failed on this page.
    remember(organization);
    serve({ takesChoice: async () => await Promise.resolve(false) });
    await openDraft(organization);
    const taken = Promise.withResolvers<boolean>();
    const asked = serve({ takesChoice: async () => await taken.promise });
    // Opens while the server still holds the hand-over's answer.
    expect((await open(organization)).runTarget).toEqual(IN_CLOUD);
    expect(asked).toContain("read");
    expect(remembered()).toContain(organization);

    taken.resolve(true);
    await waitFor(() => expect(remembered()).toBeNull());
    expect(asked).toContainEqual(HANDED_OVER);
  }
});

test("a chat waits again for a hand-over that failed before the page was opened", async () => {
  const organization = Bun.randomUUIDv7();
  browserStorage("local")?.setItem(
    userStorageKey(BROWSER_CHOICES_KEY),
    JSON.stringify({
      state: {
        byOrganization: { [organization]: CLOUD },
        handOverFailedAt: { [organization]: performance.timeOrigin - 1 },
      },
      version: 1,
    }),
  );
  const asked = serve();
  await openDraft(organization);
  expect(asked).toEqual([HANDED_OVER, "read"]);
  expect(remembered()).toBeNull();
});

test("a hand-over that failed keeps no other organization's or member's chat from waiting for its own", async () => {
  spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
  const organization = Bun.randomUUIDv7();
  const otherOrganization = Bun.randomUUIDv7();
  assignUserStorage("member-1");
  remember(organization);
  serve({ takesChoice: async () => await Promise.resolve(false) });
  await openDraft(organization);

  for (const { member, chosenIn } of [
    { member: "member-1", chosenIn: otherOrganization },
    { member: "member-2", chosenIn: organization },
  ]) {
    assignUserStorage(member);
    remember(chosenIn);
    const asked = serve();
    await openDraft(chosenIn);
    expect(asked).toEqual([HANDED_OVER, "read"]);
  }
});
