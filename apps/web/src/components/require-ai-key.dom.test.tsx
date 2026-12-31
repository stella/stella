import type { PropsWithChildren, ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, spyOn, test } from "bun:test";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import type {
  ChatLocalRunTarget,
  ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import type { SafeErrorBody } from "@stll/api-contract/handler-refusal";
import {
  AI_PROVIDER_CONFIGURATION,
  AI_UNAVAILABLE_REASON,
} from "@stll/api-contract/organization-ai-availability";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { isOrganizationManagementRole, roles } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";
import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import {
  REFUSED_GOOGLE_KEY,
  refusedGoogleKeyText,
} from "@/__fixtures__/provider-refusal";
import { isProviderValue } from "@/components/ai-providers.logic";
import type { ChatSendPlace } from "@/components/chat/chat-send-gate";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cz/cases/1" });

const originalFetch = globalThis.fetch;
const AZURE_ENDPOINT = "https://fixture.openai.azure.com/openai";
let configStatus = 200;
let availabilityStatus = 200;
let availabilityHold: Promise<void> | null = null;
/** Holds the reads of the configuration back until it resolves. */
let configHold: Promise<void> | null = null;
let instanceProvisioned = false;
let computer: OrganizationAIAvailability["computer"] = { status: "none" };
let answersAsBeforeComputers = false;
let unavailableReason: NonNullable<
  OrganizationAIAvailability["unavailableReason"]
> = "provider_not_configured";
let providerConfiguration: OrganizationAIAvailability["providerConfiguration"] =
  "allowed";
let aiConfigRequests = 0;
let availabilityRequests = 0;
/** How many of the next availability reads fail, whatever the status after. */
let availabilityFailures = 0;
const model = { provider: "google", modelId: "gemini-3.8-flash" } as const;
const defaultModels = {
  chat: model,
  fast: model,
  reasoning: model,
  pdf: model,
  browse: model,
};
const googlePreview = {
  defaultModels,
  providerDefaultModels: [{ provider: "google", defaultModels }],
} satisfies Pick<
  OrganizationAIConfig,
  "defaultModels" | "providerDefaultModels"
>;
let orgConfigured = false;
/** Whose keys the organization stores once it is configured. */
let storedProviders = ["google"];
const storedRevision = () =>
  orgConfigured ? storedProviders.join("+") : "none";
const submissionSchema = v.object({
  revision: v.string(),
  providers: v.array(v.object({ provider: v.string() })),
});
const submissions: unknown[] = [];
let saveFailure: (Partial<SafeErrorBody> & { status: number }) | null = null;
const availabilityAnswer = (): OrganizationAIAvailability => {
  if (unavailableReason === "unreadable") {
    return aiUnavailableResponse({ providerConfiguration, unavailableReason });
  }
  if (instanceProvisioned || orgConfigured) {
    return {
      ...aiAvailableResponse(),
      instanceProvisioned,
      orgConfigured,
      providerConfiguration,
    };
  }
  return aiUnavailableResponse({
    computer,
    providerConfiguration,
    unavailableReason,
  });
};
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.startsWith("/api/auth/")) {
      return Response.json(null);
    }
    if (url.pathname.endsWith("/organization-settings/ai-availability")) {
      availabilityRequests += 1;
      if (availabilityHold !== null) {
        await availabilityHold;
      }
      if (availabilityFailures > 0) {
        availabilityFailures -= 1;
        return Response.json({ error: "Unavailable" }, { status: 500 });
      }
      if (availabilityStatus !== 200) {
        return Response.json(
          { error: "Unavailable" },
          { status: availabilityStatus },
        );
      }
      const answer = availabilityAnswer();
      return Response.json(
        answersAsBeforeComputers
          ? { ...answer, computer: undefined, computerActionKinds: undefined }
          : answer,
      );
    }
    if (
      url.pathname.endsWith("/organization-settings/ai-config/defaults-preview")
    ) {
      return Response.json(googlePreview);
    }
    if (url.pathname.endsWith("/templates/suggest-fields")) {
      return orgConfigured
        ? Response.json({
            suggestions: [{ literalText: "Brno", fieldPath: "address.city" }],
            ranOn: { target: "cloud" },
          })
        : Response.json({}, { status: 400 });
    }
    if (url.pathname.endsWith("/organization-settings/ai-config")) {
      aiConfigRequests += 1;
      if (
        (init?.method ?? (input instanceof Request ? input.method : "GET")) ===
        "POST"
      ) {
        const submission: unknown = await new Request(input, init).json();
        submissions.push(submission);
        if (saveFailure) {
          return Response.json(
            { message: "Internal diagnostic", ...saveFailure },
            { status: saveFailure.status },
          );
        }
        const { providers, revision } = v.parse(submissionSchema, submission);
        if (revision !== storedRevision()) {
          return Response.json(
            {
              code: API_VERSION_CONFLICT_ERROR_CODE,
              message: "Internal diagnostic",
            },
            { status: 409 },
          );
        }
        orgConfigured = true;
        storedProviders = providers.map(({ provider }) => provider);
      } else {
        if (configHold !== null) {
          await configHold;
        }
        if (configStatus !== 200) {
          return Response.json(
            { error: "Forbidden" },
            { status: configStatus },
          );
        }
      }
      if (orgConfigured) {
        return Response.json({
          ...googlePreview,
          revision: storedRevision(),
          providers: storedProviders
            .filter(isProviderValue)
            .map((provider) => ({
              provider,
              region: "global",
              apiKeyMasked: `${provider}****tial`,
              ...(provider === "azure_foundry"
                ? {
                    endpoint: AZURE_ENDPOINT,
                    deployments: {
                      status: "validated" as const,
                      deployments: [
                        { name: "main", family: "openai" as const },
                      ],
                    },
                  }
                : {}),
            })),
          overrideModels: null,
          decision: null,

          configured: true,
          instanceProvisioned: false,
          decisionInstanceProvisioned: false,
          verificationDecisionModel: { enabled: false, available: false },
          lawSuggestions: {
            enabled: false,
            available: false,
            writer: null,
            usedUpToday: null,
          },
        } satisfies OrganizationAIConfig);
      }
      return Response.json({
        revision: storedRevision(),
        configured: false,
        instanceProvisioned: false,
        decisionInstanceProvisioned: false,
        verificationDecisionModel: { enabled: false, available: false },
        lawSuggestions: {
          enabled: false,
          available: false,
          writer: null,
          usedUpToday: null,
        },
        providerDefaultModels: [],
        defaultModels: {
          chat: null,
          fast: null,
          reasoning: null,
          pdf: null,
          browse: null,
        },
      });
    }
    return Response.json({});
  },
  { preconnect: originalFetch.preconnect },
);

const {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  fireEvent,
  within,
  isInaccessible,
} = await import("@testing-library/react");
const { onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AIAvailabilityProvider, useAIKeyGate } =
  await import("./require-ai-key");
const { ChatSendGateNotice, pinnedToCloud, useChatKeyPrompt, useChatSendGate } =
  await import("./chat/chat-send-gate");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { createAppQueryClient } = await import("@/lib/react-query");

/** The notice above a chat whose turns need a cloud model. */
const CloudChatNotice = () => (
  <ChatSendGateNotice sendGate={useChatSendGate(pinnedToCloud())} />
);

