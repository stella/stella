import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { withFakeTimers } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
// Auth client imports start the boot prefetch before the per-test transport.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { Profiler } = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { GlobalTimerContent } =
  await import("@/features/time-timers/global-timer-content");

const TIME_TIMERS_PATH = "/v1/time-timers";

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  await unregisterDomEnvironment();
});

const serveNoTimers = (start?: Promise<Response>) => {
  const paths: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      paths.push(url.pathname);
      if (url.pathname === "/v1/workspaces/navigation") {
        return Response.json({
          items: [],
          workspaces: [],
          limit: 100,
          nextCursor: null,
          features: { timeBilling: true },
        });
      }
      if (url.pathname === "/v1/chat/threads") {
        return Response.json({ global: [], workspaces: [], nextCursor: null });
      }
      if (url.pathname === "/v1/organization-settings") {
        return Response.json({ timeNarrativeRequired: false });
      }
      if (start && url.pathname === "/v1/time-timers/start") {
        return await start;
      }
      if (url.pathname === TIME_TIMERS_PATH) {
        return Response.json({ items: [], nextCursor: null });
      }
      return Response.json(null);
    },
    { preconnect: () => undefined },
  );
  return paths;
};

const mountTimer = (onRender: () => void) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "org-a",
              email: "member@example.test",
              id: "member",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <Profiler id="global-timer" onRender={onRender}>
              <GlobalTimerContent />
            </Profiler>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { view, queryClient };
};

test("a pending timer keeps its narrative through dismissal and refusal", async () => {
  const start = Promise.withResolvers<Response>();
  const paths = serveNoTimers(start.promise);
  const { view } = mountTimer(() => undefined);
  const toggle = view.getByRole("button", {
    name: messages.billing.globalTimer.title,
  });
  fireEvent.click(toggle);
  fireEvent.click(
    await view.findByRole("button", { name: messages.billing.startTimer }),
  );
  const description = await view.findByLabelText(messages.billing.narrative);
  fireEvent.change(description, { target: { value: "Prepare hearing" } });
  try {
    fireEvent.click(
      view.getByRole("button", { name: messages.billing.startTimer }),
    );
    await waitFor(() => expect(paths).toContain("/v1/time-timers/start"));
    fireEvent.click(toggle);
    expect(view.getByDisplayValue("Prepare hearing") === description).toBe(
      true,
    );
    expect(description.closest("fieldset")).toHaveProperty("disabled", true);
  } finally {
    start.resolve(Response.json({ message: "Timer refused" }, { status: 400 }));
  }
  await waitFor(() => {
    expect(view.getByDisplayValue("Prepare hearing") === description).toBe(
      true,
    );
    expect(description.closest("fieldset")?.disabled).toBe(false);
  });
  fireEvent.click(view.getByRole("button", { name: messages.common.cancel }));
  expect(view.queryByDisplayValue("Prepare hearing")).toBeNull();
});

test("the header timer does not re-render while no timer runs", async () => {
  const paths = serveNoTimers();
  let commits = 0;
  await withFakeTimers(async (timers) => {
    const { queryClient } = mountTimer(() => {
      commits += 1;
    });
    // Let the timers and navigation queries settle without moving the clock.
    for (let round = 0; round < 10; round += 1) {
      await act(async () => {
        await timers.advance(0);
      });
    }
    expect(paths).toContain(TIME_TIMERS_PATH);
    expect(queryClient.isFetching()).toBe(0);
    const settled = commits;

    // Several ticks of the one-second clock the elapsed time used to run on.
    await act(async () => {
      await timers.advance(3000);
    });

    expect(commits).toBe(settled);
  });
});
