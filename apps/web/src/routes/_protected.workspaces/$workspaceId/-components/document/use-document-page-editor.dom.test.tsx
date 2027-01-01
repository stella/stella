/** What the document page does with its address while its editor closes. */
import { useState } from "react";

import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as v from "valibot";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { detached } from "@/lib/detached";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useNavigate,
  useSearch,
} = await import("@tanstack/react-router");
const { useDocxDocumentStatusStore } =
  await import("@/components/docx/docx-document-status-store");
const { useDocumentPageEditor } = await import("./use-document-page-editor");

const HOST_KEY = "matter-1:entity-1:field-1";

afterEach(() => {
  cleanup();
  useDocxDocumentStatusStore.setState({ reports: {} });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const DOCUMENT_ROUTE = "/workspaces/$workspaceId/$viewId/document";
const PAGE = "/workspaces/matter-1/view-1/document";
const DOCUMENT = `${PAGE}?entity=entity-1&field=field-1`;
const EDITED = `${DOCUMENT}&editing=true`;
const REVIEW = `${DOCUMENT}&pane=review`;
const SAVED = `${PAGE}?entity=entity-1&field=field-2`;

const documentSearch = v.object({
  entity: v.string(),
  field: v.string(),
  editing: v.optional(v.boolean()),
  pane: v.optional(v.picklist(["review", "margin"])),
});

const openPage = async () => {
  const seen: ReturnType<typeof useDocumentPageEditor>[] = [];
  const history = createMemoryHistory({ initialEntries: [EDITED] });
  const rootRoute = createRootRoute();
  const DocumentOnPage = ({ field }: { field: string }) => {
    const [fieldId, setFieldId] = useState(field);
    const navigate = useNavigate({ from: DOCUMENT_ROUTE });
    seen.push(
      useDocumentPageEditor({
        fieldId,
        hostKey: HOST_KEY,
        onClosed: ({ replace }) =>
          detached(
            navigate({
              replace,
              search: (previous) => ({ ...previous, editing: undefined }),
            }),
            "document.navigate",
          ),
        onSaved: (savedFieldId) =>
          detached(
            navigate({
              replace: true,
              search: (previous) => ({
                ...previous,
                editing: undefined,
                field: savedFieldId,
              }),
            }),
            "document.navigate",
          ),
        onSavedField: setFieldId,
      }),
    );
    return null;
  };
  // As on the page, another version is another instance.
  const DocumentPage = () => {
    const field = useSearch({
      strict: false,
      select: (search) => search.field,
    });
    return typeof field === "string" ? (
      <DocumentOnPage field={field} key={field} />
    ) : null;
  };
  const documentRoute = createRoute({
    component: DocumentPage,
    getParentRoute: () => rootRoute,
    // The page reads its document again before a navigation is through.
    validateSearch: documentSearch,
    loaderDeps: ({ search }) => search,
    path: DOCUMENT_ROUTE,
    loader: async () => await Promise.resolve(null),
  });
  const mattersRoute = createRoute({
    component: () => null,
    getParentRoute: () => rootRoute,
    loader: async () => await Promise.resolve(null),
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
  /** Every navigation is through, and this is the address. */
  const settledAt = async (href: string) => {
    await waitFor(() => {
      expect(router.state.status).toBe("idle");
      expect(router.state.resolvedLocation?.href).toBe(href);
    });
    // Whatever that arrival set off is through too.
    await act(async () => await Promise.resolve());
    expect(router.state.status).toBe("idle");
    expect(router.latestLocation.href).toBe(href);
  };
  const goTo = async (href: string, end = href) => {
    // Every guard has answered once this is over, also one that says no.
    await act(async () => {
      history.push(href);
      await Promise.resolve();
    });
    await settledAt(end);
  };
  const startEditing = () => {
    act(() => {
      page().actionsRef.current = {
        holdsUnsavedWork: () => false,
        flushPendingChanges: async () => await Promise.resolve(),
        leave,
        print: () => undefined,
        unlock: () => undefined,
      };
      page().setIsUnlocked(true);
    });
    expect(page().isUnlocked).toBe(true);
  };
  const edit = async () => {
    await goTo(EDITED);
    startEditing();
  };
  /** The editor locks while its version is saved, then tells of it. */
  const save = () => {
    act(() => page().setIsUnlocked(false));
    act(() => page().handleSaved("field-2"));
  };
  /** The editor locks and says that its version is on the way. */
  const startSaving = () =>
    act(() => {
      page().setIsUnlocked(false);
      useDocxDocumentStatusStore.getState().setReport(HOST_KEY, {
        room: null,
        status: "finishing",
        surface: "fullView",
      });
    });
  /** The page moves to a peer's version while nobody edits or leaves. */
  const followsPeers = () => !page().isUnlocked && !page().isLeaving();
  return {
    edit,
    followsPeers,
    goTo,
    history,
    leave,
    page,
    router,
    save,
    settledAt,
    startEditing,
    startSaving,
  };
};

test("closing the editor on the page is not leaving the page, however often", async () => {
  const { edit, followsPeers, leave, page, settledAt } = await openPage();
  for (const _round of [1, 2]) {
    await edit();
    act(() => page().handleClose());
    await settledAt(DOCUMENT);
    expect(followsPeers()).toBe(true);
  }
  expect(leave).not.toHaveBeenCalled();
});

test("a version saved on the page is where the page goes on", async () => {
  const { edit, followsPeers, leave, save, settledAt } = await openPage();
  await edit();
  save();
  await settledAt(SAVED);
  expect(leave).not.toHaveBeenCalled();
  expect(followsPeers()).toBe(true);
});

test("swapping to the pane without the editor ends the edit once", async () => {
  const { edit, followsPeers, goTo, leave, save, settledAt, startEditing } =
    await openPage();
  await edit();
  await goTo(`${EDITED}&pane=review`, REVIEW);
  expect(leave).toHaveBeenCalledTimes(1);
  expect(followsPeers()).toBe(true);

  // Back in the main pane, an edit is saved as if there had been no swap.
  await goTo(DOCUMENT);
  startEditing();
  save();
  await settledAt(SAVED);
  expect(leave).toHaveBeenCalledTimes(1);
});

test("a version the swap saves is the one the other pane shows", async () => {
  const { edit, followsPeers, goTo, leave, page } = await openPage();
  await edit();
  leave.mockImplementation(async () => {
    page().handleSaved("field-2");
    return await Promise.resolve(true);
  });
  await goTo(`${EDITED}&pane=review`, `${SAVED}&pane=review`);
  expect(leave).toHaveBeenCalledTimes(1);
  expect(followsPeers()).toBe(true);
});

test("an edit goes on when the person stays, and between panes that keep it", async () => {
  const { edit, goTo, leave, page, settledAt } = await openPage();
  await edit();
  await goTo(`${EDITED}&pane=margin`);
  await goTo(EDITED);
  expect(leave).not.toHaveBeenCalled();

  leave.mockImplementation(async () => await Promise.resolve(false));
  await goTo(`${EDITED}&pane=review`, EDITED);
  expect(leave).toHaveBeenCalledTimes(1);
  expect(page().isUnlocked).toBe(true);
  act(() => page().handleClose());
  await settledAt(DOCUMENT);
});

test("a link pressed again while the edit is still being saved takes the person there once", async () => {
  const {
    edit,
    followsPeers,
    history,
    leave,
    page,
    router,
    settledAt,
    startSaving,
  } = await openPage();
  await edit();
  const answer = Promise.withResolvers<boolean>();
  // As the editor answers it: everyone who asks waits for the one finish.
  leave.mockImplementation(async () => await answer.promise);
  // Begun by "Done", so nobody leaves yet and a peer's version may still show.
  startSaving();
  expect(followsPeers()).toBe(true);
  const arrivals: string[] = [];
  router.subscribe("onResolved", ({ toLocation }) => {
    arrivals.push(toLocation.href);
  });
  for (const _press of [1, 2]) {
    // db-await-in-loop: the second press follows the first
    await act(async () => {
      history.push("/matters");
      await Promise.resolve();
    });
  }
  expect(router.latestLocation.href).toBe(EDITED);
  expect(page().isLeaving()).toBe(true);

  await act(async () => {
    page().handleSaved("field-2");
    answer.resolve(true);
    await answer.promise;
  });
  await settledAt("/matters");
  expect(new Set(arrivals)).toEqual(new Set(["/matters"]));
});

test("a navigation something else stops leaves the page working", async () => {
  const { edit, followsPeers, goTo, history, leave, page, settledAt } =
    await openPage();
  await edit();
  const release = history.block({
    blockerFn: async () => await Promise.resolve(true),
  });
  await goTo("/matters", EDITED);
  expect(leave).toHaveBeenCalledTimes(1);
  release();
  expect(followsPeers()).toBe(true);

  // The edit that ended does not come back with the next swap.
  await goTo(`${EDITED}&pane=review`, REVIEW);
  expect(leave).toHaveBeenCalledTimes(1);

  await edit();
  act(() => page().handleClose());
  await settledAt(DOCUMENT);
});

test.each([
  { name: "another page", href: "/matters" },
  {
    name: "another document",
    href: `${PAGE}?entity=entity-2&field=field-3`,
  },
  { name: "another version", href: SAVED },
])(
  "the editor is settled before the person goes to $name",
  async ({ href }) => {
    const { edit, goTo, leave, page, router } = await openPage();
    await edit();
    const left = page();
    // Until the next page is there, this one follows no version.
    const whileLoading: boolean[] = [];
    router.subscribe("onBeforeLoad", () => {
      whileLoading.push(left.isLeaving());
    });
    await goTo(href);
    expect(whileLoading).toEqual([true]);
    expect(leave).toHaveBeenCalledTimes(1);
  },
);
