import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { isolatedText } from "@stll/api-contract/display-name";
import type { OrganizationSsoSettingsResponse } from "@stll/api-contract/sso";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/sso",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { createTranslator, IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { SsoActive } = await import("./sso-active");

const { SsoOverview } = await import("./sso-overview");
const copy = messages.settings.organization.sso.active;
const t = createTranslator({ locale: "en", messages });
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const SETTINGS: OrganizationSsoSettingsResponse = {
  requirement: "optional",
  provisioningMode: "invite_only",
  seatLimit: null,
  activeSeatCount: 3,
  membersWithoutSsoCount: 0,
  providers: [
    {
      id: "provider-row",
      providerId: "sso_saml_example",
      displayName: null,
      protocol: "saml",
      issuer: "https://sts.windows.net/00000000-0000-0000-0000-000000000000/",
      domains: ["example.test"],
      clientId: null,
      hasClientSecret: false,
      discoveryEndpoint: null,
      scopes: [],
      callbackUrl: "https://app.example.test/api/auth/sso/callback/x",
      acsUrl: "https://app.example.test/api/auth/sso/saml2/sp/acs/x",
      spMetadataUrl: "https://app.example.test/api/auth/sso/saml2/sp/metadata",
      launchUrl: "https://app.example.test/auth?sso=sso_saml_example",
      createdAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:00:00.000Z",
    },
  ],
  domains: [],
  pendingMembers: [],
  truncatedLists: [],
  scimTokens: [],
};

type PolicyRequest = { method: string; path: string; body: unknown };

/** Answers a policy save or the provider's removal with `respond`; records every request sent. */
const serve = (
  respond: () => Response,
  capabilities: () => Response | Promise<Response> = () =>
    Response.json({ emailOtp: false }),
) => {
  const requests: PolicyRequest[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(
        input instanceof Request ? input : new URL(String(input)),
        init,
      );
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path.endsWith("/auth/capabilities")) {
        return await capabilities();
      }
      const text = await request.text();
      requests.push({
        method: request.method,
        path,
        body: text === "" ? null : JSON.parse(text),
      });
      if (
        path.endsWith("/organization-settings/sso/policy") ||
        (request.method === "DELETE" &&
          path.endsWith("/sso/providers/sso_saml_example"))
      ) {
        return respond();
      }
      throw new Error(`Unexpected request: ${request.method} ${path}`);
    },
    { preconnect: () => undefined },
  );
  return requests;
};

const mount = async (settings = SETTINGS) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  const changed: string[] = [];
  const root = router.createRootRoute();
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/settings/organization/sso",
    component: () =>
      settings.providers.length === 0 ? (
        <SsoOverview
          domains={settings.domains}
          domainsTruncated={false}
          onChanged={async () => {
            changed.push("refreshed");
          }}
        />
      ) : (
        <SsoActive
          onChanged={async () => {
            changed.push("refreshed");
          }}
          settings={settings}
        />
      ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/settings/organization/sso"],
    }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { changed, client };
};

const chooseMode = async (label: string) => {
  const trigger = await screen.findByRole("combobox", {
    name: copy.firstSignIn,
  });
  await act(async () => {
    fireEvent.mouseDown(trigger, { button: 0 });
  });
  const option = await screen.findByRole("option", { name: label });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.click(option);
  });
};

test("choosing how new people join saves only that mode", async () => {
  const requests = serve(() =>
    Response.json({
      requirement: "optional",
      provisioningMode: "jit_active",
      seatLimit: null,
    }),
  );
  const toast = spyOn(stellaToast, "add");
  try {
    const { changed } = await mount();
    await chooseMode(copy.modeJitActive);

    await waitFor(() => expect(changed.length).toBe(1));
    expect(requests).toEqual([
      {
        method: "PUT",
        path: "/v1/organization-settings/sso/policy",
        body: { provisioningMode: "jit_active" },
      },
    ]);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: copy.provisioningUpdated,
        type: "success",
      }),
    );
  } finally {
    toast.mockRestore();
  }
});

