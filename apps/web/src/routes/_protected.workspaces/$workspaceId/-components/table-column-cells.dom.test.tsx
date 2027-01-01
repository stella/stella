import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { plugin } from "bun";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { aiUnavailableResponse } from "@/__fixtures__/ai-availability";
import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { keysOf } from "@/lib/arrays";
import { toSafeId } from "@/lib/safe-id";
import type {
  WorkspaceCellMetadata,
  WorkspaceEntity,
  WorkspaceJustification,
  WorkspaceProperty,
} from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
// Match Vite's asset URL transform; no worker or PDF is executed by a cell.
plugin({
  name: "table-column-cells-dom-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { CALLER_FEATURE } =
  await import("@/lib/organization/feature-access/surfaces");
const { useWorkspaceStore } = await import("@/lib/workspaces/store");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings");
const { TableCellOpen } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement");
const { PropertyCell } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table-column-cells");

const ENTITY_ID = toSafeId<"entity">(Bun.randomUUIDv7());
const FILE_PROPERTY_ID = toSafeId<"property">(Bun.randomUUIDv7());
const FILE_FIELD_ID = toSafeId<"field">(Bun.randomUUIDv7());
const FIRST_ANSWER = {
  id: toSafeId<"field">(Bun.randomUUIDv7()),
  value: "Thirty days",
};
const OTHER_ANSWER = {
  id: toSafeId<"field">(Bun.randomUUIDv7()),
  value: "Ninety days",
};
const DRAFT = "Sixty days by registered mail";
const SOURCE_TEXT = "Either party may give notice.";
const CREATED_AT = "2026-01-01T00:00:00Z";

const property = {
  id: toSafeId<"property">(Bun.randomUUIDv7()),
  name: "Notice period",
  createdAt: CREATED_AT,
  workspaceId: toSafeId<"workspace">(Bun.randomUUIDv7()),
  status: "fresh",
  kinds: null,
  content: { version: 1, type: "text" },
  tool: { version: 1, type: "ai-model", prompt: "Notice", dependencies: [] },
} as const satisfies WorkspaceProperty;

type Answer = typeof FIRST_ANSWER;

const OVERRIDDEN: WorkspaceCellMetadata = {
  version: 1,
  manualFlags: [],
  override: {
    machine: {
      content: { type: "text", version: 1, value: "Ten days" },
      settledAt: CREATED_AT,
    },
    editedBy: "member",
    editedByName: "Member",
    editedByImage: null,
    editedAt: CREATED_AT,
    reason: "Agreed by phone",
  },
};

/** The same column, holding whole numbers. */
const numberProperty = {
  ...property,
  content: { version: 1, type: "int" },
} as const satisfies WorkspaceProperty;
const NUMBER = 30;

type EntityOptions = {
  answer: Answer;
  column?: typeof property | typeof numberProperty;
  file?: "attached" | "none";
  metadata?: WorkspaceCellMetadata | undefined;
};

const entityWith = ({
  answer,
  column = property,
  file = "attached",
  metadata,
}: EntityOptions): WorkspaceEntity => ({
  entityId: ENTITY_ID,
  kind: "document",
  name: "Agreement",
  parentId: null,
  createdAt: CREATED_AT,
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
  assignees: [],
  cellMetadata: metadata === undefined ? {} : { [property.id]: metadata },
  fields: {
    ...(file === "attached" && {
      [FILE_PROPERTY_ID]: {
        entityId: ENTITY_ID,
        id: FILE_FIELD_ID,
        propertyId: FILE_PROPERTY_ID,
        content: {
          type: "file",
          version: 1,
          id: "file",
          fileName: "agreement.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1,
          sha256Hex: "",
          encrypted: false,
          pdfFileId: null,
        },
      },
    }),
    [property.id]: {
      entityId: ENTITY_ID,
      id: answer.id,
      propertyId: property.id,
      content:
        column.content.type === "int"
          ? { type: "int", version: 1, value: NUMBER, currency: null }
          : { type: "text", version: 1, value: answer.value },
    },
  },
});

const sourceOf = (answer: Answer): WorkspaceJustification => ({
  id: toSafeId<"justification">(answer.id),
  fieldId: answer.id,
  fileFieldIds: [FILE_FIELD_ID],
  boundingBoxes: null,
  content: {
    version: 1,
    blocks: [
      {
        kind: "pdf-bates",
        fileFieldId: FILE_FIELD_ID,
        statements: [
          {
            text: SOURCE_TEXT,
            citations: [{ bates: "F0-0001", pageNumber: 1 }],
          },
        ],
      },
    ],
  },
});

const user = {
  activeOrganizationId: Bun.randomUUIDv7(),
  id: Bun.randomUUIDv7(),
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const capabilities = resolveActionCapabilities({
  role: "member",
  ai: true,
  deepl: false,
  ocr: undefined,
  desktop: "none",
  settings: undefined,
});

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  restoreRealTimers();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  useWorkspaceStore.getState().clearJustifications();
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const setSource = (answer: Answer | null) => {
  act(() => {
    const store = useWorkspaceStore.getState();
    store.clearJustifications();
    if (answer !== null) {
      store.syncJustifications([sourceOf(answer)]);
    }
  });
};

const setup = (initial: EntityOptions, { open = true } = {}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
    {
      declaredFeatureIds: [CALLER_FEATURE.tableAnalysis.id],
      capabilities: {
        [CALLER_FEATURE.tableAnalysis.id]: { status: "enabled" },
      },
      deploymentFeatures: {},
    },
  );
  const saved = Promise.withResolvers<Response>();
  const writes: unknown[] = [];
  const retried = Promise.withResolvers<Response>();
  const retries: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | Request | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith(`/entity/${ENTITY_ID}`)) {
        return Response.json({
          fields: [
            {
              id: initial.answer.id,
              propertyId: property.id,
              content: { type: "text", value: initial.answer.value },
            },
          ],
        });
      }
      if (path.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiUnavailableResponse());
      }
      if (
        request.method === "POST" &&
        path === `/v1/fields/${property.workspaceId}`
      ) {
        writes.push(await request.json());
        return await saved.promise;
      }
      if (path.endsWith("/cell-retry")) {
        retries.push(await request.json());
        return await retried.promise;
      }
      if (path.endsWith("/metadata")) {
        return Response.json({});
      }
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const cell = (options: EntityOptions, isOpen = open) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ActionCapabilitiesProvider value={capabilities}>
              <TableCellOpen value={isOpen}>
                <PropertyCell
                  entity={entityWith(options)}
                  property={options.column ?? property}
                />
              </TableCellOpen>
            </ActionCapabilitiesProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const ui = render(cell(initial));
  const show = (options: EntityOptions, isOpen?: boolean) =>
    ui.rerender(cell(options, isOpen));
  /** Opens the editor and types over the answer without leaving it. */
  const typeDraft = async () => {
    fireEvent.click(ui.getByRole("button", { name: initial.answer.value }));
    const editor = await ui.findByRole("textbox");
    fireEvent.change(editor, { target: { value: DRAFT } });
    return editor;
  };
  const expectDraftKept = (editor: HTMLElement) => {
    // The element itself, or focus, caret and undo history would be gone.
    expect(ui.queryByDisplayValue(DRAFT) === editor).toBe(true);
    expect(document.activeElement === editor).toBe(true);
    expect(writes).toEqual([]);
  };
  return {
    client,
    expectDraftKept,
    retried,
    retries,
    saved,
    show,
    typeDraft,
    ui,
    writes,
  };
};

