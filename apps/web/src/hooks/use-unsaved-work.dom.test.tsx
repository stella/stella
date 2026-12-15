import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, render } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { useUnsavedWork } = await import("./use-unsaved-work");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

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
