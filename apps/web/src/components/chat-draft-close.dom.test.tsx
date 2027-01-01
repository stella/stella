import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import messages from "@/i18n/langs/en.json";

registerDomEnvironment({ url: "http://localhost:3000/contacts" });
const { act, cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatEditorProvider } = await import("./chat-editor-provider");
const { setLeavePhase } = await import("@/hooks/open-work");
const { claimPage, setPageHost } = await import("@/lib/account/page-document");
const { assignUserStorage, releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { createChatDraftState, createEmptyChatDraftDoc, useChatDraftStore } =
  await import("@/lib/chat-draft-store");

const { pageStays } = await import("@/lib/account/page-stays");

const MEMBER = "member-one";
const THREAD = "global:draft-thread";
const doc = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "Return the signed annex" }],
    },
  ],
};

beforeEach(() => {
  setPageHost({
    readSession: async () => await Promise.resolve(null),
    authFlowStep: () => null,
    openDocument: async () => await Promise.resolve(),
    isTypedTextHeld: () => false,
  });
  claimPage({ userId: MEMBER, organizationId: "organization-one" });
  assignUserStorage(MEMBER);
});
afterEach(() => {
  restoreRealTimers();
  cleanup();
  useChatDraftStore.setState({
    draftsByThreadKey: {},
    draftMattersByThreadKey: {},
    filledTextsByThreadKey: {},
  });
  setLeavePhase("idle");
  releaseUserStorage();
  setPageHost(null);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** A page of the app that shows no composer. Answers whether the browser asks
 *  before the tab goes, once `prepare` has run. */
const isAskedAfter = async (prepare: () => void): Promise<boolean> => {
  const root = createRootRoute();
  const history = createBrowserHistory();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/contacts",
        component: () => (
          <ChatEditorProvider>
            <p />
          </ChatEditorProvider>
        ),
      }),
    ]),
    history,
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <RouterProvider router={router} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  act(prepare);
  try {
    return !window.dispatchEvent(
      new Event("beforeunload", { cancelable: true }),
    );
  } finally {
    history.destroy();
  }
};

const store = () => useChatDraftStore.getState();
const typeText = () => store().setDraft(THREAD, createChatDraftState({ doc }));
const addPassage = () =>
  store().addPassage(THREAD, {
    type: "paragraphs",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "What does section 5 say?" }],
      },
    ],
  });
const attachFile = () =>
  store().setDraft(THREAD, {
    ...createChatDraftState(),
    attachments: [
      {
        type: "file",
        id: "attachment-one",
        file: new File(["annex"], "annex.txt", { type: "text/plain" }),
        filename: "annex.txt",
        mimeType: "text/plain",
      },
    ],
  });

for (const { name, prepare, isAsked } of [
  { name: "words the person typed", prepare: typeText, isAsked: true },
  { name: "a file alone", prepare: attachFile, isAsked: true },
  { name: "no draft", prepare: () => undefined, isAsked: false },
  {
    name: "a box emptied again",
    prepare: () => {
      typeText();
      store().setDraft(
        THREAD,
        createChatDraftState({ doc: createEmptyChatDraftDoc() }),
      );
    },
    isAsked: false,
  },
  {
    name: "a picked matter alone",
    prepare: () => store().holdDraftMatters(THREAD, ["matter-one"]),
    isAsked: false,
  },
  {
    name: "a question the app filled in",
    prepare: () => addPassage(),
    isAsked: false,
  },
  {
    name: "words the person typed before a question the app added",
    prepare: () => {
      typeText();
      addPassage();
    },
    isAsked: true,
  },
  {
    name: "a message that is on its way",
    prepare: () => {
      typeText();
      store().clearDraft(THREAD);
    },
    isAsked: false,
  },
  {
    name: "words behind another app",
    prepare: () => {
      typeText();
      jest.useFakeTimers();
      pageStays("other-app");
    },
    isAsked: false,
  },
  {
    name: "words behind a download, when the browser asks after the click",
    prepare: () => {
      typeText();
      jest.useFakeTimers();
      pageStays("download");
      jest.advanceTimersByTime(20);
    },
    isAsked: false,
  },
  {
    name: "words some time after a download",
    prepare: () => {
      typeText();
      jest.useFakeTimers();
      pageStays("download");
      jest.advanceTimersByTime(1000);
    },
    isAsked: true,
  },
  {
    name: "words typed after a sign-out that failed",
    prepare: () => {
      releaseUserStorage();
      typeText();
    },
    isAsked: true,
  },
  {
    name: "words of a member whose session is over",
    prepare: () => {
      typeText();
      assignUserStorage(undefined);
    },
    isAsked: false,
  },
  {
    name: "words on a page that ends with its session",
    prepare: () => {
      typeText();
      setLeavePhase("page-ends");
    },
    isAsked: false,
  },
]) {
  test(`closing the tab ${isAsked ? "asks about" : "does not ask about"} ${name}`, async () => {
    expect(await isAskedAfter(prepare)).toBe(isAsked);
  });
}

test("a visitor's unsent words are asked about too", async () => {
  setPageHost(null);
  assignUserStorage(undefined);
  expect(await isAskedAfter(typeText)).toBe(true);
});