afterEach(() => {
  cleanup();
  configStatus = 200;
  providerConfiguration = "allowed";
  availabilityStatus = 200;
  availabilityHold = null;
  configHold = null;
  instanceProvisioned = false;
  unavailableReason = "provider_not_configured";
  computer = { status: "none" };
  answersAsBeforeComputers = false;
  aiConfigRequests = 0;
  availabilityRequests = 0;
  availabilityFailures = 0;
  orgConfigured = false;
  storedProviders = ["google"];
  submissions.length = 0;
  saveFailure = null;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** Clicks, and lets the popup the click opens or closes take its place. */
const pressControl = async (control: Element) => {
  await act(async () => fireEvent.click(control));
};

const settle = async () => {
  for (let tick = 0; tick < 5; tick += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

test.each([
  [200, "cancel"],
  [403, "cancel"],
  [200, "escape"],
  [403, "escape"],
  [500, "cancel"],
] as const)(
  "an explicitly opened AI key dialog stays closed after dismissal (config read %d, %s)",
  async (status, dismissal) => {
    configStatus = status;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            email: "member@example.test",
            id: "user-1",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AIAvailabilityProvider>
                <CloudChatNotice />
              </AIAvailabilityProvider>
            </FormattingProvider>
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    );
    const isOpen = () => {
      const popup = screen
        .queryByRole("heading", { name: "Connect AI provider", hidden: true })
        ?.closest('[role="dialog"]');
      return (
        popup instanceof HTMLElement && popup.dataset["open"] !== undefined
      );
    };
    expect(isOpen()).toBe(false);
    await pressControl(
      await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
    );
    const heading = await screen.findByRole("heading", {
      name: "Connect AI provider",
    });
    expect(heading).toBeDefined();
    expect(isOpen()).toBe(true);
    await settle();
    if (status === 403) {
      expect(
        screen.getByText(
          "Only an organization admin can connect an AI provider.",
        ),
      ).toBeDefined();
      expect(screen.getByRole("button", { name: "Configure" }).title).toBe(
        "Only an organization admin can connect an AI provider.",
      );
    }
    if (status === 500) {
      // A failure that is not a refusal keeps the retry feedback.
      expect(
        screen.getByText(
          "Something went wrong. Try again, or reload the page if it keeps happening.",
        ),
      ).toBeDefined();
      expect(
        screen.queryByText(
          "Only an organization admin can connect an AI provider.",
        ),
      ).toBeNull();
    }
    if (dismissal === "cancel") {
      await pressControl(screen.getByRole("button", { name: "Cancel" }));
    } else {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    }
    await waitFor(() => {
      expect(isOpen()).toBe(false);
    });
    await settle();
    expect(isOpen()).toBe(false);
    queryClient.clear();
  },
);

test.each([
  ["permission_required", messages.ai.keyRequired.permissionRequired],
  ["account_restricted", messages.ai.keyRequired.accountFeaturesUnavailable],
] as const)(
  "%s capability explains unavailable AI without exposing configuration",
  async (capability, message) => {
    providerConfiguration = capability;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            email: "member@example.test",
            id: "user-1",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AIAvailabilityProvider>
                <CloudChatNotice />
              </AIAvailabilityProvider>
            </FormattingProvider>
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    );

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain(message);
    expect(
      screen.queryByRole("button", { name: messages.ai.keyRequired.cta }) ===
        null,
    ).toBe(true);
    expect(
      screen.queryByRole("dialog", { name: messages.ai.keyRequired.title }) ===
        null,
    ).toBe(true);
    expect(aiConfigRequests).toBe(0);
    queryClient.clear();
  },
);

test("an AI action a member cannot unblock says why instead of doing nothing", async () => {
  providerConfiguration = "permission_required";
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast-1");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const gates = new Map<"gate", ReturnType<typeof useAIKeyGate>>();
  const CaptureGate = () => {
    gates.set("gate", useAIKeyGate("chat.send"));
    return null;
  };
  try {
    render(
      <QueryClientProvider client={queryClient}>
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            email: "member@example.test",
            id: "user-1",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AIAvailabilityProvider>
                <CaptureGate />
              </AIAvailabilityProvider>
            </FormattingProvider>
          </IntlProvider>
        </AuthenticatedUserProvider>
      </QueryClientProvider>,
    );
    await settle();
    let proceeded: boolean | undefined;
    await act(async () => {
      proceeded = await gates.get("gate")?.ensureAIAvailable();
    });
    expect(proceeded).toBe(false);
    expect(toast).toHaveBeenCalledWith({
      title: messages.ai.keyRequired.permissionRequired,
      type: "info",
    });
    expect(
      screen.queryByRole("heading", { name: "Connect AI provider" }),
    ).toBeNull();
    expect(aiConfigRequests).toBe(0);
  } finally {
    toast.mockRestore();
    queryClient.clear();
  }
});

test("a press asks again before it refuses an action a computer runs", async () => {
  providerConfiguration = "allowed";
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const gates = new Map<"gate", ReturnType<typeof useAIKeyGate>>();
  const CaptureGate = () => {
    gates.set("gate", useAIKeyGate("versions.summarize"));
    return null;
  };
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "org-1",
          email: "member@example.test",
          id: "user-1",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AIAvailabilityProvider>
              <CaptureGate />
            </AIAvailabilityProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(gates.get("gate")?.availability).toBe("unavailable"),
  );

  computer = { status: "ready" };
  let proceeded: boolean | undefined;
  await act(async () => {
    proceeded = await gates.get("gate")?.ensureAIAvailable();
  });
  expect(proceeded).toBe(true);
  expect(
    screen.queryByRole("heading", { name: messages.ai.keyRequired.title }),
  ).toBeNull();
  await waitFor(() =>
    expect(gates.get("gate")?.availability).toBe("available"),
  );
  queryClient.clear();
});

test("a provider under another provider reuses the outer gate", async () => {
  configStatus = 200;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const gates = new Map<"inner" | "outer", ReturnType<typeof useAIKeyGate>>();
  const CaptureGate = ({ at }: { at: "inner" | "outer" }) => {
    gates.set(at, useAIKeyGate("chat.send"));
    return null;
  };
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "org-1",
          email: "member@example.test",
          id: "user-1",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AIAvailabilityProvider>
              <CaptureGate at="outer" />
              <AIAvailabilityProvider>
                <CaptureGate at="inner" />
              </AIAvailabilityProvider>
            </AIAvailabilityProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  await settle();
  // A second provider would hand the inner surface its own gate, and with it
  // a second dialog the outer surfaces cannot see or close.
  await waitFor(() =>
    expect(gates.get("outer")?.availability).toBe("unavailable"),
  );
  act(() => {
    gates.get("outer")?.openAIKeyDialog();
    gates.get("inner")?.openAIKeyDialog();
  });
  await screen.findByRole("dialog");
  expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
  queryClient.clear();
});

const { AIProviderSettingsBoundary: AIProviderSettingsAdmission } =
  await import("@/routes/_protected.settings/organization/-components/organization/ai-provider-settings-boundary");

const { AIConfigPageShell } =
  await import("@/routes/_protected.settings/-organization.models.pending");
const { useProviderRules, ProviderRules } =
  await import("@/routes/_protected.settings/organization/-components/organization/ai-provider-rules");

test("a failed refresh hides provider rules but preserves independent firm drafts", async () => {
  const title = messages.settings.organization.billingDrafts.title;
  const label = messages.organization.aiInstructions.title;
  const Boundary = () => {
    const slots = useProviderRules(
      <AIProviderSettingsAdmission pending={null} withheld={null}>
        {() => (
          <ProviderRules>
            <li>
              <input aria-label={label} dir="ltr" />
            </li>
          </ProviderRules>
        )}
      </AIProviderSettingsAdmission>,
    );
    return (
      <AIConfigPageShell
        {...slots}
        billingDrafts={
          <li>
            <input aria-label={title} dir="ltr" />
          </li>
        }
        whereAIRuns={<li>{WHERE_AI_RUNS}</li>}
      />
    );
  };
  const { queryClient } = renderSurface(Boundary);
  const field = await screen.findByRole("textbox", { name: label });
  const billing = screen.getByRole("textbox", { name: title });
  fireEvent.change(field, { target: { value: "instructions" } });
  fireEvent.change(billing, { target: { value: "guidelines" } });
  availabilityStatus = 500;
  await act(async () => queryClient.invalidateQueries());
  expect(await screen.findByRole("alert")).toBeDefined();
  expect(screen.queryByRole("textbox", { name: label })).toBeNull();
  expect(screen.getByRole("textbox", { name: title })).toBe(billing);
  expect(billing).toHaveProperty("value", "guidelines");
  availabilityStatus = 200;
  await pressControl(
    screen.getByRole("button", { name: messages.common.retry }),
  );
  expect(await screen.findByRole("textbox", { name: label })).toHaveProperty(
    "value",
    "instructions",
  );
  providerConfiguration = "permission_required";
  await act(async () => queryClient.invalidateQueries());
  await waitFor(() =>
    expect(screen.queryByRole("textbox", { name: label }) === null).toBe(true),
  );
  expect(screen.getByRole("textbox", { name: title })).toBe(billing);
  expect(screen.getAllByText(WHERE_AI_RUNS)).toHaveLength(1);
  queryClient.clear();
});

/** Where AI runs: beside the settings while they show, else on its own. */
const WHERE_AI_RUNS = messages.settings.organization.desktopAIActions.title;

/** The settings boundary with stand-ins for its slots. */
const AIProviderSettingsBoundary = ({ children }: PropsWithChildren) => (
  <AIProviderSettingsAdmission
    pending={<p role="status">{messages.common.loading}</p>}
    withheld={<p>{WHERE_AI_RUNS}</p>}
  >
    {({ hidden }) => (
      <>
        {children}
        {!hidden && <p>{WHERE_AI_RUNS}</p>}
      </>
    )}
  </AIProviderSettingsAdmission>
);

const surfaceBoundaries = {
  chat: ({ children }: PropsWithChildren) => (
    <>
      <CloudChatNotice />
      {children}
    </>
  ),
  settings: AIProviderSettingsBoundary,
};

const renderSurface = (
  Boundary: (props: PropsWithChildren) => ReactNode,
  children: ReactNode = <button type="button">{messages.common.cancel}</button>,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) => {
  const gates = new Map<"gate", ReturnType<typeof useAIKeyGate>>();
  const Capture = () => {
    gates.set("gate", useAIKeyGate("chat.send"));
    return null;
  };
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "org-1",
          email: "member@example.test",
          id: "user-1",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AIAvailabilityProvider>
              <Capture />
              <Boundary>{children}</Boundary>
            </AIAvailabilityProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return { queryClient, gates };
};

const { useTemplateFieldSuggestions } =
  await import("@/routes/knowledge/-components/use-template-field-suggestions");

test("automatic template suggestions follow availability through setup and revocation", async () => {
  const Probe = () => (
    <output>{useTemplateFieldSuggestions() ? "enabled" : "manual"}</output>
  );
  const { queryClient, gates } = renderSurface(
    surfaceBoundaries.chat,
    <Probe />,
  );
  await waitFor(() =>
    expect(gates.get("gate")?.availability).toBe("unavailable"),
  );
  expect(screen.getByText("manual")).toBeDefined();
  for (const available of [true, false]) {
    instanceProvisioned = available;
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    expect(
      await screen.findByText(available ? "enabled" : "manual"),
    ).toBeDefined();
  }
  queryClient.clear();
});

test.each([
  {
    code: "ai_config_provider_validation_failed",
    status: 400,
    message: messages.errors.apiCodes.aiConfigProviderValidationFailed,
  },
  {
    code: "ai_config_provider_unavailable",
    status: 502,
    message: messages.errors.apiCodes.aiConfigProviderUnavailable,
  },
])(
  "a rejected provider save keeps guidance until correction, then enables template suggestions after $code",
  async ({ code, status, message }) => {
    configStatus = 200;
    saveFailure = { code, status };
    const suggestions = new Map<
      string,
      ReturnType<typeof useTemplateFieldSuggestions>
    >();
    const Probe = () => {
      suggestions.set("template", useTemplateFieldSuggestions());
      return null;
    };
    const { queryClient } = renderSurface(surfaceBoundaries.chat, <Probe />);
    await pressControl(
      await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    const input = await dialog.findByLabelText(
      messages.organization.aiConfig.apiKey,
    );
    fireEvent.change(input, { target: { value: "example-credential" } });
    const save = () =>
      dialog.getByRole("button", {
        name: messages.organization.aiConfig.configure,
      });
    await pressWhenEnabled(save);
    expect(await dialog.findByText(message)).toBeDefined();
    expect(dialog.queryByText("Internal diagnostic")).toBeNull();
    expect(suggestions.get("template")).toBeNull();
    saveFailure = null;
    fireEvent.change(input, { target: { value: "corrected-credential" } });
    await waitFor(() =>
      expect(dialog.queryByText(message) === null).toBe(true),
    );
    expect(suggestions.get("template")).toBeNull();
    await pressControl(save());
    await waitFor(() =>
      expect(screen.queryByRole("dialog") === null).toBe(true),
    );
    expect(submissions).toMatchObject(
      ["example-credential", "corrected-credential"].map((apiKey) => ({
        providers: [{ provider: "google", apiKey }],
      })),
    );
    await waitFor(() =>
      expect(typeof suggestions.get("template")).toBe("function"),
    );
    const response = await suggestions.get("template")?.({
      text: "Place of signing: Brno",
    });
    expect(response?.data?.suggestions).toEqual([
      { literalText: "Brno", fieldPath: "address.city" },
    ]);
    queryClient.clear();
  },
);

test("a refused key is explained once, in the window, in the provider's words", async () => {
  configStatus = 200;
  saveFailure = { ...REFUSED_GOOGLE_KEY, status: 400 };
  const toast = spyOn(stellaToast, "add");
  try {
    const { queryClient } = renderSurface(surfaceBoundaries.chat, null);
    await pressControl(
      await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    const input = await dialog.findByLabelText(
      messages.organization.aiConfig.apiKey,
    );
    fireEvent.change(input, { target: { value: "example-credential" } });
    await pressWhenEnabled(() =>
      dialog.getByRole("button", {
        name: messages.organization.aiConfig.configure,
      }),
    );
    expect((await dialog.findByRole("alert")).textContent).toBe(
      refusedGoogleKeyText(messages.organization.aiConfig.providerKeyInvalid),
    );
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input).toHaveProperty("value", "example-credential");
    expect(
      dialog.queryByText(
        messages.errors.apiCodes.aiConfigProviderValidationFailed,
      ),
    ).toBeNull();
    expect(toast).not.toHaveBeenCalled();
    queryClient.clear();
  } finally {
    toast.mockRestore();
  }
});

// These are the production admission boundaries mounted by the two surfaces;
// send remains independently authorized by the API.
const roleSurfaceCases = Object.keys(roles).flatMap((role) =>
  Object.entries(surfaceBoundaries).map(([surface, Boundary]) => ({
    role,
    surface,
    Boundary,
  })),
);

test.each(roleSurfaceCases)(
  "$role × $surface: chat admission renders and settings follow configuration permission",
  async ({ role, surface, Boundary }) => {
    instanceProvisioned = true;
    providerConfiguration = isOrganizationManagementRole(role)
      ? "allowed"
      : "permission_required";
    const { queryClient, gates } = renderSurface(Boundary);
    await settle();
    const visible =
      surface !== "settings" || isOrganizationManagementRole(role);
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: messages.common.cancel }) !== null,
      ).toBe(visible);
    });
    expect(
      screen.queryByText(messages.ai.keyRequired.accountRestricted),
    ).toBeNull();
    expect(
      screen.queryByText(messages.ai.keyRequired.permissionRequired),
    ).toBeNull();
    expect(await gates.get("gate")?.ensureAIAvailable()).toBe(true);
    expect(aiConfigRequests).toBe(0);
    queryClient.clear();
  },
);

