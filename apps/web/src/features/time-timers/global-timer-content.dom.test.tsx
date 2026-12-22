import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useFakeTimers } from "@stll/test-kit";

import type { TimeTimer } from "@/features/time-timers/timer.logic";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { MyTimeEntriesPage } from "@/lib/workspaces/queries/my-time-entries";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
// Auth client imports start the boot prefetch before the per-test transport.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { Profiler } = await import("react");
const { InfiniteQueryObserver, QueryClient, QueryClientProvider } =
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

const { myTimeEntriesInfiniteOptions } =
  await import("@/lib/workspaces/queries/my-time-entries");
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
  using _timers = useFakeTimers();
  const { queryClient } = mountTimer(() => {
    commits += 1;
  });
  // Let the timers and navigation queries settle without moving the clock.
  for (let round = 0; round < 10; round += 1) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
  }
  expect(paths).toContain(TIME_TIMERS_PATH);
  expect(queryClient.isFetching()).toBe(0);
  const settled = commits;

  // Several ticks of the one-second clock the elapsed time used to run on.
  await act(async () => {
    await jest.advanceTimersByTimeAsync(3000);
  });

  expect(commits).toBe(settled);
});

test("a confirmed timer whose reply is lost still appears once on the open timesheet", async () => {
  const matter = {
    id: toSafeId<"workspace">("lease"),
    name: "Lease",
    reference: "M-1",
    color: null,
    client: null,
  };
  const date = "2026-09-29";
  const timer = {
    id: toSafeId<"timeTimer">("paused-1"),
    matterId: matter.id,
    description: "Review schedule",
    state: "paused",
    accumulatedSeconds: 1800,
    lastResumedAt: null,
    startedAt: `${date}T10:00:00Z`,
    createdAt: `${date}T10:00:00Z`,
    updatedAt: `${date}T10:30:00Z`,
  } satisfies TimeTimer;
  const entry = {
    id: toSafeId<"timeEntry">("recorded-1"),
    activityGroup: "client",
    workspaceId: matter.id,
    workspaceName: matter.name,
    workspaceReference: matter.reference,
    dateWorked: date,
    durationMinutes: 30,
    billedMinutes: 30,
    narrative: timer.description,
    narrativeLanguage: null,
    billable: true,
    activityCode: null,
    status: "draft",
    source: "timer",
    timerStartedAt: null,
    returnComment: null,
  } satisfies MyTimeEntriesPage["items"][number];
  serveNoTimers();
  const fallback = globalThis.fetch;
  const writes: { method: string; body: unknown }[] = [];
  let committed = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/workspaces/navigation") {
        return Response.json({
          items: [],
          workspaces: [matter],
          nextCursor: null,
          limit: 100,
          features: { timeBilling: true },
        });
      }
      if (path === `/v1/rates/${matter.id}/resolve`) {
        return Response.json({ hourlyRate: 10_000, currency: "EUR" });
      }
      if (path === "/v1/time-entries/me") {
        return Response.json({
          items: committed ? [entry] : [],
          nextCursor: null,
          limit: 200,
          days: committed
            ? [{ dateWorked: date, loggedMinutes: 30, billableMinutes: 30 }]
            : [],
          loggedTodayMinutes: committed ? 30 : 0,
          dailyTargetMinutes: null,
          leftTodayMinutes: null,
        } satisfies MyTimeEntriesPage);
      }
      if (path === TIME_TIMERS_PATH) {
        return Response.json({
          items: committed ? [] : [timer],
          nextCursor: null,
        });
      }
      if (
        path === `${TIME_TIMERS_PATH}/${timer.id}` &&
        request.method === "PATCH"
      ) {
        writes.push({ method: request.method, body: await request.json() });
        return Response.json(timer);
      }
      if (
        path === `${TIME_TIMERS_PATH}/${timer.id}/confirm` &&
        request.method === "POST"
      ) {
        writes.push({ method: request.method, body: await request.json() });
        if (committed) {
          const { id, activityGroup, durationMinutes, billedMinutes } = entry;
          return Response.json({
            id,
            activityGroup,
            durationMinutes,
            billedMinutes,
          });
        }
        committed = true;
        throw new TypeError("Confirmation response lost");
      }
      return await fallback(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { view, queryClient } = mountTimer(() => undefined);
  const week = new InfiniteQueryObserver(
    queryClient,
    myTimeEntriesInfiniteOptions("org-a", "member", {
      startDate: date,
      endDate: date,
    }),
  );
  const stop = week.subscribe(() => undefined);
  const entries = () =>
    week.getCurrentResult().data?.pages.flatMap((page) => page.items);
  try {
    await waitFor(() => expect(entries()).toEqual([]));
    fireEvent.click(
      view.getByRole("button", { name: messages.billing.globalTimer.title }),
    );
    await view.findByText(matter.name);
    const confirm = () =>
      view.getByRole("button", { name: messages.billing.globalTimer.confirm });
    await act(async () => {
      fireEvent.click(confirm());
    });
    await waitFor(() => expect(confirm().hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirm());
    await view.findByRole("alert");
    await waitFor(() => expect(entries()).toEqual([entry]));
    const prepare = {
      method: "PATCH",
      body: { matterId: matter.id, description: timer.description },
    };
    const submit = {
      method: "POST",
      body: { timezoneId: "UTC", billable: true },
    };
    expect(writes).toEqual([prepare, submit]);
    fireEvent.click(confirm());
    await view.findByRole("button", { name: messages.billing.startTimer });
    expect(writes).toEqual([prepare, submit, submit]);
    expect(view.queryByText(timer.description)).toBeNull();
    expect(view.queryByRole("alert")).toBeNull();
    expect(entries()).toEqual([entry]);
  } finally {
    stop();
  }
});
