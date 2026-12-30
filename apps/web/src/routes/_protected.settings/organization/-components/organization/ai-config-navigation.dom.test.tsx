import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import { ok } from "node:assert";

import {
  BYOK_DEFAULT_MODELS,
  DECISION_MODEL_CATALOG,
  DECISION_MODEL_PROVIDERS,
  MODEL_OVERRIDE_GROUPS,
} from "@stll/ai-catalog";
import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import type { SafeErrorBody } from "@stll/api-contract/handler-refusal";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import {
  ABSENT_AI_CONFIG_REVISION,
  UNREADABLE_AI_CONFIG_REVISION,
} from "@stll/api-contract/organization-ai-config";
import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import { isDisabledControl } from "@/__fixtures__/disabled-control";
import {
  REFUSED_GOOGLE_KEY,
  refusedGoogleKeyText,
} from "@/__fixtures__/provider-refusal";
import { getModelOptionsForRole } from "@/components/ai-config-role-models.logic";
import messages from "@/i18n/langs/en.json";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";

// One row per model role, plus the decision row.
const MODE_ROW_COUNT = MODEL_OVERRIDE_GROUPS.length + 1;

GlobalRegistrator.register({
  url: "http://localhost:3000/admin",
});
// happy-dom omits the legacy browser commands the EditContext polyfill wraps.
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandSupported: () => false,
  queryCommandState: () => false,
  queryCommandValue: () => "",
});
const originalFetch = globalThis.fetch;
const requests: {
  method: string;
  url: string;
  body: string;
  headers: Headers;
}[] = [];
/** The saved AI-config body; the assertions only read the model overrides. */
type SettingsWrite = { overrideModels: unknown };
let settingsFailure:
  | (Pick<SafeErrorBody, "message" | "providerRefusals"> & { code: string })
  | undefined;
/** What another admin stores just before the next save arrives. */
let storedMeanwhile: OrganizationAIConfig | undefined;
let reflectProviderOrder = false;
let previewBarrier: Promise<void> | undefined;
let previewDefaults: OrganizationAIConfig["defaultModels"] | undefined;
const previewRequests: { providers: unknown }[] = [];
const ORGANIZATION = "byok-navigation-fixture";
let sessionOrganization = ORGANIZATION;
/** The organizations named by the writes the server refused to run. */
const refusedWrites: string[] = [];
let auxiliaryFailure: { path: string; message: string } | undefined;
let organizationSettings = {
  aiInstructions: "",
  aiInstructionsMaxLength: 3000,
  promptCachingEnabled: false,
  documentProcessingMode: "off",
  memoryExtractionEnabled: false,
  declaredFeatureIds: [],
  capabilities: {},
  deploymentFeatures: {},
};
const GOOGLE_KEY = `AIza${"a".repeat(31)}1234`;
const GOOGLE_DEFAULTS = {
  chat: { provider: "google", modelId: "gemini-4-hydrogen" },
  fast: { provider: "google", modelId: "gemini-4-hydrogen" },
  reasoning: { provider: "google", modelId: "gemini-4-neon" },
  pdf: { provider: "google", modelId: "gemini-4-hydrogen" },
  browse: { provider: "google", modelId: "gemini-4-hydrogen" },
} satisfies OrganizationAIConfig["defaultModels"];
const ANTHROPIC_DEFAULTS = {
  chat: { provider: "anthropic", modelId: "claude-opus-5-5" },
  fast: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
  reasoning: { provider: "anthropic", modelId: "claude-opus-5-5" },
  pdf: { provider: "anthropic", modelId: "claude-opus-5-5" },
  browse: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
} satisfies OrganizationAIConfig["defaultModels"];
const OPENROUTER_DEFAULTS = {
  chat: { provider: "openrouter", modelId: "openai/gpt-6.2-sol" },
  fast: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.6" },
  reasoning: { provider: "openrouter", modelId: "openai/gpt-6.2-sol" },
  pdf: { provider: "openrouter", modelId: "google/gemini-3.8-flash" },
  browse: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.6" },
} satisfies OrganizationAIConfig["defaultModels"];
const EMPTY_DEFAULTS = {
  chat: null,
  fast: null,
  reasoning: null,
  pdf: null,
  browse: null,
} satisfies OrganizationAIConfig["defaultModels"];
const previewDefaultsFixture = (fixtureKey: string) => {
  switch (fixtureKey) {
    case '["anthropic"]':
      return ANTHROPIC_DEFAULTS;
    case '["google"]':
    case '["google","anthropic"]':
    case '["anthropic","google"]':
      return GOOGLE_DEFAULTS;
    case "[]":
      return EMPTY_DEFAULTS;
    default:
      return panic(`Missing defaults preview fixture: ${fixtureKey}`);
  }
};
const providerDefaultsFixture = (provider: unknown) => {
  switch (provider) {
    case "google":
      return GOOGLE_DEFAULTS;
    case "anthropic":
      return ANTHROPIC_DEFAULTS;
    default:
      return panic("Missing provider defaults fixture");
  }
};
const config = {
  revision: ABSENT_AI_CONFIG_REVISION,
  configured: false,
  defaultModels: EMPTY_DEFAULTS,
  providerDefaultModels: [],
  instanceProvisioned: false,
  decisionInstanceProvisioned: false,
  verificationDecisionModel: { enabled: false, available: false },
  lawSuggestions: {
    enabled: false,
    available: false,
    writer: null,
    usedUpToday: null,
  },
} satisfies OrganizationAIConfig;
const savedConfig = {
  revision: "saved-revision",
  configured: true,
  defaultModels: GOOGLE_DEFAULTS,
  providerDefaultModels: [
    { provider: "google", defaultModels: GOOGLE_DEFAULTS },
  ],
  instanceProvisioned: false,
  decisionInstanceProvisioned: false,
  verificationDecisionModel: { enabled: false, available: false },
  lawSuggestions: {
    enabled: false,
    available: false,
    writer: null,
    usedUpToday: null,
  },
  providers: [
    { provider: "google", apiKeyMasked: "AIza****1234", region: "global" },
  ],
  overrideModels: {
    chat: {
      provider: "google",
      modelId: BYOK_DEFAULT_MODELS.google.chat.modelId,
    },
    fast: {
      provider: "google",
      modelId: BYOK_DEFAULT_MODELS.google.fast.modelId,
    },
    reasoning: {
      provider: "google",
      modelId: BYOK_DEFAULT_MODELS.google.reasoning.modelId,
    },
    pdf: {
      provider: "google",
      modelId: BYOK_DEFAULT_MODELS.google.pdf.modelId,
    },
    browse: {
      provider: "google",
      modelId: BYOK_DEFAULT_MODELS.google.browse.modelId,
    },
  },
  decision: null,
} satisfies OrganizationAIConfig;
let responseConfig: OrganizationAIConfig = savedConfig;
let readerConfig:
  | { configured: false; platformFallback: boolean }
  | { configured: true; apiKeyMasked: string; platformFallback: boolean } = {
  configured: false,
  platformFallback: true,
};
const NO_DEEPL_KEY = { configured: false };
const STORED_DEEPL_KEY = {
  configured: true,
  apiKeyMasked: "0000****0:fx",
  tier: "free",
};
let deeplConfig: typeof NO_DEEPL_KEY | typeof STORED_DEEPL_KEY = NO_DEEPL_KEY;
let availabilityBarrier: Promise<void> | undefined;
let aiAvailability: OrganizationAIAvailability = aiAvailableResponse();
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    let body = "";
    if (init?.body !== undefined) {
      body = await new Response(init.body).text();
    } else if (input instanceof Request) {
      body = await input.clone().text();
    }
    const pathname = new URL(url, "http://localhost:3000").pathname;
    if (pathname.endsWith("/ai-config/defaults-preview")) {
      const previewRequest: unknown = JSON.parse(body);
      if (
        typeof previewRequest !== "object" ||
        previewRequest === null ||
        !("providers" in previewRequest) ||
        !Array.isArray(previewRequest.providers)
      ) {
        return panic("Expected defaults preview provider list");
      }
      previewRequests.push({ providers: previewRequest.providers });
      await previewBarrier;
      const fixtureKey = JSON.stringify(previewRequest.providers);
      const defaultModels = previewDefaultsFixture(fixtureKey);
      return Response.json({
        defaultModels: previewDefaults ?? defaultModels,
        providerDefaultModels: previewRequest.providers.map((provider) => ({
          provider,
          defaultModels: providerDefaultsFixture(provider),
        })),
      });
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const pageOrganization = headers.get(PAGE_ORGANIZATION_HEADER);
    if (
      method !== "GET" &&
      pageOrganization !== null &&
      pageOrganization !== sessionOrganization
    ) {
      refusedWrites.push(pageOrganization);
      return Response.json(
        {
          code: PAGE_MEMBER_CHANGED_CODE,
          message: "Another organization is open",
        },
        {
          status: 412,
          headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
        },
      );
    }
    requests.push({ method, url, body, headers });
    if (pathname.endsWith("/auth/get-session")) {
      return Response.json({
        session: { userId: "user", activeOrganizationId: sessionOrganization },
        user: { id: "user", email: "admin@example.test", name: "Admin" },
      });
    }
    if (pathname.endsWith("/auth/organization/get-active-member-role")) {
      return Response.json({ role: "admin" });
    }
    if (
      auxiliaryFailure &&
      pathname.endsWith(auxiliaryFailure.path) &&
      method !== "GET"
    ) {
      return Response.json(
        {
          code: "settings_validation_failed",
          message: auxiliaryFailure.message,
        },
        { status: 400 },
      );
    }
    if (pathname.endsWith("/ai-availability")) {
      await availabilityBarrier;
      return Response.json(aiAvailability);
    }
    if (pathname.endsWith("/deepl-config")) {
      return Response.json(deeplConfig);
    }
    if (pathname.endsWith("/web-search-config")) {
      return Response.json({
        search: { configured: false, platformFallback: true },
        fetch: readerConfig,
      });
    }
    if (pathname.endsWith("/deepl") || pathname.endsWith("/web-search-key")) {
      return Response.json({ configured: true });
    }
    if (pathname.endsWith("/organization-settings")) {
      if (method === "POST") {
        organizationSettings = { ...organizationSettings, ...JSON.parse(body) };
      }
      return Response.json(organizationSettings);
    }
    if (url.includes("organization-settings/ai-config")) {
      if (
        settingsFailure !== undefined &&
        (method === "POST" || method === "DELETE")
      ) {
        return Response.json(settingsFailure, { status: 400 });
      }
      if (storedMeanwhile !== undefined) {
        responseConfig = storedMeanwhile;
        storedMeanwhile = undefined;
        return Response.json(
          { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Refused" },
          { status: 409 },
        );
      }
      const configuredResponse = responseConfig;
      if (
        reflectProviderOrder &&
        method === "POST" &&
        configuredResponse.configured
      ) {
        const configurationRequest: unknown = JSON.parse(body);
        if (
          typeof configurationRequest !== "object" ||
          configurationRequest === null ||
          !("providers" in configurationRequest) ||
          !Array.isArray(configurationRequest.providers)
        ) {
          panic("Expected provider configuration request");
        }
        return Response.json({
          ...configuredResponse,
          providers: configurationRequest.providers.map(
            (candidate: unknown) => {
              if (
                typeof candidate !== "object" ||
                candidate === null ||
                !("provider" in candidate)
              ) {
                panic("Expected provider input");
              }
              return (
                configuredResponse.providers.find(
                  ({ provider }) => provider === candidate.provider,
                ) ?? panic("Provider response fixture missing")
              );
            },
          ),
        });
      }
      return Response.json(responseConfig);
    }
    return Response.json({ models: [] });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, useState } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { QueryClient, QueryClientProvider, notifyManager } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AIConfigForm } = await import("./ai-config-card");