const missingCredentialsCases = [
  {
    capability: "allowed",
    message: messages.ai.keyRequired.description,
    actions: [messages.ai.keyRequired.cta, messages.common.retry],
  },
  {
    capability: "permission_required",
    message: messages.ai.keyRequired.permissionRequired,
    actions: [messages.common.retry],
  },
  {
    capability: "account_restricted",
    message: messages.ai.keyRequired.accountFeaturesUnavailable,
    actions: [],
  },
] as const;

test.each(missingCredentialsCases)(
  "missing credentials tell a member with $capability configuration what they can do",
  async ({ capability, message, actions }) => {
    providerConfiguration = capability;
    const { queryClient } = renderSurface(surfaceBoundaries.chat);

    const status = await screen.findByRole("status");
    expect(within(status).getByText(message)).toBeDefined();
    expect(
      within(status)
        .queryAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([...actions]);
    queryClient.clear();
  },
);

const unavailableSurfaceCases = Object.entries(surfaceBoundaries)
  .filter(([surface]) => surface !== "settings")
  .flatMap(([surface, Boundary]) =>
    ["unreadable", "403", "500"].map((failure) => ({
      surface,
      Boundary,
      failure,
    })),
  );

test.each(unavailableSurfaceCases)(
  "$surface preserves chat and blocks sends while availability is $failure, then retries",
  async ({ Boundary, failure }) => {
    unavailableReason =
      failure === "unreadable" ? "unreadable" : "provider_not_configured";
    availabilityStatus = failure === "unreadable" ? 200 : Number(failure);
    const { queryClient, gates } = renderSurface(Boundary);
    expect(
      await screen.findByText(messages.chat.sendErrorProviderUnavailable),
    ).toBeDefined();
    const chatControl = screen.getByRole("button", {
      name: messages.common.cancel,
    });
    expect(chatControl).toBeDefined();
    const gate = gates.get("gate");
    expect(gate).toBeDefined();
    let proceeded = true;
    await act(async () => {
      proceeded = (await gate?.ensureAIAvailable()) ?? true;
      gate?.openAIKeyDialog();
      gate?.openIfAIUnavailable();
    });
    expect(proceeded).toBe(false);
    expect(aiConfigRequests).toBe(0);
    expect(
      screen.queryByRole("heading", { name: messages.ai.keyRequired.title }),
    ).toBeNull();
    unavailableReason = "provider_not_configured";
    availabilityStatus = 200;
    instanceProvisioned = true;
    await pressControl(
      screen.getByRole("button", { name: messages.common.retry }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText(messages.chat.sendErrorProviderUnavailable) === null,
      ).toBe(true);
    });
    expect(await gates.get("gate")?.ensureAIAvailable()).toBe(true);
    expect(screen.getByRole("button", { name: messages.common.cancel })).toBe(
      chatControl,
    );
    queryClient.clear();
  },
);

