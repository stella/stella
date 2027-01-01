import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiUnavailableResponse } from "@/__fixtures__/ai-availability";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceProperty } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { entitiesKeys } = await import("@/lib/workspaces/queries/entities");
const { EditableField } = await import("./editable-field");

const property = {
  id: toSafeId<"property">(Bun.randomUUIDv7()),
  workspaceId: toSafeId<"workspace">(Bun.randomUUIDv7()),
  name: "Count",
  createdAt: "2026-01-01T00:00:00Z",
  kinds: null,
  status: "fresh",
  content: { version: 1, type: "int" },
  tool: { version: 1, type: "manual-input" },
} satisfies WorkspaceProperty;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const setup = () => {
  const entityId = Bun.randomUUIDv7();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  // Resolved with a response to answer that save with it.
  const first = Promise.withResolvers<Response | undefined>();
  const second = Promise.withResolvers<Response | undefined>();
  const detail = Promise.withResolvers<Response>();
  const writes: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | Request | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (
        request.method === "GET" &&
        path === `/v1/entities/${property.workspaceId}/entity/${entityId}`
      ) {
        return await detail.promise;
      }
      if (path.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiUnavailableResponse());
      }
      if (
        request.method !== "POST" ||
        path !== `/v1/fields/${property.workspaceId}`
      ) {
        return new Response(null, { status: 404 });
      }
      writes.push(await request.json());
      const answer = await (writes.length === 1
        ? first.promise
        : second.promise);
      return answer ?? Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
  const cell = (
    view: string,
    column: WorkspaceProperty,
    content: ComponentProps<typeof EditableField>["content"],
  ) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: "user",
              activeOrganizationId: "org",
              email: "member@example.test",
              name: "Member",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <EditableField
              key={view}
              workspaceId={property.workspaceId}
              entityId={entityId}
              entityKind="folder"
              propertyId={column.id}
              property={column}
              content={content}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  return { cell, first, second, client, writes, entityId, detail };
};

test("a late full-text read cannot steal focus and save a different cell mid-edit", async () => {
  const { cell, detail, client, writes, first, second, entityId } = setup();
  const notes = {
    ...property,
    id: toSafeId<"property">(Bun.randomUUIDv7()),
    name: "Notes",
    content: { version: 1, type: "text" },
  } satisfies WorkspaceProperty;
  const full = { type: "text", version: 1, value: "Complete notes" } as const;
  const ui = render(
    <>
      {cell("notes", notes, { ...full, value: "Preview" })}
      {cell("count", property, {
        type: "int",
        version: 1,
        value: 12,
        currency: null,
      })}
    </>,
  );
  const openNotes = () =>
    fireEvent.click(ui.getByRole("button", { name: "Preview" }));
  try {
    openNotes();
    await waitFor(() =>
      expect(
        client.isFetching({
          queryKey: entitiesKeys.detail(property.workspaceId, entityId),
        }),
      ).toBe(1),
    );
    fireEvent.click(ui.getByRole("button", { name: "12" }));
    const count = ui.getByRole("textbox");
    fireEvent.change(count, { target: { value: "3" } });
    expect(document.activeElement === count).toBe(true);
    await act(async () => {
      detail.resolve(
        Response.json({ fields: [{ propertyId: notes.id, content: full }] }),
      );
    });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(writes).toEqual([]);
    expect(document.activeElement === count).toBe(true);
    expect(ui.getByDisplayValue("3") === count).toBe(true);
    expect(client.isMutating()).toBe(0);

    fireEvent.keyDown(count, { key: "Escape" });
    openNotes();
    const editor = await ui.findByDisplayValue(full.value);
    expect(document.activeElement === editor).toBe(true);
  } finally {
    detail.resolve(Response.json({ fields: [] }));
    first.resolve(undefined);
    second.resolve(undefined);
    client.clear();
  }
});