const { DEEPL_KEY, WEB_SEARCH_KEYS } =
  await import("./other-services-section.pending");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { setPageHost } = await import("@/lib/account/page-document");
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  stellaToast.dismiss();
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  setPageHost(null);
  requests.length = 0;
  refusedWrites.length = 0;
  settingsFailure = undefined;
  auxiliaryFailure = undefined;
  sessionOrganization = ORGANIZATION;
  organizationSettings = {
    aiInstructions: "",
    aiInstructionsMaxLength: 3000,
    promptCachingEnabled: false,
    documentProcessingMode: "off",
    memoryExtractionEnabled: false,
    declaredFeatureIds: [],
    capabilities: {},
    deploymentFeatures: {},
  };
  storedMeanwhile = undefined;
  reflectProviderOrder = false;
  previewBarrier = undefined;
  availabilityBarrier = undefined;
  previewDefaults = undefined;
  previewRequests.length = 0;
  responseConfig = savedConfig;
  readerConfig = { configured: false, platformFallback: true };
  deeplConfig = NO_DEEPL_KEY;
  aiAvailability = aiAvailableResponse();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  cleanup();
  await act(async () => await Promise.resolve());
  await unregisterDomEnvironment();
});

type AIConfigReadState = Parameters<typeof AIConfigForm>[0]["readState"];