test("a chat asks for a provider once when it opens, and again only after it could send", async () => {
  const OpenChat = () => {
    const sendGate = useChatSendGate(pinnedToCloud());
    useChatKeyPrompt(sendGate);
    return <ChatSendGateNotice sendGate={sendGate} />;
  };
  const { queryClient } = renderSurface(OpenChat);
  const dialog = await screen.findByRole("dialog");
  await pressControl(
    within(dialog).getByRole("button", { name: messages.common.cancel }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));

  const read = Promise.withResolvers<undefined>();
  availabilityHold = read.promise;
  let refresh!: Promise<void>;
  act(() => {
    refresh = queryClient.invalidateQueries();
  });
  // The notice stays where it is while the answer is read again, and what it
  // says holds until there is another one.
  const isReading = () =>
    screen
      .getByRole("button", { name: messages.common.retry })
      .getAttribute("aria-busy") === "true";
  await waitFor(() => expect(isReading()).toBe(true));
  expect(screen.getByRole("status").textContent).toContain(
    messages.ai.keyRequired.description,
  );
  await act(async () => {
    read.resolve(undefined);
    await refresh;
  });
  await waitFor(() => expect(isReading()).toBe(false));
  expect(screen.queryByRole("dialog")).toBeNull();

  instanceProvisioned = true;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  await waitFor(() => expect(screen.queryByRole("status") === null).toBe(true));
  instanceProvisioned = false;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(await screen.findByRole("dialog")).toBeDefined();
  queryClient.clear();
});

/** The app's own client, whose reads are repeated, with an answer it has. */
const clientWithAnswer = () => {
  const queryClient = createAppQueryClient();
  queryClient.setQueryData(
    aiAvailabilityOptions({ organizationId: "org-1", userId: "user-1" })
      .queryKey,
    availabilityAnswer(),
  );
  return queryClient;
};

/** Presses on a fake clock that stops where the press must be decided. */
const pressForThreeSeconds = async (
  press: () => Promise<boolean | undefined>,
) => {
  let proceeded: boolean | undefined;
  jest.useFakeTimers();
  const pressed = act(async () => {
    proceeded = await press();
  });
  // The request itself may take ten times as long.
  restoreRealTimers({ advanceMs: 3000 });
  await pressed;
  return proceeded;
};

