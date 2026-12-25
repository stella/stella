import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { FileTab } from "@/components/inspector/inspector-store-types";
import englishMessages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { createBrowserHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { keepMarkdownDraft } =
  await import("@/components/inspector/markdown-drafts");
const { MarkdownDraftLeaveConfirmation } =
  await import("./markdown-draft-leave-confirmation");

const STAY = englishMessages.common.goBackToEditing;
const LEAVE = englishMessages.common.confirm;
const QUESTION = englishMessages.common.unsavedLeaveConfirm;

const fileTab = (id: string) =>
  ({
    type: "pdf",
    id,
    entityId: `entity-${id}`,
    workspaceId: "matter",
    label: `${id}.md`,
    fileName: `${id}.md`,
    mimeType: "text/markdown",
    pdfFileId: null,
  }) satisfies FileTab;

const store = () => useInspectorTabsStore.getState();
const openTabs = () => store().tabs.map(({ id }) => id);

const mount = async () => {
  for (const id of ["first", "second", "clean"]) {
    store().openFile(fileTab(id));
  }
  const router = createRouter({
    routeTree: createRootRoute({ component: MarkdownDraftLeaveConfirmation }),
    history: createBrowserHistory(),
  });
  await router.load();
  return render(
    <IntlProvider locale="en" messages={englishMessages}>
      <RouterProvider router={router} />
    </IntlProvider>,
  );
};

const leavesPageUnasked = () =>
  window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("closing a tab with unsaved text asks, and only consent closes it", async () => {
  const view = await mount();
  act(() => keepMarkdownDraft("first", "Typed"));

  act(() => store().closeTab("clean"));
  expect(openTabs()).toEqual(["first", "second"]);

  act(() => store().closeTab("first"));
  await view.findByText(QUESTION);
  expect(openTabs()).toEqual(["first", "second"]);
  fireEvent.click(view.getByRole("button", { name: STAY }));
  await waitFor(() => expect(view.queryByText(QUESTION) === null).toBe(true));
  expect(openTabs()).toEqual(["first", "second"]);

  act(() => store().closeTab("first"));
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  expect(openTabs()).toEqual(["second"]);
});

test("closing every tab asks for each file with unsaved text", async () => {
  const view = await mount();
  act(() => {
    keepMarkdownDraft("first", "Typed");
    keepMarkdownDraft("second", "Typed too");
  });

  act(() => store().closeAll());
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  expect(openTabs()).toEqual(["first", "second", "clean"]);
  fireEvent.click(await view.findByRole("button", { name: STAY }));
  expect(openTabs()).toEqual(["first", "second", "clean"]);

  act(() => store().closeOthers("clean"));
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  expect(openTabs()).toEqual(["clean"]);
});

test("leaving the page asks while unsaved text is open and not after its tab went", async () => {
  await mount();
  expect(leavesPageUnasked()).toBe(true);

  act(() => keepMarkdownDraft("first", "Typed"));
  expect(leavesPageUnasked()).toBe(false);

  act(() =>
    useInspectorTabsStore.setState({
      tabs: store().tabs.filter(({ id }) => id !== "first"),
    }),
  );
  expect(leavesPageUnasked()).toBe(true);
});
