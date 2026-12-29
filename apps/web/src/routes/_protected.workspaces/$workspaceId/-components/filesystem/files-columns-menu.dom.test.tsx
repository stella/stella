import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { toSafeId } = await import("@/lib/safe-id");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { useFilesColumnsMenu } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/filesystem/files-columns-menu");

const originalFetch = globalThis.fetch;
const client = new QueryClient({
  defaultOptions: { queries: { enabled: false }, mutations: { retry: false } },
});

afterEach(() => {
  cleanup();
  client.clear();
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const WORKSPACE_ID = "00000000-0000-7000-8000-0000000000aa";

const base = (id: string) => ({
  id: toSafeId<"property">(id),
  name: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
  status: "fresh" as const,
  kinds: null,
  tool: { version: 1 as const, type: "manual-input" as const },
});

const properties: WorkspaceProperty[] = [
  { ...base("notes"), content: { version: 1, type: "text" } },
  { ...base("hidden"), content: { version: 1, type: "text" } },
  {
    ...base("verdict"),
    tool: {
      version: 1,
      type: "playbook-verdict",
      askPropertyId: toSafeId<"property">("ask"),
      dependencies: [],
    },
    content: { version: 1, type: "text" },
  },
  { ...base("documents"), content: { version: 1, type: "file" } },
];

const view: WorkspaceView<"filesystem"> = {
  version: 1,
  id: "view-files",
  name: "Files",
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    version: 1,
    type: "filesystem",
    filters: [],
    sorts: [],
    hiddenProperties: [toSafeId<"property">("hidden"), "_version"],
    calculations: [],
  },
};

const Columns = ({
  hiddenProperties,
  empty,
}: {
  hiddenProperties: string[];
  empty: boolean;
}) => {
  const menu = useFilesColumnsMenu({
    view: { ...view, layout: { ...view.layout, hiddenProperties } },
    properties,
    workspaceId: WORKSPACE_ID,
  });
  return empty ? <div>{menu}</div> : <section>{menu}</section>;
};

test("Files resets only column visibility, with an in-place undo", async () => {
  const saved: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const body: unknown = await new Request(input, init).json();
      saved.push(body);
      return Response.json(view);
    },
    { preconnect: originalFetch.preconnect },
  );
  client.setQueryData(propertiesOptions(WORKSPACE_ID).queryKey, properties);
  const menu = (hiddenProperties: string[], empty = true) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <Columns hiddenProperties={hiddenProperties} empty={empty} />
      </QueryClientProvider>
    </IntlProvider>
  );
  const { getByRole, findByRole, queryByRole, rerender } = render(
    menu(view.layout.hiddenProperties),
  );
  fireEvent.click(getByRole("button", { name: "Columns" }));
  const item = async (name: string) => findByRole("menuitem", { name });
  await findByRole("menuitem", { name: /^notes/u });
  await findByRole("menuitem", { name: /^verdict/u });
  expect(queryByRole("menuitem", { name: /^documents/u })).toBeNull();
  expect(queryByRole("menuitem", { name: "New column" })).toBeNull();
  fireEvent.click(await item("Use standard columns"));
  await waitFor(() => expect(saved).toHaveLength(1));
  const standard = ["notes", "hidden", "verdict"];
  const update = (hiddenProperties: string[]) => ({
    layout: { type: "filesystem", hiddenProperties },
  });
  expect(saved[0]).toEqual(update(standard));
  rerender(menu(standard));
  await item("Undo");
  rerender(menu(standard, false));
  fireEvent.click(getByRole("button", { name: "Columns" }));
  fireEvent.click(await item("Undo"));
  await waitFor(() => expect(saved).toHaveLength(2));
  expect(saved[1]).toEqual(update(view.layout.hiddenProperties));
});