test.each([
  { capability: "allowed", says: "dialog" },
  { capability: "permission_required", says: "toast" },
] as const)(
  "a press whose new read fails is decided by the known answer ($capability)",
  async ({ capability, says }) => {
    providerConfiguration = capability;
    const toast = spyOn(stellaToast, "add").mockReturnValue("toast-1");
    const queryClient = clientWithAnswer();
    const { gates } = renderSurface(
      surfaceBoundaries.chat,
      undefined,
      queryClient,
    );
    try {
      await settle();
      availabilityStatus = 500;
      expect(
        await pressForThreeSeconds(
          async () => await gates.get("gate")?.ensureAIAvailable(),
        ),
      ).toBe(false);
      expect(availabilityRequests).toBeGreaterThan(0);
      if (says === "dialog") {
        expect(screen.getByRole("dialog")).toBeDefined();
      } else {
        expect(toast).toHaveBeenCalledWith({
          title: messages.ai.keyRequired.permissionRequired,
          type: "info",
        });
      }
    } finally {
      toast.mockRestore();
      queryClient.clear();
    }
  },
);

test("an answer that comes after the press was decided closes the dialog of an action it lets run", async () => {
  computer = { status: "needs_login" };
  const queryClient = clientWithAnswer();
  const rewrites = new Map<"gate", ReturnType<typeof useAIKeyGate>>();
  const Rewrite = () => {
    rewrites.set("gate", useAIKeyGate("skills.rewrite-resource"));
    return null;
  };
  renderSurface(surfaceBoundaries.chat, <Rewrite />, queryClient);
  await settle();
  const read = Promise.withResolvers<undefined>();
  availabilityHold = read.promise;
  expect(
    await pressForThreeSeconds(
      async () => await rewrites.get("gate")?.ensureAIAvailable(),
    ),
  ).toBe(false);
  expect(screen.getByRole("dialog")).toBeDefined();

  computer = { status: "ready" };
  read.resolve(undefined);
  await waitFor(() =>
    expect(rewrites.get("gate")?.availability).toBe("available"),
  );
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  queryClient.clear();
});

test("a save refused over another admin's key keeps the typed one and stores both on the next", async () => {
  configStatus = 200;
  const { queryClient } = renderSurface(surfaceBoundaries.chat, null);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  const typedKey = async () =>
    await dialog.findByLabelText<HTMLInputElement>(
      messages.organization.aiConfig.apiKey,
    );
  fireEvent.change(await typedKey(), {
    target: { value: "example-credential" },
  });
  const save = dialog.getByRole("button", {
    name: messages.organization.aiConfig.configure,
  });
  await waitFor(() => expect(isDisabledControl(save)).toBe(false));

  orgConfigured = true;
  storedProviders = ["openai", "mistral"];
  fireEvent.click(save);

  expect(
    await dialog.findByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeDefined();
  expect(storedProviders).toEqual(["openai", "mistral"]);
  expect((await typedKey()).value).toBe("example-credential");
  for (const provider of storedProviders) {
    expect(
      dialog.getByText(new RegExp(`${provider}\\*+tial`, "u")),
    ).toBeDefined();
  }

  await waitFor(() => expect(isDisabledControl(save)).toBe(false));
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(submissions).toEqual([
    expect.objectContaining({ revision: "none" }),
    expect.objectContaining({
      revision: "openai+mistral",
      providers: [
        { provider: "openai", region: "global" },
        { provider: "mistral", region: "global" },
        { provider: "google", region: "global", apiKey: "example-credential" },
      ],
    }),
  ]);
  expect(storedProviders).toEqual(["openai", "mistral", "google"]);
  queryClient.clear();
});

test("an Azure key is asked for beside the address it goes to, and the saved one can be kept", async () => {
  configStatus = 200;
  const { queryClient } = renderSurface(surfaceBoundaries.chat, null);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  const { aiConfig } = messages.organization;
  fireEvent.change(await dialog.findByLabelText(aiConfig.apiKey), {
    target: { value: "example-credential" },
  });
  const save = dialog.getByRole("button", { name: aiConfig.configure });
  await waitFor(() => expect(isDisabledControl(save)).toBe(false));
  orgConfigured = true;
  storedProviders = ["azure_foundry"];
  fireEvent.click(save);

  fireEvent.click(
    await dialog.findByRole("button", { name: aiConfig.replaceKey }),
  );
  expect(dialog.getByLabelText(aiConfig.newApiKey)).toBeDefined();
  expect(dialog.getByLabelText<HTMLInputElement>(aiConfig.endpoint).value).toBe(
    AZURE_ENDPOINT,
  );

  fireEvent.click(
    within(
      dialog.getByLabelText(aiConfig.newApiKey).closest("div.min-w-0") ??
        panic("The key field has no row"),
    ).getByRole("button", { name: messages.common.cancel }),
  );
  expect(dialog.queryByLabelText(aiConfig.newApiKey)).toBeNull();
  expect(dialog.getByText(/azure_foundry\*+tial/u)).toBeDefined();
  queryClient.clear();
});

test("a key typed before the configuration was read is saved over it without a word of a change", async () => {
  configStatus = 200;
  let answer = () => {};
  configHold = new Promise((resolve) => {
    answer = resolve;
  });
  const { queryClient } = renderSurface(surfaceBoundaries.chat, null);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  const { aiConfig } = messages.organization;
  fireEvent.change(await dialog.findByLabelText(aiConfig.apiKey), {
    target: { value: "example-credential" },
  });
  orgConfigured = true;
  storedProviders = ["openai"];
  await act(async () => {
    answer();
    await configHold;
  });
  expect(await dialog.findByText(/openai\*+tial/u)).toBeDefined();
  const save = dialog.getByRole("button", { name: aiConfig.configure });
  await waitFor(() => expect(isDisabledControl(save)).toBe(false));
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(submissions).toEqual([
    expect.objectContaining({
      revision: "openai",
      providers: [
        { provider: "openai", region: "global" },
        { provider: "google", region: "global", apiKey: "example-credential" },
      ],
    }),
  ]);
  queryClient.clear();
});

test("a refused save says so when the connection goes before the settings are read again", async () => {
  configStatus = 200;
  const { queryClient } = renderSurface(surfaceBoundaries.chat, null);
  queryClient.setDefaultOptions({
    // Without a connection a write is still sent, as in the app.
    ...createAppQueryClient().getDefaultOptions(),
    queries: { retry: false },
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(
    await dialog.findByLabelText(messages.organization.aiConfig.apiKey),
    { target: { value: "example-credential" } },
  );
  const save = dialog.getByRole("button", {
    name: messages.organization.aiConfig.configure,
  });
  await waitFor(() => expect(isDisabledControl(save)).toBe(false));

  orgConfigured = true;
  storedProviders = ["openai"];
  const unsubscribe = queryClient.getMutationCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "pending") {
      onlineManager.setOnline(false);
    }
  });
  try {
    fireEvent.click(save);
    expect((await dialog.findByRole("alert")).textContent).toBe(
      messages.common.networkError,
    );
    expect(submissions).toHaveLength(1);
    expect(dialog.getByDisplayValue("example-credential")).toBeDefined();
  } finally {
    unsubscribe();
    onlineManager.setOnline(true);
    queryClient.clear();
  }
});

