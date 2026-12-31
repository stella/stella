import type { ComponentProps } from "react";

import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { useContext } = await import("react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { entityOptions } = await import("@/lib/workspaces/queries/entities");
const { fieldFileOptions } =
  await import("@/lib/workspaces/queries/entity-versions");
const { useDocxDocumentStatusStore } =
  await import("./docx-document-status-store");
const { DocxEditorSlot, DocxEditorHost } = await import("./docx-editor-host");
const browser = await import("./docx-browser-editor");
const { DocxReadingPlaceContext, readDocxPosition } =
  await import("./docx-reading-position");
const { HostedDocxEditor } = await import("./docx-editor-host-instance");
const { useDocxEditorHostStore } = await import("./docx-editor-host-store");
const { DOCX_EDITOR_SLOT, docxEditorHostKey } =
  await import("./docx-editor-host.logic");

afterEach(() => {
  cleanup();
  mock.restore();
  useDocxEditorHostStore.setState(useDocxEditorHostStore.getInitialState());
  document.body.replaceChildren();
  useDocxDocumentStatusStore.setState({ reports: {} });
  queryClient.clear();
});
/** The document's entity; `fields` hold the files of its current version. */
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});
const setCurrentFile = (fieldId: string) => {
  const key: readonly unknown[] = entityOptions("matter", "entity").queryKey;
  queryClient.setQueryData(key, {
    fields: [{ id: fieldId }],
    currentVersionNumber: fieldId === "field" ? 1 : 2,
  });
  const shownFile: readonly unknown[] = fieldFileOptions({
    workspaceId: "matter",
    entityId: "entity",
    fieldId: "field",
  }).queryKey;
  queryClient.setQueryData(shownFile, { versionNumber: 1, file: null });
};
beforeEach(() => setCurrentFile("field"));
afterAll(async () => {
  await unregisterDomEnvironment();
});

const replaceLabel = "Replace editor";

const Reader = ({
  onScrollTopChange,
}: ComponentProps<typeof browser.DocxBrowserEditor>) => {
  const place = useContext(DocxReadingPlaceContext);
  return (
    <div
      data-folio-scroll=""
      style={{ visibility: "visible" }}
      onScroll={(event) => onScrollTopChange?.(event.currentTarget.scrollTop)}
    >
      <button type="button" onClick={() => place?.mounted()}>
        {replaceLabel}
      </button>
    </div>
  );
};

test("the editor load notice replaces the shell in its current pane and retries there", async () => {
  spyOn(browser, "DocxBrowserEditor").mockImplementation(Reader);
  const retry = Promise.withResolvers<{ default: typeof HostedDocxEditor }>();
  const load = mock(async () => await retry.promise);
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  const doc = {
    workspaceId: "matter",
    entityId: "entity",
    fileFieldId: "field",
    propertyId: "property",
  };
  const bindings = { onClose: () => undefined };
  const pending = <div data-testid="pending" />;
  const page = (full: boolean) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        <DocxEditorHost load={load} />
        <section
          data-testid={full ? "main" : "panel"}
          key={full ? "main" : "panel"}
        >
          <DocxEditorSlot
            document={doc}
            bindings={bindings}
            canUnlock
            isEditing={false}
            fallback={pending}
            {...(full
              ? { slot: DOCX_EDITOR_SLOT.main }
              : {
                  slot: DOCX_EDITOR_SLOT.inspector,
                  initialPosition: undefined,
                })}
          />
        </section>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(page(false), { onCaughtError: () => undefined });
  const notice = await view.findByRole("alert");
  expect(view.getByTestId("panel").contains(notice)).toBe(true);
  expect(view.queryByTestId("pending")).toBeNull();
  view.rerender(page(true));
  expect(
    view.getByTestId("main").contains(await view.findByRole("alert")),
  ).toBe(true);
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByRole("button", { name: messages.common.retry }));
  await view.findByTestId("pending");
  await act(async () => {
    retry.resolve({ default: HostedDocxEditor });
    await retry.promise;
  });
  expect(
    view
      .getByTestId("main")
      .contains(await view.findByRole("button", { name: replaceLabel })),
  ).toBe(true);
  expect(view.queryByTestId("pending")).toBeNull();
  expect(load).toHaveBeenCalledTimes(2);
});

