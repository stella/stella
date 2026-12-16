import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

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
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { RowsSection } = await import("@stll/ui/rows");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MemoryRow } = await import("./memory-row");

afterEach(() => {
  cleanup();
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
} satisfies MemoryListItem;

const mount = (
  canManage: boolean,
  onSelectedChange?: (selected: boolean) => void,
) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <RowsSection>
            <MemoryRow
              activeOrganizationId="organization"
              memory={memory}
              canManage={canManage}
              onSelectedChange={onSelectedChange}
            />
          </RowsSection>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

test("read-only notes show their text without management controls", () => {
  const view = mount(false, () => expect.unreachable());
  expect(view.queryByRole("checkbox")).toBeNull();
  expect(view.getByText(memory.content)).toBeDefined();
  expect(view.queryAllByRole("button")).toHaveLength(0);
});

test("managers can select a note by its content for bulk actions", () => {
  const changes: boolean[] = [];
  const view = mount(true, (selected) => {
    changes.push(selected);
  });
  fireEvent.click(view.getByRole("checkbox", { name: memory.content }));
  expect(changes).toEqual([true]);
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
  await waitFor(() => expect(editor.hasAttribute("disabled")).toBe(true));
  response.resolve(Response.json({ id: memory.id }));
  await waitFor(() => expect(editor.isConnected).toBe(false));
});
