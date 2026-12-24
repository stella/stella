import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { hasUnsavedWork, useUnsavedWork } = await import("./use-unsaved-work");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

const renderAt = async (Editor: () => ReactNode) => {
  const root = createRootRoute({ component: Outlet });
  const history = createMemoryHistory({ initialEntries: ["/editor"] });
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

const STAY = "Stay";
const LEAVE = "Leave";
const isAsked = () => screen.queryByRole("button") !== null;

const renderReportingLate = async (edited: () => boolean) => {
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
  return await renderAt(Editor);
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
