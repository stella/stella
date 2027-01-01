import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RowSelectionState } from "@tanstack/react-table";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { TABLE_CONTENT_MODES } from "@stll/api-contract/public-law-table";
import type { TableContentMode } from "@stll/api-contract/public-law-table";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { TableTreeNode } from "@/components/workspaces/table/types";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { useCallback, useMemo, useRef, useState } = await import("react");
const { useTable } = await import("@tanstack/react-table");
const { QueryClient, QueryClientProvider, onlineManager } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { OverviewDocuments } = await import("../overview-documents");
const { entitiesKeys } = await import("@/lib/workspaces/queries/entities");
const { DraggableRow } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table/entity-row-cells");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { roleOptions } = await import("@/lib/auth-queries");
const { DOCX_MIME_TYPE } = await import("@stll/api-contract/mime-types");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { toSafeId } = await import("@/lib/safe-id");
const { workspaceTableFeatures } =
  await import("@/components/workspaces/table/table-features");
const { selectColId, getWorkspaceGridColumnMetadata } =
  await import("@/components/workspaces/table/workspace-table/internals-helpers");

const wasOnline = onlineManager.isOnline();
onlineManager.setOnline(false);

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState());
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  onlineManager.setOnline(wasOnline);
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "row-menu-test";
const FILE_PROPERTY_ID = toSafeId<"property">("documents");
const FILE_NAME = "agreement.docx";
const ENTITY_ID = toSafeId<"entity">("document-0");

const documentRow: TableTreeNode = {
  entityId: ENTITY_ID,
  kind: "document",
  name: FILE_NAME,
  parentId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: null,
  priority: null,
  listItemType: null,
  dueDate: null,
  agendaKind: "task",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  cellMetadata: {},
  assignees: [],
  fields: {
    [FILE_PROPERTY_ID]: {
      entityId: ENTITY_ID,
      id: toSafeId<"field">("field-document-0"),
      propertyId: FILE_PROPERTY_ID,
      content: {
        version: 1,
        type: "file",
        id: toSafeId<"userFile">("file-document-0"),
        fileName: FILE_NAME,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 10,
        encrypted: false,
        sha256Hex: "0".repeat(64),
        pdfFileId: null,
      },
    },
  },
  children: [],
};

// The file column opens the cell's own menu, as the matter table's does.
const columns = [
  { id: selectColId },
  {
    id: FILE_PROPERTY_ID,
    meta: { contextMenu: "cell" as const },
    cell: () => <button type="button">{FILE_NAME}</button>,
  },
];

type ExpandedCell = { entityId: string; columnId: string } | null;

const TableFixture = ({ contentMode }: { contentMode: TableContentMode }) => {
  const [rowSelection, onRowSelectionChange] = useState<RowSelectionState>({});
  const [editing, setEditing] = useState(false);
  const [expandedCell, setExpandedCell] = useState<ExpandedCell>(null);
  const lastSelectedIndex = useRef<number | null>(null);
  const table = useTable({
    features: workspaceTableFeatures,
    data: [documentRow],
    columns,
    getRowId: ({ entityId }) => entityId,
    state: { rowSelection },
    onRowSelectionChange,
  });
  const renderColumns = table.getVisibleLeafColumns();
  const columnMetadata = getWorkspaceGridColumnMetadata({
    renderColumns,
    addPropertyColumn: null,
  });
  return (
    <div role="grid" aria-colcount={columnMetadata.columnCount}>
      {table.getRowModel().rows.map((row, index) => (
        <DraggableRow
          key={row.id}
          row={row}
          index={index}
          rowLabel={String(index + 1)}
          renderColumns={renderColumns}
          addPropertyColumn={null}
          table={table}
          contentMode={contentMode}
          expandedCellId={
            expandedCell?.entityId === row.id ? expandedCell.columnId : null
          }
          hasExpandedTableCell={expandedCell !== null}
          isEditing={editing}
          isExpanded={row.getIsExpanded()}
          isSelected={table.state.rowSelection[row.id] === true}
          lastSelectedIndex={lastSelectedIndex}
          measureElement={() => undefined}
          onToggleExpandedCell={(entityId, columnId) => {
            setExpandedCell((current) =>
              current?.entityId === entityId && current.columnId === columnId
                ? null
                : { entityId, columnId },
            );
          }}
          workspaceId={WORKSPACE_ID}
          onRename={() => undefined}
          onStartEditing={() => setEditing(true)}
          onStopEditing={() => setEditing(false)}
        />
      ))}
    </div>
  );
};

