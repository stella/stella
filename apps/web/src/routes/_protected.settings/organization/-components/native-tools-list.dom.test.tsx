import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import type { McpConnectorsResponse } from "@/lib/knowledge/queries";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/tools",
});
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { NativeToolsList } = await import("./native-tools-list");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const OWNER_SESSION = {
  ...MEMBER_SESSION,
  user: {
    ...MEMBER_SESSION.user,
    id: "user",
    email: "owner@example.test",
    name: "Owner",
  },
  session: {
    ...MEMBER_SESSION.session,
    userId: "user",
    activeOrganizationId: "organization-fixture",
  },
} satisfies typeof MEMBER_SESSION;

const defaultAres = { enabled: true, isRecommended: true };

const mount = async (
  refuse = false,
  role = "owner",
  extras: McpConnectorsResponse["nativeTools"] = [],
  held?: Promise<undefined>,
  ares = defaultAres,
) => {
  let reads = 0;
  const writes: unknown[] = [];
  const response = {
    canManageCustomConnectors: true,
    connectors: [],
    nativeTools: [
      ...extras,
      {
        slug: "ares",
        displayName: "Český registr",
        description: "Company registry search",
        enabled: ares.enabled,
        iconUrl: null,
        documentationUrl: null,
        isRecommended: ares.isRecommended,
        recommendedJurisdictions: ["CZ"],
        url: "https://ares.gov.cz",
      },
    ],
  } satisfies McpConnectorsResponse;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/auth/get-session")) {
        return Response.json(OWNER_SESSION);
      }
      if (path.endsWith("/auth/organization/get-active-member-role")) {
        return Response.json({ role });
      }
      if (path.endsWith("/mcp/connectors")) {
        reads += 1;
        return Response.json(response);
      }
      const tool = response.nativeTools.find(({ slug }) =>
        path.endsWith(`/mcp/native-tools/${slug}`),
      );
      if (request.method === "PATCH" && tool) {
        const body: unknown = await request.json();
        if (
          typeof body !== "object" ||
          body === null ||
          !("enabled" in body) ||
          typeof body.enabled !== "boolean"
        ) {
          return new Response(null, { status: 400 });
        }
        writes.push(body);
        if (held) {
          await held;
        }
        if (refuse) {
          return Response.json(
            { code: "forbidden", message: "Permission denied" },
            { status: 403 },
          );
        }
        tool.enabled = body.enabled;
        return Response.json({ enabled: tool.enabled });
      }
      return Response.json(
        { message: `Unexpected request: ${path}` },
        { status: 500 },
      );
    },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await queryClient.query(sessionOptions);
  await queryClient.query(roleOptions);
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "organization-fixture",
            email: "owner@example.test",
            id: "user",
            image: null,
            name: "Owner",
            preferredName: null,
            timezoneId: "Europe/Prague",
            wordEditShortcut: null,
          }}
        >
          <FormattingProvider locale="en" timeZone="UTC">
            <NativeToolsList />
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { writes, reads: () => reads };
};

test("native tools read organization state, send toggle PATCH and refresh authoritative state", async () => {
  const server = await mount();
  const toggle = await screen.findByRole("switch", { name: "Český registr" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(toggle.getAttribute("aria-checked")).toBe("false"),
  );
  expect(server.writes).toEqual([{ enabled: false }]);
  expect(server.reads()).toBe(2);
});

test("native tool refusal keeps its server state and surfaces an error", async () => {
  const errorToast = spyOn(stellaToast, "add");
  try {
    const server = await mount(true);
    const toggle = await screen.findByRole("switch", { name: "Český registr" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        errorToast.mock.calls.some(([toast]) => toast.type === "error"),
      ).toBe(true),
    );
    expect(server.writes).toEqual([{ enabled: false }]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await waitFor(() =>
      expect(Object.hasOwn(toggle.dataset, "disabled")).toBe(false),
    );
    expect(server.reads()).toBe(1);
  } finally {
    errorToast.mockRestore();
  }
});

test("native tool inventory filters locally without case or accents and clears search", async () => {
  const server = await mount();
  await screen.findByRole("switch", { name: "Český registr" });
  const search = screen.getByRole("searchbox", {
    name: messages.common.search,
  });
  fireEvent.change(search, { target: { value: "CESKY" } });
  expect(screen.getByRole("switch", { name: "Český registr" })).toBeDefined();
  fireEvent.change(search, { target: { value: "unmatched" } });
  expect(screen.queryByRole("switch")).toBeNull();
  expect(
    screen.getByText(messages.search.noResults.replace("{query}", "unmatched")),
  ).toBeDefined();
  expect(screen.queryByText(messages.common.noResults)).toBeNull();
  const clearButtons = screen.getAllByRole("button", {
    name: messages.common.clearSearch,
  });
  expect(clearButtons.length).toBe(2);
  const emptyClear = clearButtons.at(-1);
  expect(emptyClear).toBeDefined();
  if (emptyClear) {
    fireEvent.click(emptyClear);
  }
  expect(screen.getByRole("switch", { name: "Český registr" })).toBeDefined();
  expect(server.reads()).toBe(1);
});

const extraTool = (
  slug: string,
  displayName: string,
  recommendedJurisdictions: McpConnectorsResponse["nativeTools"][number]["recommendedJurisdictions"],
) => ({
  slug,
  displayName,
  recommendedJurisdictions,
  enabled: false,
  iconUrl: null,
  documentationUrl: null,
  isRecommended: false,
  description: displayName,
  url: "https://example.test",
});

test("firm countries lead, cross-border tools stay visible and country search reaches the folded rows", async () => {
  const server = await mount(false, "owner", [
    extraTool("web-search", "Web search", []),
    extraTool("rpo", "RPO", ["SK"]),
    extraTool("orsr", "ORSR", ["SK"]),
    extraTool("vies", "VIES", ["EU"]),
    extraTool("planned", "Planned service", []),
  ]);
  const fold = await screen.findByRole("button", {
    name: "2 more in other countries",
  });
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(
    screen
      .getByText("Czechia")
      .compareDocumentPosition(screen.getByText("Other tools")),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(
    screen.queryByText(messages.admin.toolHints.setByOrganization),
  ).toBeNull();
  expect(screen.queryByText("Planned service")).toBeNull();
  expect(screen.getByRole("switch", { name: "Web search" })).toBeDefined();
  expect(
    screen.getByRole("switch", { name: "EU VAT numbers (VIES)" }),
  ).toBeDefined();
  fireEvent.click(fold);
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  await screen.findByText("Slovakia");
  fireEvent.click(fold);
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "slovakia commercial" },
  });
  expect(screen.getByRole("switch", { name: "ORSR" })).toBeDefined();
  expect(screen.queryByText("RPO")).toBeNull();
  expect(screen.queryByText("Czechia")).toBeNull();
  expect(server.reads()).toBe(1);
});