const open = (full: boolean) => {
  spyOn(browser, "DocxBrowserEditor").mockImplementation(Reader);
  const target = document.createElement("div");
  document.body.append(target);
  const { claimSlot, setSlotElement } = useDocxEditorHostStore.getState();
  const hostKey = "host";
  const claim = {
    bindings: { onClose: () => undefined },
    document: {
      workspaceId: "matter",
      entityId: "entity",
      fileFieldId: "field",
      propertyId: "property",
    },
    canUnlock: true,
    isEditing: false,
    scaleOffset: undefined,
    sequence: 1,
  };
  const slot = full ? DOCX_EDITOR_SLOT.main : DOCX_EDITOR_SLOT.inspector;
  claimSlot(
    hostKey,
    full
      ? { ...claim, slot: DOCX_EDITOR_SLOT.main, surface: "fullView" }
      : {
          ...claim,
          slot: DOCX_EDITOR_SLOT.inspector,
          surface: "inspector",
          initialPosition: 40,
          bindings: { ...claim.bindings, onScrollTopChange: () => undefined },
        },
  );
  setSlotElement({ hostKey, slot, element: target });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <HostedDocxEditor hostKey={hostKey} />
    </QueryClientProvider>,
  );
  const replace = view.getByRole("button", { name: replaceLabel });
  const root = replace.closest<HTMLElement>("[data-folio-scroll]");
  if (!root) {
    throw new Error("Missing reader");
  }
  // Folio renders a group of page shells inside its scroll root.
  const pages = document.createElement("div");
  const page = document.createElement("div");
  page.className = "layout-page";
  page.dataset["pageNumber"] = "1";
  pages.append(page);
  root.append(pages);
  Object.defineProperty(root, "clientHeight", { value: 500 });
  root.getBoundingClientRect = () => new DOMRect(0, 0, 400, 500);
  page.getBoundingClientRect = () => new DOMRect(0, -root.scrollTop, 400, 1000);
  root.scrollTop = 370;
  expect(readDocxPosition(target)).toEqual({ page: 0, fraction: 0.37 });
  fireEvent.scroll(root);
  return { root, replace, target, hostKey, slot, setSlotElement };
};

test("full view remembers a scroll before replacing its editor without an inspector listener", () => {
  const { root, replace } = open(true);
  root.scrollTop = 0;
  fireEvent.click(replace);
  expect(root.scrollTop).toBe(370);
});

test("a detached pane keeps the last measured page over the opening position", () => {
  const { root, target, hostKey, slot, setSlotElement } = open(false);
  target.remove();
  root.scrollTop = 0;
  const next = document.createElement("div");
  document.body.append(next);
  act(() => {
    setSlotElement({ hostKey, slot, element: next });
  });
  expect(next.contains(root)).toBe(true);
  expect(root.scrollTop).toBe(370);
});

test.each([true, false])(
  "only the current version unlocks, and a running edit keeps going (full view: %p)",
  async (full) => {
    const shown: ComponentProps<typeof browser.DocxBrowserEditor>[] = [];
    setCurrentFile("newer-field");
    open(full);
    spyOn(browser, "DocxBrowserEditor").mockImplementation((props) => {
      shown.push(props);
      return <Reader {...props} />;
    });
    const last = () => {
      const props = shown.at(-1);
      return [props?.canUnlock, props?.isOlderVersion];
    };
    const status = (value: "saved" | null) =>
      act(() =>
        useDocxDocumentStatusStore.getState().setReport(
          docxEditorHostKey({
            workspaceId: "matter",
            entityId: "entity",
            fileFieldId: "field",
          }),
          { room: null, status: value, surface: "inspector" },
        ),
      );
    status("saved");
    expect(last()).toEqual([true, false]);
    status(null);
    expect(last()).toEqual([false, true]);
    act(() => setCurrentFile("field"));
    await waitFor(() => expect(last()).toEqual([true, false]));
  },
);
