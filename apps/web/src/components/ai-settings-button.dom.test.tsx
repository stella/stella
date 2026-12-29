import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  AI_ERROR_KINDS,
  AI_FAILURE_CODES,
  isFixedInAISettings,
} from "@stll/api-contract/ai-errors";
import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import { AI_PROVIDER_CONFIGURATION } from "@stll/api-contract/organization-ai-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import type { AnalysisFailureKey } from "@/features/case-law/queries/decision-analysis";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import { createWebTestEnvironment } from "../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/chat" });

const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { AnalysisErrorNotice } =
  await import("@/features/case-law/components/case-viewer/analysis/analysis-error-notice");
const { parseAnalysisResponse } =
  await import("@/features/case-law/queries/decision-analysis");
const { ChatErrorMessage } =
  await import("@/components/chat/chat-thread-messages");
const { getChatAssistantTurnError } =
  await import("@/components/chat/chat-ui-tools");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { toAPIError } = await import("@/lib/errors/api");
const { notifyUserError, setAISettingsWay } =
  await import("@/lib/errors/user-toast");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");

const user = {
  id: "ai-settings-user",
  activeOrganizationId: "ai-settings-organization",
  email: "dvorakova@example.test",
  name: "Hana Dvořáková",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const DRAFT_KEY = "thread-with-a-draft";
const DRAFT_TEXT = "Prepare the reply to the opposing party";
const SETTINGS_PATH = "/settings/organization/ai";
const FIXED_IN_SETTINGS = AI_ERROR_KINDS.filter(isFixedInAISettings);
const settingsButton = () =>
  screen.queryByRole("button", { name: messages.ai.keyRequired.cta }) ??
  screen.queryByRole("link", { name: messages.ai.keyRequired.cta });

afterEach(() => {
  cleanup();
  setAISettingsWay(null);
  useChatDraftStore.getState().clearDraft(DRAFT_KEY);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** The error of a stored turn, as a reload reads it. */
const failedTurn = (error: AIErrorKind): Error =>
  getChatAssistantTurnError({
    role: "assistant",
    parts: [],
    metadata: { turnOutcome: { type: "failed", error } },
  }) ?? panic("a failed turn carries an error");

/** The error of a refused analysis run, as the web reads the answer. */
const refusedAnalysis = (failure: {
  key: AnalysisFailureKey;
  settingsFailure: AIErrorKind | undefined;
}) => {
  const answer = parseAnalysisResponse({
    status: "error",
    code: "provider_refused",
    ...failure,
  });
  return answer?.status === "error"
    ? answer.error
    : panic("a refused run is an error");
};

type ShowOptions = {
  notice: ReactNode;
  providerConfiguration: (typeof AI_PROVIDER_CONFIGURATION)[keyof typeof AI_PROVIDER_CONFIGURATION];
};

const show = async ({ notice, providerConfiguration }: ShowOptions) => {
  const client = new QueryClient();
  client.setQueryData(
    aiAvailabilityOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { ...aiAvailableResponse(), providerConfiguration },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const chat = router.createRoute({
    getParentRoute: () => root,
    path: "/chat",
    component: () => <AIAvailabilityProvider>{notice}</AIAvailabilityProvider>,
  });
  const settings = router.createRoute({
    getParentRoute: () => root,
    path: SETTINGS_PATH,
    component: () => null,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/chat"] }),
    isServer: false,
    routeTree: root.addChildren([chat, settings]),
  });
  await appRouter.load();
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <router.RouterProvider router={appRouter} />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return appRouter;
};

const FAILURES = [
  { kind: "provider_billing", reason: messages.chat.sendErrorProviderBilling },
  {
    kind: "provider_credentials_rejected",
    reason: messages.chat.sendErrorProviderCredentialsRejected,
  },
] as const satisfies readonly { kind: AIErrorKind; reason: string }[];

test("the failures fixed in the AI settings are those of the provider account", () => {
  expect(FIXED_IN_SETTINGS).toEqual(FAILURES.map(({ kind }) => kind));
});

for (const { kind, reason } of FAILURES) {
  const errors = {
    "a failed turn": () => failedTurn(kind),
    "a refused request": () =>
      toAPIError({
        status: 502,
        value: { code: AI_FAILURE_CODES[kind], message: "Internal diagnostic" },
      }),
  };
  for (const [source, error] of Object.entries(errors)) {
    test(`${kind} of ${source} leads someone who may change the AI settings there, and keeps the draft`, async () => {
      useChatDraftStore.getState().appendParagraph(DRAFT_KEY, DRAFT_TEXT);
      const draft = useChatDraftStore.getState().getDraft(DRAFT_KEY);
      const appRouter = await show({
        notice: <ChatErrorMessage error={error()} isGenerating={false} />,
        providerConfiguration: AI_PROVIDER_CONFIGURATION.allowed,
      });
      expect(await screen.findByText(reason)).toBeDefined();
      // Nobody is taken away before they press.
      expect(appRouter.state.location.pathname).toBe("/chat");
      const button = settingsButton() ?? panic("a way to the settings");
      await act(async () => fireEvent.click(button));
      expect(appRouter.state.location.pathname).toBe(SETTINGS_PATH);
      expect(JSON.stringify(draft)).toContain(DRAFT_TEXT);
      expect(useChatDraftStore.getState().getDraft(DRAFT_KEY)).toEqual(draft);
    });

    test.each([
      AI_PROVIDER_CONFIGURATION.permissionRequired,
      AI_PROVIDER_CONFIGURATION.accountRestricted,
    ])(
      `${kind} of ${source} tells a member whom to ask, without a button (%s)`,
      async (providerConfiguration) => {
        await show({
          notice: <ChatErrorMessage error={error()} isGenerating={false} />,
          providerConfiguration,
        });
        expect(await screen.findByText(reason)).toBeDefined();
        expect(settingsButton()).toBeNull();
      },
    );
  }
}

test("another failure offers no way to the AI settings", async () => {
  await show({
    notice: (
      <ChatErrorMessage
        error={failedTurn("provider_unavailable")}
        isGenerating={false}
      />
    ),
    providerConfiguration: AI_PROVIDER_CONFIGURATION.allowed,
  });
  expect(
    await screen.findByText(messages.chat.sendErrorProviderUnavailable),
  ).toBeDefined();
  expect(settingsButton()).toBeNull();
});

test.each([
  {
    providerConfiguration: AI_PROVIDER_CONFIGURATION.allowed,
    key: { source: "organization", provider: "openai" },
    settingsFailure: "provider_billing",
    offered: true,
  },
  {
    providerConfiguration: AI_PROVIDER_CONFIGURATION.permissionRequired,
    key: { source: "organization", provider: "openai" },
    settingsFailure: "provider_billing",
    offered: false,
  },
  {
    // A spent rate limit or a refused text: nothing to change in settings.
    providerConfiguration: AI_PROVIDER_CONFIGURATION.allowed,
    key: { source: "organization", provider: "openai" },
    settingsFailure: undefined,
    offered: false,
  },
  {
    providerConfiguration: AI_PROVIDER_CONFIGURATION.allowed,
    key: { source: "platform" },
    settingsFailure: undefined,
    offered: false,
  },
] as const)(
  "an analysis refused on the $key.source key ($settingsFailure) offers the AI settings with $providerConfiguration: $offered",
  async ({ key, offered, providerConfiguration, settingsFailure }) => {
    const appRouter = await show({
      notice: (
        <AnalysisErrorNotice
          error={refusedAnalysis({ key, settingsFailure })}
          onRetry={() => undefined}
        />
      ),
      providerConfiguration,
    });
    expect(await screen.findByRole("alert")).toBeDefined();
    const button = settingsButton();
    expect(button !== null).toBe(offered);
    if (button !== null) {
      await act(async () => fireEvent.click(button));
      expect(appRouter.state.location.pathname).toBe(SETTINGS_PATH);
    }
  },
);

test.each([
  { may: true, kind: "provider_billing", offered: true },
  { may: true, kind: "provider_credentials_rejected", offered: true },
  { may: false, kind: "provider_billing", offered: false },
  { may: false, kind: "provider_credentials_rejected", offered: false },
  { may: true, kind: "provider_unavailable", offered: false },
] as const)(
  "a notice of $kind offers the AI settings only where they fix it and may be changed ($may)",
  async ({ may, kind, offered }) => {
    render(<ToastProvider closeLabel="Close notification" />);
    let opened = 0;
    setAISettingsWay(
      may
        ? () => {
            opened += 1;
          }
        : null,
    );
    await act(async () => {
      notifyUserError(
        toAPIError({
          status: 502,
          value: { code: AI_FAILURE_CODES[kind], message: "Diagnostic" },
        }),
        messages.errors.actionFailed,
      );
    });
    const button = settingsButton();
    expect(button !== null).toBe(offered);
    if (button !== null) {
      await act(async () => fireEvent.click(button));
    }
    expect(opened).toBe(offered ? 1 : 0);
  },
);

const NAMED_TEXT = {
  provider_billing: messages.ai.accountFailure.billing,
  provider_credentials_rejected: messages.ai.accountFailure.key,
};
const REFUSED_BY_OPENAI = {
  provider: "openai",
  code: null,
  message: "The provider's own words",
};

for (const { kind, reason } of FAILURES) {
  const named = NAMED_TEXT[kind].replace("{provider}", "OpenAI");
  const refused = (providerDiagnostic?: typeof REFUSED_BY_OPENAI) =>
    toAPIError({
      status: 502,
      value: {
        code: AI_FAILURE_CODES[kind],
        message: "Internal diagnostic",
        providerDiagnostic,
      },
    });
  const { allowed, permissionRequired } = AI_PROVIDER_CONFIGURATION;

  test.each([
    { may: allowed, diagnostic: REFUSED_BY_OPENAI, text: named },
    { may: permissionRequired, diagnostic: REFUSED_BY_OPENAI, text: reason },
    { may: allowed, diagnostic: undefined, text: reason },
    {
      may: allowed,
      diagnostic: { ...REFUSED_BY_OPENAI, provider: "some-new-provider" },
      text: reason,
    },
  ])(
    `${kind} in a chat names the provider only to whom may act on it ($may)`,
    async ({ may, diagnostic, text }) => {
      await show({
        notice: (
          <ChatErrorMessage error={refused(diagnostic)} isGenerating={false} />
        ),
        providerConfiguration: may,
      });
      expect(await screen.findByText(text)).toBeDefined();
    },
  );

  test.each([true, false])(
    `${kind} in a notice names the provider only to whom may act on it (%s)`,
    async (may) => {
      render(<ToastProvider closeLabel="Close notification" />);
      setAISettingsWay(may ? () => undefined : null);
      await act(async () => {
        notifyUserError(
          refused(REFUSED_BY_OPENAI),
          messages.errors.actionFailed,
        );
      });
      expect(screen.queryByText(named) !== null).toBe(may);
    },
  );

  test.each([allowed, permissionRequired])(
    `${kind} of an analysis names the provider only to whom may act on it (%s)`,
    async (providerConfiguration) => {
      await show({
        notice: (
          <AnalysisErrorNotice
            error={refusedAnalysis({
              key: { source: "organization", provider: "openai" },
              settingsFailure: kind,
            })}
            onRetry={() => undefined}
          />
        ),
        providerConfiguration,
      });
      expect(await screen.findByRole("alert")).toBeDefined();
      expect(screen.queryByText(named) !== null).toBe(
        providerConfiguration === allowed,
      );
    },
  );
}