const mount = async (
  initialConfig: OrganizationAIConfig = config,
  initialReadState?: AIConfigReadState,
) => {
  const readState: AIConfigReadState = initialReadState ?? {
    status: "ready",
    config: initialConfig,
  };
  responseConfig = {
    ...savedConfig,
    overrideModels: initialConfig.configured
      ? initialConfig.overrideModels
      : null,
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  // The session read claims the page for its member.
  setPageHost(testPageHost());
  await client.query(sessionOptions);
  const SettingsRoute = () => {
    const [currentReadState, setReadState] = useState(readState);
    const formReadState =
      currentReadState.status === "unreadable"
        ? ({
            status: "unreadable",
            onRetry: () => {
              currentReadState.onRetry();
              setReadState({ status: "ready", config: initialConfig });
            },
          } as const)
        : currentReadState;
    return (
      <AIConfigForm readState={formReadState} organizationId={ORGANIZATION} />
    );
  };
  const root = router.createRootRoute({ component: router.Outlet });
  const settings = router.createRoute({
    getParentRoute: () => root,
    path: "/settings/organization",
    component: SettingsRoute,
  });
  const destination = router.createRoute({
    getParentRoute: () => root,
    path: "/settings",
    component: () => <p>{messages.common.done}</p>,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/settings/organization"],
    }),
    isServer: false,
    routeTree: root.addChildren([settings, destination]),
  });
  await appRouter.load();
  await act(async () =>
    render(
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: ORGANIZATION,
            id: "user",
            email: "admin@example.test",
            image: null,
            name: "Admin",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <PendingTextIntlScope formattingLocale="en">
              <FormattingProvider locale="en" timeZone="UTC">
                <ToastProvider closeLabel="Close notification">
                  <router.RouterProvider router={appRouter} />
                </ToastProvider>
              </FormattingProvider>
            </PendingTextIntlScope>
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    ),
  );
  if (readState.status === "unreadable") {
    await screen.findByText(messages.common.somethingWentWrong);
  } else if (initialConfig.configured) {
    await screen.findAllByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    });
  } else {
    // An organization without keys starts with no rows; the scenarios below
    // begin from the first row an admin adds.
    const addProvider = await screen.findByRole("button", {
      name: messages.organization.aiConfig.ownProvider,
    });
    await act(async () => fireEvent.click(addProvider));
    fireEvent.click(screen.getByRole("button", { name: "Google" }));
    await waitFor(() =>
      expect(
        providerQueries().getByLabelText(messages.organization.aiConfig.apiKey),
      ).toBeDefined(),
    );
  }
  const instructions = await screen.findByRole("button", {
    name: new RegExp(`${messages.organization.aiInstructions.title} .+`, "u"),
  });
  expect(instructions.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(instructions);
  for (const name of [
    messages.settings.organization.promptCaching.title,
    messages.settings.organization.documentProcessing.title,
    messages.settings.organization.memoryExtraction.title,
  ]) {
    const rule = screen.queryByRole("button", {
      name: new RegExp(`${name} .+`, "u"),
    });
    if (rule) {
      fireEvent.click(rule);
    }
  }
  await screen.findByRole("switch", {
    name: messages.settings.organization.promptCaching.title,
  });
  // Every service's stored key is read: each row offers its key.
  for (const service of SERVICES) {
    if (service === "Jina" && !readerConfig.platformFallback) {
      await screen.findByText(messages.settings.organization.aiPage.readPages);
      continue;
    }
    if (service !== "DeepL" || deeplConfig.configured) {
      const status = {
        DeepL: messages.common.connected,
        Tavily: messages.settings.organization.aiPage.viaStella,
        Jina: messages.settings.organization.aiPage.keyless,
      }[service];
      const details = await serviceRow(service).findByRole("button", {
        name: status,
      });
      expect(details.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(details);
    }
    await serviceRow(service).findByRole("button", {
      name:
        service === "DeepL" && deeplConfig.configured
          ? messages.organization.aiConfig.replaceKey
          : messages.settings.organization.aiPage.addKey,
    });
  }
  return appRouter;
};
const modelPickerQueries = () =>
  within(
    screen.getByRole("group", {
      name: messages.organization.aiConfig.modelsPanel,
    }),
  );
const providerQueries = () => {
  const section = screen
    .getByRole("heading", {
      name: messages.organization.aiConfig.yourAI,
    })
    .closest("section");
  if (section === null) {
    panic("Provider section must be present");
  }
  return within(section);
};
const unreadableRecoveryQueries = () => {
  const recovery = screen.getByText(
    messages.common.somethingWentWrong,
  ).parentElement;
  if (recovery === null) {
    panic("Unreadable AI recovery controls must be present");
  }
  return within(recovery);
};
const settingsSectionQueries = (title: string) => {
  // An on/off setting is a row named by its title, not a heading.
  const heading =
    screen.queryByRole("heading", { name: title }) ??
    screen.queryByRole("switch", { name: title }) ??
    screen.getByRole("checkbox", { name: title });
  // A settings section's heading sits in its header, above the surface its
  // controls are on, so the section is the group around both.
  const section =
    heading.tagName === "H3"
      ? heading.parentElement?.parentElement
      : (heading.closest('[data-slot="settings-row"]') ??
        heading.closest('[data-slot="list-group"]') ??
        heading.parentElement);
  if (!(section instanceof HTMLElement)) {
    panic("Settings section must contain its heading");
  }
  return within(section);
};

const SERVICES = [
  DEEPL_KEY.name,
  WEB_SEARCH_KEYS.search.name,
  WEB_SEARCH_KEYS.fetch.name,
] as const;
type Service = (typeof SERVICES)[number];

const serviceRow = (service: Service) => {
  const row = screen.getByText(service).closest('[data-slot="settings-row"]');
  if (!(row instanceof HTMLElement)) {
    panic("Each service must be a settings row");
  }
  return within(row);
};
const serviceKeyField = (service: Service) =>
  serviceRow(service).getByLabelText(messages.organization.aiConfig.apiKey);
/** Opens a service's key field and types a key into it. */
const typeServiceKey = (service: Service, apiKey: string) => {
  fireEvent.click(
    serviceRow(service).getByRole("button", {
      name: messages.settings.organization.aiPage.addKey,
    }),
  );
  fireEvent.change(serviceKeyField(service), { target: { value: apiKey } });
};
/** The key's field is closed and the row offers the stored state again. */
const expectServiceKeySettled = (service: Service) => {
  expect(
    serviceRow(service).queryByLabelText(messages.organization.aiConfig.apiKey),
  ).toBeNull();
  expect(
    serviceRow(service).getByRole("button", {
      name: messages.settings.organization.aiPage.addKey,
    }),
  ).toBeDefined();
};

const pageSave = () =>
  screen.queryByRole("button", { name: messages.common.saveChanges });

const toastTitles = () =>
  [...document.querySelectorAll('[data-slot="toast-title"]')].map(
    (node) => node.textContent,
  );

const writes = () =>
  requests.filter(({ method }) => method === "POST" || method === "DELETE");
const savePage = () =>
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
const dirtyKey = () =>
  fireEvent.change(
    providerQueries().getByLabelText(messages.organization.aiConfig.apiKey),
    {
      target: { value: GOOGLE_KEY },
    },
  );

test("leaving AI provider settings with a dirty key prompts before navigation", async () => {
  const appRouter = await mount();
  dirtyKey();
  expect(
    providerQueries().getByText(messages.common.unsavedChanges),
  ).toBeDefined();
  await act(async () => {
    void appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByRole("alertdialog")).toBeDefined();
  expect(
    screen.getByText(messages.common.leaveUnsavedDescription),
  ).toBeDefined();
  expect(appRouter.state.location.pathname).toBe("/settings/organization");
});

test("organization instruction edits block navigation before the editor debounce interval", async () => {
  const appRouter = await mount();
  await waitFor(() =>
    expect(document.querySelector(".md-editor") === null).toBe(false),
  );
  const element = document.querySelector(".md-editor");
  if (!(element instanceof HTMLElement) || !("editContext" in element)) {
    panic("Expected the mounted instructions EditContext");
  }
  const context = element.editContext;
  if (
    !(context instanceof EventTarget) ||
    !("text" in context) ||
    typeof context.text !== "string"
  ) {
    panic("Expected the instructions source");
  }
  const priorLength = context.text.length;
  const text = "Use numbered paragraphs.";
  act(() => {
    context.dispatchEvent(
      Object.assign(new Event("textupdate"), {
        text,
        updateRangeStart: 0,
        updateRangeEnd: priorLength,
        selectionStart: text.length,
        selectionEnd: text.length,
      }),
    );
  });
  expect(hasUnsavedWork()).toBe(true);
  await act(async () => {
    void appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByRole("alertdialog")).toBeDefined();
  expect(appRouter.state.location.pathname).toBe("/settings/organization");
  expect(writes()).toEqual([]);
});

test("clearing organization instructions declares its settings capability", async () => {
  organizationSettings = {
    ...organizationSettings,
    aiInstructions: "Řiďte se českým právem.",
  };
  await mount();
  const controls = within(
    screen.getByRole("region", {
      name: messages.organization.aiInstructions.title,
    }),
  );
  fireEvent.click(
    controls.getByRole("button", { name: messages.common.remove }),
  );
  fireEvent.click(controls.getByRole("button", { name: messages.common.save }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  const write =
    writes().at(0) ?? panic("Instruction save did not send a request");
  expect(JSON.parse(write.body)).toEqual({ aiInstructions: "" });
  expect(write.headers.get(CAPABILITY_REQUEST_HEADER)).toBe(
    "organization-settings.update",
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

test("instruction refetches preserve drafts and compare edits with the latest saved instructions", async () => {
  const original = "Use numbered paragraphs.";
  const updated = "Use short paragraphs.";
  const draft = "Use bulleted lists.";
  organizationSettings = {
    ...organizationSettings,
    aiInstructions: original,
  };
  await mount();
  const save = () =>
    screen.queryByRole("button", { name: messages.common.save });
  await waitFor(() =>
    expect(document.querySelector(".md-editor") === null).toBe(false),
  );
  const element = document.querySelector(".md-editor");
  if (!(element instanceof HTMLElement) || !("editContext" in element)) {
    panic("Expected the mounted instructions EditContext");
  }
  const context = element.editContext;
  if (
    !(context instanceof EventTarget) ||
    !("text" in context) ||
    typeof context.text !== "string"
  ) {
    panic("Expected the instructions source");
  }
  const replace = (text: string) => {
    act(() => {
      context.dispatchEvent(
        Object.assign(new Event("textupdate"), {
          text,
          updateRangeStart: 0,
          updateRangeEnd:
            typeof context.text === "string"
              ? context.text.length
              : panic("Expected the instructions source"),
          selectionStart: text.length,
          selectionEnd: text.length,
        }),
      );
    });
  };
  expect(context.text).toBe(original);
  expect(save()).toBeNull();
  replace(draft);
  expect(hasUnsavedWork()).toBe(true);
  organizationSettings = { ...organizationSettings, aiInstructions: updated };
  const client = clients.at(-1) ?? panic("Expected the mounted query client");
  await act(async () => {
    await client.refetchQueries(
      organizationSettingsOptions({
        organizationId: ORGANIZATION,
        userId: "user",
      }),
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(context.text).toBe(draft);
  replace(original);
  await waitFor(() => expect(hasUnsavedWork()).toBe(true));
  const enabledSave = save();
  ok(enabledSave !== null);
  expect(isDisabledControl(enabledSave)).toBe(false);
  replace(updated);
  expect(hasUnsavedWork()).toBe(false);
  expect(save()).toBeNull();
  expect(writes()).toEqual([]);
});

test("leaving clean AI provider settings proceeds without a prompt", async () => {
  const appRouter = await mount();
  expect(hasUnsavedWork()).toBe(false);
  await act(async () => {
    await appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByText(messages.common.done)).toBeDefined();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("the page's save names the changes it covers, not the texts saved on their own", async () => {
  await mount();
  const covered = () =>
    document.querySelector('[data-slot="settings-save-bar"] [role="status"]')
      ?.textContent;
  expect(covered()).toBeUndefined();
  dirtyKey();
  typeServiceKey("DeepL", "fixture-deepl-key");
  const unsaved = messages.settings.organization.aiPage.unsavedSections;
  expect(covered()).toBe(
    unsaved.replace(
      "{sections}",
      () => `${messages.organization.aiConfig.yourAI} and DeepL`,
    ),
  );
});

test("the page's save says it is saving until all of it has ended", async () => {
  await mount();
  const told: (string | undefined)[] = [];
  const status = () =>
    document.querySelector('[data-slot="settings-save-bar"] [role="status"]')
      ?.textContent;
  dirtyKey();
  const watching = new MutationObserver(() => {
    told.push(status());
  });
  watching.observe(document.body, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  await waitFor(() => expect(status()).toBeUndefined());
  watching.disconnect();
  // The saved providers leave the list first; the bar never names nothing.
  expect(told).toContain(messages.common.saving);
  expect(
    told.filter(
      (text) => text !== undefined && text !== messages.common.saving,
    ),
  ).toEqual([]);
});

test("a save refused over another admin's provider keeps the typed key and sends both on the next", async () => {
  await mount();
  dirtyKey();
  storedMeanwhile = {
    ...savedConfig,
    revision: "other-admin-revision",
    defaultModels: ANTHROPIC_DEFAULTS,
    providerDefaultModels: [
      { provider: "anthropic", defaultModels: ANTHROPIC_DEFAULTS },
    ],
    providers: [
      {
        provider: "anthropic",
        apiKeyMasked: "sk-ant-****5678",
        region: "global",
      },
    ],
    overrideModels: null,
  };
  savePage();

  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();
  expect(
    providerQueries().getByLabelText<HTMLInputElement>(
      messages.organization.aiConfig.apiKey,
    ).value,
  ).toBe(GOOGLE_KEY);
  expect(providerQueries().getByText(/sk-ant-\*+5678/u)).toBeDefined();
  expect(hasUnsavedWork()).toBe(true);

  savePage();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes().map(({ body }): unknown => JSON.parse(body))).toEqual([
    expect.objectContaining({ revision: ABSENT_AI_CONFIG_REVISION }),
    expect.objectContaining({
      revision: "other-admin-revision",
      providers: [
        { provider: "anthropic", region: "global" },
        { provider: "google", region: "global", apiKey: GOOGLE_KEY },
      ],
    }),
  ]);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

test("a save refused over another admin's decision key keeps it with its region", async () => {
  const decision = {
    provider: "openai",
    modelId: "first-model",
    region: "eu",
    apiKeyMasked: "****",
    apiKeyId: "first-id",
  } as const;
  const stored = { ...savedConfig, overrideModels: null, decision };
  await mount(stored);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(
        `${messages.organization.aiConfig.modelsByTask} [1-9] changed`,
        "u",
      ),
    }),
  );
  const modelField = within(decisionRow()).getByLabelText(
    messages.organization.aiConfig.modelForRole.replace(
      "{role}",
      () => messages.organization.aiConfig.decision.label,
    ),
  );
  fireEvent.change(modelField, { target: { value: "my-model" } });
  fireEvent.keyDown(modelField, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "my-model" }));
  storedMeanwhile = {
    ...stored,
    revision: "other-admin-revision",
    decision: { ...decision, region: "global", apiKeyId: "their-id" },
  };
  savePage();
  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();

  savePage();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(JSON.parse(writes().at(1)?.body ?? "null")).toMatchObject({
    revision: "other-admin-revision",
    decision: { provider: "openai", region: "global", modelId: "my-model" },
  });
});

test("saving the key clears the navigation prompt", async () => {
  const appRouter = await mount();
  dirtyKey();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(screen.getByText("AIza****1234")).toBeDefined();
  expect(
    providerQueries().queryByLabelText(messages.organization.aiConfig.apiKey),
  ).toBeNull();
  expect(document.body.innerHTML).not.toContain(GOOGLE_KEY);
  const savedWrites = requests.filter(
    ({ method }) => method === "POST" || method === "DELETE",
  );
  expect(savedWrites).toHaveLength(1);
  expect(savedWrites.at(0)?.method).toBe("POST");
  expect(savedWrites.at(0)?.body).toContain(
    `"providers":${JSON.stringify([{ provider: "google", apiKey: GOOGLE_KEY, region: "global" }])}`,
  );
  expect(
    requests.some(
      (request) =>
        request.method === "POST" &&
        request.url.includes("organization-settings/ai-config"),
    ),
  ).toBe(true);
  expect(hasUnsavedWork()).toBe(false);
  await act(async () => {
    await appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByText(messages.common.done)).toBeDefined();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("cancelling the leave prompt retains the edited key and settings route", async () => {
  const appRouter = await mount();
  dirtyKey();
  await act(async () => {
    void appRouter.navigate({ to: "/settings" });
  });
  const dialog = await screen.findByRole("alertdialog");
  expect(Object.hasOwn(dialog.dataset, "open")).toBe(true);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.goBackToEditing }),
    );
  });
  await waitFor(() =>
    expect(Object.hasOwn(dialog.dataset, "open")).toBe(false),
  );
  expect(appRouter.state.location.pathname).toBe("/settings/organization");
  expect(
    providerQueries().getByLabelText(messages.organization.aiConfig.apiKey),
  ).toHaveProperty("value", GOOGLE_KEY);
  expect(hasUnsavedWork()).toBe(true);
});

test("clearing a draft workspace ID back to absent clears row dirty state and the leave prompt", async () => {
  const appRouter = await mount();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.addProvider,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
  const input = providerQueries()
    .getAllByLabelText(messages.organization.aiConfig.apiKey)
    .at(1);
  if (input === undefined) {
    panic("Anthropic draft key input must be present");
  }
  fireEvent.change(input, { target: { value: "sk-ant-usr-fixture" } });
  const workspace = screen.getByLabelText(
    messages.organization.aiConfig.anthropicWorkspaceId,
  );
  fireEvent.change(workspace, { target: { value: "wrkspc_fixture" } });
  fireEvent.change(input, { target: { value: "" } });
  expect(
    providerQueries().getByText(messages.common.unsavedChanges),
  ).toBeDefined();
  expect(hasUnsavedWork()).toBe(true);
  fireEvent.change(workspace, { target: { value: "" } });
  expect(screen.queryByText(messages.common.unsavedChanges)).toBeNull();
  expect(hasUnsavedWork()).toBe(false);
  expect(
    requests.filter(({ method }) => method === "POST" || method === "DELETE"),
  ).toEqual([]);
  await act(async () => {
    await appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByText(messages.common.done)).toBeDefined();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("Models by task gives each role its own provider and model controls", async () => {
  const defaults = {
    ...savedConfig,
    overrideModels: null,
  } satisfies OrganizationAIConfig;
  responseConfig = defaults;
  await mount(defaults);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const { roles, modelForRole, providerForRole } =
    messages.organization.aiConfig;
  const picker = modelPickerQueries();
  const controls = [roles.chat, roles.fast].flatMap((role) => {
    const row = within(picker.getByRole("group", { name: role }));
    return [providerForRole, modelForRole].map((label) =>
      row.getByRole("combobox", { name: label.replace("{role}", () => role) }),
    );
  });
  const ids = controls.map((control) => control.id);
  expect(ids).not.toContain("");
  expect(new Set(ids).size).toBe(controls.length);
  for (const control of controls) {
    expect(document.querySelectorAll(`[id="${control.id}"]`)).toHaveLength(1);
  }
});

test("Advanced shows catalog defaults, saves only explicit overrides and resets them", async () => {
  const defaults = {
    ...savedConfig,
    overrideModels: null,
  } satisfies OrganizationAIConfig;
  responseConfig = defaults;
  await mount(defaults);
  const advanced = screen.getByRole("button", {
    name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
  });
  expect(advanced.getAttribute("aria-expanded")).toBe("false");
  expect(
    screen.queryByText(messages.organization.aiConfig.modelsPanel),
  ).toBeNull();
  expect(screen.queryByText(messages.common.custom)).toBeNull();
  fireEvent.click(advanced);
  const modelLabel = messages.organization.aiConfig.modelForRole.replace(
    "{role}",
    () => messages.organization.aiConfig.roles.chat,
  );
  const model = await screen.findByLabelText(modelLabel);
  expect(model).toHaveProperty(
    "value",
    BYOK_DEFAULT_MODELS.google.chat.modelId,
  );
  expect(
    modelPickerQueries()
      .getAllByRole("group")
      .filter((row) =>
        row.textContent.includes(messages.organization.aiConfig.usingDefaults),
      ),
  ).toHaveLength(MODE_ROW_COUNT);
  expect(
    screen.getByText(messages.organization.aiConfig.defaultRationale.chat),
  ).toBeDefined();
  const overrideId = getModelOptionsForRole({
    source: { provider: "google" },
    role: "chat",
  }).find((modelId) => modelId !== BYOK_DEFAULT_MODELS.google.chat.modelId);
  if (overrideId === undefined) {
    panic("Google chat must offer an alternate model");
  }
  act(() => model.focus());
  fireEvent.change(model, { target: { value: overrideId } });
  fireEvent.keyDown(model, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: overrideId }));
  expect(hasUnsavedWork()).toBe(true);
  fireEvent.click(advanced);
  expect(hasUnsavedWork()).toBe(true);
  fireEvent.click(advanced);
  responseConfig = {
    ...defaults,
    overrideModels: { chat: { provider: "google", modelId: overrideId } },
  };
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  const write = requests.find(({ method }) => method === "POST");
  expect(JSON.parse(write?.body ?? "null")).toMatchObject({
    overrideModels: { chat: { provider: "google", modelId: overrideId } },
  });
  const written: SettingsWrite = JSON.parse(write?.body ?? "null");
  expect(written.overrideModels).toEqual({
    chat: { provider: "google", modelId: overrideId },
  });
  fireEvent.click(advanced);
  expect(advanced.textContent).toContain("1 changed");
  expect(screen.queryByLabelText(modelLabel)).toBeNull();
  fireEvent.click(advanced);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.resetToDefault }),
  );
  expect(screen.getByLabelText(modelLabel)).toHaveProperty(
    "value",
    BYOK_DEFAULT_MODELS.google.chat.modelId,
  );
  responseConfig = defaults;
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(
    requests.filter(({ method }) => method === "POST").at(1)?.body,
  ).toContain('"overrideModels":null');
  expect(advanced.textContent).toContain(
    messages.appearance.regionalFormatAuto,
  );
});

test("availability for a previous key does not promise models from stella", async () => {
  aiAvailability = { ...aiAvailableResponse(), orgConfigured: true };
  await mount();
  expect(
    providerQueries().queryByText(messages.organization.aiConfig.fromStella),
  ).toBeNull();
});

test("the saved source stays selected while adding a provider", async () => {
  await mount();
  const section = providerQueries();
  expect(
    section.getByText(messages.common.selected).closest("li")?.textContent,
  ).toContain(messages.organization.aiConfig.fromStella);
  expect(
    section
      .getByRole("button", { name: messages.organization.aiConfig.addProvider })
      .getAttribute("aria-expanded"),
  ).toBe("false");
});

test("Advanced displays defaults returned by the server even when catalog recommendations differ", async () => {
  const modelId = getModelOptionsForRole({
    source: { provider: "google" },
    role: "chat",
  }).find((candidate) => candidate !== GOOGLE_DEFAULTS.chat.modelId);
  if (modelId === undefined) {
    panic("Google chat must offer an alternate model");
  }
  await mount({
    ...savedConfig,
    overrideModels: null,
    defaultModels: {
      ...GOOGLE_DEFAULTS,
      chat: { provider: "google", modelId },
    },
    providerDefaultModels: [
      {
        provider: "google",
        defaultModels: {
          ...GOOGLE_DEFAULTS,
          chat: { provider: "google", modelId },
        },
      },
    ],
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const modelLabel = messages.organization.aiConfig.modelForRole.replace(
    "{role}",
    () => messages.organization.aiConfig.roles.chat,
  );
  expect(await screen.findByLabelText(modelLabel)).toHaveProperty(
    "value",
    modelId,
  );
  expect(previewRequests).toEqual([]);
  expect(hasUnsavedWork()).toBe(false);
});

test("draft defaults load from the server without replacing explicit overrides or collapsing Advanced", async () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  await mount(savedConfig);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  previewBarrier = promise;
  previewDefaults = ANTHROPIC_DEFAULTS;
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.addProvider,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
  await waitFor(() =>
    expect(previewRequests).toEqual([{ providers: ["google", "anthropic"] }]),
  );
  expect(await screen.findByRole("status")).toBeDefined();
  const advanced = screen.getByRole("button", {
    name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
  });
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  await act(async () => resolve(undefined));
  const modelLabel = messages.organization.aiConfig.modelForRole.replace(
    "{role}",
    () => messages.organization.aiConfig.roles.chat,
  );
  expect(await screen.findByLabelText(modelLabel)).toHaveProperty(
    "value",
    savedConfig.overrideModels.chat.modelId,
  );
  expect(advanced.getAttribute("aria-expanded")).toBe("true");
  expect(hasUnsavedWork()).toBe(false);
});

test("switching providers uses the server's per-provider default model", async () => {
  const modelId = ANTHROPIC_DEFAULTS.chat.modelId;
  expect(modelId).not.toBe(ANTHROPIC_DEFAULTS.fast.modelId);
  await mount({
    ...savedConfig,
    overrideModels: null,
    providers: [
      ...savedConfig.providers,
      {
        provider: "anthropic",
        apiKeyMasked: "sk-ant****5678",
        region: "global",
      },
    ],
    providerDefaultModels: [
      ...savedConfig.providerDefaultModels,
      {
        provider: "anthropic",
        defaultModels: {
          ...ANTHROPIC_DEFAULTS,
          fast: { provider: "anthropic", modelId },
        },
      },
    ],
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const row = screen.getByRole("group", {
    name: messages.organization.aiConfig.roles.fast,
  });
  fireEvent.click(
    within(row).getByLabelText(
      messages.organization.aiConfig.providerForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.roles.fast,
      ),
    ),
  );
  const provider = await screen.findByRole("option", { name: "Anthropic" });
  act(() => {
    fireEvent.pointerDown(provider, { pointerType: "mouse", button: 0 });
    fireEvent.click(provider);
  });
  await waitFor(() => {
    const model = within(row).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.roles.fast,
      ),
    );
    expect(model instanceof HTMLInputElement ? model.value : null).toBe(
      modelId,
    );
  });
  expect(previewRequests).toEqual([]);
});

test("stored overrides keep Advanced collapsed and mark Custom even when equal to defaults", async () => {
  await mount(savedConfig);
  const advanced = screen.getByRole("button", {
    name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
  });
  expect(advanced.getAttribute("aria-expanded")).toBe("false");
  expect(advanced.textContent).toContain("5 changed");
  expect(
    screen.queryByText(messages.organization.aiConfig.modelsPanel),
  ).toBeNull();
});

test.each([false, true])(
  "Advanced hides unavailable Mistral PDF controls (fallback provider: %s)",
  async (withFallback) => {
    const mistral = {
      provider: "mistral",
      apiKeyMasked: "****1234",
      region: "global",
    } as const;
    const openai = {
      provider: "openai",
      apiKeyMasked: "sk-****5678",
      region: "global",
    } as const;
    await mount({
      ...savedConfig,
      providers: withFallback ? [mistral, openai] : [mistral],
      defaultModels: {
        chat: { provider: "mistral", modelId: "mistral-large-4" },
        fast: { provider: "mistral", modelId: "mistral-small-latest" },
        reasoning: { provider: "mistral", modelId: "mistral-large-4" },
        pdf: withFallback
          ? { provider: "openai", modelId: "gpt-6.2-sol" }
          : null,
        browse: { provider: "mistral", modelId: "mistral-small-latest" },
      },
      providerDefaultModels: [
        {
          provider: "mistral",
          defaultModels: {
            chat: { provider: "mistral", modelId: "mistral-large-4" },
            fast: { provider: "mistral", modelId: "mistral-small-latest" },
            reasoning: {
              provider: "mistral",
              modelId: "mistral-large-4",
            },
            pdf: null,
            browse: { provider: "mistral", modelId: "mistral-small-latest" },
          },
        },
        ...(withFallback
          ? [
              {
                provider: openai.provider,
                defaultModels: {
                  chat: { provider: openai.provider, modelId: "gpt-6.2-sol" },
                  fast: { provider: openai.provider, modelId: "gpt-6-luna" },
                  reasoning: {
                    provider: openai.provider,
                    modelId: "gpt-6.2-sol",
                  },
                  pdf: { provider: openai.provider, modelId: "gpt-6.2-sol" },
                  browse: { provider: openai.provider, modelId: "gpt-6-luna" },
                },
              },
            ]
          : []),
      ],
      overrideModels: null,
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
      }),
    );
    expect(
      await screen.findByText(
        messages.organization.aiConfig.roleUnavailable.replace(
          "{provider}",
          "Mistral",
        ),
      ),
    ).toBeDefined();
    const pdfLabel = messages.organization.aiConfig.modelForRole.replace(
      "{role}",
      () => messages.organization.aiConfig.roles.pdf,
    );
    if (withFallback) {
      expect(screen.getByLabelText(pdfLabel)).toHaveProperty(
        "value",
        BYOK_DEFAULT_MODELS.openai.pdf.modelId,
      );
    } else {
      expect(screen.queryByLabelText(pdfLabel)).toBeNull();
      expect(
        screen.queryByLabelText(
          messages.organization.aiConfig.providerForRole.replace(
            "{role}",
            () => messages.organization.aiConfig.roles.pdf,
          ),
        ),
      ).toBeNull();
    }
  },
);

test("replacing the first saved key preserves provider order and every default role provider", async () => {
  const twoProviders = {
    ...savedConfig,
    providerDefaultModels: [
      ...savedConfig.providerDefaultModels,
      { provider: "anthropic", defaultModels: ANTHROPIC_DEFAULTS },
    ],
    providers: [
      ...savedConfig.providers,
      {
        provider: "anthropic",
        apiKeyMasked: "sk-ant-api03****5678",
        region: "global",
      },
    ],
    overrideModels: null,
  } satisfies OrganizationAIConfig;
  await mount(twoProviders);
  responseConfig = twoProviders;
  reflectProviderOrder = true;
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const providerLabels = Object.values(
    messages.organization.aiConfig.roles,
  ).map((role) =>
    messages.organization.aiConfig.providerForRole.replace(
      "{role}",
      () => role,
    ),
  );
  for (const label of providerLabels) {
    expect(screen.getByLabelText(label).textContent).toContain("Google");
  }
  const replace = screen
    .getAllByRole("button", { name: messages.organization.aiConfig.replaceKey })
    .at(0);
  if (replace === undefined) {
    panic("First saved provider must offer replacement");
  }
  fireEvent.click(replace);
  dirtyKey();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  for (const label of providerLabels) {
    expect(screen.getByLabelText(label).textContent).toContain("Google");
  }
  const write = requests.find(({ method }) => method === "POST");
  expect(JSON.parse(write?.body ?? "null")).toMatchObject({
    providers: [
      { provider: "google", apiKey: GOOGLE_KEY },
      { provider: "anthropic" },
    ],
  });
  const written: SettingsWrite = JSON.parse(write?.body ?? "null");
  expect(written.overrideModels).toBeNull();
  expect(hasUnsavedWork()).toBe(false);
});

test("resetting and reselecting the saved override clears dirty state and the leave prompt", async () => {
  const modelId = getModelOptionsForRole({
    source: { provider: "google" },
    role: "chat",
  }).find((candidate) => candidate !== BYOK_DEFAULT_MODELS.google.chat.modelId);
  if (modelId === undefined) {
    panic("Google chat must offer an alternate model");
  }
  const appRouter = await mount({
    ...savedConfig,
    overrideModels: {
      chat: { provider: "google", modelId },
      fast: {
        provider: "google",
        modelId: BYOK_DEFAULT_MODELS.google.fast.modelId,
      },
    },
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const resetChat = screen
    .getAllByRole("button", { name: messages.common.resetToDefault })
    .at(0);
  if (resetChat === undefined) {
    panic("Chat override must offer reset");
  }
  fireEvent.click(resetChat);
  expect(hasUnsavedWork()).toBe(true);
  const label = messages.organization.aiConfig.modelForRole.replace(
    "{role}",
    () => messages.organization.aiConfig.roles.chat,
  );
  const model = screen.getByLabelText(label);
  expect(model).toHaveProperty(
    "value",
    BYOK_DEFAULT_MODELS.google.chat.modelId,
  );
  act(() => model.focus());
  fireEvent.change(model, { target: { value: modelId } });
  fireEvent.keyDown(model, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: modelId }));
  expect(model).toHaveProperty("value", modelId);
  expect(hasUnsavedWork()).toBe(false);
  expect(screen.queryByText(messages.common.unsavedChanges)).toBeNull();
  expect(
    requests.filter(({ method }) => method === "POST" || method === "DELETE"),
  ).toEqual([]);
  await act(async () => {
    await appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByText(messages.common.done)).toBeDefined();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

const decisionRow = () =>
  screen.getByRole("group", {
    name: messages.organization.aiConfig.decision.label,
  });

const selectDecisionProvider = async (): Promise<"typesafe"> => {
  const provider =
    "typesafe" satisfies (typeof DECISION_MODEL_PROVIDERS)[number];
  fireEvent.click(
    within(decisionRow()).getByLabelText(
      messages.organization.aiConfig.providerForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
  );
  const option = await screen.findByRole("option", {
    name: DECISION_MODEL_CATALOG[provider].label,
  });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.click(option);
  });
  await waitFor(() => {
    const model = within(decisionRow()).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    );
    expect(model instanceof HTMLInputElement ? model.disabled : null).toBe(
      false,
    );
  });
  return provider;
};

test("Advanced has a row per model role and the default decision in the same table", async () => {
  await mount({ ...savedConfig, overrideModels: null });
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const row = decisionRow();
  const table = row.parentElement;
  if (table === null) {
    panic("Decision row must belong to the modes table");
  }
  // Combobox inputs also expose groups; mode rows are the direct children.
  const modeRows = within(table)
    .getAllByRole("group")
    .filter((group) => group.parentElement === table);
  expect(modeRows).toHaveLength(MODE_ROW_COUNT);
  for (const label of Object.values(messages.organization.aiConfig.roles)) {
    expect(within(table).getByRole("group", { name: label })).toBeDefined();
  }
  expect(row.textContent).toContain(
    messages.organization.aiConfig.usingDefaults,
  );
  expect(row.textContent).toContain(
    messages.organization.aiConfig.decision.generativeFallback,
  );
  expect(
    within(row).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
  ).toHaveProperty("disabled", true);
  expect(screen.queryByRole("heading", { name: "Decision model" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: /Add decision model/u }),
  ).toBeNull();
  fireEvent.click(
    within(row).getByLabelText(
      messages.organization.aiConfig.providerForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
  );
  const providerLabels = [
    messages.organization.aiConfig.usingDefaults,
    ...DECISION_MODEL_PROVIDERS.map((provider) =>
      provider === "openai"
        ? `${DECISION_MODEL_CATALOG[provider].label} ${messages.auth.betaNoticeTitle}`
        : DECISION_MODEL_CATALOG[provider].label,
    ),
  ];
  expect(screen.getAllByRole("option")).toHaveLength(providerLabels.length);
  for (const name of providerLabels) {
    expect(screen.getByRole("option", { name })).toBeDefined();
  }
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
});

test("decision changes and reset save the exact decision override", async () => {
  const defaults = { ...savedConfig, overrideModels: null };
  await mount(defaults);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const provider = await selectDecisionProvider();
  const modelId = "fixture-decision-version";
  fireEvent.change(
    within(decisionRow()).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
    {
      target: { value: modelId },
    },
  );
  fireEvent.keyDown(
    within(decisionRow()).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
    { key: "ArrowDown" },
  );
  fireEvent.click(await screen.findByRole("option", { name: modelId }));
  fireEvent.change(
    within(decisionRow()).getByLabelText(messages.organization.aiConfig.apiKey),
    {
      target: { value: "fixture-decision-key" },
    },
  );
  expect(within(decisionRow()).getByText(messages.common.custom)).toBeDefined();
  responseConfig = {
    ...defaults,
    decision: { provider, modelId, apiKeyMasked: "****key" },
  };
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(
    JSON.parse(
      requests.find(({ method }) => method === "POST")?.body ?? "null",
    ),
  ).toEqual({
    revision: "saved-revision",
    providers: [{ provider: "google", region: "global" }],
    overrideModels: null,
    decision: { provider, modelId, apiKey: "fixture-decision-key" },
  });
  fireEvent.click(
    within(decisionRow()).getByRole("button", {
      name: messages.common.resetToDefault,
    }),
  );
  expect(within(decisionRow()).queryByText(messages.common.custom)).toBeNull();
  expect(decisionRow().textContent).toContain(
    messages.organization.aiConfig.usingDefaults,
  );
  responseConfig = defaults;
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(
    JSON.parse(
      requests.filter(({ method }) => method === "POST").at(1)?.body ?? "null",
    ),
  ).toEqual({
    revision: "saved-revision",
    providers: [{ provider: "google", region: "global" }],
    overrideModels: null,
    decision: null,
  });
});

test("one page save, offered only after a change, writes credential, model and decision changes together", async () => {
  await mount({ ...savedConfig, overrideModels: null });
  expect(pageSave()).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.replaceKey,
    }),
  );
  expect(pageSave()).toBeNull();
  dirtyKey();
  const save =
    pageSave() ?? panic("An edited key must bring up the page's save");
  expect(
    screen.getAllByRole("button", { name: messages.common.saveChanges }),
  ).toHaveLength(1);
  // It saves the whole page, so it stands outside every section.
  expect(save.closest("section")).toBeNull();
  const chatRow = within(
    screen.getByRole("group", {
      name: messages.organization.aiConfig.roles.chat,
    }),
  );
  const modelId = getModelOptionsForRole({
    source: { provider: "google" },
    role: "chat",
  }).find((candidate) => candidate !== BYOK_DEFAULT_MODELS.google.chat.modelId);
  if (modelId === undefined) {
    panic("Google chat must offer an alternate model");
  }
  const chatModel = chatRow.getByLabelText(
    messages.organization.aiConfig.modelForRole.replace(
      "{role}",
      () => messages.organization.aiConfig.roles.chat,
    ),
  );
  act(() => chatModel.focus());
  fireEvent.change(chatModel, { target: { value: modelId } });
  fireEvent.keyDown(chatModel, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: modelId }));
  const provider = await selectDecisionProvider();
  const decisionModelId = DECISION_MODEL_CATALOG[provider].defaultModelId;
  fireEvent.change(
    within(decisionRow()).getByLabelText(messages.organization.aiConfig.apiKey),
    {
      target: { value: "fixture-decision-key" },
    },
  );
  responseConfig = {
    ...savedConfig,
    overrideModels: { chat: { provider: "google", modelId } },
    decision: { provider, modelId: decisionModelId, apiKeyMasked: "****key" },
  };
  expect(save.getAttribute("aria-disabled")).toBeNull();
  fireEvent.click(save);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  const postWrites = requests.filter(({ method }) => method === "POST");
  expect(postWrites).toHaveLength(1);
  expect(JSON.parse(postWrites.at(0)?.body ?? "null")).toEqual({
    revision: "saved-revision",
    providers: [{ provider: "google", apiKey: GOOGLE_KEY, region: "global" }],
    overrideModels: { chat: { provider: "google", modelId } },
    decision: {
      provider,
      modelId: decisionModelId,
      apiKey: "fixture-decision-key",
    },
  });
  const savedRow = screen.getByText("AIza****1234").closest("li");
  if (savedRow === null) {
    panic("The saved provider must be a row");
  }
  expect(
    within(savedRow).queryByLabelText(messages.organization.aiConfig.apiKey),
  ).toBeNull();
  expect(pageSave()).toBeNull();
  expect(document.body.innerHTML).not.toContain(GOOGLE_KEY);
});

test("leaving with an edited decision model prompts before navigation", async () => {
  const appRouter = await mount({ ...savedConfig, overrideModels: null });
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  await selectDecisionProvider();
  expect(hasUnsavedWork()).toBe(true);
  await act(async () => {
    void appRouter.navigate({ to: "/settings" });
  });
  expect(await screen.findByRole("alertdialog")).toBeDefined();
  expect(appRouter.state.location.pathname).toBe("/settings/organization");
});

test("a refused save names the provider in its own words and points at the key", async () => {
  await mount();
  const key = providerQueries().getByLabelText(
    messages.organization.aiConfig.apiKey,
  );
  fireEvent.change(key, { target: { value: GOOGLE_KEY } });
  settingsFailure = REFUSED_GOOGLE_KEY;
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  const refusal = await screen.findByRole("alert");
  expect(refusal.textContent).toBe(
    refusedGoogleKeyText(messages.organization.aiConfig.providerKeyInvalid),
  );
  expect(key.getAttribute("aria-invalid")).toBe("true");
  expect(key).toHaveProperty("value", GOOGLE_KEY);
});

test("each refused key is described by its own provider's refusal", async () => {
  await mount();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.addProvider,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
  const keys = providerQueries().getAllByLabelText(
    messages.organization.aiConfig.apiKey,
  );
  const refused = [
    { provider: "google", key: GOOGLE_KEY, message: "Unknown Google key" },
    {
      provider: "anthropic",
      key: `sk-ant-api03-${"b".repeat(32)}5678`,
      message: "Unknown Anthropic key",
    },
  ];
  expect(keys).toHaveLength(refused.length);
  for (const [index, { key }] of refused.entries()) {
    fireEvent.change(keys[index] ?? panic("A key field is missing"), {
      target: { value: key },
    });
  }
  settingsFailure = {
    code: "provider_key_rejected",
    message: "Both keys were refused",
    providerRefusals: refused.map(({ message, provider }) => ({
      provider,
      code: null,
      message,
    })),
  };
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() =>
    expect(screen.getAllByRole("alert").length).toBe(refused.length),
  );
  const descriptions = keys.map((key) => {
    const id = key.getAttribute("aria-describedby") ?? "";
    return document.querySelector(`#${CSS.escape(id)}`)?.textContent ?? "";
  });
  for (const [index, { message }] of refused.entries()) {
    expect(descriptions[index]).toContain(message);
  }
});

test("page save reveals Anthropic workspace recovery and preserves the complete error", async () => {
  await mount();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.addProvider,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
  const inputs = providerQueries().getAllByLabelText(
    messages.organization.aiConfig.apiKey,
  );
  const google = inputs.at(0);
  const anthropic = inputs.at(1);
  if (google === undefined || anthropic === undefined) {
    panic("Both credential drafts must be present");
  }
  fireEvent.change(google, { target: { value: GOOGLE_KEY } });
  const key = `sk-ant-api03-${"b".repeat(32)}5678`;
  fireEvent.change(anthropic, { target: { value: key } });
  expect(
    screen.queryByLabelText(
      messages.organization.aiConfig.anthropicWorkspaceId,
    ),
  ).toBeNull();
  const reason = `Anthropic requires a workspace. ${"Provider setup details. ".repeat(30)}Final workspace recovery instruction.`;
  settingsFailure = {
    code: "ai_config_anthropic_workspace_required",
    message: `anthropic: ${reason}`,
    providerRefusals: [
      {
        provider: "anthropic",
        code: "ai_config_anthropic_workspace_required",
        message: reason,
      },
    ],
  };
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  const error = await screen.findByRole("alert");
  expect(error.textContent).toContain(reason);
  expect(error.textContent).toContain(
    messages.organization.aiConfig.anthropicWorkspaceRequired,
  );
  expect(
    screen.getByRole("link", {
      name: messages.organization.aiConfig.anthropicWorkspaces,
    }),
  ).toHaveProperty("href", "https://console.anthropic.com/settings/workspaces");
  const workspace = screen.getByLabelText(
    messages.organization.aiConfig.anthropicWorkspaceId,
  );
  expect(anthropic).toHaveProperty("value", key);
  expect(hasUnsavedWork()).toBe(true);
  fireEvent.change(workspace, { target: { value: "wrk_fixture" } });
  settingsFailure = undefined;
  responseConfig = {
    ...savedConfig,
    overrideModels: null,
    providerDefaultModels: [
      ...savedConfig.providerDefaultModels,
      { provider: "anthropic", defaultModels: ANTHROPIC_DEFAULTS },
    ],
    providers: [
      ...savedConfig.providers,
      {
        provider: "anthropic",
        apiKeyMasked: "sk-ant-api03****5678",
        region: "global",
        anthropicWorkspaceId: "wrk_fixture",
      },
    ],
  };
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  const postWrites = requests.filter(({ method }) => method === "POST");
  expect(postWrites).toHaveLength(2);
  expect(JSON.parse(postWrites.at(1)?.body ?? "null")).toEqual({
    revision: ABSENT_AI_CONFIG_REVISION,
    providers: [
      { provider: "google", apiKey: GOOGLE_KEY, region: "global" },
      {
        provider: "anthropic",
        apiKey: key,
        region: "global",
        anthropicWorkspaceId: "wrk_fixture",
      },
    ],
    overrideModels: null,
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

test("decision model picker offers its provider default and accepts an arbitrary model ID", async () => {
  await mount({ ...savedConfig, overrideModels: null });
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const provider = await selectDecisionProvider();
  const model = within(decisionRow()).getByLabelText(
    messages.organization.aiConfig.modelForRole.replace(
      "{role}",
      () => messages.organization.aiConfig.decision.label,
    ),
  );
  act(() => model.focus());
  fireEvent.keyDown(model, { key: "ArrowDown" });
  expect(
    await screen.findByRole("option", {
      name: DECISION_MODEL_CATALOG[provider].defaultModelId,
    }),
  ).toBeDefined();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  const modelId = "fixture-provider-model-version";
  fireEvent.change(model, { target: { value: modelId } });
  fireEvent.click(await screen.findByRole("option", { name: modelId }));
  expect(model).toHaveProperty("value", modelId);
});

test("one page Save commits both provider drafts and all auxiliary sections", async () => {
  await mount();
  dirtyKey();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.addProvider,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));
  const anthropic = providerQueries()
    .getAllByLabelText(messages.organization.aiConfig.apiKey)
    .at(1);
  if (anthropic === undefined) {
    panic("Anthropic draft must be present");
  }
  const anthropicKey = `sk-ant-api03-${"b".repeat(32)}5678`;
  fireEvent.change(anthropic, { target: { value: anthropicKey } });
  typeServiceKey("DeepL", "fixture-deepl-key");
  typeServiceKey("Tavily", "fixture-search-key");
  typeServiceKey("Jina", "fixture-reader-key");
  fireEvent.click(
    screen.getByRole("switch", {
      name: messages.settings.organization.promptCaching.title,
    }),
  );
  fireEvent.click(
    screen.getByRole("switch", {
      name: messages.settings.organization.documentProcessing.title,
    }),
  );
  const memory = screen.queryByRole("switch", {
    name: messages.settings.organization.memoryExtraction.title,
  });
  if (memory !== null) {
    fireEvent.click(memory);
  }
  expect(writes()).toEqual([]);
  // The instructions are unchanged, so their own save is not offered.
  expect(
    screen.queryByRole("button", { name: messages.common.save }),
  ).toBeNull();
  expect(
    screen.getAllByRole("button", { name: messages.common.saveChanges }),
  ).toHaveLength(1);
  responseConfig = {
    ...savedConfig,
    overrideModels: null,
    providers: [
      ...savedConfig.providers,
      {
        provider: "anthropic",
        apiKeyMasked: "sk-ant-api03****5678",
        region: "global",
      },
    ],
  };
  savePage();
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(writes()).toHaveLength(memory === null ? 6 : 7);
  expect(
    JSON.parse(
      writes().find(({ url }) => url.includes("ai-config"))?.body ?? "null",
    ),
  ).toEqual({
    revision: ABSENT_AI_CONFIG_REVISION,
    providers: [
      { provider: "google", apiKey: GOOGLE_KEY, region: "global" },
      { provider: "anthropic", apiKey: anthropicKey, region: "global" },
    ],
    overrideModels: null,
  });
  expect(
    JSON.parse(
      writes().find(({ url }) => url.endsWith("/deepl"))?.body ?? "null",
    ),
  ).toEqual({
    apiKey: "fixture-deepl-key",
  });
  expect(
    writes()
      .filter(({ url }) => url.endsWith("/web-search-key"))
      .map(({ body }) => JSON.parse(body) as unknown),
  ).toEqual([
    { kind: "search", apiKey: "fixture-search-key" },
    { kind: "fetch", apiKey: "fixture-reader-key" },
  ]);
  expect(
    writes()
      .filter(({ url }) => url.endsWith("/organization-settings"))
      .map(({ body }) => JSON.parse(body) as unknown),
  ).toEqual([
    { promptCachingEnabled: true },
    { documentProcessingMode: "searchable-text" },
    ...(memory === null ? [] : [{ memoryExtractionEnabled: true }]),
  ]);
  for (const service of SERVICES) {
    expectServiceKeySettled(service);
    expect(serviceRow(service).queryByRole("status")).toBeNull();
    expect(serviceRow(service).queryByRole("alert")).toBeNull();
  }
  expect(pageSave()).toBeNull();
  const savedSections = [
    messages.settings.organization.promptCaching.title,
    messages.settings.organization.documentProcessing.title,
    ...(memory === null
      ? []
      : [messages.settings.organization.memoryExtraction.title]),
  ];
  for (const title of savedSections) {
    expect(settingsSectionQueries(title).queryByRole("status")).toBeNull();
    expect(settingsSectionQueries(title).queryByRole("alert")).toBeNull();
  }
  // One Save click reports once, through the toaster.
  await waitFor(() => expect(toastTitles()).toEqual([messages.common.saved]));
});

test("a failed auxiliary section retains its draft while successful sections clear and retry only sends the failed section", async () => {
  const appRouter = await mount(savedConfig);
  typeServiceKey("DeepL", "fixture-deepl-key");
  typeServiceKey("Tavily", "fixture-search-key");
  fireEvent.click(
    screen.getByRole("switch", {
      name: messages.settings.organization.promptCaching.title,
    }),
  );
  auxiliaryFailure = {
    path: "/deepl",
    message: "DeepL setup needs correction",
  };
  expect(writes()).toEqual([]);
  savePage();
  expect((await screen.findByRole("alert")).textContent).toContain(
    auxiliaryFailure.message,
  );
  await waitFor(() => expectServiceKeySettled("Tavily"));
  await waitFor(() => {
    const save = screen.getByRole("button", {
      name: messages.common.saveChanges,
    });
    expect(save.getAttribute("aria-disabled")).toBeNull();
  });
  expect(
    screen.getByText(messages.settings.organization.aiPage.saveIncomplete),
  ).toBeDefined();
  expect(serviceKeyField("DeepL")).toHaveProperty("value", "fixture-deepl-key");
  const failedSection = serviceRow("DeepL");
  expect(failedSection.getByRole("alert").textContent).toContain(
    auxiliaryFailure.message,
  );
  expect(failedSection.queryByRole("status")).toBeNull();
  for (const saved of [
    serviceRow("Tavily"),
    settingsSectionQueries(messages.settings.organization.promptCaching.title),
  ]) {
    expect(saved.queryByRole("status")).toBeNull();
    expect(saved.queryByRole("alert")).toBeNull();
  }
  // A click with a failed section is not reported as saved.
  expect(toastTitles()).toEqual([]);
  expect(hasUnsavedWork()).toBe(true);
  expect(writes()).toHaveLength(3);
  await act(async () => {
    void appRouter.navigate({ to: "/settings" });
  });
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  await waitFor(() =>
    expect(Object.hasOwn(dialog.dataset, "open")).toBe(false),
  );
  auxiliaryFailure = undefined;
  savePage();
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(writes()).toHaveLength(4);
  expect(writes().at(-1)?.url).toMatch(/\/deepl$/u);
  expect(JSON.parse(writes().at(-1)?.body ?? "null")).toEqual({
    apiKey: "fixture-deepl-key",
  });
  expectServiceKeySettled("DeepL");
  await waitFor(() => expect(toastTitles()).toEqual([messages.common.saved]));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the built-in reader offers no external account when none is configured", async () => {
  readerConfig = { configured: false, platformFallback: false };
  await mount(savedConfig);
  const row =
    screen
      .getByText(messages.settings.organization.aiPage.readPages)
      .closest("li") ?? panic("Reader row missing");
  expect(within(row).getByText("stella")).toBeDefined();
  expect(
    within(row).getByText(messages.settings.organization.aiPage.keyless),
  ).toBeDefined();
  expect(
    within(row).queryByRole("button", {
      name: messages.settings.organization.aiPage.addKey,
    }),
  ).toBeNull();
  expect(screen.queryByText("Jina")).toBeNull();
});

test("a saved external key can still be removed without switching away from the built-in reader", async () => {
  readerConfig = {
    configured: true,
    apiKeyMasked: "****1234",
    platformFallback: false,
  };
  await mount(savedConfig);
  const row =
    screen
      .getByText(messages.settings.organization.aiPage.readPages)
      .closest("li") ?? panic("Reader row missing");
  const reader = within(row);
  expect(reader.queryByText(messages.common.connected)).toBeNull();
  fireEvent.click(
    reader.getByRole("button", {
      name: messages.settings.organization.aiPage.keyless,
    }),
  );
  expect(reader.getByText("Jina")).toBeDefined();
  expect(reader.getByText("****1234")).toBeDefined();
  fireEvent.click(reader.getByRole("button", { name: messages.common.remove }));
  expect(reader.getByText("stella")).toBeDefined();
  fireEvent.click(reader.getByRole("button", { name: messages.common.undo }));
  expect(reader.getByText("****1234")).toBeDefined();
  expect(writes()).toEqual([]);
});

test("a stored service key is replaced or removed only on Save, and either can be taken back", async () => {
  deeplConfig = STORED_DEEPL_KEY;
  await mount(savedConfig);
  const press = (name: string) =>
    fireEvent.click(serviceRow("DeepL").getByRole("button", { name }));
  const stored = () =>
    serviceRow("DeepL").queryByText(STORED_DEEPL_KEY.apiKeyMasked);
  expect(stored()).not.toBeNull();

  // An opened, still empty field is no change.
  press(messages.organization.aiConfig.replaceKey);
  expect(hasUnsavedWork()).toBe(false);
  expect(pageSave()).toBeNull();
  fireEvent.change(serviceKeyField("DeepL"), {
    target: { value: "fixture-deepl-key" },
  });
  expect(hasUnsavedWork()).toBe(true);
  press(messages.common.cancel);
  expect(hasUnsavedWork()).toBe(false);
  expect(stored()).not.toBeNull();

  press(messages.common.remove);
  expect(stored()).toBeNull();
  expect(hasUnsavedWork()).toBe(true);
  press(messages.common.undo);
  expect(stored()).not.toBeNull();
  expect(hasUnsavedWork()).toBe(false);
  expect(pageSave()).toBeNull();
  expect(writes()).toEqual([]);

  press(messages.common.remove);
  deeplConfig = NO_DEEPL_KEY;
  savePage();
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(writes()).toHaveLength(1);
  expect(writes().at(0)?.method).toBe("DELETE");
  expect(writes().at(0)?.url).toMatch(/\/deepl$/u);
  await waitFor(() => expectServiceKeySettled("DeepL"));
});

const DIRTY_ONLY_SECTIONS = {
  deepl: "deepl",
  promptCaching: "promptCaching",
} as const;

test.each(Object.values(DIRTY_ONLY_SECTIONS))(
  "leaving with only a dirty %s section prompts and sends no writes",
  async (section) => {
    const appRouter = await mount(savedConfig);
    if (section === "deepl") {
      typeServiceKey("DeepL", "fixture-deepl-key");
    } else {
      fireEvent.click(
        screen.getByRole("switch", {
          name: messages.settings.organization.promptCaching.title,
        }),
      );
    }
    expect(hasUnsavedWork()).toBe(true);
    expect(writes()).toEqual([]);
    await act(async () => {
      void appRouter.navigate({ to: "/settings" });
    });
    expect(await screen.findByRole("alertdialog")).toBeDefined();
    expect(appRouter.state.location.pathname).toBe("/settings/organization");
  },
);

test("provider removal is staged until Save and preserves remaining credentials", async () => {
  await mount({
    ...savedConfig,
    overrideModels: null,
    providerDefaultModels: [
      ...savedConfig.providerDefaultModels,
      { provider: "openrouter", defaultModels: OPENROUTER_DEFAULTS },
    ],
    providers: [
      ...savedConfig.providers,
      {
        provider: "openrouter",
        apiKeyMasked: "sk-or-v1****5678",
        region: "global",
      },
    ],
  });
  const remove = screen
    .getAllByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    })
    .at(1);
  if (remove === undefined) {
    panic("Second provider removal must be present");
  }
  fireEvent.click(remove);
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText("sk-or-v1****5678") === null).toBe(true),
  );
  expect(writes()).toEqual([]);
  expect(hasUnsavedWork()).toBe(true);
  responseConfig = { ...savedConfig, overrideModels: null };
  savePage();
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(writes()).toHaveLength(1);
  expect(JSON.parse(writes().at(0)?.body ?? "null")).toEqual({
    revision: "saved-revision",
    providers: [{ provider: "google", region: "global" }],
    overrideModels: null,
  });
});