test("a country with one active registry stays visible until the next visit", async () => {
  const others = [
    extraTool("infosoud", "InfoSoud", ["CZ"]),
    extraTool("orsr", "ORSR", ["SK"]),
  ];
  const visit = async (enabled: boolean) =>
    await mount(false, "owner", others, undefined, {
      enabled,
      isRecommended: false,
    });
  await visit(true);
  const fold = await screen.findByRole("button", {
    name: "1 more in other countries",
  });
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  const registry = screen.getByRole("switch", { name: "Český registr" });
  expect(screen.getByRole("switch", { name: "InfoSoud" })).toBeDefined();
  fireEvent.click(registry);
  await waitFor(() =>
    expect(registry.getAttribute("aria-checked")).toBe("false"),
  );
  expect(screen.getByRole("switch", { name: "Český registr" })).toBe(registry);
  expect(fold.getAttribute("aria-expanded")).toBe("false");

  cleanup();
  await visit(false);
  const closed = await screen.findByRole("button", {
    name: "3 more in other countries",
  });
  expect(closed.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(closed);
  expect(
    (await screen.findByRole("switch", { name: "Český registr" })).getAttribute(
      "aria-checked",
    ),
  ).toBe("false");
});

test("a member can read and search tools without changing firm settings", async () => {
  const server = await mount(false, "member", [
    extraTool("web-search", "Web search", []),
  ]);
  const toggle = await screen.findByRole("switch", { name: "Český registr" });
  const reason = screen.getByText(messages.admin.toolHints.setByOrganization);
  expect(reason.id).not.toBe("");
  for (const control of screen.getAllByRole("switch")) {
    expect(control.getAttribute("aria-describedby")?.split(" ")).toContain(
      reason.id,
    );
  }
  expect(toggle.getAttribute("aria-describedby")?.split(" ")).toHaveLength(2);
  expect(Object.hasOwn(toggle.dataset, "disabled")).toBe(true);
  fireEvent.click(toggle);
  expect(server.writes).toEqual([]);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

test("a country tool stays disabled if search moves it during a save", async () => {
  const held = Promise.withResolvers<undefined>();
  const server = await mount(
    false,
    "admin",
    [extraTool("orsr", "ORSR", ["SK"])],
    held.promise,
  );
  try {
    fireEvent.click(
      await screen.findByRole("button", { name: "1 more in other countries" }),
    );
    fireEvent.click(await screen.findByRole("switch", { name: "ORSR" }));
    await waitFor(() => expect(server.writes).toHaveLength(1));
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "Slovakia" },
    });
    const result = screen.getByRole("switch", { name: "ORSR" });
    expect(Object.hasOwn(result.dataset, "disabled")).toBe(true);
    fireEvent.click(result);
  } finally {
    held.resolve(undefined);
  }
  await waitFor(() => expect(server.reads()).toBe(2));
  expect(server.writes).toEqual([{ enabled: true }]);
  const orsr = () => screen.getByRole("switch", { name: "ORSR" });
  await waitFor(() => expect(orsr().getAttribute("aria-checked")).toBe("true"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(
    screen.getByRole("button", { name: "1 more in other countries" }),
  );
  expect(orsr().getAttribute("aria-checked")).toBe("true");
});
