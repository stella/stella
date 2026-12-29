import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/sso",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { AutoConnectSection, useAutoConnectSettingsQuery } =
  await import("./auto-connect-section");
const { SsoDomains } = await import("./sso-domains");
const { autoConnect, sso } = messages.settings.organization;
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  for (const client of clients.splice(0)) {
    client.clear();
  }
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const Issuers = () => (
  <AutoConnectSection settingsQuery={useAutoConnectSettingsQuery()} />
);

for (const field of [
  {
    name: sso.domains.inputLabel,
    path: "sso/domains",
    key: "domain",
    first: "first.example",
    next: "next.example",
  },
  {
    name: autoConnect.issuerLabel,
    path: "auto-connect/issuers",
    key: "issuer",
    first: "https://first.example",
    next: "https://next.example",
  },
]) {
  test(`${field.key} preserves edits through refresh even when the submitted text is retyped`, async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    clients.push(client);
    let refreshing = false;
    const refresh = Promise.withResolvers<undefined>();
    const writes: unknown[] = [];
    const onChanged = async () => {
      refreshing = true;
      await refresh.promise;
    };
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (
          request.method === "GET" &&
          path.endsWith("/organization-settings/auto-connect")
        ) {
          if (writes.length > 0) {
            await onChanged();
          }
          return Response.json({ tenantId: "test", issuers: [] });
        }
        if (
          request.method === "POST" &&
          path.endsWith(`/organization-settings/${field.path}`)
        ) {
          writes.push(await request.json());
          if (writes.length === 2) {
            return Response.json(
              { code: "VALIDATION_ERROR", message: "Try again" },
              { status: 400 },
            );
          }
          return Response.json({ id: "created" });
        }
        return panic(`Unexpected request ${path}`);
      },
      { preconnect: () => undefined },
    );
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <FormattingProvider locale="en" timeZone="UTC">
            {field.key === "domain" ? (
              <SsoDomains
                domains={[]}
                domainsTruncated={false}
                onChanged={onChanged}
              />
            ) : (
              <Issuers />
            )}
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    if (field.key === "issuer") {
      const trigger = await screen.findByRole("button", {
        name: autoConnect.title,
      });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(trigger);
      await screen.findByText(autoConnect.warning);
    }
    const input = await screen.findByLabelText(field.name);
    const form =
      input.closest("form") ?? panic("Expected editable settings form");
    const edit = (value: string) => {
      fireEvent.change(input, { target: { value } });
    };
    edit(field.first);
    fireEvent.submit(form);
    try {
      await waitFor(() =>
        expect(writes).toEqual([{ [field.key]: field.first }]),
      );
      await waitFor(() => expect(refreshing).toBe(true));
      edit(field.next);
      edit(field.first);
    } finally {
      await act(async () => {
        refresh.resolve(undefined);
        await refresh.promise;
      });
    }
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(
      screen.getByLabelText(field.name),
      JSON.stringify({ oracle: "draft.submitted-revision" }),
    ).toHaveProperty("value", field.first);
    edit(field.next);
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(writes).toHaveLength(2));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(input).toHaveProperty("value", field.next);
    fireEvent.submit(form);
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    expect(writes).toEqual([
      { [field.key]: field.first },
      { [field.key]: field.next },
      { [field.key]: field.next },
    ]);
  });
}