test("removing the last provider stages a delete and keeps the leave prompt until Save", async () => {
  await mount(savedConfig);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  fireEvent.click(
    within(
      screen.getByRole("group", {
        name: messages.organization.aiConfig.roles.chat,
      }),
    ).getByRole("button", { name: messages.common.resetToDefault }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText("AIza****1234") === null).toBe(true),
  );
  expect(writes()).toEqual([]);
  expect(hasUnsavedWork()).toBe(true);
  const beforeRemoval = requests.length;
  const refresh = Promise.withResolvers<undefined>();
  availabilityBarrier = refresh.promise;
  aiAvailability = {
    ...aiAvailableResponse(),
    available: false,
    unavailableReason: "own_key_required",
  };
  savePage();
  try {
    await waitFor(() => {
      expect(writes().at(0)?.method).toBe("DELETE");
      expect(
        requests
          .slice(beforeRemoval)
          .some(({ url }) => url.endsWith("/ai-availability")),
      ).toBe(true);
      expect(hasUnsavedWork()).toBe(false);
    });
    expect(
      providerQueries().queryByText(messages.organization.aiConfig.fromStella),
    ).toBeNull();
  } finally {
    refresh.resolve(undefined);
  }
  await providerQueries().findByText(
    messages.organization.aiConfig.keyNeed.keyRequired,
  );
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(writes()).toHaveLength(1);
  expect(writes().at(0)?.method).toBe("DELETE");
  expect(
    screen.queryByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  ).toBeNull();
});

