import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  AI_ERROR_KINDS,
  isFixedInDesktopSettings,
} from "@stll/api-contract/ai-errors";
import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import type { ChatLocalRunReadiness } from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

// A DOM for this file only; everything that touches it loads afterwards.
GlobalRegistrator.register({ url: "https://app.example.test/chat" });

const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const originalFetch = globalThis.fetch;

const { act } = await import("react");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { getChatAssistantTurnError } =
  await import("@/components/chat/chat-ui-tools");
const { DESKTOP_PING_URL } =
  await import("@/features/chat/desktop-launch.logic");
const { getDesktopLaunch } = await import("@/features/chat/desktop-launch");
const desktopBridge = await import("@/lib/desktop-bridge");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ChatErrorMessage } =
  await import("@/components/chat/chat-thread-messages");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const user = {
  id: "open-desktop-test-user",
  activeOrganizationId: "open-desktop-test-organization",
  email: "open-desktop@example.test",
  name: "Open desktop test",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const CONNECTED: ChatLocalRunReadiness = {
  status: "enabled",
  runners: [
    {
      desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
      appVersion: "0.9.91",
      connected: true,
      lastSeenAt: "2026-11-12T10:00:00.000Z",
      harnesses: [],
      linkedFolders: [],
    },
  ],
  maxApprovals: "full_auto",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * The error the page shows for a stored turn that failed with `error`, read
 * from the stored answer as a reload reads it.
 */
const failedTurn = (error: AIErrorKind): Error =>
  getChatAssistantTurnError({
    role: "assistant",
    parts: [],
    metadata: { turnOutcome: { type: "failed", error } },
  }) ?? panic("a failed turn carries an error");

test("a turn that failed with no computer connected offers Open stella desktop, which opens it once, waits for the computer, then sends the turn again", async () => {
  const error = failedTurn("local_runner_no_computer");
  // The member's computers are read until one connects; the read is held so
  // the test sees the wait.
  const readiness = Promise.withResolvers<Response>();
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      reads.push(url);
      return await readiness.promise;
    },
    { preconnect: () => undefined },
  );
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
    () => undefined,
  );
  const resends: number[] = [];

  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ChatErrorMessage
              error={error}
              isGenerating={false}
              onResend={() => {
                resends.push(resends.length);
              }}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  expect(
    view.getByText(messages.chat.localRun.refusalNoComputer),
  ).toBeDefined();
  expect(
    view.getByRole("button", { name: messages.chat.resend }),
  ).toBeDefined();
  const button = view.getByRole("button", {
    name: messages.settings.account.desktopOpenApp,
  });
  // The launch's progress is announced from a status region that is on the
  // page before it changes, outside the button.
  const status = view.getByRole("status");
  expect(status.textContent).toBe("");
  expect(button.contains(status)).toBe(false);

  await act(async () => {
    fireEvent.click(button);
  });

  // Opened on the click itself, and only once.
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(DESKTOP_PING_URL);
  const opening = await view.findByRole("button", {
    name: messages.settings.account.desktopCardOpeningTitle,
  });
  expect(opening.getAttribute("aria-disabled")).toBe("true");
  expect(view.getByRole("status")).toBe(status);
  expect(status.textContent).toBe(
    messages.settings.account.desktopCardOpeningTitle,
  );
  await act(async () => {
    fireEvent.click(opening);
  });
  expect(open).toHaveBeenCalledTimes(1);
  expect(resends).toEqual([]);
  expect(reads.some((url) => url.includes("/chat/local-runners"))).toBe(true);

  await act(async () => {
    readiness.resolve(json(CONNECTED));
    await readiness.promise;
  });

  await waitFor(() => {
    expect(resends).toEqual([0]);
  });
  expect(open).toHaveBeenCalledTimes(1);
  expect(
    await view.findByRole("button", {
      name: messages.settings.account.desktopOpenApp,
    }),
  ).toBeDefined();
});

test("a turn that failed for another reason offers no Open stella desktop", async () => {
  const error = failedTurn("local_runner_model_unavailable");

  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ChatErrorMessage
              error={error}
              isGenerating={false}
              onResend={() => undefined}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  expect(
    view.getByText(messages.chat.localRun.refusalModelUnavailable),
  ).toBeDefined();
  expect(
    view.queryByText(messages.chat.localRun.desktopSettingsSteps),
  ).toBeNull();
  expect(
    view.queryByRole("button", {
      name: messages.settings.account.desktopOpenApp,
    }),
  ).toBeNull();
});

/**
 * The no-computer refusal on the page, with stella desktop's connection
 * held until the test lets the computer connect.
 */
const renderHeldRefusal = async () => {
  const readiness = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(async () => await readiness.promise, {
    preconnect: () => undefined,
  });
  spyOn(desktopBridge, "openDesktopUrl").mockImplementation(() => undefined);
  const resends: number[] = [];
  const queryClient = new QueryClient();
  /** The card for `error`, as the page renders it. */
  const card = (error: Error) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ChatErrorMessage
              error={error}
              isGenerating={false}
              onResend={() => {
                resends.push(resends.length);
              }}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(card(failedTurn("local_runner_no_computer")));
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", {
        name: messages.settings.account.desktopOpenApp,
      }),
    );
  });
  const launch = getDesktopLaunch().pending();
  if (launch === null) {
    throw new Error("expected stella desktop to be opening");
  }
  /** The computer connects; resolves once the launch has seen it. */
  const connect = async () => {
    await act(async () => {
      readiness.resolve(json(CONNECTED));
      expect(await launch.outcome).toBe("connected");
      // What the click held runs within a few microtasks of the outcome;
      // twenty leave it ample room to send, were it still to.
      for (let turn = 0; turn < 20; turn += 1) {
        await Promise.resolve();
      }
    });
  };
  /** The page shows `error` in the card's place. */
  const show = (error: Error) => {
    view.rerender(card(error));
  };
  return { view, resends, connect, show };
};

test("Resend before the computer connects sends the turn once; the held resend is dropped", async () => {
  const page = await renderHeldRefusal();

  await act(async () => {
    fireEvent.click(
      page.view.getByRole("button", { name: messages.chat.resend }),
    );
  });
  expect(page.resends).toEqual([0]);

  await page.connect();

  expect(page.resends).toEqual([0]);
});

test("the same refusal read again while the computer connects still sends the turn once", async () => {
  const page = await renderHeldRefusal();

  // A read of the thread derives the stored refusal as a new error object.
  page.show(failedTurn("local_runner_no_computer"));
  await page.connect();

  expect(page.resends).toEqual([0]);
});

test("another refusal in its place before the computer connects drops the held resend", async () => {
  const page = await renderHeldRefusal();

  page.show(failedTurn("local_runner_model_unavailable"));
  await page.connect();

  expect(page.resends).toEqual([]);
});

test("a refusal that left the page before the computer connects sends nothing", async () => {
  const page = await renderHeldRefusal();

  page.view.unmount();
  await page.connect();

  expect(page.resends).toEqual([]);
});

test.each(AI_ERROR_KINDS.filter(isFixedInDesktopSettings))(
  "a turn that failed with %s says where in stella desktop to fix it and opens its settings there",
  (kind) => {
    const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
      () => undefined,
    );
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <ChatErrorMessage error={failedTurn(kind)} isGenerating={false} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(
      view.getByText(messages.chat.localRun.desktopSettingsSteps),
    ).toBeDefined();
    fireEvent.click(
      view.getByRole("button", {
        name: messages.settings.account.desktopOpenApp,
      }),
    );
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("stella://settings/agents");
  },
);
