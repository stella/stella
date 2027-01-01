import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { DragAndDropLiveRegion } =
  await import("@/components/drag-and-drop-live-region");
const { LibraryImportStagingDialog } =
  await import("./library-import-staging-dialog");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const LABELS = messages.internalLibrary;
const REMOVE = messages.common.delete;

type MountOptions = {
  isLibraryEmpty?: boolean;
  /** The work the import is offered to as a new edition. */
  suggestedWork?: string;
  onClose?: () => void;
};

const mount = (
  names: readonly string[],
  {
    isLibraryEmpty = true,
    suggestedWork,
    onClose = () => undefined,
  }: MountOptions = {},
) => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <DragAndDropLiveRegion />
            <LibraryImportStagingDialog
              isLibraryEmpty={isLibraryEmpty}
              onClose={onClose}
              onCommitted={async () => await Promise.resolve()}
              organizationId="organization"
              preview={{
                files: names.map((name) => new File([name], `${name}.docx`)),
                skippedNames: [],
                statedLinks: [],
                plan: {
                  recommendedMode: "one_book",
                  totalFiles: names.length,
                  groups: [
                    {
                      groupId: "group",
                      suggestedTitle: "An invented book",
                      titleSource: "filename",
                      authors: [],
                      editionLabel: null,
                      publicationYear: null,
                      editorialCutoffDate: null,
                      publisher: null,
                      isbn: null,
                      language: null,
                      jurisdiction: null,
                      primaryActEli: null,
                      suggestedTarget:
                        suggestedWork === undefined
                          ? { kind: "new_work" }
                          : {
                              kind: "new_edition",
                              workId: suggestedWork,
                              workTitle: suggestedWork,
                              reason: "Same title",
                              confidence: "high",
                            },
                      parts: names.map((name, index) => ({
                        fileIndex: index,
                        logicalPartId: `part-${name}`,
                        ordinal: index,
                        filename: `${name}.docx`,
                        partLabel: name,
                        volumeLabel: null,
                        sequenceNumber: null,
                        warnings: [],
                      })),
                      warnings: [],
                    },
                  ],
                },
              }}
            />
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const rowOf = (name: string) =>
    view.getByDisplayValue(name).closest("li") ?? panic(`No row of ${name}`);
  const action = (name: string, label: string) =>
    within(rowOf(name)).getByRole("button", { name: label });
  return {
    view,
    rowOf,
    action,
    handle: (name: string) =>
      action(
        name,
        LABELS.reorderPart.replace("{name}", () => name),
      ),
    remove: (name: string) => {
      const button = action(name, REMOVE);
      button.focus();
      fireEvent.click(button);
    },
    rename: (name: string, next: string) =>
      fireEvent.change(view.getByDisplayValue(name), {
        target: { value: next },
      }),
    order: () =>
      view
        .getAllByRole("textbox", { name: LABELS.partTitlePlaceholder })
        .map((field) => field.getAttribute("value")),
  };
};

type Mounted = ReturnType<typeof mount>;

/** The parts the import request sends, each with the file it belongs to. */
const importedParts = async (list: ReturnType<typeof mount>) => {
  const sent: FormData[] = [];
  const fetched = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: unknown, init?: RequestInit) => {
        if (init?.body instanceof FormData) {
          sent.push(init.body);
        }
        return await Promise.resolve(
          Response.json({ message: "Stop here" }, { status: 400 }),
        );
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    fireEvent.click(list.view.getByRole("button", { name: /^import \d/iu }));
    await waitFor(() => expect(sent).toHaveLength(1));
  } finally {
    fetched.mockRestore();
  }
  const body = sent.at(0) ?? panic("No request");
  const manifestJson = body.get("manifestJson");
  const manifest: unknown = JSON.parse(
    typeof manifestJson === "string" ? manifestJson : panic("No manifest"),
  );
  const files = body
    .getAll("files")
    .map((file) => (file instanceof File ? file.name : panic("Not a file")));
  return { manifest, files };
};