test("a refused save says so instead of passing silently", async () => {
  serve(() =>
    Response.json(
      { code: "VALIDATION_ERROR", message: "The policy could not be saved" },
      { status: 400 },
    ),
  );
  const toast = spyOn(stellaToast, "add");
  try {
    const { changed } = await mount();
    await chooseMode(copy.modeAdminApproval);

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error" }),
      ),
    );
    expect(changed).toEqual([]);
    expect(toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  } finally {
    toast.mockRestore();
  }
});

test("technical details stay searchable and the setup action names SCIM", async () => {
  await mount();
  expect(
    await screen.findByRole("button", {
      name: copy.scimSetupLabel,
    }),
  ).toBeDefined();
  const provider = SETTINGS.providers.at(0) ?? panic("no provider");
  const issuer = screen.getByText(provider.issuer);
  const panel =
    issuer.closest('[hidden="until-found"]') ??
    panic("missing searchable technical details");
  fireEvent(panel, new Event("beforematch", { bubbles: true }));
  await waitFor(() => expect(issuer.closest("[hidden]") === null).toBe(true));
});

test("the sign-in test opens stella's own sign-in page and says it is a new tab", async () => {
  await mount();
  const link = await screen.findByRole("link", {
    name: "Test sign-in Open in new tab",
  });
  expect(link.getAttribute("href")).toBe(
    "https://app.example.test/auth?sso=sso_saml_example",
  );
  expect(link.getAttribute("target")).toBe("_blank");
});

