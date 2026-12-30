import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient } from "@tanstack/react-query";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/shown" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { dropMarkdownDraft, keepMarkdownDraft, markdownDraft } =
  await import("@/components/inspector/markdown-drafts");
const { UnsavedWorkDialog } = await import("@/components/unsaved-work-dialog");
const { leaveOpenWork } = await import("@/hooks/settle-open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { useUnsavedWork } = await import("@/hooks/use-unsaved-work");
const {
  claimPage,
  isDocumentEnding,
  isNewDocumentAt,
  isPageHeld,
  readSessionForPage,
  subscribeToPageHold,
} = await import("@/lib/account/page-document");
const { endPageHoldOnNavigation, installPageDocument } =
  await import("@/lib/account/page-document-install");
const { leaveOrganizationPage, MEMBER_HOME } =
  await import("@/lib/account/session-change");
const { OpenWorkQuestionHost } =
  await import("@/routes/-open-work-question-host");

const STAY = messages.common.goBackToEditing;
const LEAVE = messages.common.leaveUnsavedAction;
const QUESTION = messages.common.leaveUnsavedDescription;
const DRAFT = "file";
const TYPED = "Typed";

let uninstall: (() => void)[] = [];
let opened: string[] = [];
let changes: string[] = [];

afterEach(async () => {
  act(() => dropMarkdownDraft(DRAFT));
  cleanup();
  for (const remove of uninstall.splice(0)) {
    remove();
  }
  opened = [];
  changes = [];
  typed = "";
  window.history.replaceState(null, "", "/shown");
  await leaveOpenWork(async () => await Promise.resolve());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** An editor with a question of its own, as the template studio has one. */
const Editor = () => {
  const blocker = useUnsavedWork({
    surface: "template-studio",
    guard: "confirm-navigation",
    isDirty: true,
  });
  return <UnsavedWorkDialog blocker={blocker} />;
};

/** What the person typed; each editor tells of it only when it is asked. */
let typed = "";
const isTyped = () => typed !== "";

const ChatText = () => {
  useUnsavedWork({
    surface: "chat-draft",
    guard: "silent-reload",
    isDirty: false,
    isOwnWork: isTyped,
  });
  return null;
};

const DocumentText = () => {
  useUnsavedWork({
    surface: "docx-edit-session",
    guard: "unload",
    isDirty: false,
    isDirtyNow: isTyped,
  });
  return null;
};

const FormText = () => {
  const blocker = useUnsavedWork({
    surface: "contact-person-details",
    guard: "confirm-navigation",
    isDirty: false,
    isDirtyNow: isTyped,
  });
  return <UnsavedWorkDialog blocker={blocker} />;
};

/** Each kind of text, guarded as its own editor guards it. */
const KINDS_OF_TEXT = [
  { kind: "chat", TypedText: ChatText },
  { kind: "document", TypedText: DocumentText },
  { kind: "form", TypedText: FormText },
];

type OpenPageOptions = {
  hasEditor?: boolean;
  TypedText?: () => ReactNode;
  leave?: Parameters<typeof endPageHoldOnNavigation>[1];
};

/** A page of the first organization with a link to another page. */
const openPage = async ({
  hasEditor = false,
  TypedText = () => null,
  leave,
}: OpenPageOptions = {}) => {
  const root = createRootRoute({
    component: () => (
      <>
        <Link href="/other" to=".">
          {messages.common.next}
        </Link>
        <Outlet />
        {hasEditor && <Editor />}
        <TypedText />
        <OpenWorkQuestionHost />
      </>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren(
      ["/shown", "/other"].map((path) =>
        createRoute({ getParentRoute: () => root, path }),
      ),
    ),
    history: createBrowserHistory(),
  });
  uninstall = [
    installPageDocument(
      new QueryClient(),
      testPageHost({
        isTypedTextHeld,
        openDocument: async (href) => {
          await Promise.resolve();
          opened.push(href);
        },
      }),
    ),
    endPageHoldOnNavigation(router, leave),
    subscribeToPageHold(({ type }) => {
      changes.push(type);
    }),
  ];
  claimPage({ userId: MEMBER_SESSION.user.id, organizationId: "org_1" });
  await router.load();
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <RouterProvider router={router} />
    </IntlProvider>,
  );
  const follow = () =>
    fireEvent.click(view.getByRole("link", { name: messages.common.next }));
  return { ...view, follow };
};

/** Another tab opened that organization, or left the last one. */
const readSessionIn = async (activeOrganizationId: string | null) => {
  await readSessionForPage({
    read: async () =>
      await Promise.resolve({
        ...MEMBER_SESSION,
        session: { ...MEMBER_SESSION.session, activeOrganizationId },
      }),
    shown: () => null,
  });
};

const leavesPageUnasked = () =>
  window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

test("text typed after the person's organization was closed is asked about on the way out", async () => {
  const { findByText, findByRole, follow } = await openPage();
  await readSessionIn(null);
  expect(changes).toEqual(["emptied"]);
  act(() => keepMarkdownDraft(DRAFT, TYPED));

  follow();
  await findByText(QUESTION);
  fireEvent.click(await findByRole("button", { name: STAY }));
  await waitFor(() => expect(isPageHeld()).toBe(true));
  expect(window.location.pathname).toBe("/shown");
  expect(markdownDraft(DRAFT)).toBe(TYPED);

  follow();
  await findByText(QUESTION);
  fireEvent.click(await findByRole("button", { name: LEAVE }));
  await waitFor(() => expect(window.location.pathname).toBe("/other"));
});

test.each(KINDS_OF_TEXT)(
  "text typed into a $kind after the organization was closed stays until its person leaves it",
  async ({ TypedText }) => {
    const { findByRole, getAllByRole, follow } = await openPage({ TypedText });
    await readSessionIn(null);
    expect(changes).toEqual(["emptied"]);
    typed = TYPED;

    follow();
    const stay = await findByRole("button", { name: STAY });
    expect(getAllByRole("button", { name: STAY })).toHaveLength(1);
    fireEvent.click(stay);
    await waitFor(() => expect(isPageHeld()).toBe(true));
    expect(window.location.pathname).toBe("/shown");

    follow();
    fireEvent.click(await findByRole("button", { name: LEAVE }));
    await waitFor(() => expect(window.location.pathname).toBe("/other"));
    expect(isNewDocumentAt("/another")).toBe(true);
  },
);

test.each(KINDS_OF_TEXT)(
  "the page's own read of a closed organization keeps text typed into a $kind",
  async ({ TypedText }) => {
    await openPage({ TypedText });
    typed = TYPED;
    await readSessionIn(null);
    expect(changes).toEqual(["held"]);
    expect(isDocumentEnding()).toBe(false);
  },
);

test("a page nothing was typed on is left unasked once its organization was closed", async () => {
  const { queryByText, follow } = await openPage();
  await readSessionIn(null);
  follow();
  await waitFor(() => expect(window.location.pathname).toBe("/other"));
  expect(queryByText(QUESTION)).toBeNull();
  expect(isNewDocumentAt("/another")).toBe(true);
});

test("whoever stays on a held page has it as it was, and leaving asks once", async () => {
  const view = await openPage();
  act(() => keepMarkdownDraft(DRAFT, TYPED));
  await readSessionIn("org_2");
  expect(changes).toEqual(["held"]);

  view.follow();
  fireEvent.click(await view.findByRole("button", { name: STAY }));
  await waitFor(() => expect(view.queryByText(QUESTION) === null).toBe(true));
  expect(window.location.pathname).toBe("/shown");
  expect(isPageHeld()).toBe(true);
  expect(isNewDocumentAt("/other")).toBe(false);
  // The notice goes only with the hold.
  expect(changes).toEqual(["held"]);
  expect(markdownDraft(DRAFT)).toBe(TYPED);

  view.follow();
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  await waitFor(() => expect(window.location.pathname).toBe("/other"));
  expect(isNewDocumentAt("/other")).toBe(true);
  expect(changes).toEqual(["held", "left"]);
  // The browser does not ask a second time.
  expect(leavesPageUnasked()).toBe(true);
});

test("typed text keeps a held page while nothing can ask about it", async () => {
  let isConnected = false;
  const view = await openPage({
    leave: {
      loadLeave: async () =>
        isConnected
          ? await import("@/lib/account/session-change")
          : await Promise.reject(new TypeError("The connection was lost")),
    },
  });
  act(() => keepMarkdownDraft(DRAFT, TYPED));
  await readSessionIn("org_2");

  await act(async () => view.follow());
  expect(window.location.pathname).toBe("/shown");
  expect(isPageHeld()).toBe(true);
  expect(markdownDraft(DRAFT)).toBe(TYPED);

  isConnected = true;
  view.follow();
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  await waitFor(() => expect(window.location.pathname).toBe("/other"));
});

test("an editor with a question of its own is asked about once on a held page", async () => {
  const view = await openPage({ hasEditor: true });
  await readSessionIn("org_2");

  view.follow();
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  await waitFor(() => expect(window.location.pathname).toBe("/other"));
  expect(view.queryByText(QUESTION) === null).toBe(true);
});

test("a page that is not held asks nothing about unsaved Markdown text", async () => {
  const view = await openPage();
  act(() => keepMarkdownDraft(DRAFT, TYPED));

  view.follow();
  await waitFor(() => expect(window.location.pathname).toBe("/other"));
  expect(markdownDraft(DRAFT)).toBe(TYPED);
  expect(changes).toEqual([]);
});

test.each([
  ["with unsaved Markdown text is held", TYPED, ["held"]],
  ["without any text may go", null, ["emptied"]],
])(
  "a page nobody has an organization for %s",
  async (_name, text, expected) => {
    await openPage();
    if (text !== null) {
      act(() => keepMarkdownDraft(DRAFT, text));
    }
    await readSessionIn(null);
    expect(changes).toEqual(expected);
  },
);

test("a deleted organization takes its unsaved Markdown text along unasked", async () => {
  const view = await openPage();
  act(() => keepMarkdownDraft(DRAFT, TYPED));
  expect(leavesPageUnasked()).toBe(false);

  await act(async () => await leaveOrganizationPage("delete"));
  expect(opened).toEqual([MEMBER_HOME]);
  expect(view.queryByText(QUESTION) === null).toBe(true);
  expect(leavesPageUnasked()).toBe(true);
});
