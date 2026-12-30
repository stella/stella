import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { PROVIDER_SETUP_ERROR_CODE } from "@stll/api-contract/provider-setup";
import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  REFUSED_GOOGLE_KEY,
  refusedGoogleKeyText,
} from "@/__fixtures__/provider-refusal";

GlobalRegistrator.register({
  settings: {
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    },
  },
  url: "http://localhost:3000/onboarding",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { nativeToolDeployAvailabilityOptions } = await import("../-queries");
const { OnboardingWizard } = await import("./onboarding-wizard");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ENROLMENT_PATH = "/v1/organization-settings/feature-enrolments/";

type OpenWizardOptions = {
  /** How the API answers the switch for one's own subscription. */
  enrolment?: "refused" | "saved";
  /** How the API answers the save of the key as setup ends. */
  keySave?: "refused" | "saved";
  /** What the provider says about a key. */
  validateKey?: () => Promise<
    { code?: string; error: string | null; valid: boolean } | Response
  >;
};

/** Opens the wizard for someone without an organization yet. */
const openWizard = async ({
  enrolment = "saved",
  keySave = "saved",
  validateKey = async () => await Promise.resolve({ error: null, valid: true }),
}: OpenWizardOptions = {}) => {
  const writes: { path: string; body: unknown }[] = [];
  const enrolments: { method: string; path: string }[] = [];
  let created = false;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method === "POST" || request.method === "PATCH") {
        writes.push({ path: url.pathname, body: await request.json() });
      }
      if (url.pathname.startsWith(ENROLMENT_PATH)) {
        enrolments.push({ method: request.method, path: url.pathname });
        return enrolment === "saved"
          ? Response.json({ enrolled: true, featureId: "local-agents" })
          : Response.json({ message: "Not found" }, { status: 404 });
      }
      if (url.pathname.endsWith("/validate-provider")) {
        const answer = await validateKey();
        return answer instanceof Response ? answer : Response.json(answer);
      }
      if (url.pathname.endsWith("/organization-settings/ai-config")) {
        return keySave === "refused"
          ? Response.json(REFUSED_GOOGLE_KEY, { status: 400 })
          : Response.json({ success: true });
      }
      if (
        url.pathname.endsWith("/organizations") &&
        request.method === "POST"
      ) {
        created = true;
        return Response.json({
          organizationId: "org-created",
          name: "Practice team",
          slug: "practice-team",
          role: "owner",
          nextCall: {
            command: "stella auth login",
            instruction: "Continue setup",
          },
        });
      }
      if (url.pathname.endsWith("/set-active")) {
        return Response.json({ id: "org-created" });
      }
      if (url.pathname.endsWith("/get-session")) {
        return created
          ? Response.json(
              {
                code: "INTERNAL_SERVER_ERROR",
                message: "Session could not be read",
              },
              { status: 503 },
            )
          : Response.json({
              ...MEMBER_SESSION,
              session: {
                ...MEMBER_SESSION.session,
                activeOrganizationId: null,
              },
              user: { ...MEMBER_SESSION.user, detectedCountry: "CZ" },
            });
      }
      if (url.pathname.endsWith("/practice-jurisdictions")) {
        return Response.json({ success: true });
      }
      if (url.pathname.endsWith("/invite-member")) {
        return Response.json({
          id: "invitation-a",
          organizationId: "org-created",
          inviterId: MEMBER_SESSION.user.id,
          email: "colleague@example.test",
          role: "member",
          status: "pending",
          expiresAt: MEMBER_SESSION.session.expiresAt,
        });
      }
      throw new Error(
        `Unexpected onboarding request: ${request.method} ${url.pathname}`,
      );
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  await client.query(sessionOptions);
  client.setQueryData(nativeToolDeployAvailabilityOptions.queryKey, {
    unavailableNativeToolBackendSlugs: [],
  });
  const root = router.createRootRoute();
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/onboarding",
    component: OnboardingWizard,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/onboarding"] }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { appRouter, enrolments, ui, writes };
};