test("a refused save whose stored settings cannot be read again claims no merge", async () => {
  configStatus = 200;
  const { queryClient } = renderSurface(surfaceBoundaries.chat, null);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(
    await dialog.findByLabelText(messages.organization.aiConfig.apiKey),
    {
      target: { value: "example-credential" },
    },
  );
  const save = dialog.getByRole("button", {
    name: messages.organization.aiConfig.configure,
  });
  await waitFor(() => expect(isDisabledControl(save)).toBe(false));

  orgConfigured = true;
  storedProviders = ["openai"];
  // A status the read does not retry.
  configStatus = 400;
  fireEvent.click(save);

  expect(
    await dialog.findByText(messages.common.somethingWentWrong),
  ).toBeDefined();
  expect(submissions).toHaveLength(1);
  expect(
    dialog.queryByText(messages.organization.aiConfig.changedMeanwhile),
  ).toBeNull();
  expect(
    dialog.getByLabelText<HTMLInputElement>(
      messages.organization.aiConfig.apiKey,
    ).value,
  ).toBe("example-credential");
  queryClient.clear();
});

test("one failed read behind a press closes nothing a ready computer runs", async () => {
  computer = { status: "ready" };
  const queryClient = clientWithAnswer();
  const seen = new Set<string>();
  const Summarize = () => {
    seen.add(useAIKeyGate("versions.summarize").availability);
    return null;
  };
  const { gates } = renderSurface(
    surfaceBoundaries.chat,
    <Summarize />,
    queryClient,
  );
  await settle();
  availabilityFailures = 1;
  let proceeded = true;
  await act(async () => {
    proceeded = (await gates.get("gate")?.ensureAIAvailable()) ?? true;
  });
  expect(proceeded).toBe(false);
  // The read goes on behind the press: another press makes up for the failure,
  // and answers for its own kind, which no computer runs.
  let proceededAgain: boolean | undefined;
  await act(async () => {
    proceededAgain = await gates.get("gate")?.ensureAIAvailable();
  });
  expect(proceededAgain).toBe(false);
  await waitFor(() => expect(availabilityRequests).toBe(2));
  expect([...seen]).toEqual(["available"]);
  queryClient.clear();
});

/** Lets a press be decided while no time passes and its read stays open. */
const pressWhileReadHangs = async (
  press: () => Promise<boolean | undefined>,
) => {
  const read = Promise.withResolvers<undefined>();
  availabilityHold = read.promise;
  const outcome = { decided: false };
  jest.useFakeTimers();
  const pressed = act(async () => {
    const proceeded = await press();
    expect(proceeded).toBe(false);
    outcome.decided = true;
  });
  for (let tick = 0; tick < 50; tick += 1) {
    await Promise.resolve();
  }
  const { decided } = outcome;
  restoreRealTimers({ advanceMs: 3000 });
  read.resolve(undefined);
  await pressed;
  return decided;
};

test.each([
  { known: "what is missing", answers: true },
  { known: "nothing", answers: false },
])(
  "a press after a failed read is decided at once, knowing $known",
  async ({ answers }) => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("toast-1");
    if (!answers) {
      availabilityStatus = 500;
    }
    const { queryClient, gates } = renderSurface(surfaceBoundaries.chat);
    try {
      await waitFor(() =>
        expect(gates.get("gate")?.availability).toBe("unavailable"),
      );
      availabilityStatus = 500;
      await act(async () => {
        await queryClient.invalidateQueries();
      });
      const decided = await pressWhileReadHangs(
        async () => await gates.get("gate")?.ensureAIAvailable(),
      );
      expect(decided).toBe(true);
      expect(screen.queryByRole("dialog") !== null).toBe(answers);
      expect(toast.mock.calls).toEqual(
        answers
          ? []
          : [
              [
                {
                  title: messages.chat.sendErrorProviderUnavailable,
                  type: "info",
                },
              ],
            ],
      );
    } finally {
      toast.mockRestore();
      queryClient.clear();
    }
  },
);

test("the first failure of a press's own read decides it, and the page follows once a read succeeds", async () => {
  const queryClient = clientWithAnswer();
  const { gates } = renderSurface(
    surfaceBoundaries.chat,
    undefined,
    queryClient,
  );
  await settle();
  availabilityStatus = 500;
  await act(async () => {
    expect(await gates.get("gate")?.ensureAIAvailable()).toBe(false);
  });
  expect(availabilityRequests).toBe(1);
  expect(await screen.findByRole("dialog")).toBeDefined();

  availabilityStatus = 200;
  instanceProvisioned = true;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(gates.get("gate")?.availability).toBe("available");
  queryClient.clear();
});

test.each([{ answer: "available" }, { answer: "unreadable" }] as const)(
  "a key being typed outlives an answer that reads $answer",
  async ({ answer }) => {
    configStatus = 200;
    const { queryClient, gates } = renderSurface(surfaceBoundaries.chat);
    fireEvent.click(
      await screen.findByRole("button", { name: messages.ai.keyRequired.cta }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    const key = await dialog.findByLabelText(
      messages.organization.aiConfig.apiKey,
    );
    fireEvent.change(key, { target: { value: "example-cred" } });

    if (answer === "available") {
      // Someone else saved a key: the stored configuration changes as well.
      orgConfigured = true;
    } else {
      unavailableReason = "unreadable";
    }
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() =>
      expect(gates.get("gate")?.availability).toBe(
        answer === "available" ? "available" : "unavailable",
      ),
    );
    await settle();
    expect(screen.queryByRole("dialog") !== null).toBe(true);
    expect(screen.queryByDisplayValue("example-cred") !== null).toBe(true);
    queryClient.clear();
  },
);

test("a failed read does not take back what is known to be missing", async () => {
  const { queryClient } = renderSurface(surfaceBoundaries.chat);
  await screen.findByText(messages.ai.keyRequired.description);
  availabilityStatus = 500;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(screen.getByText(messages.ai.keyRequired.description)).toBeDefined();
  expect(
    screen.queryByText(messages.chat.sendErrorProviderUnavailable),
  ).toBeNull();
  queryClient.clear();
});

test("Retry after a failed first read stays in place while it reads", async () => {
  availabilityStatus = 500;
  const { queryClient } = renderSurface(surfaceBoundaries.chat);
  await screen.findByText(messages.chat.sendErrorProviderUnavailable);
  const read = Promise.withResolvers<undefined>();
  availabilityHold = read.promise;
  const retry = screen.getByRole("button", { name: messages.common.retry });
  await pressControl(retry);
  await waitFor(() => expect(retry.getAttribute("aria-busy")).toBe("true"));
  expect(retry.isConnected).toBe(true);
  expect(
    screen.getByText(messages.chat.sendErrorProviderUnavailable),
  ).toBeDefined();

  availabilityStatus = 200;
  instanceProvisioned = true;
  read.resolve(undefined);
  await waitFor(() => expect(retry.isConnected).toBe(false));
  queryClient.clear();
});

test("a failed availability refresh cannot reuse a cached successful provider read", async () => {
  instanceProvisioned = true;
  const { queryClient, gates } = renderSurface(surfaceBoundaries.chat);
  expect(
    await screen.findByRole("button", { name: messages.common.cancel }),
  ).toBeDefined();
  expect(await gates.get("gate")?.ensureAIAvailable()).toBe(true);
  availabilityStatus = 500;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(
    await screen.findByText(messages.chat.sendErrorProviderUnavailable),
  ).toBeDefined();
  let proceeded = true;
  await act(async () => {
    proceeded = (await gates.get("gate")?.ensureAIAvailable()) ?? true;
  });
  expect(proceeded).toBe(false);
  expect(aiConfigRequests).toBe(0);
  queryClient.clear();
});

test("settings admission shows loading feedback before mounting permitted controls", async () => {
  const admission = Promise.withResolvers<undefined>();
  availabilityHold = admission.promise;
  const { queryClient } = renderSurface(AIProviderSettingsBoundary);
  expect(screen.getByRole("status").textContent).toContain(
    messages.common.loading,
  );
  expect(
    screen.queryByRole("button", { name: messages.common.cancel }),
  ).toBeNull();
  expect(aiConfigRequests).toBe(0);
  await act(async () => {
    admission.resolve(undefined);
  });
  expect(
    await screen.findByRole("button", { name: messages.common.cancel }),
  ).toBeDefined();
  queryClient.clear();
});

const settingsReadFailures = [403, 500].flatMap((status) =>
  Object.values(AI_PROVIDER_CONFIGURATION).map((capability) => ({
    status,
    capability,
  })),
);

test.each(settingsReadFailures)(
  "settings admission read $status shows retry feedback and recovers to $capability",
  async ({ status, capability }) => {
    availabilityStatus = status;
    const { queryClient } = renderSurface(AIProviderSettingsBoundary);
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByText(messages.common.somethingWentWrong)).toBeDefined();
    expect(
      screen.queryByRole("button", { name: messages.common.cancel }),
    ).toBeNull();
    expect(screen.getAllByText(WHERE_AI_RUNS)).toHaveLength(1);
    expect(aiConfigRequests).toBe(0);
    availabilityStatus = 200;
    providerConfiguration = capability;
    await pressControl(
      screen.getByRole("button", { name: messages.common.retry }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("alert") === null).toBe(true);
      expect(screen.queryByRole("status") === null).toBe(true);
    });
    expect(
      screen.queryByRole("button", { name: messages.common.cancel }) !== null,
    ).toBe(capability === "allowed");
    expect(screen.getAllByText(WHERE_AI_RUNS)).toHaveLength(1);
    queryClient.clear();
  },
);

