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
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { RegistryCredentialSetup } = await import("./registry-credential-setup");

afterAll(unregisterDomEnvironment);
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
