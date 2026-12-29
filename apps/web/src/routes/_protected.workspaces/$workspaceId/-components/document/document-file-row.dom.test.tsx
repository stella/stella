import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DocxDocumentStatus } from "@/components/docx/docx-document-status.logic";
import type { DocxEditorSurface } from "@/components/docx/use-docx-editor-viewport";
import type { FileTab } from "@/components/inspector/inspector-store-types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => Response.json({ configured: false }),
  {
    preconnect: () => undefined,
  },
);
const originalMatchMedia = window.matchMedia;

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } =
  await import("y-protocols/awareness");
const yjs = await import("yjs");
const { PdfBreadcrumb } =
  await import("@/components/breadcrumbs/pdf-breadcrumb");
const { useReportDocxDocument } =
  await import("@/components/docx/docx-document-status-store");
const { docxEditorHostKey } =
  await import("@/components/docx/docx-editor-host.logic");
const { DOCX_TIMING_SURFACE } =
  await import("@/components/docx/use-docx-editor-viewport");
const { getFileTabHeaderProps } =
  await import("@/components/inspector/file-tab-header");
const { InspectorTabHeader } =
  await import("@/components/inspector/inspector-tab-header");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { keysOf } = await import("@/lib/arrays");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ChromeHeaderActionsSlot } = await import("@/lib/chrome-header-actions");
const { fileMetadataOptions } = await import("@/lib/files/file-metadata-query");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { DocumentFileActions } = await import("./document-file-actions");
const messages = (await import("@/i18n/langs/en.json")).default;

const user = {
  activeOrganizationId: "organization",
  id: "reader",
  email: "reader@example.test",
  name: "Reader",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const file = {
  entityId: "document",
  fileFieldId: "file",
  propertyId: "property",
  workspaceId: "matter",
};
const tab: FileTab = {
  type: "pdf",
  id: file.fileFieldId,
  entityId: file.entityId,
  workspaceId: file.workspaceId,
  label: "Lease.docx",
  fileName: "Lease.docx",
  pdfFileId: null,
};

const setPhone = (isPhone: boolean) => {
  window.matchMedia = (query) =>
    Object.defineProperty(originalMatchMedia.call(window, query), "matches", {
      value: !isPhone,
    });
};

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type Scene = {
  awareness?: InstanceType<typeof Awareness> | undefined;
  isPhone: boolean;
  isRenaming?: boolean | undefined;
  status: DocxDocumentStatus | null;
  surface: DocxEditorSurface;
};

const mount = async ({
  awareness,
  isPhone,
  isRenaming = false,
  status,
  surface,
}: Scene) => {
  setPhone(isPhone);
  const onDownload = mock(() => undefined);
  const onReview = mock(() => undefined);
  const leave = mock(async () => true);
  // Stands in for the hosted editor, which reports through this hook.
  const Editor = () => {
    useReportDocxDocument({
      awareness: awareness ?? null,
      hostKey: docxEditorHostKey(file),
      leave,
      status,
      surface,
    });
    return null;
  };
  const Page = () => (
    <>
      <header data-testid="file-row">
        <PdfBreadcrumb />
        <ChromeHeaderActionsSlot />
      </header>
      <aside data-testid="panel">
        <InspectorTabHeader
          {...getFileTabHeaderProps({
            commitRename: () => undefined,
            editingTabId: isRenaming ? tab.id : null,
            editValue: "Lease",
            handleCloseTab: () => undefined,
            matterOrigin: null,
            ribbonLabelContextMenuOpenAt: () => undefined,
            setEditingTabId: () => undefined,
            setEditValue: () => undefined,
            startRename: () => undefined,
            tab,
          })}
        />
      </aside>
      <Editor />
      <DocumentFileActions
        canTranslate
        document={file}
        downloadRenditions={[]}
        entityVersionKey="version"
        onDownload={onDownload}
        onReview={onReview}
        viewId="view"
      />
    </>
  );
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(
    fileMetadataOptions({
      workspaceId: file.workspaceId,
      fieldId: file.fileFieldId,
    }).queryKey,
    {
      fileId: "stored-file",
      fileName: tab.fileName,
      mimeType: "application/pdf",
      originalMimeType: DOCX_MIME_TYPE,
    },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const route = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/$viewId/document",
    component: Page,
    validateSearch: (search) => search,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [
        "/workspaces/matter/view/document?field=file&entity=document",
      ],
    }),
    routeTree: root.addChildren([protectedRoute.addChildren([route])]),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <ActionCapabilitiesProvider
            value={resolveActionCapabilities({
              role: "member",
              ai: true,
              deepl: true,
              ocr: DOCUMENT_OCR_AVAILABILITY.live,
              desktop: "current",
              settings: undefined,
            })}
          >
            <FormattingProvider locale="en" timeZone="UTC">
              <router.RouterProvider router={appRouter} />
            </FormattingProvider>
          </ActionCapabilitiesProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const row = await ui.findByTestId("file-row");
  await within(row).findByText(tab.fileName);
  const openMenu = async () => {
    fireEvent.click(
      await within(row).findByRole("button", {
        name: messages.fileDetail.documentActions,
      }),
    );
    return await ui.findByRole("menu");
  };
  return {
    leave,
    onDownload,
    onReview,
    openMenu,
    panel: ui.getByTestId("panel"),
    row,
    ui,
  };
};