type WizardUi = Awaited<ReturnType<typeof openWizard>>["ui"];

/** Names the team and stops at the countries. */
const goToCountries = async (ui: WizardUi) => {
  fireEvent.change(
    await ui.findByPlaceholderText(messages.onboarding.orgNamePlaceholder),
    {
      target: { value: "Practice team" },
    },
  );
  fireEvent.click(
    ui.getByRole("button", { name: messages.onboarding.continue }),
  );
  await ui.findByRole("heading", {
    name: messages.onboarding.jurisdictionTitle,
  });
};

/** Keeps the suggested countries and stops at the AI. */
const goToAI = async (ui: WizardUi) => {
  await goToCountries(ui);
  fireEvent.click(
    ui.getByRole("button", { name: messages.onboarding.continue }),
  );
  await ui.findByRole("heading", { name: messages.onboarding.aiTitle });
};

const forward = (ui: WizardUi) => {
  const { common, onboarding } = messages;
  const actions = ui.queryAllByRole("button", {
    name: new RegExp(`^(?:${common.skip}|${onboarding.continue})$`, "u"),
  });
  expect(actions).toHaveLength(1);
  return actions.at(0)?.textContent;
};

const goOn = (ui: WizardUi, label: string) => {
  expect(forward(ui)).toBe(label);
  fireEvent.click(ui.getByRole("button", { name: label }));
};

const chooseAI = (ui: WizardUi, title: string) => {
  fireEvent.click(ui.getByRole("radio", { name: new RegExp(title, "u") }));
};

const typeKey = (ui: WizardUi, value: string) => {
  fireEvent.change(ui.getByLabelText(messages.organization.aiConfig.apiKey), {
    target: { value },
  });
};

/** Invites nobody and waits for the last step. */
const finish = async (ui: WizardUi) => {
  await ui.findByRole("heading", { name: messages.onboarding.inviteTitle });
  goOn(ui, messages.common.skip);
  await ui.findByRole("heading", { name: messages.onboarding.appsTitle });
};

test("the AI step has one way on: Skip until there is something to save, then Continue", async () => {
  const { common, onboarding, organization } = messages;
  const { enrolments, ui, writes } = await openWizard({
    validateKey: async () =>
      await Promise.resolve({ error: "Unknown key", valid: false }),
  });
  await goToAI(ui);
  // Nothing is chosen for the person.
  for (const radio of ui.getAllByRole("radio")) {
    expect(radio).toHaveProperty("checked", false);
  }
  expect(forward(ui)).toBe(common.skip);

  chooseAI(ui, onboarding.aiSubscription);
  expect(forward(ui)).toBe(onboarding.continue);
  chooseAI(ui, organization.aiConfig.apiKey);
  expect(forward(ui)).toBe(common.skip);
  typeKey(ui, "refused-key");
  goOn(ui, onboarding.continue);
  await ui.findByText("Unknown key");
  expect(forward(ui)).toBe(common.skip);
  // Another key is worth another check.
  typeKey(ui, "refused-key-2");
  expect(forward(ui)).toBe(onboarding.continue);
  typeKey(ui, "");

  goOn(ui, common.skip);
  await finish(ui);
  expect(enrolments).toEqual([]);
  expect(writes.filter(({ path }) => path.endsWith("/ai-config"))).toEqual([]);
});

test.each([
  { points: "at the key", code: undefined, describesKey: true },
  {
    points: "at another setting",
    code: PROVIDER_SETUP_ERROR_CODE.anthropicWorkspaceRequired,
    describesKey: false,
  },
])(
  "a refusal that points $points describes the key field: $describesKey",
  async ({ code, describesKey }) => {
    const { ui } = await openWizard({
      validateKey: async () =>
        await Promise.resolve({
          error: "Refused",
          valid: false,
          ...(code === undefined ? {} : { code }),
        }),
    });
    await goToAI(ui);
    chooseAI(ui, messages.organization.aiConfig.apiKey);
    typeKey(ui, "refused-key");
    goOn(ui, messages.onboarding.continue);
    const refusal = await ui.findByRole("alert");
    const key = ui.getByLabelText(messages.organization.aiConfig.apiKey);
    expect(key.getAttribute("aria-describedby")).toBe(
      describesKey ? refusal.id : null,
    );
    expect(key.getAttribute("aria-invalid")).toBe(String(describesKey));
    expect(refusal.id).not.toBe("");
  },
);

