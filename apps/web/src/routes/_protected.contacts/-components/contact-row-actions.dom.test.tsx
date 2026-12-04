import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts" });
const { act, cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
// Loaded after the DOM exists: its import graph reaches UI modules that
// decide at load time whether a document is present to portal into.
const { ContactRowActions } = await import("./contact-row-actions");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderRow = async () => {
  // The trigger does not depend on the role query; keeping it idle leaves no
  // state update to land after the assertions.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  await act(async () => {
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <ContactRowActions
            contact={{
              clientMatterCount: 0,
              displayName: "Example Contact",
              id: "contact-one",
            }}
          />
        </QueryClientProvider>
      </IntlProvider>,
    );
  });
};

test("names the row actions menu trigger before any hover", async () => {
  await renderRow();

  expect(screen.queryByRole("tooltip")).toBeNull();
  const trigger = screen.getByRole("button", {
    name: messages.common.actions,
  });
  expect(trigger.getAttribute("aria-label")).toBe(messages.common.actions);
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
});