test("the full sign-in requirement is visible and describes the choice before confirmation", async () => {
  await mount(SETTINGS);
  const choice = await screen.findByRole("radio", {
    name: new RegExp(copy.requiredTitle, "u"),
  });
  const warning = screen.getByText(copy.requireConfirmBody);
  expect(choice.getAttribute("aria-describedby")?.split(" ")).toContain(
    warning.id,
  );
  expect(isDisabledControl(choice)).toBe(false);
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("SSO only stays closed, with how many members still have to sign in, until everyone has", async () => {
  await mount({ ...SETTINGS, membersWithoutSsoCount: 2 });

  const required = await screen.findByRole("radio", {
    name: new RegExp(copy.requiredTitle, "u"),
  });
  expect(isDisabledControl(required)).toBe(true);
  expect(
    screen.getByText(
      t("settings.organization.sso.active.requiredBlocked", { count: 2 }),
    ),
  ).toBeDefined();
  expect(
    isDisabledControl(
      screen.getByRole("radio", { name: new RegExp(copy.optionalTitle, "u") }),
    ),
  ).toBe(false);
});

for (const verified of [false, true]) {
  test(`setup reads all four numbers and reports completion only after verification (verified=${verified})`, async () => {
    const domain = "example.test";
    await mount({
      ...SETTINGS,
      providers: [],
      domains: [
        {
          id: domain,
          domain,
          status: verified ? "verified" : "pending",
          txtHost: "_stella-verification.example.test",
          txtValue: "stella-sso-verify=x",
          verifiedAt: verified ? "2026-11-30T10:00:00.000Z" : null,
          lastCheckedAt: null,
          createdAt: "2026-11-30T10:00:00.000Z",
        },
      ],
    });
    const steps = messages.settings.organization.sso.overview;
    for (const [index, title] of [
      steps.domainTitle,
      steps.providerTitle,
      steps.testTitle,
      steps.rulesTitle,
    ].entries()) {
      const row =
        (await screen.findByText(title)).parentElement ?? panic("no step");
      expect(
        within(row)
          .getByText(`${index + 1}.`)
          .closest('[aria-hidden="true"]'),
      ).toBeNull();
    }
    const domainStep = `1. ${steps.domainTitle}`;
    expect(
      screen.getByRole("button", {
        name: verified ? `${domainStep} ${steps.stepDone}` : domainStep,
      }),
    ).toBeDefined();
  });
}

describe("a settings list with more entries than the page shows", () => {
  const LISTS: OrganizationSsoSettingsResponse = {
    ...SETTINGS,
    domains: ["a.example.test", "b.example.test"].map((domain) => ({
      id: domain,
      domain,
      status: "verified",
      txtHost: `_stella-verification.${domain}`,
      txtValue: "stella-sso-verify=x",
      verifiedAt: "2026-11-30T10:00:00.000Z",
      lastCheckedAt: null,
      createdAt: "2026-11-30T10:00:00.000Z",
    })),
    pendingMembers: ["one", "two", "three"].map((name) => ({
      id: name,
      userId: name,
      email: `${name}@example.test`,
      name: null,
      reason: "admin_approval",
      status: "pending",
      createdAt: "2026-11-30T10:00:00.000Z",
    })),
  };
  const cut = (count: number) =>
    t("common.listTruncated", { count: String(count) });
  const waiting = (count: string) =>
    t("settings.organization.sso.active.pendingTitle", { count });

  test.each([
    { list: "providers", shown: 1, title: waiting("3") },
    { list: "domains", shown: 2, title: waiting("3") },
    { list: "pendingMembers", shown: 3, title: waiting("3+") },
  ] as const)("says so for $list only", async ({ list, shown, title }) => {
    await mount({ ...LISTS, truncatedLists: [list] });

    expect(await screen.findByText(cut(shown))).toBeDefined();
    for (const other of [1, 2, 3].filter((count) => count !== shown)) {
      expect(screen.queryByText(cut(other))).toBeNull();
    }
    expect(screen.getByRole("heading", { name: title })).toBeDefined();
  });

  test("says nothing while every entry is shown", async () => {
    await mount(LISTS);

    expect(
      await screen.findByRole("heading", { name: waiting("3") }),
    ).toBeDefined();
    for (const count of [1, 2, 3]) {
      expect(screen.queryByText(cut(count))).toBeNull();
    }
  });
});

test.each([
  {
    offer: "enabled",
    answer: () => Response.json({ emailOtp: true }),
    status: "success",
    visible: true,
  },
  {
    offer: "disabled",
    answer: () => Response.json({ emailOtp: false }),
    status: "success",
    visible: false,
  },
  {
    offer: "unavailable",
    answer: () => Response.json({}, { status: 500 }),
    status: "error",
    visible: false,
  },
])(
  "provider removal explains access while email sign-in is $offer",
  async ({ answer, status, visible }) => {
    const { authCapabilitiesOptions } = await import("@/lib/auth-capabilities");
    const pending = Promise.withResolvers<Response>();
    const requests = serve(
      () => panic("unexpected write"),
      async () => await pending.promise,
    );
    const { client } = await mount();
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.delete }),
    );
    const dialog = await screen.findByRole("alertdialog");
    const warning = t(
      "settings.organization.sso.active.providerRemovalAccess",
      {
        provider: isolatedText("sso_saml_example"),
      },
    );
    expect(dialog.textContent).toContain(warning);
    expect(dialog.textContent).not.toContain(copy.providerRemovalCode);
    await act(async () => {
      pending.resolve(answer());
      await pending.promise;
    });
    await waitFor(() =>
      expect(
        client.getQueryState(authCapabilitiesOptions.queryKey)?.status,
      ).toBe(status),
    );
    await waitFor(() =>
      expect(dialog.textContent.includes(copy.providerRemovalCode)).toBe(
        visible,
      ),
    );
    expect(dialog.textContent).toContain(warning);
    expect(dialog.textContent).toContain("example.test");
    expect(requests).toEqual([]);
  },
);