const CARDS = {
  none: { source: null, metadata: undefined },
  source: { source: FIRST_ANSWER, metadata: undefined },
  override: { source: null, metadata: OVERRIDDEN },
  "source over override": { source: FIRST_ANSWER, metadata: OVERRIDDEN },
};
type CardName = keyof typeof CARDS;

const enter = (name: CardName, show: (options: EntityOptions) => void) => {
  const { source, metadata } = CARDS[name];
  setSource(source);
  show({ answer: FIRST_ANSWER, metadata });
};

for (const from of keysOf(CARDS)) {
  for (const to of keysOf(CARDS).filter((name) => name !== from)) {
    test(`an open draft survives its cell's card going from ${from} to ${to}`, async () => {
      const { expectDraftKept, show, typeDraft } = setup({
        answer: FIRST_ANSWER,
      });
      enter(from, show);
      const editor = await typeDraft();
      enter(to, show);
      expectDraftKept(editor);
    });
  }
}

test("an open draft survives its document's file going away", async () => {
  const { expectDraftKept, show, typeDraft } = setup({ answer: FIRST_ANSWER });
  setSource(FIRST_ANSWER);
  const editor = await typeDraft();
  show({ answer: FIRST_ANSWER, file: "none" });
  expectDraftKept(editor);
});

