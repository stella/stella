import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  BUSINESS_REGISTRY_CONFIGURATION,
  BUSINESS_REGISTRY_CREDENTIAL_SLUGS,
} from "@stll/api-contract";
import { BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH } from "@stll/api-contract/domain-schemas";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, QueryObserver } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { businessRegistryConfigurationOptions } =
  await import("@/components/templates/registry-configuration-queries");
const { businessRegistryKeys } =
  await import("@/components/templates/registry-queries");
const { RegistryCredentialSetup } = await import("./registry-credential-setup");

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});
afterEach(cleanup);

test.each([...BUSINESS_REGISTRY_CREDENTIAL_SLUGS])(
  "validates the entire trimmed %s credential",
  (registry) => {
    const client = new QueryClient({
      defaultOptions: { queries: { refetchOnMount: false } },
    });
    client.setQueryData(roleOptions.queryKey, "owner");
    const view = render(
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            id: "owner",
            email: "owner@example.test",
            name: "Owner",
            image: null,
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <RegistryCredentialSetup registry={registry} source={null} />
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    );
    const field = view.getByLabelText(
      BUSINESS_REGISTRY_CONFIGURATION[registry] === "user-agent"
        ? messages.search.registryCredentialUserAgent
        : messages.catalogue.setup.apiKey,
    );
    const save = view.getByRole("button", { name: messages.common.save });
    const limit = BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH;
    const valid = "x".repeat(limit);
    const overflow = `${valid}y`;
    fireEvent.change(field, { target: { value: overflow } });
    expect(field).toHaveProperty("value", overflow);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(save.getAttribute("aria-disabled")).toBe("true");
    expect(view.container.textContent).toContain(String(limit));
    fireEvent.change(field, { target: { value: ` ${valid} ` } });
    expect(field.getAttribute("aria-invalid")).toBe("false");
    expect(save.getAttribute("aria-disabled")).not.toBe("true");
    expect(view.container.textContent).not.toContain(String(limit));
  },
);

test.each([
  { answer: "stored", rereads: 1 },
  { answer: "lost", rereads: 1 },
  { answer: "refused", rereads: 0 },
] as const)(
  "a credential that is $answer reads the configured registries again $rereads times",
  async ({ answer, rereads }) => {
    let reads = 0;
    const secret = "registry-secret-fixture";
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/get-session")) {
          return Response.json({
            session: { userId: "owner", activeOrganizationId: "org-1" },
            user: { id: "owner", email: "owner@example.test", name: "Owner" },
          });
        }
        if (request.method === "GET") {
          reads += 1;
          return Response.json({});
        }
        if (answer === "lost") {
          throw new TypeError("Failed to fetch");
        }
        return Response.json({}, { status: answer === "refused" ? 400 : 200 });
      },
      { preconnect: () => undefined },
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await client.query(sessionOptions);
    client.setQueryData(roleOptions.queryKey, "owner");
    const lookupKey = [...businessRegistryKeys.scoped("org-1"), "fixture"];
    client.setQueryData(lookupKey, { revision: 1 });
    // The company search reads which registries are set up.
    const stop = new QueryObserver(
      client,
      businessRegistryConfigurationOptions({
        organizationId: "org-1",
        enabled: true,
      }),
    ).subscribe(() => undefined);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const before = reads;
    const [registry] = BUSINESS_REGISTRY_CREDENTIAL_SLUGS;
    const view = render(
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            id: "owner",
            email: "owner@example.test",
            name: "Owner",
            image: null,
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <RegistryCredentialSetup registry={registry} source={null} />
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    );
    fireEvent.change(
      view.getByLabelText(
        BUSINESS_REGISTRY_CONFIGURATION[registry] === "user-agent"
          ? messages.search.registryCredentialUserAgent
          : messages.catalogue.setup.apiKey,
      ),
      { target: { value: secret } },
    );
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
    await waitFor(() => {
      expect(client.getMutationCache().getAll()).toEqual([]);
      expect(client.isFetching()).toBe(0);
      expect(reads - before).toBe(rereads);
    });
    expect(client.getQueryState(lookupKey)?.isInvalidated).toBe(rereads === 1);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map(({ state }) => state),
      ),
    ).not.toContain(secret);
    stop();
    client.clear();
  },
);