test("required SSO with another provider offers no return by email code", async () => {
  const provider = SETTINGS.providers.at(0) ?? panic("no provider");
  serve(
    () => panic("unexpected write"),
    () => Response.json({ emailOtp: true }),
  );
  const { client } = await mount({
    ...SETTINGS,
    requirement: "required",
    providers: [
      provider,
      {
        ...provider,
        id: "another-row",
        providerId: "another",
        domains: ["another.test"],
      },
    ],
  });
  const buttons = await screen.findAllByRole("button", {
    name: messages.common.delete,
  });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons.at(0) ?? panic("no delete button"));
  const dialog = await screen.findByRole("alertdialog");
  const { authCapabilitiesOptions } = await import("@/lib/auth-capabilities");
  await waitFor(() =>
    expect(
      client.getQueryData(authCapabilitiesOptions.queryKey)?.emailOtp,
    ).toBe(true),
  );
  expect(dialog.textContent).toContain(
    t("settings.organization.sso.active.providerRemovalAccess", {
      provider: isolatedText(provider.providerId),
    }),
  );
  expect(dialog.textContent).not.toContain(copy.providerRemovalCode);
});

test("a provider whose name is only spaces counts as one without a name", async () => {
  const provider = SETTINGS.providers.at(0) ?? panic("no provider");
  serve(() => Response.json({}));
  await mount({
    ...SETTINGS,
    providers: [{ ...provider, displayName: "  " }],
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.delete }),
  );
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain(
    t("settings.organization.sso.active.removeProviderTitle", {
      name: isolatedText(provider.providerId),
    }),
  );
  const fields = within(dialog).queryAllByRole("textbox", {
    name: t("common.typeWordsToConfirm", { words: messages.common.remove }),
  });
  expect(fields.length).toBe(1);
});

test("removing a provider members still need says to make SSO an option first", async () => {
  const provider = SETTINGS.providers.at(0) ?? panic("no provider");
  serve(() =>
    Response.json(
      {
        code: "sso_provider_in_use_while_required",
        message: "Disable required SSO first",
      },
      { status: 400 },
    ),
  );
  const { changed } = await mount();
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.delete }),
  );
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain(
    t("settings.organization.sso.active.providerRemoval", {
      provider: isolatedText(provider.providerId),
    }),
  );
  expect(dialog.textContent).toContain(
    t("settings.organization.sso.active.removeProviderTitle", {
      name: isolatedText(provider.providerId),
    }),
  );
  expect(dialog.textContent).toContain("example.test");
  expect(changed).toEqual([]);
  // It has no name, and an id is nothing to type: the app's own word is.
  const field = within(dialog).getByRole("textbox", {
    name: t("common.typeWordsToConfirm", { words: messages.common.remove }),
  });
  fireEvent.change(field, { target: { value: provider.providerId } });
  expect(
    isDisabledControl(
      within(dialog).getByRole("button", { name: messages.common.remove }),
    ),
  ).toBe(true);
  fireEvent.change(field, { target: { value: messages.common.remove } });
  expect(
    isDisabledControl(
      within(dialog).getByRole("button", { name: messages.common.remove }),
    ),
  ).toBe(false);
  fireEvent.click(
    within(dialog).getByRole("button", { name: messages.common.remove }),
  );

  expect(
    await screen.findByText(
      messages.errors.apiCodes.ssoProviderInUseWhileRequired,
    ),
  ).toBeDefined();
  expect(changed).toEqual([]);
});

test("the seat count names the row and Save appears only for an edited limit", async () => {
  await mount();

  const field = await screen.findByRole("textbox", {
    name: copy.seatLimitLabel,
  });
  const count = screen.getByText(
    t("settings.organization.sso.active.seatsActive", { count: 3 }),
  );
  const row = field.closest('[data-slot="settings-row"]');
  expect(row).not.toBeNull();
  expect(count.closest('[data-slot="settings-row"]')).toBe(row);
  const save = () =>
    screen.queryByRole("button", { name: messages.common.save });
  expect(save()).toBeNull();
  fireEvent.change(field, { target: { value: "5" } });
  expect(save()).not.toBeNull();
  fireEvent.change(field, { target: { value: "" } });
  expect(save()).toBeNull();
});
