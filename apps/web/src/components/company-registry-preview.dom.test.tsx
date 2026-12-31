import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import czech from "@/i18n/langs/cs.json" with { type: "json" };
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, render, screen, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { CompanyRegistryPreview } = await import("./company-registry-preview");
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const user = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "member-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
type Locale = "en" | "cs";
type MountRecordOptions = {
  id: string;
  details:
    | { registry: "companies-house"; company: object }
    | { registry: "us-fdic"; institution: object };
  locale: Locale;
};
const mountRecord = ({ id, details, locale }: MountRecordOptions) => {
  const { registry } = details;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(roleOptions.queryKey, "member");
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const path = new URL(input instanceof Request ? input.url : input)
        .pathname;
      if (path === "/api/auth/get-session") {
        return Response.json({
          user,
          session: {
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
        });
      }
      if (path === "/v1/templates/lookup-formats") {
        return Response.json({
          items: [],
          nextCursor: null,
          defaultFormat: null,
          userDefaultFormat: null,
        });
      }
      if (path === "/v1/templates/lookup-preview") {
        return Response.json({ rendered: "Sample company" });
      }
      expect(path).toBe("/v1/contacts/business-registries");
      return Response.json({
        type: "lookup",
        registry,
        hit: {
          id,
          name: "Sample company",
          registryUrl: "https://example.test/",
          details,
        },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider
          locale={locale}
          messages={locale === "cs" ? czech : messages}
          timeZone="UTC"
        >
          <FormattingProvider locale={locale} timeZone="UTC">
            <TooltipProvider>
              <CompanyRegistryPreview
                registry={registry}
                companyId={id}
                placement="page"
              />
            </TooltipProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
};
const mount = (
  type: string,
  locale: Locale = "en",
  status?: { type: string; dissolvedAt?: string },
) => {
  const companyNumber = "06120486";
  mountRecord({
    id: companyNumber,
    details: {
      registry: "companies-house",
      company: {
        companyNumber,
        status: status ?? { type: "active" },
        type,
        dateOfCessation: status?.dissolvedAt,
      },
    },
    locale,
  });
};
const mountFdic = (status: string, locale: Locale = "en") => {
  const certificate = "3511";
  mountRecord({
    id: certificate,
    details: {
      registry: "us-fdic",
      institution: { certificate, legalForm: null, status },
    },
    locale,
  });
};

test("a company status and a legal form each have one label and one value", async () => {
  mount("ltd");
  const status = await screen.findByRole("row", { name: /Company status/u });
  expect(within(status).getByRole("cell").textContent).toBe("Active");
  expect(screen.getAllByText("Company type")).toHaveLength(1);
  expect(screen.getByText("Private limited company").getAttribute("lang")).toBe(
    "en",
  );
});
test("an unfamiliar legal form stays visible as received", async () => {
  mount("future-form", "en", { type: "future-status" });
  expect(await screen.findByText("future-form")).toBeDefined();
  expect(screen.getByText("future-status")).toBeDefined();
});

test("the status follows the reader’s language while the legal form stays in English", async () => {
  mount("plc", "cs");
  expect(await screen.findByText("Aktivní")).toBeDefined();
  expect(screen.getByText("Public limited company").getAttribute("lang")).toBe(
    "en",
  );
});

test("a dissolved company keeps its cessation date once", async () => {
  mount("llp", "en", { type: "dissolved", dissolvedAt: "2025-01-03" });
  expect(await screen.findByText("Dissolved")).toBeDefined();
  expect(screen.getByText("Limited liability partnership")).toBeDefined();
  expect(document.querySelectorAll('time[datetime="2025-01-03"]')).toHaveLength(
    1,
  );
});

test.each([
  ["active", "Active"],
  ["inactive", "Inactive"],
  ["unknown", "Status unknown"],
])("an FDIC status of %s reads %s in one row", async (status, label) => {
  mountFdic(status);
  const row = await screen.findByRole("row", { name: /^Status/u });
  expect(within(row).getByRole("cell").textContent).toBe(label);
  expect(screen.getAllByRole("row", { name: /status/iu })).toHaveLength(1);
});

test("an unfamiliar FDIC status stays visible as received", async () => {
  mountFdic("future-status");
  expect(await screen.findByText("future-status")).toBeDefined();
});

test("the FDIC status follows the reader’s language", async () => {
  mountFdic("inactive", "cs");
  expect(await screen.findByText("Neaktivní")).toBeDefined();
});
