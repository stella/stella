import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { hasUnsavedWork } = await import("./unsaved-work-registry");
const { useUnsavedWork } = await import("./use-unsaved-work");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

const renderAt = async (
  Editor: () => ReactNode,
  history = createMemoryHistory({ initialEntries: ["/editor"] }),
) => {
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/editor",
        component: Editor,
      }),
      createRoute({ getParentRoute: () => root, path: "/first" }),
      createRoute({ getParentRoute: () => root, path: "/second" }),
    ]),
    history,
  });
  await router.load();
  render(<RouterProvider router={router} />);
  return history;
};

const renderEditor = async (shouldBlockNavigation: () => Promise<boolean>) => {
  const Editor = () => {
    useUnsavedWork({
      surface: "document-docx-editor",
      guard: "decide-navigation",
      isDirty: true,
      onSessionChange: { type: "covered" },
      shouldBlockNavigation,
    });
    return null;
  };
  return await renderAt(Editor);
};

for (const { answer, blocked, destination } of [
  { answer: "allowed", blocked: false, destination: "/second" },
  { answer: "blocked", blocked: true, destination: "/editor" },
]) {
  test(`navigations that overlap settle the work once and are ${answer} together`, async () => {
    const settled = Promise.withResolvers<boolean>();
    const settle = mock(async () => await settled.promise);
    const history = await renderEditor(settle);

    await act(async () => {
      history.push("/first");
      history.push("/second");
    });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(history.location.pathname).toBe("/editor");

    await act(async () => {
      settled.resolve(blocked);
      await settled.promise;
    });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(history.location.pathname).toBe(destination);
  });
}

test("a navigation after a blocked one settles the work again", async () => {
  const settle = mock(async () => true);
  const history = await renderEditor(settle);

  await act(async () => history.push("/first"));
  expect(history.location.pathname).toBe("/editor");

  settle.mockImplementation(async () => false);
  await act(async () => history.push("/first"));
  expect(settle).toHaveBeenCalledTimes(2);
  expect(history.location.pathname).toBe("/first");
});

test("an edit the editor has not reported yet is settled on the way out, and one way out waits for another", async () => {
  let edited = false;
  const settled = Promise.withResolvers<boolean>();
  const settle = mock(async () => {
    edited = false;
    return await settled.promise;
  });
  const Editor = () => {
    useUnsavedWork({
      surface: "docx-edit-session",
      guard: "decide-navigation",
      isDirty: false,
      isDirtyNow: () => edited,
      leavesWork: ({ next }) => next.pathname !== "/editor",
      onSessionChange: { type: "covered" },
      shouldBlockNavigation: settle,
    });
    return null;
  };
  const history = await renderAt(Editor);
  edited = true;
  await act(async () => history.push("/editor?line=2"));
  expect(history.location.href).toBe("/editor?line=2");
  expect(settle).not.toHaveBeenCalled();

  await act(async () => history.push("/first"));
  await act(async () => history.push("/second"));
  expect(history.location.pathname).toBe("/editor");

  await act(async () => settled.resolve(false));
  expect(history.location.pathname).toBe("/second");
  expect(settle).toHaveBeenCalledTimes(1);
});

test("an editor with nothing to settle is left at once", async () => {
  const settle = mock(async () => true);
  const Editor = () => {
    useUnsavedWork({
      surface: "docx-edit-session",
      guard: "decide-navigation",
      isDirty: false,
      isDirtyNow: () => false,
      onSessionChange: { type: "covered" },
      shouldBlockNavigation: settle,
    });
    return null;
  };
  const history = await renderAt(Editor);
  await act(async () => history.push("/first"));
  expect(history.location.pathname).toBe("/first");
  expect(settle).not.toHaveBeenCalled();
});

const STAY = "Stay";
const LEAVE = "Leave";
const isAsked = () => screen.queryByRole("button") !== null;

const renderReportingLate = async (
  edited: () => boolean,
  history?: Parameters<typeof renderAt>[1],
) => {
  const Editor = () => {
    const blocker = useUnsavedWork({
      surface: "document-docx-editor",
      guard: "confirm-navigation",
      isDirty: false,
      isDirtyNow: edited,
      leavesWork: ({ current, next }) => current.pathname !== next.pathname,
    });
    return blocker.status === "blocked" ? (
      <>
        <button type="button" onClick={blocker.reset}>
          {STAY}
        </button>
        <button type="button" onClick={blocker.proceed}>
          {LEAVE}
        </button>
      </>
    ) : null;
  };
  return await renderAt(Editor, history);
};

test("an edit the editor has not reported yet is asked about on the way out", async () => {
  let edited = false;
  const history = await renderReportingLate(() => edited);
  edited = true;
  await act(async () => history.push("/first"));
  fireEvent.click(await screen.findByRole("button", { name: STAY }));
  await waitFor(() => expect(isAsked()).toBe(false));
  expect(history.location.pathname).toBe("/editor");

  await act(async () => history.push("/first"));
  fireEvent.click(await screen.findByRole("button", { name: LEAVE }));
  await waitFor(() => expect(history.location.pathname).toBe("/first"));
});

test("a navigation that keeps the work open is not asked about", async () => {
  const history = await renderReportingLate(() => true);
  await act(async () => history.push("/editor?line=2"));

  expect(history.location.href).toBe("/editor?line=2");
  expect(isAsked()).toBe(false);
});

test("an edit the editor has not reported yet holds back a silent reload while the editor is open", async () => {
  let edited = false;
  await renderReportingLate(() => edited);
  expect(hasUnsavedWork()).toBe(false);
  edited = true;
  expect(hasUnsavedWork()).toBe(true);

  cleanup();
  expect(hasUnsavedWork()).toBe(false);
});

describe("an editor whose changes cannot be read", () => {
  const unreadable = () => panic("The editor is gone");
  const captureError = spyOn(getAnalytics(), "captureError");
  afterEach(() => captureError.mockClear());
  afterAll(() => captureError.mockRestore());

  test("is asked about on the way to another page, and can be stayed with or left", async () => {
    const history = await renderReportingLate(unreadable);
    await act(async () => history.push("/first"));
    fireEvent.click(await screen.findByRole("button", { name: STAY }));
    await waitFor(() => expect(isAsked()).toBe(false));
    expect(history.location.pathname).toBe("/editor");

    await act(async () => history.push("/first"));
    fireEvent.click(await screen.findByRole("button", { name: LEAVE }));
    await waitFor(() => expect(history.location.pathname).toBe("/first"));
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  test("is asked about when its tab closes", async () => {
    window.history.replaceState(null, "", "/editor");
    const history = createBrowserHistory();
    await renderReportingLate(unreadable, history);
    /** Closes the tab: false when the browser asks first. */
    const close = () =>
      window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(close()).toBe(false);
    expect(close()).toBe(false);
    expect(captureError).toHaveBeenCalledTimes(1);
    cleanup();
    expect(close()).toBe(true);
    history.destroy();
  });

  test("holds back a silent reload while it is open", async () => {
    await renderReportingLate(unreadable);
    expect(hasUnsavedWork()).toBe(true);
    expect(hasUnsavedWork()).toBe(true);
    expect(captureError).toHaveBeenCalledTimes(1);
    cleanup();
    expect(hasUnsavedWork()).toBe(false);
  });
});