test("a removal refused over another admin's provider keeps the removal and saves the provider", async () => {
  const providers = savedConfig.providers.map((provider) => ({
    ...provider,
    apiKeyId: "first-id",
  }));
  await mount({ ...savedConfig, providers, overrideModels: null });
  const other = {
    provider: "anthropic",
    apiKeyMasked: "sk-ant-****5678",
    region: "global",
  } as const;
  storedMeanwhile = {
    ...savedConfig,
    revision: "other-admin-revision",
    providerDefaultModels: [
      ...savedConfig.providerDefaultModels,
      { provider: "anthropic", defaultModels: ANTHROPIC_DEFAULTS },
    ],
    providers: [...providers, other],
    overrideModels: null,
  };
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText("AIza****1234") === null).toBe(true),
  );
  savePage();
  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();
  expect(providerQueries().getByText(/sk-ant-\*+5678/u)).toBeDefined();
  expect(screen.queryByText("AIza****1234")).toBeNull();
  expect(hasUnsavedWork()).toBe(true);

  savePage();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes().map(({ method }) => method)).toEqual(["DELETE", "POST"]);
  expect(writes().map(({ body }): unknown => JSON.parse(body))).toEqual([
    { revision: "saved-revision" },
    expect.objectContaining({
      revision: "other-admin-revision",
      providers: [{ provider: "anthropic", region: "global" }],
    }),
  ]);
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
});

