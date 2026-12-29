import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { MemoryListItem } from "@/routes/_protected.settings/-queries/memories";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/memory",
});
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: originalFetch.preconnect,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { RowsSection } = await import("@stll/ui/rows");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MemoryDrafts, useMemoryDraft, useMemoryDraftKeys } =
  await import("./memory-drafts");
const { MemoryRow } = await import("./memory-row");

const queryClient = new QueryClient();

afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const memory = {
  id: toSafeId<"aiMemory">("memory-1"),
  content: "Use numbered paragraphs.",
  createdAt: "2026-03-16T11:00:00Z",
  updatedAt: "2026-03-16T11:00:00Z",
  kind: "preference",
  scope: "user",
  status: "active",
  pinned: false,
  source: "user",
  language: "en",
  workspaceId: null,
  sourceDataWorkspaceIds: [],
  sourceMatters: [],
} satisfies MemoryListItem;

const matterId = toSafeId<"workspace">("matter-1");
const confinedMemory = {
  ...memory,
  sourceDataWorkspaceIds: [matterId],
  sourceMatters: [{ id: matterId, name: "Lease renewal" }],
} satisfies MemoryListItem;

const rowTree = (
  canManage: boolean,
  onSelectedChange?: (selected: boolean) => void,
  shown: MemoryListItem = memory,
  selected = false,
) => (
  <QueryClientProvider client={queryClient}>
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <MemoryDrafts>
          <RowsSection>
            <MemoryRow
              activeOrganizationId="organization"
              key={shown.id}
              selected={selected}
              memory={shown}
              canManage={canManage}
              onSelectedChange={onSelectedChange}
            />
          </RowsSection>
        </MemoryDrafts>
      </FormattingProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const mount = (...args: Parameters<typeof rowTree>) => render(rowTree(...args));

test("an inline edit leaves bulk selection and survives a different search result", async () => {
  const changes: boolean[] = [];
  const view = mount(
    true,
    (selected) => {
      changes.push(selected);
    },
    memory,
    true,
  );
  fireEvent.click(view.getByRole("button", { name: memory.content }));
  expect(changes).toEqual([false]);
  const editor = await view.findByRole("textbox", {
    name: messages.common.edit,
  });
  expect(document.activeElement).toBe(editor);
  fireEvent.change(editor, { target: { value: "A draft about headings." } });
  const other = {
    ...memory,
    id: toSafeId<"aiMemory">("memory-2"),
    content: "Use short paragraphs.",
  };
  view.rerender(rowTree(true, undefined, other));
  expect(view.queryByRole("textbox")).toBeNull();
  const search = document.createElement("input");
  search.type = "search";
  document.body.append(search);
  try {
    search.focus();
    view.rerender(rowTree(true));
    expect(view.getByDisplayValue("A draft about headings.")).toBeDefined();
    expect(document.activeElement).toBe(search);
  } finally {
    search.remove();
  }
});

test("read-only memories show their text without management controls", () => {
  const view = mount(false, () => expect.unreachable());
  expect(view.queryByRole("checkbox")).toBeNull();
  expect(view.getByText(memory.content)).toBeDefined();
  expect(view.queryAllByRole("button")).toHaveLength(0);
});

test("managers can select a memory by its content for bulk actions", () => {
  const changes: boolean[] = [];
  const view = mount(true, (selected) => {
    changes.push(selected);
  });
  fireEvent.click(view.getByRole("checkbox", { name: memory.content }));
  expect(changes).toEqual([true]);
});

test("pressing a saved sentence opens its inline editor without changing it", async () => {
  const view = mount(true);
  fireEvent.click(view.getByRole("button", { name: memory.content }));
  const editor = await view.findByRole("textbox", {
    name: messages.common.edit,
  });
  expect(editor.getAttribute("maxlength")).toBe("4000");
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(view.getByRole("button", { name: memory.content })).toBeDefined();
});

test("editing from the actions menu saves trimmed text and locks the editor until the request finishes", async () => {
  const received = Promise.withResolvers<Request>();
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "PATCH") {
        received.resolve(request);
        return response.promise;
      }
      return Response.json(null);
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = mount(true);
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: messages.common.actions }),
    );
  });
  const edit = await view.findByRole("menuitem", {
    name: messages.common.edit,
  });
  fireEvent.click(edit);
  const editor = await view.findByRole("textbox", {
    name: messages.common.edit,
  });
  const content = "Use numbered headings.";
  fireEvent.change(editor, { target: { value: `  ${content}  ` } });
  fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  const request = await received.promise;
  expect(new URL(request.url).pathname).toBe(`/v1/memories/${memory.id}`);
  expect(await request.json()).toStrictEqual({ content });
  await waitFor(() => expect(isDisabledControl(editor)).toBe(true));
  response.resolve(Response.json({ id: memory.id }));
  await waitFor(() => expect(editor.isConnected).toBe(false));
});

test("a memory confined to a matter names it and applies everywhere only after its text is confirmed", async () => {
  const received = Promise.withResolvers<Request>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        received.resolve(request);
        return Response.json({ id: memory.id });
      }
      return Response.json(null);
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = mount(true, undefined, confinedMemory);
  expect(view.getByText(/Only in: Lease renewal/u)).toBeDefined();
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: messages.common.actions }),
    );
  });
  fireEvent.click(
    await view.findByRole("menuitem", {
      name: messages.memory.everywhere.action,
    }),
  );
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain(memory.content);
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.memory.everywhere.action,
    }),
  );
  const request = await received.promise;
  expect(new URL(request.url).pathname).toBe(
    `/v1/memories/${memory.id}/use-everywhere`,
  );
  expect(await request.json()).toStrictEqual({ content: memory.content });
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  // The dialog also closes on a failure: the write must have settled well.
  await waitFor(() =>
    expect(
      queryClient
        .getMutationCache()
        .getAll()
        .map(({ state }) => state.status),
    ).toStrictEqual(["success"]),
  );
});

test("a memory that applies everywhere offers no such action", async () => {
  const view = mount(true);
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: messages.common.actions }),
    );
  });
  await view.findByRole("menuitem", { name: messages.common.edit });
  expect(
    view.queryByRole("menuitem", { name: messages.memory.everywhere.action }),
  ).toBeNull();
});

test("typing updates only the current draft and leaves selection membership alone", () => {
  const renders: string[] = [];
  const Editor = ({ id }: { id: string }) => {
    const { draft, write, clear } = useMemoryDraft(id);
    renders.push(id);
    return (
      <button
        type="button"
        onClick={() =>
          write({ content: `${draft?.content ?? ""}x`, kind: "preference" })
        }
        onBlur={clear}
      >
        {id} {draft?.content}
      </button>
    );
  };
  const Selection = () => {
    const keys = useMemoryDraftKeys();
    renders.push("list");
    return <span>{keys.size}</span>;
  };
  const view = render(
    <MemoryDrafts>
      <Selection />
      <Editor id="first" />
      <Editor id="second" />
    </MemoryDrafts>,
  );
  const first = view.getByRole("button", { name: "first" });
  fireEvent.click(first);
  expect(view.getByText("1")).toBeDefined();
  renders.length = 0;
  fireEvent.click(first);
  expect(view.getByText("first xx")).toBeDefined();
  expect(renders).toEqual(["first"]);
  fireEvent.blur(first);
  expect(view.getByText("0")).toBeDefined();
});