const mountFixture = async (fixture: ReactNode) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(propertiesOptions(WORKSPACE_ID).queryKey, []);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(
    entitiesKeys.window({
      workspaceId: WORKSPACE_ID,
      filters: [],
      sorts: [],
      entityIds: [ENTITY_ID],
    }),
    {
      pages: [{ entities: [documentRow], nextCursor: null }],
      pageParams: [undefined],
    },
  );
  clients.push(client);
  const capabilities = resolveActionCapabilities({
    role: "owner",
    ai: true,
    deepl: true,
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { activeOrganizationId: "organization" } }),
    component: () => (
      <ChatEditorProvider>
        <ActionCapabilitiesProvider value={capabilities}>
          {fixture}
        </ActionCapabilitiesProvider>
      </ChatEditorProvider>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization",
              id: "user",
              email: "test@example.test",
              name: "Row menu tester",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
};

const renderTable = async (contentMode: TableContentMode) => {
  const view = await mountFixture(<TableFixture contentMode={contentMode} />);
  const chip = await view.findByRole("button", { name: FILE_NAME });
  const cell = chip.closest('[data-slot="workspace-grid-cell"]');
  if (!(cell instanceof HTMLElement)) {
    throw new TypeError("the file chip is not in a grid cell");
  }
  return { view, chip, cell };
};

test("the primary file menu edits its name without the extension", async () => {
  const { view, chip } = await renderTable(TABLE_CONTENT_MODES[0]);
  fireEvent.contextMenu(chip);
  fireEvent.click(
    await view.findByRole("menuitem", { name: messages.common.rename }),
  );
  const field = await view.findByRole("textbox", {
    name: messages.common.name,
  });
  expect(field instanceof HTMLInputElement && field.value).toBe("agreement");
});
test("recent documents expose Files actions and inline rename on right click", async () => {
  const view = await mountFixture(
    <OverviewDocuments
      documentCount={1}
      filesViewId={undefined}
      onUpload={() => undefined}
      workspaceId={WORKSPACE_ID}
      recent={[
        {
          ...documentRow,
          name: FILE_NAME,
          kind: "document",
          fieldId: "field-document-0",
          propertyId: FILE_PROPERTY_ID,
          mimeType: DOCX_MIME_TYPE,
          encrypted: false,
          pdfFileId: null,
        },
      ]}
    />,
  );
  fireEvent.contextMenu(await view.findByText(FILE_NAME));
  await view.findByRole("menuitem", { name: messages.common.translate });
  fireEvent.click(
    await view.findByRole("menuitem", { name: messages.common.rename }),
  );
  const field = await view.findByRole("textbox", {
    name: messages.common.name,
  });
  expect(field instanceof HTMLInputElement && field.value).toBe("agreement");
});
const translateDialogName = messages.translate.dialog.title;

