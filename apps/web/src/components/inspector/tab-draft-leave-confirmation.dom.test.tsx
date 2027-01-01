import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { FileTab } from "@/components/inspector/inspector-store-types";
import type { SessionChangeKind } from "@/hooks/open-work";
import englishMessages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { createBrowserHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const {
  closeInspectorTabsForEntities,
  closeInspectorTabsForMatters,
  useInspectorTabsStore,
} = await import("@/components/inspector/inspector-tabs-store");
const { reconcileSharedInspectorTabs } =
  await import("@/components/inspector/inspector-tabs-slice");
const {
  dropMarkdownDraft,
  hasMarkdownDraft,
  keepMarkdownDraft,
  markdownDraft,
} = await import("@/components/inspector/markdown-drafts");
const { useInlinePdfTabs, releaseInlinePdfTab } =
  await import("@/components/inspector/inline-pdf-tabs");
const { useTabDraftLeave } = await import("@/components/inspector/tab-drafts");
const { TabDraftLeaveConfirmation } =
  await import("./tab-draft-leave-confirmation");

const { leaveOpenWork, settleBeforeSessionChange } =
  await import("@/hooks/settle-open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { duringPageWork } = await import("@/lib/account/page-work");
const { OpenWorkQuestion } = await import("@/routes/-open-work-question");

const STAY = englishMessages.common.goBackToEditing;
const LEAVE = englishMessages.common.leaveUnsavedAction;
const QUESTION = englishMessages.common.leaveUnsavedDescription;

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

const mount = async (
  component: () => ReactNode = TabDraftLeaveConfirmation,
) => {
  for (const id of ["first", "second", "clean"]) {
    store().openFile(fileTab(id));
  }
  const router = createRouter({
    routeTree: createRootRoute({ component }),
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

afterEach(async () => {
  cleanup();
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
  // A page that ended with its session would leave the next test's text out.
  await leaveOpenWork(async () => await Promise.resolve());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test.each([390, 1280])(
  "the leave question focuses back to editing and Escape keeps the draft at %i px",
  async (width) => {
    const { DetachedWindowAPI } = await import("happy-dom");
    if (
      !("happyDOM" in window) ||
      !(window.happyDOM instanceof DetachedWindowAPI)
    ) {
      throw new Error("Expected a resizable window");
    }
    const browser = window.happyDOM;
    const original = window.innerWidth;
    try {
      browser.setViewport({ width });
      const view = await mount(PageWithInspector);
      act(() => keepMarkdownDraft("first", "Typed"));
      act(() => store().closeTab("first"));
      const back = await view.findByRole("button", { name: STAY });
      await waitFor(() => expect(document.activeElement === back).toBe(true));
      fireEvent.keyDown(back, { key: "Escape", code: "Escape" });
      await waitFor(() =>
        expect(view.queryByText(QUESTION) === null).toBe(true),
      );
      expect(markdownDraft("first")).toBe("Typed");
      expect(openTabs()).toContain("first");

      const file = Promise.withResolvers<boolean>();
      const upload = duringPageWork("upload", async () => await file.promise, {
        isDone: (stored) => stored,
      });
      const outcome = settleBeforeSessionChange(
        async () => await Promise.resolve("changed"),
      );
      await view.findByText(englishMessages.common.uploading);
      await act(async () => {
        file.resolve(false);
        await upload;
      });
      await view.findByText(englishMessages.session.unfinishedWork);
      expect(
        view.getByRole("alertdialog", {
          name: englishMessages.session.leaveTitle,
        }),
      ).toBeDefined();
      const stay = view.getByRole("button", { name: STAY });
      await waitFor(() => expect(document.activeElement === stay).toBe(true));
      fireEvent.keyDown(stay, { key: "Escape", code: "Escape" });
      expect(await outcome).toEqual({ type: "stayed" });
      expect(markdownDraft("first")).toBe("Typed");
    } finally {
      act(() => browser.setViewport({ width: original }));
    }
  },
);

test("closing a tab with unsaved text asks, and only consent closes it", async () => {
  const view = await mount();
  act(() => keepMarkdownDraft("first", "Typed"));

  act(() => store().closeTab("clean"));
  expect(openTabs()).toEqual(["first", "second"]);

  act(() => store().closeTab("first"));
  expect(
    view.getByRole("alertdialog", { name: "Leave without saving?" }),
  ).toBeDefined();
  expect(view.getByText("You will lose your unsaved changes.")).toBeDefined();
  expect(
    view.getByRole("button", { name: "Leave without saving" }).className,
  ).toContain("text-destructive");
  expect(openTabs()).toEqual(["first", "second"]);
  fireEvent.click(view.getByRole("button", { name: STAY }));
  await waitFor(() => expect(view.queryByText(QUESTION) === null).toBe(true));
  expect(openTabs()).toEqual(["first", "second"]);

  act(() => store().closeTab("first"));
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  expect(openTabs()).toEqual(["second"]);
});

test("a PDF draft stays on its opening field through version refresh and can retry a refused close", async () => {
  const view = await mount();
  let maySave = false;
  const flush = mock(async () => maySave);
  const tab = fileTab("first");
  const source = {
    workspaceId: tab.workspaceId,
    entityId: tab.entityId,
    fieldId: tab.id,
    fileName: tab.fileName,
    propertyId: "property",
    versionId: "v1",
  };
  const editorRef = {
    current: { dirty: true, flush, downloadField: async () => null },
  };
  useInlinePdfTabs.setState({
    first: { source, editorRef, dirty: true, receipt: null },
  });
  try {
    act(() => store().replaceFileFieldId(tab.id, "different"));
    expect(openTabs()).toContain(tab.id);
    act(() => store().closeTab(tab.id));
    fireEvent.click(await view.findByRole("button", { name: STAY }));
    expect(flush).toHaveBeenCalledTimes(1);
    expect(openTabs()).toContain(tab.id);
    maySave = true;
    act(() => store().closeTab(tab.id));
    await waitFor(() => expect(openTabs()).not.toContain(tab.id));
    expect(flush).toHaveBeenCalledTimes(2);
  } finally {
    releaseInlinePdfTab(tab.id);
  }
});

// DOM events do not supply the native keyboard click for a focused button.
const pressEnter = (button: HTMLElement) => {
  expect(document.activeElement === button).toBe(true);
  if (fireEvent.keyDown(button, { key: "Enter", code: "Enter" })) {
    fireEvent.click(button, { detail: 0 });
  }
};

test("a single leave returns focus to the control that opened the question", async () => {
  const view = await mount(() => (
    <>
      <button type="button" onClick={() => store().closeTab("first")}>
        {englishMessages.common.close}
      </button>
      <TabDraftLeaveConfirmation />
    </>
  ));
  act(() => keepMarkdownDraft("first", "Typed"));
  const trigger = view.getByRole("button", {
    name: englishMessages.common.close,
  });
  trigger.focus();
  pressEnter(trigger);
  const back = await view.findByRole("button", { name: STAY });
  await waitFor(() => expect(document.activeElement === back).toBe(true));
  const leave = view.getByRole("button", { name: LEAVE });
  leave.focus();
  pressEnter(leave);
  await waitFor(() => expect(document.activeElement === trigger).toBe(true));
  expect(openTabs()).toEqual(["second", "clean"]);
});

test("closing every tab asks for each file with unsaved text", async () => {
  const view = await mount();
  act(() => {
    keepMarkdownDraft("first", "Typed");
    keepMarkdownDraft("second", "Typed too");
  });

  act(() => store().closeAll());
  const firstBack = await view.findByRole("button", { name: STAY });
  await waitFor(() => expect(document.activeElement === firstBack).toBe(true));
  const leave = view.getByRole("button", { name: LEAVE });
  leave.focus();
  expect(useTabDraftLeave.getState()).toMatchObject({ tabId: "first" });
  pressEnter(leave);
  expect(useTabDraftLeave.getState()).toMatchObject({ tabId: "second" });
  expect(openTabs()).toEqual(["first", "second", "clean"]);
  const secondBack = await view.findByRole("button", { name: STAY });
  await waitFor(() => expect(document.activeElement === secondBack).toBe(true));
  pressEnter(secondBack);
  expect(markdownDraft("second")).toBe("Typed too");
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

const PageWithInspector = () => (
  <>
    <TabDraftLeaveConfirmation />
    <OpenWorkQuestion />
  </>
);

test.each<[string, SessionChangeKind, string, () => ReactNode]>([
  ["another organization", "organization", "with", PageWithInspector],
  ["another organization", "organization", "without", OpenWorkQuestion],
  ["a sign-out", "sign-out", "with", PageWithInspector],
  ["a sign-out", "sign-out", "without", OpenWorkQuestion],
])(
  "%s (%s) asks once about unsaved text on a page %s the inspector",
  async (_name, kind, _page, component) => {
    const view = await mount(component);
    act(() => {
      keepMarkdownDraft("first", "Typed");
      keepMarkdownDraft("second", "Typed too");
    });
    expect(isTypedTextHeld()).toBe(true);
    const change = mock(async () => {
      // The browser does not ask a second time.
      expect(leavesPageUnasked()).toBe(true);
      return await Promise.resolve("changed");
    });

    const stayed = settleBeforeSessionChange(change, kind);
    await view.findByText(QUESTION);
    expect(view.getAllByRole("button", { name: LEAVE })).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: STAY }));
    expect(await stayed).toEqual({ type: "stayed" });
    expect(change).not.toHaveBeenCalled();
    expect(markdownDraft("first")).toBe("Typed");
    expect(markdownDraft("second")).toBe("Typed too");
    expect(leavesPageUnasked()).toBe(false);
    await waitFor(() => expect(view.queryByText(QUESTION) === null).toBe(true));

    const left = settleBeforeSessionChange(change, kind);
    fireEvent.click(await view.findByRole("button", { name: LEAVE }));
    expect(await left).toEqual({ type: "ran", result: "changed" });
    expect(change).toHaveBeenCalledTimes(1);
  },
);

test.each([
  ["succeeds", true],
  ["fails", false],
])(
  "a session change waits for the text being saved, and asks when that %s only if text is left",
  async (_result, isStored) => {
    const view = await mount(OpenWorkQuestion);
    act(() => keepMarkdownDraft("first", "Typed"));
    const answer = Promise.withResolvers<boolean>();
    const saving = duringPageWork(
      "write",
      async () => {
        const stored = await answer.promise;
        if (stored) {
          dropMarkdownDraft("first");
        }
        return stored;
      },
      { isDone: (stored) => stored },
    );
    const change = mock(async () => await Promise.resolve("changed"));
    const outcome = settleBeforeSessionChange(change);
    expect(change).not.toHaveBeenCalled();
    await act(async () => {
      answer.resolve(isStored);
      await saving;
    });
    if (!isStored) {
      fireEvent.click(await view.findByRole("button", { name: STAY }));
      expect(await outcome).toEqual({ type: "stayed" });
      expect(markdownDraft("first")).toBe("Typed");
      return;
    }
    expect(await outcome).toEqual({ type: "ran", result: "changed" });
    expect(isTypedTextHeld()).toBe(false);
  },
);

test("the question closes a tab whose file was renamed while it was open", async () => {
  const view = await mount();
  act(() => keepMarkdownDraft("first", "Typed"));
  act(() => store().closeTab("first"));
  await view.findByText(QUESTION);
  act(() =>
    store().updateFileMetadata("first", {
      label: "new.md",
      fileName: "new.md",
    }),
  );
  fireEvent.click(view.getByRole("button", { name: LEAVE }));
  expect(openTabs()).toEqual(["second", "clean"]);
});

test("the question ends with the unsaved text", async () => {
  const view = await mount();
  act(() => keepMarkdownDraft("first", "Typed"));
  act(() => store().closeTab("first"));
  await view.findByText(QUESTION);
  act(() => dropMarkdownDraft("first"));
  await waitFor(() => expect(view.queryByText(QUESTION) === null).toBe(true));
  expect(openTabs()).toEqual(["first", "second", "clean"]);

  // Text typed later does not bring the old question back.
  act(() => keepMarkdownDraft("first", "Typed again"));
  expect(view.queryByText(QUESTION) === null).toBe(true);
});

test.each<[string, () => void]>([
  [
    "another version is opened",
    () => {
      const { type: _type, ...tab } = fileTab("first");
      store().openFileForEntity({ ...tab, id: "first-v1" });
    },
  ],
  [
    "the file gets a new version elsewhere",
    () => store().replaceFileFieldId("first", "first-v2"),
  ],
  [
    "another window moves to a new version",
    () =>
      useInspectorTabsStore.setState(
        reconcileSharedInspectorTabs(store(), [
          { ...fileTab("first"), id: "first-v2" },
          fileTab("second"),
        ]),
      ),
  ],
  [
    "another window closes every tab",
    () =>
      useInspectorTabsStore.setState(reconcileSharedInspectorTabs(store(), [])),
  ],
  [
    "the file is deleted",
    () => closeInspectorTabsForEntities(["entity-first", "entity-clean"]),
  ],
])("a tab keeps its unsaved text when %s", async (_event, happen) => {
  const view = await mount();
  act(() => {
    store().setActive("first");
    keepMarkdownDraft("first", "Typed");
  });
  act(happen);
  expect(openTabs().filter((id) => id === "first")).toEqual(["first"]);
  expect(hasMarkdownDraft("first")).toBe(true);

  act(() => store().closeTab("first"));
  fireEvent.click(await view.findByRole("button", { name: LEAVE }));
  expect(openTabs()).not.toContain("first");
  expect(hasMarkdownDraft("first")).toBe(false);
});

test("a version chosen beside a tab with unsaved text is shown each time", async () => {
  await mount();
  act(() => {
    store().setActive("first");
    keepMarkdownDraft("first", "Typed");
  });
  const { type: _type, ...tab } = fileTab("first");
  const openVersion = () =>
    act(() => store().openFileForEntity({ ...tab, id: "first-v1" }));
  openVersion();
  expect(store().activeId).toBe("first-v1");
  act(() => store().setActive("first"));
  openVersion();
  expect(store().activeId).toBe("first-v1");

  // Another file keeps the focus.
  act(() => store().setActive("second"));
  openVersion();
  expect(store().activeId).toBe("second");
});

test("a matter closed to the member takes its unsaved text along", async () => {
  const view = await mount();
  act(() => keepMarkdownDraft("first", "Typed"));
  act(() => store().closeTab("first"));
  await view.findByText(QUESTION);
  act(() => closeInspectorTabsForMatters(["matter"]));
  expect(openTabs()).toEqual([]);
  expect(hasMarkdownDraft("first")).toBe(false);
  await waitFor(() => expect(view.queryByText(QUESTION) === null).toBe(true));
});

test("a tab without unsaved text follows its file and the other windows", async () => {
  await mount();
  const { type: _type, ...tab } = fileTab("first");
  act(() => store().openFileForEntity({ ...tab, id: "first-v1" }));
  expect(openTabs()).toEqual(["first-v1", "second", "clean"]);
  act(() =>
    useInspectorTabsStore.setState(
      reconcileSharedInspectorTabs(store(), [fileTab("second")]),
    ),
  );
  expect(openTabs()).toEqual(["second"]);
});
