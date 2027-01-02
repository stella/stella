import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { StrictMode } = await import("react");
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { followOpenedDocument, takeOpenedDocument } =
  await import("@/components/inspector/opened-document");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { InspectorFieldLifecycle, InspectorFileOpenLifecycle } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/full-view-document-tab");

const MATTER = "/workspaces/matter";
const at = (entity: string, field = `${entity}-v1`) =>
  `${MATTER}/view/document?entity=${entity}&field=${field}`;
const LETTER = at("letter");
const CONTRACT = at("contract");

let file: "loading" | "ready" = "ready";
let endFollowing = (): void => undefined;

const DocumentPage = () => {
  const { entity, field, pane } = router.useSearch({
    strict: false,
    select: (search) => ({
      entity: search.entity,
      field: search.field,
      pane: search.pane,
    }),
  });
  if (file === "loading" || entity === undefined || field === undefined) {
    return null;
  }
  return (
    <>
      <InspectorFieldLifecycle
        entityId={entity}
        fieldId={field}
        key={`lane:${field}`}
      />
      <InspectorFileOpenLifecycle
        entityId={entity}
        facet={pane === "review" ? "preview" : undefined}
        fieldId={field}
        fileLabel={`${entity}.docx`}
        key={field}
        mimeType={DOCX_MIME_TYPE}
        pdfFileId={null}
        propertyId="property"
        workspaceId="matter"
      />
    </>
  );
};

const createWindowRouter = (address: string) => {
  const root = router.createRootRoute({ component: router.Outlet });
  return router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [address] }),
    isServer: false,
    routeTree: root.addChildren([
      router.createRoute({ getParentRoute: () => root, path: MATTER }),
      router.createRoute({
        component: DocumentPage,
        getParentRoute: () => root,
        path: `${MATTER}/view/document`,
        validateSearch: ({ entity, field, pane }: Record<string, unknown>) => ({
          entity: typeof entity === "string" ? entity : undefined,
          field: typeof field === "string" ? field : undefined,
          pane: pane === "review" ? pane : undefined,
        }),
      }),
    ]),
  });
};

/** A window that loads this address; strict mode mounts each page twice. */
const loadWindow = async (type: NavigationTimingType, address: string) => {
  cleanup();
  spyOn(performance, "getEntriesByType").mockReturnValue([
    Object.assign(performance.mark(address), { type }),
  ]);
  const appRouter = createWindowRouter(address);
  endFollowing = followOpenedDocument(appRouter);
  await appRouter.load();
  await act(async () => {
    render(
      <StrictMode>
        <router.RouterProvider router={appRouter} />
      </StrictMode>,
    );
  });
  const open = async (href: string) => {
    await act(async () => {
      await appRouter.navigate({ href });
    });
  };
  return { appRouter, open };
};

const activeTab = () => useInspectorTabsStore.getState().activeId;
const choose = (tab: string) => {
  act(() => useInspectorTabsStore.getState().setActive(tab));
};

beforeEach(() => {
  file = "ready";
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
});
afterEach(() => {
  cleanup();
  endFollowing();
  mock.restore();
});
afterAll(unregisterDomEnvironment);

test("opening a document brings the tab it already has forward", async () => {
  const { open } = await loadWindow("navigate", LETTER);
  await open(CONTRACT);
  expect(activeTab()).toBe("contract-v1");
  await open(LETTER);
  expect(activeTab()).toBe("letter-v1");

  // Leaving the page and coming back opens the document again.
  choose("contract-v1");
  await open(MATTER);
  await open(LETTER);
  expect(activeTab()).toBe("letter-v1");
});

const isPanelOpen = () => !useInspectorTabsStore.getState().minimized;
const showPanel = (open: boolean) => {
  act(() => useInspectorTabsStore.getState().setMinimized(!open));
};
const onPhone = () => {
  const matchMedia = window.matchMedia.bind(window);
  spyOn(window, "matchMedia").mockImplementation(() =>
    matchMedia("(max-width: 1px)"),
  );
};

test("on a phone an opened document is not covered by its panel", async () => {
  onPhone();
  const { open } = await loadWindow("navigate", LETTER);
  expect(isPanelOpen()).toBe(false);
  await open(CONTRACT);
  expect(isPanelOpen()).toBe(false);

  // Followed from the panel: the document it leads to comes forward.
  showPanel(true);
  await open(LETTER);
  expect(isPanelOpen()).toBe(false);
});

test("on a phone a new file of the open document keeps the panel as it is", async () => {
  onPhone();
  const { open } = await loadWindow("navigate", LETTER);
  showPanel(true);
  await open(at("letter", "letter-v2"));
  expect(isPanelOpen()).toBe(true);
});

const facetOf = (id: string) => {
  const tab = useInspectorTabsStore.getState().tabs.find((t) => t.id === id);
  return tab?.type === "pdf" ? tab.facet : undefined;
};

