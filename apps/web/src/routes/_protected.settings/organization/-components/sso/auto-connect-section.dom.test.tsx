import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/sso",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DialogTranslations } = await import("@/i18n/provider");
const messages = (await import("@/i18n/langs/en.json")).default;
const { AutoConnectSection, useAutoConnectSettingsQuery } =
  await import("./auto-connect-section");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const { autoConnect } = messages.settings.organization;
const ISSUER =
  "https://identity.example.test/issuers/01a2c932-4a40-761d-8120-344691415247";

const Issuers = () => (
  <AutoConnectSection settingsQuery={useAutoConnectSettingsQuery()} />
);

test("the address to type stands once, in the label, and can break after a slash", async () => {
  const removed: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/organization-settings/auto-connect")) {
        return Response.json({
          tenantId: "test",
          issuers:
            removed.length > 0
              ? []
              : [
                  {
                    id: "issuer_1",
                    issuer: ISSUER,
                    createdAt: "2026-01-05T10:00:00.000Z",
                    createdByName: null,
                  },
                ],
        });
      }
      if (request.method === "DELETE") {
        removed.push(pathname.split("/").at(-1) ?? "");
        return Response.json({ id: "issuer_1" });
      }
      return panic(`Unexpected request ${pathname}`);
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <DialogTranslations>
            <Issuers />
          </DialogTranslations>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.remove }),
  );
  const dialog = await screen.findByRole("alertdialog", {
    name: autoConnect.removeTitle,
  });

  // Without a character added, a selection copies the address itself.
  expect(dialog.textContent.split(ISSUER)).toHaveLength(2);
  const address = dialog.querySelector("bdi");
  expect(address?.getAttribute("dir")).toBe("ltr");
  expect(address?.innerHTML.split("<wbr>")).toEqual([
    "https://identity.example.test/",
    "issuers/",
    "01a2c932-4a40-761d-8120-344691415247",
  ]);

  const field = within(dialog).getByRole("textbox");
  const remove = within(dialog).getByRole("button", {
    name: messages.common.remove,
  });
  fireEvent.change(field, { target: { value: ISSUER.slice(0, -1) } });
  expect(isDisabledControl(remove)).toBe(true);
  fireEvent.change(field, { target: { value: ISSUER } });
  fireEvent.click(remove);
  await waitFor(() => expect(removed).toEqual(["issuer_1"]));
  await waitFor(() =>
    expect(screen.queryAllByRole("alertdialog").length).toBe(0),
  );
  client.clear();
});
