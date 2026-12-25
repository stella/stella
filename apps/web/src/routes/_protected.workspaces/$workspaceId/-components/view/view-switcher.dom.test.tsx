import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { ViewRenameEditor } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/view/view-switcher");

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

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000071";
const VIEW: WorkspaceView = {
  version: 1,
  id: "00000000-0000-4000-8000-000000000072",
  name: "Filings",
  position: 0,
  createdAt: "2026-10-01T00:00:00Z",
  layout: {
    version: 1,
    type: "table",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    columnOrder: [],
    columnPinning: [],
  },
};

test("a view's name field saves only text that was changed", async () => {
  const saved: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const body: unknown = await new Request(input, init).json();
      saved.push(body);
      return Response.json({ ...VIEW, name: "Hearings" });
    },
    { preconnect: originalFetch.preconnect },
  );
  client.setQueryData(viewsOptions(WORKSPACE_ID).queryKey, [VIEW]);
  let closed = 0;
  const editor = (name: string) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <ViewRenameEditor
          onStop={() => {
            closed += 1;
          }}
          view={{ ...VIEW, name }}
          workspaceId={WORKSPACE_ID}
        />
      </QueryClientProvider>
    </IntlProvider>
  );

  const untouched = render(editor("Filings"));
  untouched.rerender(editor("Court filings"));
  fireEvent.blur(untouched.getByRole("textbox"));
  expect(closed).toBe(1);
  untouched.unmount();

  const field = render(editor("Filings")).getByRole("textbox");
  fireEvent.change(field, { target: { value: " Hearings " } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(closed).toBe(2));
  expect(saved).toEqual([{ name: "Hearings" }]);
});