const removeOnlyProvider = async () => {
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText("AIza****1234") === null).toBe(true),
  );
};

const openCustomAdvanced = () =>
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(
        `${messages.organization.aiConfig.modelsByTask} [1-9] changed`,
        "u",
      ),
    }),
  );
const expectDecisionShown = (modelId: string) =>
  expect(
    within(decisionRow()).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
  ).toHaveProperty("value", modelId);

test.each([null, "first-id"])(
  "a removal refused over another admin's decision key gives way and shows it (key seen before: %s)",
  async (seenKeyId) => {
    const providers = savedConfig.providers.map((provider) => ({
      ...provider,
      apiKeyId: "first-id",
    }));
    const theirs = {
      provider: "typesafe",
      modelId: "their-model",
      apiKeyMasked: "****",
      apiKeyId: "their-id",
    } as const;
    const stored = { ...savedConfig, providers, overrideModels: null };
    await mount({
      ...stored,
      decision:
        seenKeyId === null
          ? null
          : { ...theirs, modelId: "first-model", apiKeyId: seenKeyId },
    });
    storedMeanwhile = {
      ...stored,
      revision: "other-admin-revision",
      decision: theirs,
    };
    await removeOnlyProvider();
    savePage();
    expect(
      await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
    ).toBeDefined();

    // What the member did not know of is on the page, with nothing left to save.
    expect(providerQueries().getByText("AIza****1234")).toBeDefined();
    openCustomAdvanced();
    expectDecisionShown(theirs.modelId);
    expect(hasUnsavedWork()).toBe(false);
    expect(pageSave()).toBeNull();
    expect(writes().map(({ body }): unknown => JSON.parse(body))).toEqual([
      { revision: "saved-revision" },
    ]);

    // Removing it again, now knowingly, names the configuration shown.
    await removeOnlyProvider();
    savePage();
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes().at(1)?.method).toBe("DELETE");
    expect(JSON.parse(writes().at(1)?.body ?? "null")).toEqual({
      revision: "other-admin-revision",
    });
  },
);

