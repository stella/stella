import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { OrganizationSsoSettingsResponse } from "@stll/api-contract/sso";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/sso",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { createTranslator, IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { SsoSetupWizard } = await import("./sso-setup-wizard");
const { guideStepLabels } = await import("./sso-guide-content");
const { SSO_GUIDE_STEPS } = await import("./sso-setup.logic");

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

const PROVIDER = {
  id: "provider-row",
  providerId: "sso_saml_example",
  displayName: "Example Entra",
  protocol: "saml",
  issuer: "https://sts.windows.net/00000000-0000-0000-0000-000000000000/",
  domains: ["example.test", "branch.example.test"],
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
} satisfies OrganizationSsoSettingsResponse["providers"][number];

const settingsWith = (
  providers: OrganizationSsoSettingsResponse["providers"],
): OrganizationSsoSettingsResponse => ({
  requirement: "optional",
  provisioningMode: "invite_only",
  seatLimit: null,
  activeSeatCount: 1,
  membersWithoutSsoCount: 0,
  providers,
  domains: [],
  pendingMembers: [],
  truncatedLists: [],
  scimTokens: [],
});

const ENTRA_STEPS: readonly string[] = SSO_GUIDE_STEPS.entra;
const CONNECT_STEP = ENTRA_STEPS.indexOf("connect") + 1;