describe("a dialog opened from a table cell's menu", () => {
  test.each(TABLE_CONTENT_MODES)(
    "Translate opens its dialog without expanding the cell (%s)",
    async (contentMode) => {
      const { view, chip, cell } = await renderTable(contentMode);
      fireEvent.contextMenu(chip);
      const translate = await view.findByRole("menuitem", {
        name: messages.common.translate,
      });
      fireEvent.click(translate);

      const dialog = await view.findByRole("dialog", {
        name: translateDialogName,
      });
      expect(cell.dataset["expandedCell"]).toBeUndefined();

      // Clicks inside the portaled dialog are not clicks on the cell.
      fireEvent.click(dialog);
      expect(cell.dataset["expandedCell"]).toBeUndefined();
      expect(
        view.getByRole("dialog", { name: translateDialogName }),
      ).toBeTruthy();
    },
  );

  test.each(TABLE_CONTENT_MODES)(
    "the dialog stays open while the cell changes layout (%s)",
    async (contentMode) => {
      const { view, chip, cell } = await renderTable(contentMode);
      fireEvent.contextMenu(chip);
      fireEvent.click(
        await view.findByRole("menuitem", { name: messages.common.translate }),
      );
      await view.findByRole("dialog", { name: translateDialogName });

      // A click on the cell itself expands it, then collapses it again.
      fireEvent.click(cell);
      await waitFor(() => {
        expect(cell.dataset["expandedCell"]).toBe("true");
      });
      expect(
        view.getByRole("dialog", { name: translateDialogName }),
      ).toBeTruthy();
      fireEvent.click(cell);
      await waitFor(() => {
        expect(cell.dataset["expandedCell"]).toBeUndefined();
      });
      expect(
        view.getByRole("dialog", { name: translateDialogName }),
      ).toBeTruthy();
    },
  );

  test("toggling selection or rename on one row skips unaffected sibling rows", async () => {
    const rowCount = 6;
    const rows: TableTreeNode[] = Array.from({ length: rowCount }, (_, i) => ({
      ...documentRow,
      id: `entity-${i}`,
      entityId: toSafeId<"entity">(`entity-${i}`),
    }));
    const cellRenders = new Map<string, number>();
    const countedColumns = columns.map((column) =>
      column.id === FILE_PROPERTY_ID
        ? {
            ...column,
            cell: (ctx: { row: { id: string } }) => {
              const id = ctx.row.id;
              cellRenders.set(id, (cellRenders.get(id) ?? 0) + 1);
              return <button type="button">{FILE_NAME}</button>;
            },
          }
        : column,
    );

    const MultiRowFixture = () => {
      const [rowSelection, onRowSelectionChange] = useState<RowSelectionState>(
        {},
      );
      const [editingEntityId, setEditingEntityId] = useState<string | null>(
        null,
      );
      const lastSelectedIndex = useRef<number | null>(null);
      const noop = useCallback(() => undefined, []);
      const table = useTable({
        features: workspaceTableFeatures,
        data: rows,
        columns: countedColumns,
        getRowId: ({ entityId }) => entityId,
        state: { rowSelection },
        onRowSelectionChange,
      });
      const visibleLeafColumns = table.getVisibleLeafColumns();
      const renderColumns = useMemo(
        () => visibleLeafColumns,
        [visibleLeafColumns],
      );
      const columnMetadata = getWorkspaceGridColumnMetadata({
        renderColumns,
        addPropertyColumn: null,
      });
      return (
        <div>
          <button
            data-testid="toggle-row-0"
            type="button"
            onClick={() => {
              onRowSelectionChange((prev): RowSelectionState => ({
                ...prev,
                "entity-0": true,
              }));
            }}
          />
          <button
            data-testid="edit-row-0"
            type="button"
            onClick={() => {
              setEditingEntityId("entity-0");
            }}
          />
          <div role="grid" aria-colcount={columnMetadata.columnCount}>
            {table.getRowModel().rows.map((row, index) => (
              <DraggableRow
                key={row.id}
                row={row}
                index={index}
                rowLabel={String(index + 1)}
                renderColumns={renderColumns}
                addPropertyColumn={null}
                table={table}
                contentMode="fit-content"
                expandedCellId={null}
                hasExpandedTableCell={false}
                isEditing={editingEntityId === row.original.entityId}
                isExpanded={row.getIsExpanded()}
                isSelected={table.state.rowSelection[row.id] === true}
                lastSelectedIndex={lastSelectedIndex}
                measureElement={noop}
                onToggleExpandedCell={noop}
                workspaceId={WORKSPACE_ID}
                onRename={noop}
                onStartEditing={setEditingEntityId}
                onStopEditing={noop}
              />
            ))}
          </div>
        </div>
      );
    };

    const view = await mountFixture(<MultiRowFixture />);

    await waitFor(() => {
      expect(cellRenders.get("entity-0")).toBeGreaterThanOrEqual(1);
    });
    expect(cellRenders.get("entity-1")).toBeGreaterThanOrEqual(1);

    cellRenders.clear();
    fireEvent.click(view.getByTestId("toggle-row-0"));
    await waitFor(() => {
      const selectedRow = view.container.querySelector(
        '[role="row"][data-index="0"]',
      );
      expect(selectedRow?.getAttribute("aria-selected")).toBe("true");
    });
    expect(cellRenders.get("entity-0")).toBe(1);
    for (let i = 1; i < rowCount; i += 1) {
      expect(cellRenders.get(`entity-${i}`) ?? 0).toBe(0);
    }

    cellRenders.clear();
    fireEvent.click(view.getByTestId("edit-row-0"));
    expect(
      await view.findByRole("textbox", { name: messages.common.name }),
    ).toBeTruthy();
    expect(cellRenders.get("entity-0") ?? 0).toBe(0);
    for (let i = 1; i < rowCount; i += 1) {
      expect(cellRenders.get(`entity-${i}`) ?? 0).toBe(0);
    }
  });
});

