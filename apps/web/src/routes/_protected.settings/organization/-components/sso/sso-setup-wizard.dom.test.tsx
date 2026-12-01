import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { OrganizationSsoSettingsResponse } from "@stll/api-contract/sso";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/sso",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, render, screen, within } =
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
  organizationName: "Northwind Legal",
  activeSeatCount: 1,
  membersWithoutSsoCount: 0,
  providers,
  domains: [],
  pendingMembers: [],
  scimTokens: [],
});

const ENTRA_STEPS: readonly string[] = SSO_GUIDE_STEPS.entra;
const CONNECT_STEP = ENTRA_STEPS.indexOf("connect") + 1;

const mount = async ({
  connectionId,
  settings,
  step,
}: {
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
        kind="entra"
        onChanged={async () => {}}
        requestedStep={step}
        settings={settings}
      />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [
        `/settings/organization/sso?setup=entra&connection=${connectionId}`,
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

  const line = await screen.findByText(
    (_, node) =>
      node?.tagName === "P" &&
      node.textContent ===
        t("settings.organization.sso.organizationLine", {
          organization: "Northwind Legal",
          b: (chunks) => chunks,
        }),
  );
  expect(within(line).getByText("Northwind Legal").tagName).toBe("STRONG");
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