for (const initial of [12, null]) {
  test(`reverting an integer to ${String(initial)} in a reopened cell supersedes a pending save`, async () => {
    const { cell, client, first, second, writes, entityId } = setup();
    const valueOf = (value: number) =>
      ({ type: "int", version: 1, value, currency: null }) as const;
    const field = (view: string, value: number | null) =>
      cell(view, property, value === null ? undefined : valueOf(value));
    const ui = render(field("table", initial));
    const edit = (value: string) => {
      fireEvent.click(ui.getByRole("button"));
      const input = ui.getByRole("textbox");
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    };
    const reverted = initial === null ? "" : String(initial);
    try {
      edit("19");
      await waitFor(() => expect(writes).toHaveLength(1));
      ui.rerender(field("inspector", initial));
      expect(ui.getByRole("button").textContent).toContain("19");
      edit(reverted);
      await waitFor(() => expect(client.isMutating()).toBe(2));
      expect(writes).toHaveLength(1);
      const savedFieldId = Bun.randomUUIDv7();
      first.resolve(Response.json({ fieldId: savedFieldId }));
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(writes).toEqual(
        [valueOf(19), initial === null ? null : valueOf(initial)].map(
          (content, index) => ({
            entityId,
            propertyId: property.id,
            expectedFieldId: index === 0 ? "empty" : savedFieldId,
            content,
          }),
        ),
      );
      ui.rerender(field("inspector", 19));
      expect(ui.getByRole("button").textContent).not.toContain("19");
      ui.rerender(field("inspector", initial));
      second.resolve(undefined);
      await waitFor(() => expect(client.isMutating()).toBe(0));
      ui.rerender(field("inspector", 42));
      expect(ui.getByRole("button").textContent).toContain("42");
    } finally {
      first.resolve(undefined);
      second.resolve(undefined);
      client.clear();
    }
  });
}
for (const { type, typed, sent, stored } of [
  {
    type: "text",
    typed: "Signed by both parties",
    sent: { type: "text", version: 1, value: "Signed by both parties" },
    stored: { type: "text", version: 1, value: "Unsigned" },
  },
  {
    type: "int",
    typed: "19",
    sent: { type: "int", version: 1, value: 19, currency: null },
    stored: { type: "int", version: 1, value: 12, currency: null },
  },
] as const) {
  test(`a refused ${type} save reopens the cell with what was typed, also after a remount`, async () => {
    const { cell, client, detail, first, second, writes } = setup();
    const column = {
      ...property,
      content: { version: 1, type },
    } satisfies WorkspaceProperty;
    const other = {
      ...property,
      id: toSafeId<"property">(Bun.randomUUIDv7()),
    } satisfies WorkspaceProperty;
    const cells = (view: string) => (
      <>
        {cell(view, column, stored)}
        {cell("other", other, {
          type: "int",
          version: 1,
          value: 7,
          currency: null,
        })}
      </>
    );
    detail.resolve(
      Response.json({ fields: [{ propertyId: column.id, content: stored }] }),
    );
    const ui = render(cells("table"));
    const storedText = String(stored.value);
    try {
      fireEvent.click(ui.getByRole("button", { name: storedText }));
      const editor = await ui.findByDisplayValue(storedText);
      fireEvent.change(editor, { target: { value: typed } });
      fireEvent.blur(editor);
      await waitFor(() => expect(writes).toHaveLength(1));

      fireEvent.click(ui.getByRole("button", { name: "7" }));
      const editedNow = ui.getByDisplayValue("7");
      first.resolve(Response.json({ message: "Refused" }, { status: 409 }));
      await ui.findByDisplayValue(typed);
      expect(document.activeElement === editedNow).toBe(true);

      ui.rerender(cells("inspector"));
      const reopened = ui.getByDisplayValue(typed);
      fireEvent.blur(reopened);
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(writes.at(1)).toMatchObject({ content: sent });
      second.resolve(Response.json({ message: "Refused" }, { status: 409 }));
      await waitFor(() => expect(client.isMutating()).toBe(0));

      fireEvent.keyDown(await ui.findByDisplayValue(typed), { key: "Escape" });
      await ui.findByRole("button", { name: storedText });
      expect(ui.queryByDisplayValue(typed)).toBeNull();
    } finally {
      first.resolve(undefined);
      second.resolve(undefined);
      client.clear();
    }
  });
}