describe("a folder row's name field", () => {
  const FOLDER_ID = toSafeId<"entity">("folder-0");
  // The folder's name takes the first column; the others stay empty.
  const folderColumns = [...columns, { id: "status", cell: () => null }];
  const folderNamed = (name: string): TableTreeNode => ({
    ...documentRow,
    entityId: FOLDER_ID,
    kind: "folder",
    name,
    fields: {},
  });

  const renderFolder = async () => {
    const renames: string[] = [];
    const FolderFixture = () => {
      const [folder, setFolder] = useState(folderNamed("Drafts"));
      const [editingEntityId, setEditingEntityId] = useState<string | null>(
        null,
      );
      const lastSelectedIndex = useRef<number | null>(null);
      const data = useMemo(() => [folder], [folder]);
      const table = useTable({
        features: workspaceTableFeatures,
        data,
        columns: folderColumns,
        getRowId: ({ entityId }) => entityId,
      });
      return (
        <div>
          <button
            data-testid="colleague-renames"
            onClick={() => setFolder(folderNamed("Final versions"))}
            type="button"
          />
          <div role="grid">
            {table.getRowModel().rows.map((row, index) => (
              <DraggableRow
                addPropertyColumn={null}
                contentMode="fit-content"
                expandedCellId={null}
                hasExpandedTableCell={false}
                index={index}
                isEditing={editingEntityId === row.original.entityId}
                isExpanded={false}
                isSelected={false}
                key={row.id}
                lastSelectedIndex={lastSelectedIndex}
                measureElement={() => undefined}
                onRename={(_entityId, name) => {
                  renames.push(name);
                }}
                onStartEditing={setEditingEntityId}
                onStopEditing={() => setEditingEntityId(null)}
                onToggleExpandedCell={() => undefined}
                renderColumns={table.getVisibleLeafColumns()}
                row={row}
                rowLabel="1"
                table={table}
                workspaceId={WORKSPACE_ID}
              />
            ))}
          </div>
        </div>
      );
    };
    const view = await mountFixture(<FolderFixture />);
    const openRename = async (name: string) => {
      fireEvent.doubleClick(await view.findByRole("button", { name }));
      return await view.findByRole("textbox", { name: messages.common.name });
    };
    return { openRename, renames, view };
  };

  test("opens with the present name and keeps it when left untouched", async () => {
    const { openRename, renames, view } = await renderFolder();
    await view.findByText("Drafts");
    fireEvent.click(view.getByTestId("colleague-renames"));
    await view.findByText("Final versions");

    const field = await openRename("Final versions");
    expect(field).toHaveProperty("value", "Final versions");
    fireEvent.blur(field);
    await view.findByText("Final versions");
    expect(renames).toEqual([]);

    fireEvent.change(await openRename("Final versions"), {
      target: { value: " Signed " },
    });
    fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
    expect(renames).toEqual(["Signed"]);
  });

  test("saves nothing when another rename arrives in an untouched field", async () => {
    const { openRename, renames, view } = await renderFolder();
    const field = await openRename("Drafts");
    expect(field).toHaveProperty("value", "Drafts");
    fireEvent.click(view.getByTestId("colleague-renames"));
    fireEvent.blur(field);
    await view.findByText("Final versions");
    expect(renames).toEqual([]);
  });
});