test.each([
  {
    refusal: "too many checks",
    status: 429,
    code: "rate_limited",
    shown: messages.errors.api.rateLimited,
  },
  {
    refusal: "a refusal without a code",
    status: 403,
    code: undefined,
    shown: messages.errors.api.forbidden,
  },
  {
    refusal: "settings the check does not take",
    status: 400,
    code: "ai_config_provider_invalid",
    shown: messages.errors.apiCodes.aiConfigProviderInvalid,
  },
  {
    refusal: "a failure of the check",
    status: 500,
    code: undefined,
    shown: messages.organization.aiConfig.keyNotChecked,
  },
])(
  "$refusal is said as such, not as a refused key, and the key can be checked again",
  async ({ code, shown, status }) => {
    let checks = 0;
    const { ui } = await openWizard({
      validateKey: async () => {
        checks += 1;
        return await Promise.resolve(
          checks === 1
            ? Response.json(
                {
                  message: "Not checked",
                  ...(code === undefined ? {} : { code }),
                },
                { status },
              )
            : { error: null, valid: true },
        );
      },
    });
    await goToAI(ui);
    chooseAI(ui, messages.organization.aiConfig.apiKey);
    typeKey(ui, "unchecked-key");
    goOn(ui, messages.onboarding.continue);
    expect((await ui.findByRole("alert")).textContent).toBe(shown);
    const key = ui.getByLabelText(messages.organization.aiConfig.apiKey);
    expect(key.getAttribute("aria-invalid")).not.toBe("true");
    goOn(ui, messages.onboarding.continue);
    await ui.findByRole("heading", { name: messages.onboarding.inviteTitle });
    expect(checks).toBe(2);
  },
);

test("the countries step skips once no country is left", async () => {
  const { ui } = await openWizard();
  await goToCountries(ui);
  expect(forward(ui)).toBe(messages.onboarding.continue);
  for (const country of ui.getAllByRole("button", { pressed: true })) {
    fireEvent.click(country);
  }
  goOn(ui, messages.common.skip);
  await ui.findByRole("heading", { name: messages.onboarding.aiTitle });
});

test("their own subscription is turned on once, for the person who chose it, as setup ends", async () => {
  const { enrolments, ui, writes } = await openWizard();
  await goToAI(ui);
  chooseAI(ui, messages.onboarding.aiSubscription);
  goOn(ui, messages.onboarding.continue);
  await ui.findByRole("heading", { name: messages.onboarding.inviteTitle });
  expect(enrolments).toEqual([]);
  await finish(ui);
  expect(enrolments).toEqual([
    { method: "PUT", path: `${ENROLMENT_PATH}local-agents` },
  ]);
  expect(writes.filter(({ path }) => path.endsWith("/ai-config"))).toEqual([]);
});

test("a subscription left for a key turns nothing on and saves the key", async () => {
  const { enrolments, ui, writes } = await openWizard();
  await goToAI(ui);
  chooseAI(ui, messages.onboarding.aiSubscription);
  goOn(ui, messages.onboarding.continue);
  await ui.findByRole("heading", { name: messages.onboarding.inviteTitle });
  fireEvent.click(ui.getByRole("button", { name: messages.common.back }));
  await ui.findByRole("heading", { name: messages.onboarding.aiTitle });
  chooseAI(ui, messages.organization.aiConfig.apiKey);
  typeKey(ui, "team-key");
  goOn(ui, messages.onboarding.continue);
  await finish(ui);
  expect(enrolments).toEqual([]);
  expect(
    writes.find(({ path }) => path.endsWith("/organization-settings/ai-config"))
      ?.body,
  ).toMatchObject({ providers: [{ apiKey: "team-key", provider: "google" }] });
});