test("settings admission reports failed refreshes instead of retaining cached management permission", async () => {
  const { queryClient } = renderSurface(AIProviderSettingsBoundary);
  expect(
    await screen.findByRole("button", { name: messages.common.cancel }),
  ).toBeDefined();
  availabilityStatus = 500;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(await screen.findByRole("alert")).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.common.cancel }),
  ).toBeNull();
  availabilityStatus = 200;
  providerConfiguration = "permission_required";
  await pressControl(
    screen.getByRole("button", { name: messages.common.retry }),
  );
  await waitFor(() => {
    expect(screen.queryByRole("alert") === null).toBe(true);
  });
  expect(
    screen.queryByRole("button", { name: messages.common.cancel }),
  ).toBeNull();
  queryClient.clear();
});

test("settings admission keeps unsaved edits through a failed refresh", async () => {
  const { queryClient } = renderSurface(
    AIProviderSettingsBoundary,
    <input aria-label={messages.common.name} defaultValue="" dir="ltr" />,
  );
  const field = await screen.findByRole("textbox", {
    name: messages.common.name,
  });
  fireEvent.change(field, { target: { value: "unsaved edit" } });
  availabilityStatus = 500;
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(await screen.findByRole("alert")).toBeDefined();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getAllByText(WHERE_AI_RUNS)).toHaveLength(1);
  availabilityStatus = 200;
  await pressControl(
    screen.getByRole("button", { name: messages.common.retry }),
  );
  await waitFor(() => {
    expect(screen.queryByRole("alert") === null).toBe(true);
  });
  const restored = screen.getByRole("textbox", { name: messages.common.name });
  expect(restored).toBe(field);
  expect(screen.getByDisplayValue("unsaved edit")).toBe(field);
  queryClient.clear();
});

const CODEX_TARGET: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { ChatEditorProvider, useChatEditor, CHAT_SEND_SENT, CHAT_SEND_KEPT } =
  await import("./chat-editor-provider");
const { composerText } = await import("./chat-editor-source");
const { ChatInputSurface } = await import("./chat-input-surface");
const { LandingLayout } = await import("@stll/ui/landing");

const canaryThread = {
  scope: "global",
  threadId: toChatThreadId("availability-composer"),
} as const;

/** Where the composer's next turn runs. */
const TURN_TARGETS = {
  cloud: pinnedToCloud(),
  computer: {
    models: { state: { type: "ready" } },
    runTarget: CODEX_TARGET,
    awaitRunTarget: async (
      isAvailable: (target: ChatRunTarget) => Promise<boolean>,
    ) => ((await isAvailable(CODEX_TARGET)) ? CODEX_TARGET : null),
  },
  /** The chat's stored choice is not read yet. */
  notRead: { ...pinnedToCloud(), models: { state: { type: "loading" } } },
} as const;

type CanaryComposerProps = {
  target: keyof typeof TURN_TARGETS;
  controllers: Map<"editor", ReturnType<typeof useChatEditor>>;
  sends: string[];
};

const CanaryComposer = ({
  target,
  controllers,
  sends,
}: CanaryComposerProps) => {
  const controller = useChatEditor({ threadRef: canaryThread });
  controllers.set("editor", controller);
  const sendGate = useChatSendGate(TURN_TARGETS[target]);
  return (
    <LandingLayout
      hero={
        <ChatInputSurface
          controller={controller}
          models={null}
          sendGate={sendGate}
          variant="large"
          reservedCommands={{
            hasSentMessages: false,
            hasSentOrQueuedMessages: false,
          }}
          onSubmit={async (draft) => {
            if (!(await sendGate.ensureAvailable())) {
              return CHAT_SEND_KEPT;
            }
            sends.push(draft.html);
            return CHAT_SEND_SENT;
          }}
        />
      }
    >
      {null}
    </LandingLayout>
  );
};

test("a held send says whether AI or the chat's own choice holds it", async () => {
  const placeOn = async (target: Parameters<typeof useChatSendGate>[0]) => {
    const seen = new Map<"gate", ReturnType<typeof useChatSendGate>>();
    const { queryClient } = renderSurface(() => {
      seen.set("gate", useChatSendGate(target));
      return null;
    });
    await settle();
    let place: ChatSendPlace | undefined;
    await act(async () => {
      place = await seen.get("gate")?.awaitPlace();
    });
    queryClient.clear();
    cleanup();
    return place;
  };
  // No provider is connected: a cloud turn is held for it.
  expect(await placeOn(TURN_TARGETS.cloud)).toEqual({
    type: "held",
    reason: "ai-unavailable",
  });
  expect(await placeOn(TURN_TARGETS.computer)).toEqual({
    type: "open",
    runTarget: CODEX_TARGET,
  });
  // The choice is not stored, or is another one than was shown.
  expect(
    await placeOn({
      ...TURN_TARGETS.cloud,
      awaitRunTarget: async () => await Promise.resolve(null),
    }),
  ).toEqual({ type: "held", reason: "choice-unsettled" });
});