test("selecting a second tag before the first save settles keeps both selections", async () => {
  const { cell, client, first, second, writes, entityId } = setup();
  const column = {
    ...property,
    content: {
      version: 1,
      type: "multi-select",
      fallback: null,
      options: [
        { value: "Draft", color: "gray" },
        { value: "Review", color: "amber" },
        { value: "Urgent", color: "red" },
      ],
    },
  } satisfies WorkspaceProperty;
  const tags = (...value: string[]) =>
    ({ type: "multi-select", version: 1, value }) as const;
  const ui = render(cell("table", column, tags("Draft")));
  const pick = async (label: string) => {
    const option = await ui.findByRole("option", { name: label });
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.click(option);
    });
  };
  try {
    await act(async () => {
      fireEvent.click(ui.getByRole("button"));
    });
    await pick("Review");
    await waitFor(() => expect(writes).toHaveLength(1));
    await pick("Urgent");
    await waitFor(() => expect(client.isMutating()).toBe(2));
    expect(writes).toHaveLength(1);
    first.resolve(undefined);
    await waitFor(() => expect(writes).toHaveLength(2));
    // Each save names only its own change, so an option another person added
    // to the cell meanwhile is not in question.
    expect(writes).toEqual(
      ["Review", "Urgent"].map((option) => ({
        entityId,
        propertyId: property.id,
        expectedFieldId: "empty",
        content: {
          type: "multi-select-change",
          version: 1,
          added: [option],
          removed: [],
        },
      })),
    );
    ui.rerender(cell("table", column, tags("Draft", "Review", "Urgent")));
    second.resolve(undefined);
    await waitFor(() => expect(client.isMutating()).toBe(0));
  } finally {
    first.resolve(undefined);
    second.resolve(undefined);
    client.clear();
  }
});

test("an open choice starts over when its column takes another type", () => {
  const { cell, client } = setup();
  const options = [{ value: "Lease", color: "gray" as const }];
  const column = (type: "single-select" | "multi-select") =>
    ({
      ...property,
      name: "Kind",
      content: { version: 1, type, fallback: null, options },
    }) satisfies WorkspaceProperty;
  const ui = render(cell("table", column("single-select"), undefined));
  fireEvent.click(ui.getByRole("button"));
  expect(ui.queryByText("—")).toBeNull();
  ui.rerender(cell("table", column("multi-select"), undefined));
  expect(ui.queryByText("—")).not.toBeNull();
  client.clear();
});

test("a saved edit refreshes the edited item and the lists, not other open items", async () => {
  const { cell, client, first, writes, entityId } = setup();
  const otherEntityId = Bun.randomUUIDv7();
  const { workspaceId } = property;
  const readers = {
    edited: entitiesKeys.detail(workspaceId, entityId),
    editedVersions: entitiesKeys.versions(workspaceId, entityId),
    list: entitiesKeys.window({ workspaceId, filters: [], sorts: [] }),
    unrelated: entitiesKeys.detail(workspaceId, otherEntityId),
  };
  for (const queryKey of Object.values(readers)) {
    client.setQueryData(queryKey, { seeded: true });
  }
  const ui = render(
    cell("table", property, {
      type: "int",
      version: 1,
      value: 12,
      currency: null,
    }),
  );
  try {
    fireEvent.click(ui.getByRole("button"));
    const input = ui.getByRole("textbox");
    fireEvent.change(input, { target: { value: "19" } });
    fireEvent.blur(input);
    await waitFor(() => expect(writes).toHaveLength(1));
    first.resolve(undefined);
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(
      Object.entries(readers).flatMap(([name, queryKey]) =>
        client.getQueryState(queryKey)?.isInvalidated ? [name] : [],
      ),
    ).toEqual(["edited", "editedVersions", "list"]);
  } finally {
    first.resolve(undefined);
    client.clear();
  }
});