test("a draft over an answer someone replaced stays, and saving it cannot overwrite theirs", async () => {
  const { expectDraftKept, saved, show, typeDraft, ui, writes } = setup({
    answer: FIRST_ANSWER,
  });
  setSource(FIRST_ANSWER);
  const editor = await typeDraft();

  show({ answer: OTHER_ANSWER });
  expectDraftKept(editor);
  setSource(OTHER_ANSWER);
  expectDraftKept(editor);

  fireEvent.blur(editor);
  await waitFor(() => expect(writes).toHaveLength(1));
  // The save names the answer that was opened, so the server refuses it.
  expect(writes).toMatchObject([
    { expectedFieldId: FIRST_ANSWER.id, content: { value: DRAFT } },
  ]);
  saved.resolve(Response.json({ message: "Changed" }, { status: 409 }));
  const reopened = await ui.findByDisplayValue(DRAFT);
  expect(writes).toHaveLength(1);

  fireEvent.keyDown(reopened, { key: "Escape" });
  await ui.findByRole("button", { name: OTHER_ANSWER.value });
});

test("a correction being saved while its source arrives is saved once and shown", async () => {
  const { client, saved, show, typeDraft, ui, writes } = setup({
    answer: FIRST_ANSWER,
  });
  const editor = await typeDraft();
  fireEvent.blur(editor);
  await waitFor(() => expect(writes).toHaveLength(1));

  setSource(FIRST_ANSWER);
  expect(ui.getByRole("button", { name: DRAFT })).toBeDefined();

  const corrected = { id: OTHER_ANSWER.id, value: DRAFT };
  await act(async () => {
    saved.resolve(Response.json({ fieldId: corrected.id }));
  });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  show({ answer: corrected });
  expect(ui.getByRole("button", { name: DRAFT })).toBeDefined();
  expect(ui.queryByRole("textbox")).toBeNull();
  expect(writes).toHaveLength(1);
});

test("a replaced answer without a document shows who replaced it, why, and the AI's value", async () => {
  jest.useFakeTimers();
  const { ui } = setup(
    { answer: FIRST_ANSWER, file: "none", metadata: OVERRIDDEN },
    { open: false },
  );
  const mark = ui.getByRole("img", { name: messages.common.edited });
  const frame = mark.parentElement ?? panic("The mark has no cell");
  fireEvent.pointerEnter(frame, { pointerType: "mouse" });
  fireEvent.mouseEnter(frame);
  await act(async () => {
    jest.advanceTimersByTime(750);
  });
  const card = document.querySelector("[data-slot='preview-card-content']");
  expect(card?.textContent).toContain("Member");
  expect(card?.textContent).toContain("Ten days");
  expect(ui.getByDisplayValue("Agreed by phone")).toBeDefined();
});

const shownCard = () =>
  document.querySelector("[data-slot='preview-card-content']");