test("a key refused as setup ends is explained in the provider's words", async () => {
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  const { ui } = await openWizard({ keySave: "refused" });
  await goToAI(ui);
  chooseAI(ui, messages.organization.aiConfig.apiKey);
  typeKey(ui, "team-key");
  goOn(ui, messages.onboarding.continue);
  await finish(ui);
  const { description } =
    notice.mock.calls
      .flat()
      .find(({ title }) => title === messages.onboarding.aiConfigFailed) ??
    panic("a notice about the key");
  const shown = render(
    <IntlProvider locale="en" messages={messages}>
      {description}
    </IntlProvider>,
  );
  expect(shown.getByRole("alert").textContent).toBe(
    refusedGoogleKeyText(messages.organization.aiConfig.providerKeyInvalid),
  );
});

test("a switch that fails does not hold setup up and says where to find it", async () => {
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  const { enrolments, ui } = await openWizard({ enrolment: "refused" });
  await goToAI(ui);
  chooseAI(ui, messages.onboarding.aiSubscription);
  goOn(ui, messages.onboarding.continue);
  await finish(ui);
  expect(enrolments).toHaveLength(1);
  const { betaLocalAgents } = messages.settings.account;
  expect(notice.mock.calls.flat()).toContainEqual(
    expect.objectContaining({
      title: messages.onboarding.aiSubscriptionFailed
        .replace("{page}", () => messages.common.profile)
        .replace("{feature}", () => betaLocalAgents),
    }),
  );
});

test("a check that ends after the person took their subscription does not answer for them", async () => {
  const { promise, resolve } = Promise.withResolvers<{
    error: string | null;
    valid: boolean;
  }>();
  const { ui } = await openWizard({ validateKey: async () => await promise });
  await goToAI(ui);
  chooseAI(ui, messages.organization.aiConfig.apiKey);
  typeKey(ui, "slow-key");
  goOn(ui, messages.onboarding.continue);
  chooseAI(ui, messages.onboarding.aiSubscription);
  await act(async () => {
    resolve({ error: null, valid: true });
    await promise;
    await drainReactScheduler();
  });
  ui.getByRole("heading", { name: messages.onboarding.aiTitle });
  expect(forward(ui)).toBe(messages.onboarding.continue);
});

test("a failed post-create refresh preserves configuration submission and reaches recovery once", async () => {
  const notice = spyOn(stellaToast, "add").mockImplementation(() => "notice");
  const { appRouter, ui, writes } = await openWizard();
  try {
    await goToAI(ui);
    goOn(ui, messages.common.skip);
    await ui.findByRole("heading", { name: messages.onboarding.inviteTitle });
    // The picture names the person, not only "You".
    ui.getByText(MEMBER_SESSION.user.name);
    ui.getByText(messages.common.you);
    fireEvent.change(ui.getByPlaceholderText("colleague@example.com"), {
      target: { value: "colleague@example.test" },
    });
    fireEvent.click(
      ui.getByRole("button", { name: messages.onboarding.continue }),
    );
    await ui.findByRole("heading", { name: messages.onboarding.appsTitle });
    await waitFor(() => expect(notice).toHaveBeenCalledTimes(1));
    expect(
      writes.filter(({ path }) => path.endsWith("/organizations")),
    ).toHaveLength(1);
    expect(
      writes.find(({ path }) => path.endsWith("/practice-jurisdictions"))?.body,
    ).toEqual({
      add: ["CZ"],
      remove: [],
    });
    expect(
      writes.find(({ path }) => path.endsWith("/invite-member"))?.body,
    ).toMatchObject({
      email: "colleague@example.test",
      role: "member",
    });
    expect(
      ui.queryByPlaceholderText(messages.onboarding.orgNamePlaceholder),
    ).toBeNull();
    expect(appRouter.state.location.pathname).toBe("/onboarding");
    expect(notice).toHaveBeenCalledTimes(1);
  } finally {
    notice.mockRestore();
  }
});