const renderCanaryComposer = (target: keyof typeof TURN_TARGETS = "cloud") => {
  const controllers = new Map<"editor", ReturnType<typeof useChatEditor>>();
  const sends: string[] = [];
  const surface = renderSurface(
    ({ children }) => <div>{children}</div>,
    <ChatThreadTestRouter>
      <ChatEditorProvider>
        <CanaryComposer
          controllers={controllers}
          sends={sends}
          target={target}
        />
      </ChatEditorProvider>
    </ChatThreadTestRouter>,
  );
  return { ...surface, controllers, sends };
};

const composerAvailabilityCases = [
  { type: "available" } as const,
  ...Object.values(AI_UNAVAILABLE_REASON).map(
    (reason) => ({ type: "unavailable", reason }) as const,
  ),
  ...[403, 500].map((status) => ({ type: "readFailed", status }) as const),
];

test.each(composerAvailabilityCases)(
  "the real chat textbox stays editable and sends follow provider state: %j",
  async (state) => {
    switch (state.type) {
      case "available":
        instanceProvisioned = true;
        break;
      case "unavailable":
        unavailableReason = state.reason;
        break;
      case "readFailed":
        availabilityStatus = state.status;
        break;
    }
    const { queryClient, controllers, sends } = renderCanaryComposer();
    const textbox = await screen.findByRole("textbox", {
      name: messages.chat.placeholder,
    });
    await settle();
    expect(textbox.getAttribute("contenteditable")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      controllers
        .get("editor")
        ?.setContent(composerText("Which clauses need revision?"));
    });
    const send = screen.getByRole("button", { name: messages.chat.sendPrompt });
    expect(isDisabledControl(send)).toBe(state.type !== "available");
    fireEvent.keyDown(textbox, { key: "Enter" });
    await settle();
    expect(sends.length).toBe(state.type === "available" ? 1 : 0);
    if (state.type !== "available") {
      expect(send.getAttribute("aria-disabled")).toBe("true");
      expect(textbox.textContent).toContain("Which clauses need revision?");
      unavailableReason = "provider_not_configured";
      availabilityStatus = 200;
      instanceProvisioned = true;
      await pressControl(
        screen.getByRole("button", { name: messages.common.retry }),
      );
      await waitFor(() => {
        expect(isDisabledControl(send)).toBe(false);
      });
      expect(
        screen.getByRole("textbox", { name: messages.chat.placeholder }),
      ).toBe(textbox);
      expect(textbox.textContent).toContain("Which clauses need revision?");
      await pressControl(send);
      await waitFor(() => {
        expect(sends.length).toBe(1);
      });
    }
    queryClient.clear();
  },
);

test("the real chat textbox mounts during a pending availability read", async () => {
  const admission = Promise.withResolvers<undefined>();
  availabilityHold = admission.promise;
  const { queryClient, controllers, sends } = renderCanaryComposer();
  const textbox = await screen.findByRole("textbox", {
    name: messages.chat.placeholder,
  });
  await act(async () => {
    controllers
      .get("editor")
      ?.setContent(composerText("Which clauses need revision?"));
  });
  expect(
    screen
      .getByRole("button", {
        name: messages.chat.sendPrompt,
        description: messages.common.loading,
      })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  expect(textbox.getAttribute("contenteditable")).toBe("true");
  // A visible loading line would shift the editor when admission resolves.
  expect(
    screen
      .getAllByText(messages.common.loading)
      .every((label) => isInaccessible(label)),
  ).toBe(true);
  expect(sends.length).toBe(0);
  instanceProvisioned = true;
  await act(async () => {
    admission.resolve(undefined);
  });
  await waitFor(() => {
    expect(
      isDisabledControl(
        screen.getByRole("button", { name: messages.chat.sendPrompt }),
      ),
    ).toBe(false);
  });
  expect(screen.getByRole("textbox", { name: messages.chat.placeholder })).toBe(
    textbox,
  );
  queryClient.clear();
});

/** Type a prompt; the Send button it leaves. */
const writePrompt = async ({
  controllers,
}: Pick<ReturnType<typeof renderCanaryComposer>, "controllers">) => {
  await screen.findByRole("textbox", { name: messages.chat.placeholder });
  await act(async () => {
    controllers
      .get("editor")
      ?.setContent(composerText("Which clauses need revision?"));
  });
  return screen.getByRole("button", { name: messages.chat.sendPrompt });
};

test.each(composerAvailabilityCases)(
  "a chat on the member's computer sends whatever the cloud answers: %j",
  async (state) => {
    if (state.type === "readFailed") {
      availabilityStatus = state.status;
    } else if (state.type === "unavailable") {
      unavailableReason = state.reason;
    }
    const composer = renderCanaryComposer("computer");
    const send = await writePrompt(composer);
    await settle();
    expect(isDisabledControl(send)).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
    await pressControl(send);
    await waitFor(() => {
      expect(composer.sends.length).toBe(1);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    composer.queryClient.clear();
  },
);

test("a chat on the member's computer does not wait for the cloud's answer", async () => {
  const admission = Promise.withResolvers<undefined>();
  availabilityHold = admission.promise;
  const composer = renderCanaryComposer("computer");
  const send = await writePrompt(composer);
  expect(isDisabledControl(send)).toBe(false);
  await pressControl(send);
  await waitFor(() => {
    expect(composer.sends.length).toBe(1);
  });
  admission.resolve(undefined);
  composer.queryClient.clear();
});

test("a chat whose place is not read yet asks for no cloud model", async () => {
  const composer = renderCanaryComposer("notRead");
  await writePrompt(composer);
  await settle();
  const send = screen.getByRole("button", {
    name: messages.chat.sendPrompt,
    description: messages.common.loading,
  });
  expect(isDisabledControl(send)).toBe(true);
  expect(screen.queryByText(messages.ai.keyRequired.description)).toBeNull();
  composer.queryClient.clear();
});

test.each([
  { cloud: true, sends: true, target: "cloud" },
  { cloud: false, sends: false, target: "cloud" },
  { cloud: false, sends: true, target: "computer" },
] as const)(
  "a server that does not say what the member's computers can do yet leaves the chat as it was: %j",
  async ({ cloud, sends, target }) => {
    answersAsBeforeComputers = true;
    instanceProvisioned = cloud;
    const composer = renderCanaryComposer(target);
    const send = await writePrompt(composer);
    await waitFor(() =>
      expect(composer.gates.get("gate")?.availability).toBe(
        cloud ? "available" : "unavailable",
      ),
    );
    expect(isDisabledControl(send)).toBe(!sends);
    await pressControl(send);
    await settle();
    expect(composer.sends).toHaveLength(sends ? 1 : 0);
    composer.queryClient.clear();
  },
);

test("a member who may start no AI work is told so on their computer too", async () => {
  unavailableReason = "member_assignment_required";
  computer = { status: "not_permitted" };
  const composer = renderCanaryComposer("computer");
  const send = await writePrompt(composer);
  await waitFor(() => {
    expect(isDisabledControl(send)).toBe(true);
  });
  expect(await screen.findByRole("status")).toBeDefined();
  await pressControl(send);
  await settle();
  expect(composer.sends).toEqual([]);
  composer.queryClient.clear();
});