test("a removal that gives way takes the member's unsaved decision model with it", async () => {
  const stored = {
    ...savedConfig,
    providers: savedConfig.providers.map((provider) => ({
      ...provider,
      apiKeyId: "first-id",
    })),
    overrideModels: null,
  };
  await mount(stored);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  // Another provider than theirs, so an edit left in place would replace it.
  await selectDecisionProvider();
  fireEvent.change(
    within(decisionRow()).getByLabelText(messages.organization.aiConfig.apiKey),
    {
      target: { value: "fixture-decision-key" },
    },
  );
  storedMeanwhile = {
    ...stored,
    revision: "other-admin-revision",
    decision: {
      provider: "openai",
      modelId: "their-model",
      region: "eu",
      apiKeyMasked: "****",
      apiKeyId: "their-id",
    },
  };
  await removeOnlyProvider();
  savePage();
  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();
  expect(providerQueries().getByText("AIza****1234")).toBeDefined();
  openCustomAdvanced();
  expectDecisionShown("their-model");
  expect(hasUnsavedWork()).toBe(false);
  expect(pageSave()).toBeNull();
  expect(writes()).toHaveLength(1);
});

test("a member who removed only some providers keeps the typed decision model when the rest went meanwhile", async () => {
  const google = {
    provider: "google",
    apiKeyMasked: "AIza****1234",
    apiKeyId: "google-id",
    region: "global",
  } as const;
  const anthropic = {
    provider: "anthropic",
    apiKeyMasked: "sk-ant-****5678",
    apiKeyId: "anthropic-id",
    region: "global",
  } as const;
  const stored = {
    ...savedConfig,
    providers: [google, anthropic],
    providerDefaultModels: [
      ...savedConfig.providerDefaultModels,
      { provider: "anthropic", defaultModels: ANTHROPIC_DEFAULTS },
    ],
    overrideModels: null,
  } satisfies OrganizationAIConfig;
  await mount(stored);
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  const provider = await selectDecisionProvider();
  fireEvent.change(
    within(decisionRow()).getByLabelText(messages.organization.aiConfig.apiKey),
    {
      target: { value: "fixture-decision-key" },
    },
  );
  const removeAnthropic = screen
    .getAllByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    })
    .at(1);
  if (removeAnthropic === undefined) {
    panic("Second provider removal must be present");
  }
  fireEvent.click(removeAnthropic);
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.organization.aiConfig.removeProvider,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText(anthropic.apiKeyMasked) === null).toBe(true),
  );
  storedMeanwhile = {
    ...stored,
    revision: "other-admin-revision",
    providers: [anthropic],
    decision: {
      provider: "openai",
      modelId: "their-model",
      region: "eu",
      apiKeyMasked: "****",
      apiKeyId: "their-id",
    },
  };
  savePage();
  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();

  // The one provider left is shown, so the next Save cannot remove everything.
  expect(providerQueries().getByText(anthropic.apiKeyMasked)).toBeDefined();
  expect(screen.queryByText(google.apiKeyMasked)).toBeNull();
  const { defaultModelId } = DECISION_MODEL_CATALOG[provider];
  expectDecisionShown(defaultModelId);
  expect(hasUnsavedWork()).toBe(true);

  savePage();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes().map(({ method }) => method)).toEqual(["POST", "POST"]);
  expect(JSON.parse(writes().at(1)?.body ?? "null")).toEqual({
    revision: "other-admin-revision",
    providers: [{ provider: "anthropic", region: "global" }],
    overrideModels: null,
    decision: {
      provider,
      modelId: defaultModelId,
      apiKey: "fixture-decision-key",
    },
  });
});