const hoverAnswer = async (ui: ReturnType<typeof render>) => {
  const frame = ui.container.firstElementChild ?? panic("No answer");
  fireEvent.pointerEnter(frame, { pointerType: "mouse" });
  fireEvent.mouseEnter(frame);
  fireEvent.mouseMove(frame);
  // Past the card's own delay.
  await act(async () => {
    jest.advanceTimersByTime(750);
  });
};

for (const { away, by } of [
  { away: "override", by: "press" },
  { away: "none", by: "keyboard" },
] as const) {
  test(`a source that returns after ${away} stays closed over an editor opened by ${by}`, async () => {
    jest.useFakeTimers();
    const { show, ui } = setup({ answer: FIRST_ANSWER }, { open: false });
    enter("source", show);
    await hoverAnswer(ui);
    expect(shownCard()?.textContent).toContain(SOURCE_TEXT);

    enter(away, show);
    const answer = ui.getByRole("button", { name: FIRST_ANSWER.value });
    if (by === "press") {
      fireEvent.pointerDown(answer, { pointerType: "mouse" });
    }
    // A key on a button arrives as a click without a pointer event.
    fireEvent.click(answer);
    // The editor opens once it has read the stored answer.
    await act(async () => {
      jest.advanceTimersByTime(0);
    });
    const editor = ui.getByRole("textbox");

    enter("source", show);
    expect(shownCard()).toBeNull();
    await act(async () => {
      jest.advanceTimersByTime(750);
    });
    expect(shownCard()).toBeNull();
    expect(document.activeElement === editor).toBe(true);
  });
}

const pass = async (ms: number) =>
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });

for (const name of keysOf({
  source: CARDS.source,
  override: CARDS.override,
})) {
  for (const { column, label } of [
    { column: property, label: FIRST_ANSWER.value },
    { column: numberProperty, label: String(NUMBER) },
  ]) {
    test(`an open ${column.content.type} editor closes the ${name} card, and none opens over it`, async () => {
      jest.useFakeTimers();
      const { show, ui } = setup(
        { answer: FIRST_ANSWER, column },
        { open: false },
      );
      const { source, metadata } = CARDS[name];
      setSource(source);
      show({ answer: FIRST_ANSWER, column, metadata });
      await hoverAnswer(ui);
      expect(shownCard()).not.toBeNull();

      const answer = ui.getByRole("button", { name: label });
      // A key on a button arrives as a click without a pointer event.
      fireEvent.click(answer);
      await pass(0);
      const editor = ui.getByRole("textbox", { name: column.name });
      expect(document.activeElement === editor).toBe(true);
      // The focus alone would open a card after its delay.
      await pass(750);
      expect(shownCard()).toBeNull();

      const frame = ui.container.firstElementChild ?? panic("No answer");
      fireEvent.pointerDown(editor, { pointerType: "mouse" });
      fireEvent.pointerLeave(frame, { pointerType: "mouse" });
      fireEvent.mouseLeave(frame);
      await pass(750);
      expect(shownCard()).toBeNull();
      await hoverAnswer(ui);
      expect(shownCard()).toBeNull();

      fireEvent.keyDown(editor, { key: "Escape" });
      await pass(0);
      expect(ui.queryByRole("textbox")).toBeNull();
      fireEvent.pointerLeave(frame, { pointerType: "mouse" });
      fireEvent.mouseLeave(frame);
      await pass(750);
      await hoverAnswer(ui);
      expect(shownCard()).not.toBeNull();
    });
  }

  test(`a cell opening over the rows below closes its ${name} card, and none opens`, async () => {
    jest.useFakeTimers();
    const { show, ui } = setup({ answer: FIRST_ANSWER }, { open: false });
    enter(name, show);
    await hoverAnswer(ui);
    expect(shownCard()).not.toBeNull();

    const { metadata } = CARDS[name];
    show({ answer: FIRST_ANSWER, metadata }, true);
    expect(shownCard()).toBeNull();
    await hoverAnswer(ui);
    expect(shownCard()).toBeNull();
  });
}

