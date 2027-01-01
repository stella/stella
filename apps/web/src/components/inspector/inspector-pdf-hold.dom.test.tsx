import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.withResolvers<Response>().promise,
  {
    preconnect: previousFetch.preconnect,
  },
);
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { entityOptions } = await import("@/lib/workspaces/queries/entities");
const { useFileTabEntity } =
  await import("@/components/inspector/use-file-tab-entity");
const { detached } = await import("@/lib/detached");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const engine = await import("@/lib/pdf/darkline-viewer");
const { PDFProvider } = await import("@/lib/pdf/pdf-context");
const { fileOptions } = await import("@/lib/files/queries");
const { InspectorPdfViewer } =
  await import("@/components/inspector/file-tab-viewer");
const { InspectorFileOpenLifecycle } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/full-view-document-tab");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { releaseInlinePdfTab, useInlinePdfTabs } =
  await import("@/components/inspector/inline-pdf-tabs");
const { useFileFullViewNavigation } =
  await import("@/components/inspector/use-file-full-view-navigation");

const WORKSPACE_ID = "019a0000-0000-7000-8000-000000000301";
const VIEW_ID = "019a0000-0000-7000-8000-000000000302";
const file = {
  id: "019a0000-0000-7000-8000-000000000304",
  entityId: "019a0000-0000-7000-8000-000000000303",
  workspaceId: WORKSPACE_ID,
  label: "Lease",
  fileName: "Lease.pdf",
  mimeType: PDF_MIME_TYPE,
  pdfFileId: null,
  propertyId: "019a0000-0000-7000-8000-000000000305",
};

const user = {
  activeOrganizationId: "019a0000-0000-7000-8000-000000000306",
  id: "019a0000-0000-7000-8000-000000000307",
  email: "reader@example.test",
  name: "Reader",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

/** A one-page file, whose drawing is not under test. */
const stubReader = () => {
  const page = {
    canMask: async () => true,
    caret: async () => 0,
    destroyed: false,
    getViewport: ({ scale }: { scale: number }) => ({
      convertToPdfPoint: (x: number, y: number): [number, number] => [x, y],
      convertToViewportPoint: (x: number, y: number): [number, number] => [
        x,
        y,
      ],
      height: 600 * scale,
      rotation: 0,
      scale,
      width: 800 * scale,
    }),
    lines: async () => [],
    pageNumber: 1,
    render: () => ({ cancel: () => {}, promise: Promise.resolve() }),
    rotate: 0,
  };
  spyOn(engine, "createReader").mockImplementation(() => () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      fingerprints: ["file"],
      getAttachments: async () => [],
      getGlyphs: async () => ({ text: "", boxes: new Float32Array() }),
      getPage: async () => page,
      encrypted: false,
      isXfa: false,
      numPages: 1,
    }),
  }));
};

const SidePdf = () => {
  const { openFullView } = useFileFullViewNavigation();
  const tab =
    useInspectorTabsStore((state) => state.tabs).find(
      (candidate) => candidate.type === "pdf",
    ) ?? panic("The file is no longer open in the inspector");
  const entity = useFileTabEntity({
    canUpdateEntity: true,
    desktopEditFileType: null,
    isActive: true,
    isEmailViewerActive: false,
    isPdfDisplay: true,
    minimized: false,
    needsConversionStatus: false,
    needsPropertyResolution: false,
    tab,
  });
  return (
    <>
      <button
        data-testid="full-view"
        onClick={() =>
          detached(openFullView(tab, { carryEditing: false }), "test.full-view")
        }
        type="button"
      />
      <PDFProvider
        fieldId={tab.id}
        fitToWidth={null}
        startPage={1}
        surface="inspector-pdf"
      >
        <InspectorPdfViewer
          canUpdateEntity
          editOriginal
          entity={entity}
          interactionMode="preview-only"
          pdfPageSource="document"
          scaleOffset={0}
          tab={tab}
          underOverlayBar={false}
          viewId={VIEW_ID}
        />
      </PDFProvider>
    </>
  );
};

