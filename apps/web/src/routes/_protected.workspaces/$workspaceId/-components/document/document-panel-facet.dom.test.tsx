import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { DocumentPanelFacet } = await import("./document-panel-facet");

const FIELD_ID = "field-contract";
const DOCUMENT = "/document";
const VERSIONS = "/document?panel=versions";

const inspector = () => useInspectorTabsStore.getState();

const facet = () => {
  const tab = inspector().tabs.find(({ id }) => id === FIELD_ID);
  return tab?.type === "pdf" ? tab.facet : undefined;
};

const openTab = () => {
  inspector().openFile({
    id: FIELD_ID,
    entityId: "entity-contract",
    label: "Supply agreement",
    fileName: "supply-agreement.pdf",
    mimeType: "application/pdf",
    pdfFileId: null,
    workspaceId: "workspace-1",
    facet: "metadata",
  });
};

beforeEach(() => {
  openTab();
});

afterEach(() => {
  cleanup();
  inspector().closeAll();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** The document's page and another one, opened at `href`. */
const openPage = async (href: string) => {
  const rootRoute = createRootRoute();
  const documentRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: DOCUMENT,
    validateSearch: ({ panel }): { panel?: "versions" | undefined } =>
      panel === "versions" ? { panel } : {},
    component: () => {
      const navigate = documentRoute.useNavigate();
      return (
        <DocumentPanelFacet
          fieldId={FIELD_ID}
          onShown={() => {
            void navigate({ replace: true, search: {} });
          }}
          panel={documentRoute.useSearch({ select: (s) => s.panel })}
        />
      );
    },
  });
  const otherRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/other",
    component: () => null,
  });
  const history = createMemoryHistory({ initialEntries: [href] });
  const router = createRouter({
    history,
    isServer: false,
    routeTree: rootRoute.addChildren([documentRoute, otherRoute]),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  const go = async (move: () => void) => {
    await act(async () => {
      move();
      await router.load();
    });
  };
  return {
    address: () => history.location.href,
    open: async (next: string) => await go(() => history.push(next)),
    back: async () => await go(() => history.back()),
  };
};

/** The panel shows, and the address no longer asks for it. */
const expectShown = async ({ address }: { address: () => string }) => {
  await waitFor(() => {
    expect(facet()).toBe("versions");
    expect(address()).toBe(DOCUMENT);
  });
};

test("an address that names the versions opens on them, and asks once", async () => {
  await expectShown(await openPage(VERSIONS));
});

test("the same link opens the versions again after another panel was chosen", async () => {
  const page = await openPage(DOCUMENT);
  await page.open(VERSIONS);
  await expectShown(page);
  act(() => inspector().setFileFacet(FIELD_ID, "metadata"));
  await page.open(VERSIONS);
  await expectShown(page);
});

test("going back to the document keeps the panel chosen there", async () => {
  const page = await openPage(VERSIONS);
  await expectShown(page);
  act(() => inspector().setFileFacet(FIELD_ID, "metadata"));
  await page.open("/other");
  await page.back();
  expect(page.address()).toBe(DOCUMENT);
  expect(facet()).toBe("metadata");
});

test("the versions wait for a file that opens later", async () => {
  inspector().closeAll();
  const page = await openPage(VERSIONS);
  expect(page.address()).toBe(VERSIONS);
  act(openTab);
  await expectShown(page);
});

test("a minimized inspector on another tab comes up on the versions", async () => {
  inspector().openTask({ taskId: "task-1", workspaceId: "workspace-1" });
  inspector().setMinimized(true);
  await expectShown(await openPage(VERSIONS));
  expect(inspector().minimized).toBe(false);
  expect(inspector().activeId).toBe(FIELD_ID);
});
