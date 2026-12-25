import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { cleanup, render, waitFor } = await import("@testing-library/react");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { hiddenTextOptions } =
  await import("@/lib/workspaces/queries/hidden-text");
const { HiddenTextSection } = await import("./hidden-text-section");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const FILE = {
  entityId: "00000000-0000-4000-8000-000000000001",
  fieldId: "00000000-0000-4000-8000-000000000002",
  workspaceId: "00000000-0000-4000-8000-000000000003",
};

const openPanel = async (status: number) => {
  const fetching = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        await Promise.resolve(
          new Response("{}", {
            headers: { "content-type": "application/json" },
            status,
          }),
        ),
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <HiddenTextSection {...FILE} openState={[false, () => undefined]} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(client.getQueryState(hiddenTextOptions(FILE).queryKey)?.status).toBe(
      "error",
    );
  });
  fetching.mockRestore();
  return view;
};

test("a server without this request leaves the section out", async () => {
  const view = await openPanel(404);
  await waitFor(() => {
    expect(view.container.textContent).toBe("");
  });
});

test("a failed request offers another try", async () => {
  const view = await openPanel(500);
  expect(
    await view.findByRole("button", { name: messages.common.retry }),
  ).toBeTruthy();
});