const mount = async ({
  kind = "entra",
  connectionId,
  settings,
  step,
}: {
  kind?: "entra" | "oidc";
  connectionId: string;
  settings: OrganizationSsoSettingsResponse;
  step: number;
}) => {
  globalThis.fetch = Object.assign(
    async () => {
      throw new Error("The wizard made an unexpected request");
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute();
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/settings/organization/sso",
    component: () => (
      <SsoSetupWizard
        connectionId={connectionId}
        kind={kind}
        onChanged={async () => {}}
        organizationName="Northwind Legal"
        requestedStep={step}
        settings={settings}
      />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [
        `/settings/organization/sso?setup=${kind}&connection=${connectionId}`,
      ],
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
};

test("the steps run across the top with the open one current, and Back sits above them", async () => {
  await mount({
    connectionId: "sso_saml_draft",
    settings: settingsWith([]),
    step: 2,
  });

  const progress = await screen.findByRole("list", {
    name: messages.settings.organization.sso.wizard.stepsLabel,
  });
  const steps = within(progress).getAllByRole("listitem");
  expect(steps.map((step) => step.textContent)).toEqual(
    SSO_GUIDE_STEPS.entra.map((step) => t(guideStepLabels("entra", step).rail)),
  );
  expect(
    steps.map((step) => step.getAttribute("aria-current") === "step"),
  ).toEqual(ENTRA_STEPS.map((_, index) => index === 1));
  expect(
    screen.getByRole("button", { name: messages.common.goBack }),
  ).toBeDefined();
});

test("a saved connection shows what was saved and how new people join", async () => {
  await mount({
    connectionId: PROVIDER.providerId,
    settings: settingsWith([PROVIDER]),
    step: CONNECT_STEP,
  });

  const copy = messages.settings.organization.sso;
  await screen.findByText(copy.wizard.connectionSaved);
  expect(screen.getByText(copy.wizard.savedNext)).toBeDefined();
  expect(screen.getByText(/Example Entra/u)).toBeDefined();
  expect(screen.getByText(copy.connect.idpEntityIdLabel)).toBeDefined();
  expect(screen.getByText(PROVIDER.issuer)).toBeDefined();
  expect(screen.getByText("example.test, branch.example.test")).toBeDefined();
  expect(screen.getByText(PROVIDER.launchUrl)).toBeDefined();
  expect(
    screen.getByRole("combobox", { name: copy.active.firstSignIn }),
  ).toBeDefined();
  expect(screen.getByRole("button", { name: copy.wizard.next })).toBeDefined();
});

test("every step names the organization the connection is saved into", async () => {
  await mount({
    connectionId: "sso_saml_draft",
    settings: settingsWith([]),
    step: 1,
  });

  const name = await screen.findByText("Northwind Legal", {
    selector: "strong",
  });
  expect(name.closest("p")?.textContent).toBe(
    t.markup("settings.organization.sso.organizationLine", {
      organization: "Northwind Legal",
      b: (chunks: string) => chunks,
    }),
  );
});

test("with no verified domain, the guide offers verifying one in place and its save says why it waits", async () => {
  await mount({
    connectionId: "sso_saml_draft",
    settings: settingsWith([]),
    step: CONNECT_STEP,
  });

  const copy = messages.settings.organization.sso;
  await screen.findByText(copy.overview.domainTitle);
  expect(screen.getByText(copy.overview.domainDescription)).toBeDefined();
  expect(
    screen.getByRole("textbox", { name: copy.domains.inputLabel }),
  ).toBeDefined();
  // The first unmet condition is written beside Save, not only in its tooltip.
  expect(
    screen
      .getAllByText(copy.connect.metadataMissing)
      .filter((node) => node.tagName === "P" && !node.hidden),
  ).toHaveLength(1);
  const save = screen.getByRole("button", {
    name: copy.wizard.saveAndContinue,
  });
  expect(save.getAttribute("aria-disabled")).toBe("true");
  // The metadata alternatives sit together in one row under the field.
  const upload = screen.getByRole("button", {
    name: copy.connect.uploadXmlInstead,
  });
  const manual = screen.getByRole("button", { name: copy.connect.manual });
  expect(upload.parentElement).toBe(manual.parentElement);
});

test.each([{ kind: "entra" }, { kind: "oidc" }] as const)(
  "the $kind guide says when it offers only some of the verified domains",
  async ({ kind }) => {
    const verified = ["example.test", "branch.example.test"];
    const settings: OrganizationSsoSettingsResponse = {
      ...settingsWith([]),
      domains: verified.map((domain) => ({
        id: domain,
        domain,
        status: "verified",
        txtHost: `_stella.${domain}`,
        txtValue: "stella-verification",
        lastCheckedAt: null,
        verifiedAt: "2026-11-30T10:00:00.000Z",
        createdAt: "2026-11-30T10:00:00.000Z",
      })),
    };
    const step = SSO_GUIDE_STEPS[kind].indexOf("connect") + 1;
    const note = t("common.listTruncated", { count: verified.length });

    await mount({ kind, connectionId: "sso_draft", settings, step });
    await screen.findByRole("checkbox", { name: "branch.example.test" });
    expect(screen.queryByText(note)).toBeNull();
    cleanup();

    await mount({
      kind,
      connectionId: "sso_draft",
      settings: { ...settings, truncatedLists: ["domains"] },
      step,
    });
    await screen.findByRole("checkbox", { name: "branch.example.test" });
    expect(screen.getByText(note)).toBeDefined();
  },
);

test("the save step shows the connection id it saves under, before saving", async () => {
  await mount({
    connectionId: "sso_saml_agreed01",
    settings: settingsWith([]),
    step: CONNECT_STEP,
  });

  const copy = messages.settings.organization.sso.connect;
  await screen.findByText(copy.connectionCheck);
  expect(screen.getByText(copy.connectionIdLabel)).toBeDefined();
  expect(screen.getByText("sso_saml_agreed01")).toBeDefined();
  // The identity provider's Reply URL is built from that same id.
  expect(
    screen.getAllByText(/sso_saml_agreed01/u, { selector: "code" }).length,
  ).toBeGreaterThan(1);
});

test("directory photos are opt-in and scoped to the selected Microsoft issuer", async () => {
  await mount({
    kind: "oidc",
    connectionId: "sso_oidc_draft",
    settings: settingsWith([]),
    step: SSO_GUIDE_STEPS.oidc.indexOf("connect") + 1,
  });
  const labels = messages.settings.organization.sso.connect;
  const issuer = await screen.findByLabelText(labels.issuerLabel);
  const photo = () =>
    screen.queryByRole("checkbox", { name: labels.importPhotos });
  expect(photo()).toBeNull();
  const edit = (value: string) =>
    fireEvent.change(issuer, { target: { value } });
  edit(
    "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000001/v2.0",
  );
  const checkbox = screen.getByRole("checkbox", { name: labels.importPhotos });
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(checkbox);
  await waitFor(() =>
    expect(photo()?.getAttribute("aria-checked")).toBe("true"),
  );
  edit(
    "https://login.microsoftonline.com/00000000-0000-4000-8000-000000000002/v2.0",
  );
  expect(photo()?.getAttribute("aria-checked")).toBe("false");
  edit("https://login.microsoftonline.com.example.test");
  expect(photo()).toBeNull();
});

test.each([{ kind: "entra" }, { kind: "oidc" }] as const)(
  "a connection by the $kind guide cannot be changed while it is being saved, and keeps its text when refused",
  async ({ kind }) => {
    await mount({
      kind,
      connectionId: "sso_draft",
      settings: {
        ...settingsWith([]),
        domains: [
          {
            id: "domain-row",
            domain: "example.test",
            status: "verified",
            txtHost: "_stella.example.test",
            txtValue: "stella-verification",
            lastCheckedAt: null,
            verifiedAt: "2026-11-30T10:00:00.000Z",
            createdAt: "2026-11-30T10:00:00.000Z",
          },
        ],
      },
      step: SSO_GUIDE_STEPS[kind].indexOf("connect") + 1,
    });
    const labels = messages.settings.organization.sso.connect;
    const write = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const issuer = "https://login.example.test/";
    const issuerLabel =
      kind === "entra" ? labels.idpEntityIdLabel : labels.issuerLabel;
    await screen.findByRole("button", {
      name: messages.settings.organization.sso.wizard.saveAndContinue,
    });
    if (kind === "entra") {
      fireEvent.click(screen.getByRole("button", { name: labels.manual }));
      write(issuerLabel, issuer);
      write(labels.idpSignInUrlLabel, `${issuer}saml`);
      write(labels.idpCertLabel, "certificate");
    } else {
      write(messages.common.displayName, "Example");
      write(issuerLabel, issuer);
      write(labels.clientIdLabel, "client");
      write(labels.clientSecretLabel, "secret");
    }
    const held = Promise.withResolvers<undefined>();
    let saves = 0;
    globalThis.fetch = Object.assign(
      async () => {
        saves += 1;
        await held.promise;
        return Response.json(
          { code: "refused", message: "Refused" },
          { status: 400 },
        );
      },
      { preconnect: () => undefined },
    );
    const locked = () =>
      screen.getByLabelText(issuerLabel).closest("fieldset")?.disabled ?? false;
    expect(locked()).toBe(false);
    await pressWhenEnabled(() =>
      screen.getByRole("button", {
        name: messages.settings.organization.sso.wizard.saveAndContinue,
      }),
    );
    await waitFor(() => expect(saves).toBe(1));
    expect(locked()).toBe(true);
    held.resolve(undefined);
    await waitFor(() => expect(locked()).toBe(false));
    expect(screen.getByLabelText(issuerLabel)).toHaveProperty("value", issuer);
  },
);
