import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AnyRouter } from "@tanstack/react-router";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AskedVersion } from "@/components/chat/version-change.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { toSafeId } = await import("@/lib/safe-id");
const { fieldFileOptions } =
  await import("@/lib/workspaces/queries/entity-versions");
const { VersionStartLine } = await import("./version-start-line");

afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState({
    tabs: [],
    activeId: null,
    minimized: false,
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "01a14063-8701-7101-8768-774f6e586c01";
const VERSION_2 = {
  entityId: toSafeId<"entity">("01a14063-8701-7101-8768-774f6e586c00"),
  fieldId: toSafeId<"field">("01a14063-8701-7101-8768-774f6e586c12"),
  versionId: toSafeId<"entityVersion">("01a14063-8701-7101-8768-774f6e586c22"),
  versionNumber: 2,
  shownAs: "current",
} satisfies AskedVersion;
const FILE = {
  fieldId: VERSION_2.fieldId,
  propertyId: toSafeId<"property">("01a14063-8701-7101-8768-774f6e586c32"),
  fileName: "lease.docx",
  mimeType: DOCX_MIME_TYPE,
  sizeBytes: 1200,
  encrypted: false,
  pdfFileId: null,
};

type LineOptions = {
  file: typeof FILE | null;
  openFileFieldId?: string;
  router?: AnyRouter;
  version?: AskedVersion | undefined;
};

const renderLine = (options: LineOptions) => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  client.setQueryData(
    fieldFileOptions({ workspaceId: WORKSPACE_ID, ...VERSION_2 }).queryKey,
    {
      entityVersionId: VERSION_2.versionId,
      versionNumber: VERSION_2.versionNumber,
      file: options.file,
    },
  );
  const router =
    options.router ??
    createRouter({
      history: createMemoryHistory(),
      routeTree: createRootRoute(),
    });
  return render(
    <QueryClientProvider client={client}>
      <RouterContextProvider router={router}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <VersionStartLine
            openFileFieldId={options.openFileFieldId}
            version={"version" in options ? options.version : VERSION_2}
            workspaceId={WORKSPACE_ID}
          />
        </IntlProvider>
      </RouterContextProvider>
    </QueryClientProvider>,
  );
};

test("the words open exactly the version they name", async () => {
  const line = renderLine({ file: FILE, openFileFieldId: "another-file" });

  fireEvent.click(
    line.getByRole("button", { name: "Open version 2 of the document" }),
  );

  await waitFor(() => {
    expect(useInspectorTabsStore.getState().activeId).toBe(VERSION_2.fieldId);
  });
});

test("the version on screen is named without a button", () => {
  const line = renderLine({
    file: FILE,
    openFileFieldId: VERSION_2.fieldId,
  });

  expect(line.queryByRole("button")).toBeNull();
  expect(
    line.getByText("Document version 2").getAttribute("aria-current"),
  ).toBe("true");
});

test("a version without a file to open keeps its name", () => {
  const line = renderLine({ file: null, openFileFieldId: "another-file" });

  expect(line.queryByRole("button")).toBeNull();
  expect(
    line.getByText("Document version 2").getAttribute("aria-current"),
  ).toBeNull();
});

const MATTER_VIEW = `/workspaces/${WORKSPACE_ID}/view`;
const DOCUMENT_PAGE = `${MATTER_VIEW}/document?entity=${VERSION_2.entityId}`;

/** The line on a page of the app, under the app's own route ids. */
const renderLineAt = async (address: string) => {
  const root = createRootRoute();
  const signedIn = createRoute({
    getParentRoute: () => root,
    id: "_protected",
  });
  const view = createRoute({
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
  await router.load();
  return { router, line: renderLine({ file: FILE, router }) };
};

type PanelTab = Parameters<
  ReturnType<typeof useInspectorTabsStore.getState>["openFile"]
>[0];

/** The file's tab in the side panel, in front and on its preview. */
const openInPanel = (tab: Partial<PanelTab> = {}) => {
  useInspectorTabsStore.getState().openFile({
    id: VERSION_2.fieldId,
    entityId: VERSION_2.entityId,
    label: FILE.fileName,
    fileName: FILE.fileName,
    mimeType: FILE.mimeType,
    pdfFileId: null,
    propertyId: FILE.propertyId,
    workspaceId: WORKSPACE_ID,
    ...tab,
  });
};

const ANNEX = {
  id: "annex-file",
  entityId: "annex",
  label: "annex.docx",
  fileName: "annex.docx",
};

test.each([
  ["is not open", () => undefined],
  [
    "is behind another document",
    () => {
      openInPanel();
      openInPanel(ANNEX);
    },
  ],
  ["is on its history", () => openInPanel({ facet: "versions" })],
  ["is on its details alone", () => openInPanel({ metadataLane: "expanded" })],
  [
    "is put away",
    () => {
      openInPanel();
      useInspectorTabsStore.getState().setMinimized(true);
    },
  ],
  ["shows another version", () => openInPanel({ id: "version-1" })],
])(
  "where the panel %s, the words bring the version to the front",
  async (_state, arrange) => {
    arrange();
    const { line, router } = await renderLineAt(MATTER_VIEW);

    fireEvent.click(
      line.getByRole("button", { name: "Open version 2 of the document" }),
    );

    await waitFor(() =>
      expect(
        line.getByText("Document version 2").getAttribute("aria-current"),
      ).toBe("true"),
    );
    const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
    const inFront = tabs.find(({ id }) => id === activeId);
    expect(minimized).toBe(false);
    expect(inFront?.id).toBe(VERSION_2.fieldId);
    // A tab that names no facet draws the document.
    expect(inFront).not.toHaveProperty("facet", "versions");
    expect(inFront).not.toHaveProperty("metadataLane", "expanded");
    expect(router.state.location.href).toBe(MATTER_VIEW);
  },
);

test.each([
  ["in front in the panel", MATTER_VIEW, () => openInPanel()],
  [
    "on its own page, the panel put away",
    `${DOCUMENT_PAGE}&field=${VERSION_2.fieldId}`,
    () => {
      openInPanel({ metadataLane: "expanded" });
      useInspectorTabsStore.getState().setMinimized(true);
    },
  ],
  [
    "in front in the panel, beside its review on the page",
    `${DOCUMENT_PAGE}&field=${VERSION_2.fieldId}&pane=review`,
    () => openInPanel({ metadataLane: "expanded", facet: "preview" }),
  ],
])("the version %s is on screen", async (_place, address, arrange) => {
  arrange();
  const { line } = await renderLineAt(address);

  expect(line.queryByRole("button")).toBeNull();
  expect(
    line.getByText("Document version 2").getAttribute("aria-current"),
  ).toBe("true");
});

test.each([
  ["the version the page reviews", VERSION_2.fieldId],
  ["another version", "version-1"],
])(
  "beside the review of %s, the words bring the version out from behind another tab",
  async (_reviewed, reviewedFieldId) => {
    openInPanel({
      id: reviewedFieldId,
      facet: "versions",
      metadataLane: "expanded",
    });
    openInPanel(ANNEX);
    const { line, router } = await renderLineAt(
      `${DOCUMENT_PAGE}&field=${reviewedFieldId}&pane=review`,
    );

    fireEvent.click(
      line.getByRole("button", { name: "Open version 2 of the document" }),
    );

    await waitFor(() =>
      expect(
        line.getByText("Document version 2").getAttribute("aria-current"),
      ).toBe("true"),
    );
    const { activeId, tabs } = useInspectorTabsStore.getState();
    expect(activeId).toBe(VERSION_2.fieldId);
    expect(tabs).toMatchObject([
      { id: VERSION_2.fieldId, facet: "preview" },
      { id: ANNEX.id },
    ]);
    expect(router.state.location.searchStr).toContain(VERSION_2.fieldId);
    expect(router.state.location.searchStr).toContain("pane=review");
  },
);

test("on the document's own page the page turns and the panel keeps its history", async () => {
  openInPanel({
    id: "version-1",
    facet: "versions",
    metadataLane: "expanded",
  });
  const { line, router } = await renderLineAt(
    `${DOCUMENT_PAGE}&field=version-1`,
  );

  fireEvent.click(
    line.getByRole("button", { name: "Open version 2 of the document" }),
  );

  await waitFor(() =>
    expect(
      line.getByText("Document version 2").getAttribute("aria-current"),
    ).toBe("true"),
  );
  expect(router.state.location.searchStr).toContain(VERSION_2.fieldId);
  expect(useInspectorTabsStore.getState().tabs).toMatchObject([
    {
      id: VERSION_2.fieldId,
      facet: "versions",
      metadataLane: "expanded",
    },
  ]);
});

test("no line stands where the version stays the same", () => {
  expect(
    renderLine({ file: FILE, version: undefined }).container.textContent,
  ).toBe("");
});