const failedSave = messages.common.notSaved;

const alerts = (header: HTMLElement) =>
  within(header)
    .queryAllByRole("alert")
    .map((alert) => alert.textContent);

test("a failed save shows in the header above the document, no menu opened", async () => {
  const page = await mount({
    isPhone: false,
    status: "saveFailed",
    surface: "fullView",
  });
  await waitFor(() => expect(alerts(page.row)).toEqual([failedSave]));
  expect(alerts(page.panel)).toEqual([]);
  cleanup();

  const docked = await mount({
    isPhone: false,
    status: "saveFailed",
    surface: "inspector",
  });
  await waitFor(() => expect(alerts(docked.panel)).toEqual([failedSave]));
  expect(alerts(docked.row)).toEqual([]);
});

test("a phone shows a failed save on the page and on the panel that covers it", async () => {
  for (const surface of keysOf(DOCX_TIMING_SURFACE)) {
    const { panel, row } = await mount({
      isPhone: true,
      status: "saveFailed",
      surface,
    });
    await waitFor(() => expect(alerts(row)).toEqual([failedSave]));
    expect(alerts(panel)).toEqual([failedSave]);
    const live = [row, panel]
      .flatMap((header) => within(header).getAllByRole("alert"))
      .filter((alert) => alert.getAttribute("aria-live") !== "off");
    expect(live).toHaveLength(1);
    cleanup();
  }
});

test("renaming the file in the panel does not hide a failed save", async () => {
  const { panel } = await mount({
    isPhone: false,
    isRenaming: true,
    status: "saveFailed",
    surface: "inspector",
  });
  await waitFor(() => expect(alerts(panel)).toEqual([failedSave]));
  expect(within(panel).getByRole("textbox")).toBeDefined();
});

test("the private copy detail opens and closes by its name", async () => {
  const { row } = await mount({
    isPhone: false,
    status: "copyKept",
    surface: "fullView",
  });
  const control = await within(row).findByRole("button", {
    name: messages.folio.unsavedCopyStatus,
  });
  expect(control.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(control);
  await waitFor(() =>
    expect(control.getAttribute("aria-expanded")).toBe("true"),
  );
  fireEvent.click(control);
  await waitFor(() =>
    expect(control.getAttribute("aria-expanded")).toBe("false"),
  );
});

test("a finished save is a quiet word on a computer and none on a phone", async () => {
  const computer = await mount({
    isPhone: false,
    status: "saved",
    surface: "fullView",
  });
  await within(computer.row).findByText(messages.common.saved);
  expect(alerts(computer.row)).toEqual([]);
  cleanup();

  const phone = await mount({
    isPhone: true,
    status: "saved",
    surface: "fullView",
  });
  await phone.openMenu();
  expect(phone.ui.queryByText(messages.common.saved)).toBeNull();
});

test("a document nobody else is in keeps no room for people", async () => {
  for (const isPhone of [true, false]) {
    const { openMenu, row } = await mount({
      isPhone,
      status: null,
      surface: "fullView",
    });
    await openMenu();
    expect(within(row).queryByRole("list", { hidden: true })).toBeNull();
    cleanup();
  }
});

const rowButtons = (row: HTMLElement) =>
  within(row)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

const menuRows = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent);

