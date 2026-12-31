import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000" });

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { useInspectorTabsStore } = await import("./inspector-tabs-store");
const { useShowVersionFile } = await import("./use-show-version-file");
const { toSafeId } = await import("@/lib/safe-id");

const WORKSPACE_ID = "matter";
const ENTITY_ID = "entity";
const SHOW_VERSION_1 = "Show version 1";
const VERSION_1 = {
  fieldId: toSafeId<"field">("01a14063-8701-7101-8768-774f6e586c11"),
  propertyId: toSafeId<"property">("01a14063-8701-7101-8768-774f6e586c32"),
  fileName: "Lease.docx",
  mimeType: DOCX_MIME_TYPE,
};

afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState({ activeId: null, tabs: [] });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ShowButton = () => {
  const showVersionFile = useShowVersionFile({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  });
  return (
    <button
      onClick={() => {
        void showVersionFile(VERSION_1, { sidePanel: "preview" });
      }}
      type="button"
    >
      {SHOW_VERSION_1}
    </button>
  );
};

/** The app's own route ids: they say whether the document page is on screen. */
const openAt = (address: string) => {
  const root = createRootRoute();
  const signedIn = createRoute({
    getParentRoute: () => root,
    id: "_protected",
  });
  const view = createRoute({
    component: () => (
      <>
        <ShowButton />
        <Outlet />
      </>
    ),
    getParentRoute: () => signedIn,
    path: "workspaces/$workspaceId/$viewId",
  });
  const document = createRoute({
    getParentRoute: () => view,
    path: "document",
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [address] }),
    routeTree: root.addChildren([
      signedIn.addChildren([view.addChildren([document])]),
    ]),
  });
  return { router, screen: render(<RouterProvider router={router} />) };
};

/** The document's current version is open, and the panel shows its history. */
const readHistory = () => {
  useInspectorTabsStore.getState().openFileForEntity({
    ...VERSION_1,
    id: "current",
    entityId: ENTITY_ID,
    label: VERSION_1.fileName,
    pdfFileId: null,
    workspaceId: WORKSPACE_ID,
    facet: "versions",
  });
};

/** Every state the panel goes through while it holds version 1. */
const watchVersion1 = () => {
  const seen: { facet: unknown; metadataLane: unknown }[] = [];
  const stop = useInspectorTabsStore.subscribe(({ tabs }) => {
    for (const tab of tabs) {
      if (tab.type === "pdf" && tab.id === VERSION_1.fieldId) {
        seen.push({ facet: tab.facet, metadataLane: tab.metadataLane });
      }
    }
  });
  return { seen, stop };
};

test("on the document page the panel keeps what it shows and never draws the version", async () => {
  readHistory();
  const { router, screen } = openAt(
    `/workspaces/${WORKSPACE_ID}/view/document?entity=${ENTITY_ID}&field=current`,
  );
  const { seen, stop } = watchVersion1();

  fireEvent.click(await screen.findByRole("button", { name: SHOW_VERSION_1 }));

  await waitFor(() =>
    expect(router.state.location.searchStr).toContain(VERSION_1.fieldId),
  );
  stop();
  expect(seen).not.toBeEmpty();
  for (const state of seen) {
    expect(state).toEqual({ facet: "versions", metadataLane: "expanded" });
  }
});

test("a version that arrives while another tab is in front waits in the document's tab", async () => {
  readHistory();
  useInspectorTabsStore.getState().openFile({
    ...VERSION_1,
    id: "annex-file",
    entityId: "annex",
    label: "Annex.docx",
    pdfFileId: null,
    workspaceId: WORKSPACE_ID,
  });
  const { screen } = openAt(`/workspaces/${WORKSPACE_ID}/view`);

  fireEvent.click(await screen.findByRole("button", { name: SHOW_VERSION_1 }));

  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toMatchObject([
      { id: VERSION_1.fieldId, facet: "preview" },
      { id: "annex-file" },
    ]),
  );
  expect(useInspectorTabsStore.getState().activeId).toBe("annex-file");
});

test.each([
  ["a matter's view", `/workspaces/${WORKSPACE_ID}/view`],
  [
    "another document's page",
    `/workspaces/${WORKSPACE_ID}/view/document?entity=annex&field=annex-file`,
  ],
])(
  "beside %s the panel draws the version and the page stays",
  async (_page, address) => {
    readHistory();
    const { router, screen } = openAt(address);

    fireEvent.click(
      await screen.findByRole("button", { name: SHOW_VERSION_1 }),
    );

    await waitFor(() =>
      expect(useInspectorTabsStore.getState().activeId).toBe(VERSION_1.fieldId),
    );
    expect(router.state.location.href).toBe(address);
    expect(useInspectorTabsStore.getState().tabs).toMatchObject([
      { id: VERSION_1.fieldId, facet: "preview" },
    ]);
    expect(useInspectorTabsStore.getState().tabs.at(0)).not.toHaveProperty(
      "metadataLane",
      "expanded",
    );
  },
);
