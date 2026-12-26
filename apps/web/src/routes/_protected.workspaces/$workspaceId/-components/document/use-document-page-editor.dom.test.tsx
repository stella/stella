/** What the document page does with its address while its editor closes. */
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useSearch,
} = await import("@tanstack/react-router");
const { useDocumentPageEditor } = await import("./use-document-page-editor");

afterEach(() => cleanup());
afterAll(async () => {
  await unregisterDomEnvironment();
});

const DOCUMENT = "/document?entity=entity-1&field=field-1";
const EDITED = `${DOCUMENT}&editing=true`;

const openPage = async () => {
  const seen: ReturnType<typeof useDocumentPageEditor>[] = [];
  const history = createMemoryHistory({ initialEntries: [EDITED] });
  const rootRoute = createRootRoute();
  const DocumentPage = () => {
    const pane = useSearch({
      strict: false,
      select: (search) => search.pane,
    });
    seen.push(
      useDocumentPageEditor({
        fieldId: "field-1",
        isShownHere: pane === undefined,
        onClosed: () => history.push(DOCUMENT),
        onSaved: () => panic("Nothing is saved here"),
        onSavedField: () => undefined,
      }),
    );
    return null;
  };
  const documentRoute = createRoute({
    component: DocumentPage,
    getParentRoute: () => rootRoute,
    path: "/document",
    validateSearch: (search: Record<string, unknown>) => search,
  });
  const mattersRoute = createRoute({
    component: () => null,
    getParentRoute: () => rootRoute,
    path: "/matters",
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([documentRoute, mattersRoute]),
    history,
  });
  await router.load();
  render(<RouterProvider router={router} />);
  const page = () => seen.at(-1) ?? panic("The page did not render");
  // As the editor does it: whoever closes or leaves, the page is told.
  const leave = mock(async () => {
    page().handleClose();
    return await Promise.resolve(true);
  });
  const goTo = async (href: string) => {
    act(() => history.push(href));
    await waitFor(() => expect(router.state.location.href).toBe(href));
  };
  const edit = async () => {
    await goTo(EDITED);
    act(() => {
      page().actionsRef.current = {
        flushPendingChanges: async () => await Promise.resolve(),
        leave,
        print: () => undefined,
        unlock: () => undefined,
      };
      page().setIsUnlocked(true);
    });
    expect(page().isUnlocked).toBe(true);
  };
  return { edit, goTo, leave, page, router };
};

test("closing the editor on the page is not leaving the page, however often", async () => {
  const { edit, leave, page, router } = await openPage();
  for (const _round of [1, 2]) {
    await edit();
    act(() => page().handleClose());
    await waitFor(() => expect(router.state.location.href).toBe(DOCUMENT));
    expect(page().isLeaving()).toBe(false);
  }
  expect(leave).not.toHaveBeenCalled();
});

test("a document handed to the other pane is no longer the page's to settle", async () => {
  const { edit, goTo, leave, page } = await openPage();
  await edit();
  await goTo(`${EDITED}&pane=review`);
  expect(page().isUnlocked).toBe(false);
  expect(page().isLeaving()).toBe(false);
  // The panel has the editor now, and its actions with it.
  page().actionsRef.current = null;
  await goTo("/matters");
  expect(leave).not.toHaveBeenCalled();
});

test.each([
  { name: "another page", href: "/matters" },
  {
    name: "another document",
    href: "/document?entity=entity-2&field=field-2",
  },
  { name: "another version", href: "/document?entity=entity-1&field=field-2" },
])(
  "the editor is settled before the person goes to $name",
  async ({ href }) => {
    const { edit, goTo, leave, page } = await openPage();
    await edit();
    await goTo(href);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(page().isLeaving()).toBe(true);
  },
);