test("a computer keeps review and download in the row and the rest in one menu", async () => {
  const { onDownload, onReview, openMenu, row } = await mount({
    isPhone: false,
    status: null,
    surface: "fullView",
  });
  const review = await within(row).findByRole("button", {
    name: messages.inspector.review.title,
  });
  expect(rowButtons(row).slice(-3)).toEqual([
    messages.inspector.review.title,
    messages.common.download,
    messages.fileDetail.documentActions,
  ]);
  fireEvent.click(review);
  expect(onReview).toHaveBeenCalledTimes(1);
  fireEvent.click(
    within(row).getByRole("button", { name: messages.common.download }),
  );
  expect(onDownload).toHaveBeenCalledTimes(1);
  expect(menuRows(await openMenu())).toEqual([
    messages.common.print,
    messages.common.translate,
  ]);
});

test("a phone keeps one button in the row and loses no action", async () => {
  const { onDownload, onReview, openMenu, row } = await mount({
    isPhone: true,
    status: null,
    surface: "fullView",
  });
  const menu = await openMenu();
  expect(
    within(row).queryByRole("button", {
      name: messages.inspector.review.title,
    }),
  ).toBeNull();
  expect(
    within(row).queryByRole("button", { name: messages.common.download }),
  ).toBeNull();
  expect(menuRows(menu)).toEqual([
    messages.inspector.review.title,
    messages.common.download,
    messages.common.print,
    messages.common.translate,
  ]);
  fireEvent.click(within(menu).getByText(messages.common.download));
  expect(onDownload).toHaveBeenCalledTimes(1);
  fireEvent.click(
    within(await openMenu()).getByText(messages.inspector.review.title),
  );
  expect(onReview).toHaveBeenCalledTimes(1);
});

test("the menu's button has the focus again once the translate dialog is left", async () => {
  const { openMenu, row } = await mount({
    isPhone: false,
    status: null,
    surface: "fullView",
  });
  fireEvent.click(
    within(await openMenu()).getByText(messages.common.translate),
  );
  fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBeTrue());
  expect(document.activeElement).toBe(
    within(row).getByRole("button", {
      name: messages.fileDetail.documentActions,
    }),
  );
});

const person = (id: string, name: string) => {
  const awareness = new Awareness(new yjs.Doc());
  awareness.setLocalStateField("user", { id, image: null, name });
  return awareness;
};

const join = (
  awareness: InstanceType<typeof Awareness>,
  other: InstanceType<typeof Awareness>,
) =>
  applyAwarenessUpdate(
    awareness,
    encodeAwarenessUpdate(other, [other.clientID]),
    "test",
  );

test("a phone counts a reader who is alone and shows one photo once somebody joins", async () => {
  const awareness = person(user.id, user.name);
  const { leave, openMenu, row } = await mount({
    awareness,
    isPhone: true,
    status: "synced",
    surface: "fullView",
  });
  expect(within(row).queryByText(messages.folio.synced)).toBeNull();
  const menu = await openMenu();
  expect(within(menu).getByText("1 person in the document")).toBeDefined();
  expect(within(row).queryByLabelText(user.name)).toBeNull();
  fireEvent.click(within(menu).getByText(messages.common.close));
  expect(leave).toHaveBeenCalledTimes(1);

  const second = person("second", "Second person");
  const third = person("third", "Third person");
  act(() => {
    join(awareness, second);
    join(awareness, third);
  });
  await within(row).findByLabelText("Second person");
  expect(within(row).queryByLabelText("Third person")).toBeNull();
  for (const each of [awareness, second, third]) {
    each.destroy();
  }
});

test("a computer shows everyone in the document", async () => {
  const awareness = person(user.id, user.name);
  const second = person("second", "Second person");
  join(awareness, second);
  const { row } = await mount({
    awareness,
    isPhone: false,
    status: "synced",
    surface: "fullView",
  });
  await within(row).findByText(messages.folio.synced);
  expect(within(row).queryByText(messages.common.saved)).toBeNull();
  await within(row).findByLabelText("Second person");
  expect(within(row).getByLabelText(user.name)).toBeDefined();
  awareness.destroy();
  second.destroy();
});