test("on a phone going back to an address that names a facet shows it", async () => {
  onPhone();
  const { appRouter, open } = await loadWindow("navigate", CONTRACT);
  await open(`${LETTER}&pane=review`);
  expect(isPanelOpen()).toBe(true);
  showPanel(false);
  await open(LETTER);
  expect(isPanelOpen()).toBe(false);
  act(() =>
    useInspectorTabsStore.getState().setFileFacet("letter-v1", "metadata"),
  );
  choose("contract-v1");
  showPanel(false);

  act(() => appRouter.history.back());
  await waitFor(() => expect(isPanelOpen()).toBe(true));
  expect(activeTab()).toBe("letter-v1");
  expect(facetOf("letter-v1")).toBe("preview");
});

test("beside the page going back to a facet leaves the panel put away", async () => {
  const { appRouter, open } = await loadWindow("navigate", CONTRACT);
  await open(`${LETTER}&pane=review`);
  await open(LETTER);
  showPanel(false);

  await act(async () => {
    appRouter.history.back();
    await appRouter.load();
  });
  expect(appRouter.state.location.href).toContain("pane=review");
  expect(isPanelOpen()).toBe(false);
});

test("beside the page an opened document shows its panel", async () => {
  showPanel(false);
  await loadWindow("navigate", LETTER);
  expect(isPanelOpen()).toBe(true);
});

test("a new page load opens its document", async () => {
  const { open } = await loadWindow("navigate", LETTER);
  await open(CONTRACT);
  await loadWindow("navigate", LETTER);
  expect(activeTab()).toBe("letter-v1");
});

test("a reload keeps the tab beside the document", async () => {
  const { open } = await loadWindow("navigate", CONTRACT);
  await open(LETTER);
  choose("contract-v1");
  await loadWindow("reload", LETTER);
  expect(activeTab()).toBe("contract-v1");
});

test("a document left before its file is there opens again after a reload", async () => {
  const { open: openFirst } = await loadWindow("navigate", CONTRACT);
  await openFirst(LETTER);
  choose("contract-v1");

  file = "loading";
  const { open } = await loadWindow("reload", LETTER);
  await open(MATTER);
  file = "ready";
  await open(LETTER);
  expect(activeTab()).toBe("letter-v1");
});

test("a new file of the open document keeps the tab beside it", async () => {
  const { open } = await loadWindow("navigate", CONTRACT);
  await open(LETTER);
  choose("contract-v1");
  await open(at("letter", "letter-v2"));
  expect(activeTab()).toBe("contract-v1");
});

test("an opening the reader cancels leaves the document it was on", async () => {
  const { appRouter, open } = await loadWindow("navigate", CONTRACT);
  const { history } = appRouter;
  await open(LETTER);
  choose("contract-v1");

  const asked = mock(() => true);
  const allow = history.block({ blockerFn: asked });
  act(() => {
    history.push(CONTRACT);
  });
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
  allow();
  expect(history.location.href).toBe(LETTER);

  // Still the same letter: its new file leaves the chosen tab alone.
  await open(at("letter", "letter-v2"));
  expect(activeTab()).toBe("contract-v1");
  await open(CONTRACT);
  await open(LETTER);
  expect(activeTab()).toBe("letter-v1");
});

test("only the router followed last says what is open, until its end", async () => {
  const former = createWindowRouter(MATTER);
  followOpenedDocument(former);
  const current = createWindowRouter(MATTER);
  endFollowing = followOpenedDocument(current);

  former.history.push(LETTER);
  await former.load();
  expect(takeOpenedDocument("letter")).toBe(false);

  current.history.push(LETTER);
  await current.load();
  endFollowing();
  expect(takeOpenedDocument("letter")).toBe(false);
});

test("leaving a document gives its tab the preview back, also under a newer field", async () => {
  const { open } = await loadWindow("navigate", LETTER);
  const lanes = () =>
    useInspectorTabsStore
      .getState()
      .tabs.map((tab) => (tab.type === "pdf" ? tab.metadataLane : tab.type));
  expect(lanes()).toEqual(["expanded"]);
  await open(at("letter", "letter-v2"));
  expect(lanes()).toEqual(["expanded"]);
  // Saving on the way out renames the tab before the page is gone.
  act(() =>
    useInspectorTabsStore
      .getState()
      .replaceFileFieldId("letter-v2", "letter-v3"),
  );
  await open(MATTER);
  expect(lanes()).toEqual(["closed"]);
});

test.each([
  { name: "the document's own tab", savedAs: undefined },
  { name: "a tab renamed by a save", savedAs: "letter-v2" },
])("leaving a document ends the offer to reopen $name", async ({ savedAs }) => {
  const { open } = await loadWindow("navigate", LETTER);
  const { closeTab, replaceFileFieldId } = useInspectorTabsStore.getState();
  act(() => {
    if (savedAs !== undefined) {
      replaceFileFieldId("letter-v1", savedAs);
    }
    closeTab(savedAs ?? "letter-v1", { suggestRevive: true });
  });
  const offered = () => useInspectorTabsStore.getState().reviveSuggestion?.id;
  expect(offered()).toBe(savedAs ?? "letter-v1");
  await open(MATTER);
  expect(offered()).toBeUndefined();
});