const drag = async (
  from: HTMLElement,
  handle: HTMLElement,
  to: HTMLElement,
) => {
  // The adapter asks the page what lies under the pointer, and a page without
  // a layout cannot tell.
  let under = handle;
  Object.assign(document, { elementsFromPoint: () => [under] });
  const dataTransfer = new DataTransfer();
  const frame = async () =>
    await act(
      async () =>
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        }),
    );
  fireEvent.dragStart(from, { dataTransfer });
  await frame();
  under = to;
  fireEvent.dragEnter(to, { dataTransfer });
  fireEvent.dragOver(to, { dataTransfer });
  await frame();
  fireEvent.drop(to, { dataTransfer });
  await frame();
};

test("a dragged file takes its place in the import request with its name", async () => {
  const list = mount(["A", "B", "C"]);
  list.rename("C", "Third");
  await drag(list.rowOf("Third"), list.handle("Third"), list.rowOf("A"));
  expect(list.order()).toEqual(["Third", "A", "B"]);
  const { files, manifest } = await importedParts(list);
  expect(files).toEqual(["A.docx", "B.docx", "C.docx"]);
  expect(manifest).toMatchObject({
    parts: [
      { fileIndex: 2, logicalPartId: "part-C", partLabel: "Third" },
      { fileIndex: 0, logicalPartId: "part-A", partLabel: "A" },
      { fileIndex: 1, logicalPartId: "part-B", partLabel: "B" },
    ],
  });
});

test.each([
  {
    what: "a new name",
    change: (list: Mounted) => {
      list.rename("First", "Preface");
    },
  },
  {
    what: "a removed file",
    change: (list: Mounted) => {
      list.remove("First");
    },
  },
  {
    what: "another order",
    change: (list: Mounted) => {
      fireEvent.keyDown(list.handle("First"), { key: "ArrowDown" });
    },
  },
  {
    what: "another title",
    change: ({ view }: Mounted) => {
      fireEvent.change(view.getByDisplayValue("An invented book"), {
        target: { value: "Another invented book" },
      });
    },
  },
])("closing asks before it drops $what", async ({ change }) => {
  let closed = 0;
  const onClose = () => {
    closed += 1;
  };
  const list = mount(["First", "Second", "Third"], { onClose });
  change(list);
  const cancel = () =>
    fireEvent.click(
      list.view.getByRole("button", { name: messages.common.cancel }),
    );
  cancel();
  await list.view.findByText(messages.common.unsavedChangesClose);
  expect(closed).toBe(0);
  cancel();
  expect(closed).toBe(1);
});

test("closing an import nobody changed asks nothing", () => {
  let closed = 0;
  const list = mount(["First", "Second"], {
    onClose: () => {
      closed += 1;
    },
  });
  fireEvent.click(
    list.view.getByRole("button", { name: messages.common.cancel }),
  );
  expect(closed).toBe(1);
});

test("the arrow keys move the row of the focused handle and say where it stands", async () => {
  const list = mount(["A", "B", "C"]);
  list.rename("A", "First");
  list.handle("First").focus();
  // At the end already: nothing moves.
  fireEvent.keyDown(list.handle("First"), { key: "ArrowUp" });
  expect(list.order()).toEqual(["First", "B", "C"]);
  for (const _ of ["B", "C"]) {
    fireEvent.keyDown(list.handle("First"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(list.handle("First"));
  }
  expect(list.order()).toEqual(["B", "C", "First"]);
  await waitFor(() =>
    expect(document.body.textContent).toContain("First: position 3 of 3"),
  );
  const { manifest } = await importedParts(list);
  expect(manifest).toMatchObject({
    parts: [
      { fileIndex: 1, partLabel: "B" },
      { fileIndex: 2, partLabel: "C" },
      { fileIndex: 0, partLabel: "First" },
    ],
  });
});

test.each([
  { removed: "B", focused: "C" },
  { removed: "C", focused: "B" },
])(
  "after $removed is removed the focus is on removing $focused",
  ({ removed, focused }) => {
    const list = mount(["A", "B", "C"]);
    list.remove(removed);
    expect(document.activeElement).toBe(list.action(focused, REMOVE));
  },
);

test("when one file remains it has no handle and the focus is on what follows", () => {
  const list = mount(["A", "B"]);
  list.remove("A");
  expect(list.view.queryByDisplayValue("B")).toBeNull();
  expect(list.view.queryByText(LABELS.partsOrderHint)).toBeNull();
  expect(document.activeElement).toBe(
    list.view.getByRole("button", { name: LABELS.convertSourceCopy }),
  );
});

/** A library of these books, each with one edition, that the server searches. */
const serveLibrary = (titles: readonly string[]) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const asked = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        const search = url.searchParams.get("query") ?? "";
        return await Promise.resolve(
          Response.json(
            asked === "works"
              ? {
                  items: titles
                    .filter((title) => title.includes(search))
                    .slice(0, Number(url.searchParams.get("limit")))
                    .map((title) => ({ id: title, title })),
                  nextCursor: null,
                }
              : {
                  id: asked,
                  title: asked,
                  editions: [
                    {
                      id: `edition-${asked}`,
                      editionLabel: "1st edition",
                      publicationYear: null,
                      createdAt: "2026-01-01T00:00:00.000Z",
                    },
                  ],
                },
          ),
        );
      },
      { preconnect: () => undefined },
    ),
  );