const openSidePdf = async ({ refuses = false } = {}) => {
  stubReader();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const entityKey: readonly unknown[] = entityOptions(
    WORKSPACE_ID,
    file.entityId,
  ).queryKey;
  client.setQueryData(entityKey, {
    currentVersionId: "first",
    fields: [
      {
        id: file.id,
        propertyId: file.propertyId,
        content: {
          type: "file",
          fileName: file.fileName,
          mimeType: PDF_MIME_TYPE,
        },
      },
    ],
  });
  client.setQueryData(
    fileOptions({
      workspaceId: WORKSPACE_ID,
      fieldId: file.id,
      purpose: "download",
    }).queryKey,
    {
      fileId: file.id,
      fileName: file.fileName,
      mimeType: PDF_MIME_TYPE,
      originalMimeType: PDF_MIME_TYPE,
      buffer: await Bun.file(
        new URL("../../routes/dev/-components/fit-width.pdf", import.meta.url),
      ).arrayBuffer(),
    },
  );
  useInspectorTabsStore.getState().openFile(file);

  const loaded = deferred();
  const answered = Promise.withResolvers<boolean>();
  const asked = deferred();
  const Page = () => {
    router.useBlocker({
      disabled: !refuses,
      shouldBlockFn: async () => {
        asked.resolve();
        return await answered.promise;
      },
    });
    return null;
  };
  const root = router.createRootRoute({
    component: () => (
      <>
        <SidePdf />
        <router.Outlet />
      </>
    ),
  });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    component: router.Outlet,
  });
  const matter = `/workspaces/${WORKSPACE_ID}/${VIEW_ID}`;
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [matter] }),
    isServer: false,
    routeTree: root.addChildren([
      protectedRoute.addChildren([
        router.createRoute({
          getParentRoute: () => protectedRoute,
          path: "/workspaces/$workspaceId/$viewId",
          component: Page,
        }),
        router.createRoute({
          getParentRoute: () => protectedRoute,
          path: "/workspaces/$workspaceId/$viewId/document",
          loader: async () => {
            asked.resolve();
            await loaded.promise;
          },
          validateSearch: ({ field }) => ({ field: String(field) }),
          component: () => (
            <>
              <InspectorFileOpenLifecycle
                entityId={file.entityId}
                fieldId={
                  router.useSearch({
                    strict: false,
                    select: ({ field }) => field,
                  }) ?? file.id
                }
                fileLabel={file.label}
                mimeType={file.mimeType}
                pdfFileId={file.pdfFileId}
                propertyId={file.propertyId}
                workspaceId={file.workspaceId}
              />
              <p data-testid="document" />
            </>
          ),
        }),
      ]),
    ]),
  });
  await appRouter.load();
  const view = render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <AIAvailabilityProvider>
                <router.RouterProvider router={appRouter} />
                <ToastProvider closeLabel="Close" />
              </AIAvailabilityProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  const editor = async () =>
    await view.findByRole("region", {
      hidden: true,
      name: messages.workspaces.pdf.contentEditor.edit,
    });
  expect((await editor()).inert).toBe(false);
  const moveStarted = async () => {
    fireEvent.click(view.getByTestId("full-view"));
    await act(async () => await asked.promise);
  };
  return { answered, appRouter, editor, loaded, matter, moveStarted, view };
};

test("a side PDF takes no edits while its document loads in full view", async () => {
  const { editor, loaded, moveStarted, view } = await openSidePdf();
  await moveStarted();
  expect((await editor()).inert).toBe(true);
  await act(async () => loaded.resolve());
  await view.findByTestId("document");
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toMatchObject([
      { id: file.id, metadataLane: "expanded" },
    ]),
  );
});

test("a side PDF takes edits again after its full view was refused", async () => {
  const { answered, appRouter, editor, matter, moveStarted } =
    await openSidePdf({ refuses: true });
  await moveStarted();
  await act(async () => answered.resolve(true));
  expect((await editor()).inert).toBe(false);
  expect(appRouter.state.location.pathname).toBe(matter);
  expect(useInspectorTabsStore.getState().tabs).toMatchObject([
    { id: file.id },
  ]);
  expect(useInspectorTabsStore.getState().tabs.at(0)).not.toMatchObject({
    metadataLane: "expanded",
  });
});

test.each([
  ["with an earlier save", { fieldId: "saved-field", versionId: "second" }],
  ["with nothing saved before", null],
])(
  "an edit made while the document opens keeps its viewer, %s",
  async (_, receipt) => {
    const { loaded, moveStarted, view } = await openSidePdf();
    const session = {
      dirty: false,
      source: {
        workspaceId: WORKSPACE_ID,
        entityId: file.entityId,
        fieldId: file.id,
        fileName: file.fileName,
        propertyId: file.propertyId,
        versionId: "first",
      },
      editorRef: {
        current: {
          dirty: false,
          flush: async () => await Promise.resolve(true),
          downloadField: async () => await Promise.resolve(null),
        },
      },
      receipt,
    };
    act(() => useInlinePdfTabs.setState({ [file.id]: session }));
    try {
      await moveStarted();
      act(() =>
        useInlinePdfTabs.setState({ [file.id]: { ...session, dirty: true } }),
      );
      await act(async () => loaded.resolve());
      await view.findByTestId("document");
      await act(async () => await nextMacrotask());
      const { tabs } = useInspectorTabsStore.getState();
      expect(tabs.map(({ id }) => id)).toEqual([
        file.id,
        ...(receipt === null ? [] : [receipt.fieldId]),
      ]);
      expect(tabs.at(0)).not.toMatchObject({ metadataLane: "expanded" });
      expect(useInlinePdfTabs.getState()[file.id]?.dirty).toBe(true);
    } finally {
      act(() => {
        releaseInlinePdfTab(file.id);
      });
    }
  },
);