test("a source that arrives under a resting pointer opens, and closes when it leaves", async () => {
  jest.useFakeTimers();
  const { show, ui } = setup({ answer: FIRST_ANSWER }, { open: false });
  await hoverAnswer(ui);
  expect(shownCard()).toBeNull();

  enter("source", show);
  expect(shownCard()).toBeNull();
  await pass(750);
  expect(shownCard()?.textContent).toContain(SOURCE_TEXT);

  const frame = ui.container.firstElementChild ?? panic("No answer");
  fireEvent.pointerLeave(frame, { pointerType: "mouse" });
  fireEvent.mouseLeave(frame);
  await pass(750);
  expect(shownCard()).toBeNull();
});

for (const { what, move } of [
  {
    what: "leaves",
    move: (frame: Element) => {
      fireEvent.pointerLeave(frame, { pointerType: "mouse" });
      fireEvent.mouseLeave(frame);
    },
  },
  {
    what: "presses",
    move: (frame: Element) => {
      fireEvent.pointerDown(frame, { pointerType: "mouse" });
    },
  },
]) {
  test(`a source stays closed when the pointer it arrived under ${what}`, async () => {
    jest.useFakeTimers();
    const { show, ui } = setup({ answer: FIRST_ANSWER }, { open: false });
    await hoverAnswer(ui);
    enter("source", show);

    move(ui.container.firstElementChild ?? panic("No answer"));
    await pass(750);
    expect(shownCard()).toBeNull();
  });
}

test("a retry still running is shown as running after its cell closes and opens again", async () => {
  const { retried, retries, show, ui } = setup({ answer: FIRST_ANSWER });
  const retry = () =>
    ui.getByRole("button", { name: messages.common.regenerate });
  fireEvent.click(retry());
  await waitFor(() => expect(retries).toHaveLength(1));

  show({ answer: FIRST_ANSWER }, false);
  expect(
    ui.queryByRole("button", { name: messages.common.regenerate }),
  ).toBeNull();
  show({ answer: FIRST_ANSWER }, true);
  expect(isDisabledControl(retry())).toBe(true);

  await act(async () => {
    retried.resolve(Response.json({ status: "started" }));
  });
  await waitFor(() => expect(isDisabledControl(retry())).toBe(false));
  expect(retries).toHaveLength(1);
});

test("only an answer with a source or an override shows a card on hover", async () => {
  jest.useFakeTimers();
  const { show, ui } = setup({ answer: FIRST_ANSWER }, { open: false });
  const frame = ui.container.firstElementChild;
  if (!(frame instanceof HTMLElement)) {
    panic("The answer has no frame");
  }
  const card = shownCard;
  const hover = async () => await hoverAnswer(ui);
  // The close delay, then the frame that ends the exit transition.
  const settle = async () => {
    for (const ms of [200, 50]) {
      await act(async () => {
        jest.advanceTimersByTime(ms);
      });
    }
  };
  const leave = async () => {
    fireEvent.pointerLeave(frame, { pointerType: "mouse" });
    fireEvent.mouseLeave(frame);
    await settle();
    expect(card()).toBeNull();
  };
  const mark = () =>
    ui.queryByRole("img", { name: messages.common.edited }) !== null;

  await hover();
  expect(card()).toBeNull();
  expect(mark()).toBe(false);
  await leave();

  enter("source", show);
  await hover();
  expect(card()?.textContent).toContain(SOURCE_TEXT);
  expect(mark()).toBe(false);

  // A card on screen goes with its source, and opens again only on a new
  // hover: a source that returns must not cover an editor opened meanwhile.
  enter("none", show);
  expect(card()).toBeNull();
  fireEvent.pointerDown(frame, { pointerType: "mouse" });
  await settle();
  enter("source", show);
  await settle();
  expect(card()).toBeNull();
  await leave();
  enter("source", show);
  await hover();
  expect(card()?.textContent).toContain(SOURCE_TEXT);
  await leave();

  enter("override", show);
  await hover();
  expect(card()?.textContent).toContain("Ten days");
  expect(mark()).toBe(true);
});