test("a removal refused while the decision key stayed as seen is kept", async () => {
  const stored = {
    ...savedConfig,
    providers: savedConfig.providers.map((provider) => ({
      ...provider,
      apiKeyId: "first-id",
    })),
    decision: {
      provider: "typesafe",
      modelId: "first-model",
      apiKeyMasked: "****",
      apiKeyId: "decision-id",
    },
  } as const;
  await mount(stored);
  storedMeanwhile = {
    ...stored,
    revision: "other-admin-revision",
    overrideModels: null,
  };
  await removeOnlyProvider();
  savePage();
  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();
  expect(screen.queryByText("AIza****1234")).toBeNull();
  expect(hasUnsavedWork()).toBe(true);
  savePage();
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes().map(({ method }) => method)).toEqual(["DELETE", "DELETE"]);
});

test("page Save refuses writes after the session organization changes and retains every draft", async () => {
  await mount();
  dirtyKey();
  typeServiceKey("DeepL", "fixture-deepl-key");
  sessionOrganization = "another-organization";
  savePage();
  await screen.findAllByRole("alert");
  expect(new Set(refusedWrites)).toEqual(new Set([ORGANIZATION]));
  await waitFor(() => {
    const save = screen.getByRole("button", {
      name: messages.common.saveChanges,
    });
    expect(save.getAttribute("aria-disabled")).toBeNull();
  });
  expect(writes()).toEqual([]);
  expect(serviceKeyField("DeepL")).toHaveProperty("value", "fixture-deepl-key");
  expect(
    providerQueries().getByLabelText(messages.organization.aiConfig.apiKey),
  ).toHaveProperty("value", GOOGLE_KEY);
  expect(hasUnsavedWork()).toBe(true);
});

test.each([false, true])(
  "unreadable AI removal is staged with auxiliary drafts and failed delete stays dirty (delete fails: %s)",
  async (deleteFails) => {
    await mount(config, { status: "unreadable", onRetry: () => undefined });
    typeServiceKey("DeepL", "fixture-deepl-key");
    fireEvent.click(
      unreadableRecoveryQueries().getByRole("button", {
        name: messages.common.remove,
      }),
    );
    expect(
      unreadableRecoveryQueries().getByRole("button", {
        name: messages.common.cancel,
      }),
    ).toBeDefined();
    expect(writes()).toEqual([]);
    expect(hasUnsavedWork()).toBe(true);
    if (deleteFails) {
      settingsFailure = {
        code: "ai_config_remove_failed",
        message: "Configuration removal needs correction",
      };
    }
    savePage();
    await waitFor(() => expectServiceKeySettled("DeepL"));
    // The save stays, ready for a retry, only while the removal is unsaved.
    await waitFor(() => {
      expect(pageSave() === null).toBe(!deleteFails);
      expect(pageSave()?.getAttribute("aria-disabled") ?? null).toBeNull();
    });
    expect(writes()).toHaveLength(2);
    const removal = writes().find(({ url }) => url.includes("ai-config"));
    expect(removal?.method).toBe("DELETE");
    expect(JSON.parse(removal?.body ?? "null")).toEqual({
      revision: UNREADABLE_AI_CONFIG_REVISION,
    });
    expect(
      JSON.parse(
        writes().find(({ url }) => url.endsWith("/deepl"))?.body ?? "null",
      ),
    ).toEqual({
      apiKey: "fixture-deepl-key",
    });
    expect(hasUnsavedWork()).toBe(deleteFails);
    if (deleteFails) {
      expect((await screen.findByRole("alert")).textContent).toContain(
        "Configuration removal needs correction",
      );
      expect(
        unreadableRecoveryQueries().getByRole("button", {
          name: messages.common.cancel,
        }),
      ).toBeDefined();
      settingsFailure = undefined;
      savePage();
      await waitFor(() => expect(hasUnsavedWork()).toBe(false));
      expect(writes()).toHaveLength(3);
      expect(writes().at(-1)?.method).toBe("DELETE");
      expect(writes().at(-1)?.url).toContain("ai-config");
    }
  },
);

test("a removal refused over a configuration that reads again shows it and removes nothing", async () => {
  await mount(config, { status: "unreadable", onRetry: () => undefined });
  fireEvent.click(
    unreadableRecoveryQueries().getByRole("button", {
      name: messages.common.remove,
    }),
  );
  storedMeanwhile = { ...savedConfig, overrideModels: null };
  savePage();
  expect(
    await screen.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();
  expect(hasUnsavedWork()).toBe(false);
  expect(writes()).toHaveLength(1);
});

test("recovering readable AI settings cancels pending removal and preserves auxiliary edits", async () => {
  const provider =
    "typesafe" satisfies (typeof DECISION_MODEL_PROVIDERS)[number];
  const recovered = {
    ...savedConfig,
    decision: {
      provider,
      modelId: "fixture-recovered-decision",
      apiKeyMasked: "****decision",
    },
  } satisfies OrganizationAIConfig;
  await mount(recovered, { status: "unreadable", onRetry: () => undefined });
  typeServiceKey("DeepL", "fixture-deepl-key");
  fireEvent.click(
    unreadableRecoveryQueries().getByRole("button", {
      name: messages.common.remove,
    }),
  );
  expect(
    unreadableRecoveryQueries().getByRole("button", {
      name: messages.common.cancel,
    }),
  ).toBeDefined();
  expect(writes()).toEqual([]);
  fireEvent.click(
    unreadableRecoveryQueries().getByRole("button", {
      name: messages.common.retry,
    }),
  );
  expect(await screen.findByText("AIza****1234")).toBeDefined();
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
    }),
  );
  expect(
    within(decisionRow()).getByLabelText(
      messages.organization.aiConfig.modelForRole.replace(
        "{role}",
        () => messages.organization.aiConfig.decision.label,
      ),
    ),
  ).toHaveProperty("value", recovered.decision.modelId);
  expect(
    within(decisionRow()).getByLabelText(messages.organization.aiConfig.apiKey),
  ).toHaveProperty(
    "placeholder",
    messages.organization.aiConfig.apiKeyConfiguredPlaceholder.replace(
      "{key}",
      () => recovered.decision.apiKeyMasked,
    ),
  );
  expect(serviceKeyField("DeepL")).toHaveProperty("value", "fixture-deepl-key");
  expect(
    providerQueries().queryByRole("button", { name: messages.common.cancel }),
  ).toBeNull();
  expect(hasUnsavedWork()).toBe(true);
  expect(writes()).toEqual([]);
  savePage();
  await waitFor(() => expect(hasUnsavedWork()).toBe(false));
  expect(writes()).toHaveLength(1);
  expect(writes().at(0)?.method).toBe("POST");
  expect(writes().at(0)?.url).toMatch(/\/deepl$/u);
  expect(JSON.parse(writes().at(0)?.body ?? "null")).toEqual({
    apiKey: "fixture-deepl-key",
  });
});

test("an Azure resource saved before validation lists its deployments, picks one per mode and saves them", async () => {
  const labels = messages.organization.aiConfig;
  const endpoint = "https://fixture.openai.azure.com/openai";
  const azureConfig = {
    revision: "azure-revision",
    configured: true,
    defaultModels: EMPTY_DEFAULTS,
    providerDefaultModels: [
      { provider: "azure_foundry", defaultModels: EMPTY_DEFAULTS },
    ],
    instanceProvisioned: false,
    decisionInstanceProvisioned: false,
    verificationDecisionModel: { enabled: false, available: false },
    lawSuggestions: {
      enabled: false,
      available: false,
      writer: null,
      usedUpToday: null,
    },
    providers: [
      {
        provider: "azure_foundry",
        apiKeyMasked: "abcd****wxyz",
        endpoint,
        deployments: { status: "needs-validation" },
        region: "global",
      },
    ],
    overrideModels: null,
    decision: null,
  } satisfies OrganizationAIConfig;
  await mount(azureConfig);
  expect(
    providerQueries().getByText(labels.azure.needsValidation),
  ).toBeDefined();
  // No catalog default exists, so the mode pickers open and say why saving waits.
  expect(
    screen
      .getByRole("button", {
        name: new RegExp(messages.organization.aiConfig.modelsByTask, "u"),
      })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByText(labels.azure.chooseDeployments)).toBeDefined();

  fireEvent.change(
    providerQueries().getByLabelText(labels.deploymentNamePlaceholder),
    {
      target: { value: "contracts-gpt" },
    },
  );
  fireEvent.click(
    providerQueries().getByRole("combobox", { name: labels.azure.family }),
  );
  const family = await screen.findByRole("option", { name: "OpenAI" });
  act(() => {
    fireEvent.pointerDown(family, { pointerType: "mouse", button: 0 });
    fireEvent.click(family);
  });
  fireEvent.click(
    providerQueries().getByRole("button", { name: labels.azure.addDeployment }),
  );
  const pickDeployment = async (role: keyof typeof labels.roles) => {
    const roleLabel = labels.roles[role];
    const row = screen.getByRole("group", { name: roleLabel });
    fireEvent.click(
      within(row).getByLabelText(
        labels.providerForRole.replace("{role}", () => roleLabel),
      ),
    );
    const provider = await screen.findByRole("option", {
      name: "Azure AI Foundry",
    });
    act(() => {
      fireEvent.pointerDown(provider, { pointerType: "mouse", button: 0 });
      fireEvent.click(provider);
    });
    await waitFor(() => {
      const model = within(row).getByLabelText(
        labels.modelForRole.replace("{role}", () => roleLabel),
      );
      expect(model instanceof HTMLInputElement ? model.value : null).toBe(
        "contracts-gpt",
      );
    });
  };
  // Browse follows fast and PDF is not Azure's, so these three are required.
  await pickDeployment("chat");
  await pickDeployment("fast");
  await pickDeployment("reasoning");
  expect(screen.queryByText(labels.azure.chooseDeployments)).toBeNull();
  // PDF has no Azure option: no listed deployment is a Claude one.
  expect(
    within(screen.getByRole("group", { name: labels.roles.pdf })).getByText(
      labels.roleUnavailable.replace("{provider}", () => "Azure AI Foundry"),
    ),
  ).toBeDefined();

  savePage();
  await waitFor(() => expect(writes()).toHaveLength(1));
  const deployment = { provider: "azure_foundry", modelId: "contracts-gpt" };
  const written: unknown = JSON.parse(writes().at(0)?.body ?? "null");
  expect(written).toMatchObject({
    providers: [
      {
        provider: "azure_foundry",
        endpoint,
        deployments: [{ name: "contracts-gpt", family: "openai" }],
        region: "global",
      },
    ],
    overrideModels: {
      chat: deployment,
      fast: deployment,
      reasoning: deployment,
    },
  });
  // The saved key stays on the server; none is sent.
  expect(JSON.stringify(written)).not.toContain("apiKey");
});