test("the destination is one choice, and an empty library says why it is short", async () => {
  const empty = mount(["A"]);
  const [chosen, ...others] = within(
    empty.view.getByRole("group", { name: LABELS.destinationLabel }),
  ).getAllByRole("radio");
  expect(chosen).toHaveProperty("checked", true);
  for (const other of others) {
    expect(other).toHaveProperty("disabled", true);
    expect(
      document.querySelector(
        `[id="${other.getAttribute("aria-describedby") ?? ""}"]`,
      )?.textContent,
    ).toBe(LABELS.empty);
  }
  cleanup();

  const served = serveLibrary(["An invented work"]);
  const filled = mount(["A"], { isLibraryEmpty: false });
  const edition = filled.view.getByRole("radio", {
    name: new RegExp(LABELS.destinationNewEdition, "u"),
  });
  fireEvent.click(edition);
  expect(edition).toHaveProperty("checked", true);
  expect(filled.view.queryByText(LABELS.empty)).toBeNull();
  await waitFor(() => expect(served).toHaveBeenCalled());
  served.mockRestore();
});

/** A button that gives its reason stays focusable while it is off. */
const canImport = ({ view }: Mounted): boolean =>
  !isDisabledControl(view.getByRole("button", { name: /^import \d/iu }));

test("the parts are added to an edition of the suggested work", async () => {
  const served = serveLibrary(["First work", "Second work"]);
  const list = mount(["A"], {
    isLibraryEmpty: false,
    suggestedWork: "Second work",
  });
  fireEvent.click(
    list.view.getByRole("radio", {
      name: new RegExp(LABELS.destinationAddToEdition, "u"),
    }),
  );
  await waitFor(() => expect(canImport(list)).toBe(true));
  served.mockRestore();
  const { manifest } = await importedParts(list);
  expect(manifest).toMatchObject({
    mode: "append_parts",
    editionId: "edition-Second work",
  });
});

test("without a suggestion the book is searched for in the whole library", async () => {
  const served = serveLibrary(
    Array.from(
      { length: 300 },
      (_, index) => `Invented work ${String(index)}.`,
    ),
  );
  const list = mount(["A"], { isLibraryEmpty: false });
  fireEvent.click(
    list.view.getByRole("radio", {
      name: new RegExp(LABELS.destinationNewEdition, "u"),
    }),
  );
  // No book is taken for the person's choice.
  expect(canImport(list)).toBe(false);
  const field = list.view.getByRole("combobox", {
    name: LABELS.existingWorkLabel,
  });
  // The dialog puts the focus in itself once it is open.
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  await act(async () => {
    field.focus();
    fireEvent.input(field, {
      target: { value: "work 287." },
      inputType: "insertText",
    });
    await Promise.resolve();
  });
  fireEvent.click(await list.view.findByText("Invented work 287."));
  await waitFor(() => expect(canImport(list)).toBe(true));
  served.mockRestore();
  const { manifest } = await importedParts(list);
  expect(manifest).toMatchObject({
    mode: "new_edition",
    workId: "Invented work 287.",
  });
});
