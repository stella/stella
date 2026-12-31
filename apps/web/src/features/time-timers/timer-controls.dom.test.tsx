import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import type { OrganizationRoleName } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useFakeTimers } from "@stll/test-kit";

import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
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
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { rootKeys } = await import("@/lib/account/auth-query-keys.logic");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SidebarMenuItem, SidebarProvider, SidebarTrigger } =
  await import("@/components/sidebar");
const { StartTimerButton, TimerHeaderChip, TimerNavControls } =
  await import("@/features/time-timers/timer-controls");

const { useTimerMutation } = await import("@/features/time-timers/mutations");
const { myTimeEntriesInfiniteOptions } =
  await import("@/lib/workspaces/queries/my-time-entries");
const TIME_TIMERS_PATH = "/v1/time-timers";

// Browsers read `preventScroll`, and Base UI returns the focus after a press
// outside only where they do; happy-dom ignores the option, which would let
// the tests of such a press pass whatever the panel does.
const focusElement = HTMLElement.prototype.focus;
HTMLElement.prototype.focus = function focus(options) {
  void options?.preventScroll;
  focusElement.call(this, options);
};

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

const serveNoTimers = (
  start?: Promise<Response>,
  timeLockedThroughMonth: string | Promise<string> | null = null,
) => {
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
        return Response.json({
          timeNarrativeRequired: false,
          timeEditWindowDays: null,
          timeLockedThroughMonth: await timeLockedThroughMonth,
        });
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

/** The controls beside the row's own link, as the sidebar places them. */
const TimesheetsRow = () => (
  <SidebarMenuItem>
    <a href="/time">{messages.billing.timesheets}</a>
    <TimerNavControls />
  </SidebarMenuItem>
);

const mountTimer = (
  onRender: () => void,
  children: ReactNode = <TimesheetsRow />,
  {
    role = "owner",
    sidebarOpen = true,
  }: { role?: OrganizationRoleName; sidebarOpen?: boolean } = {},
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, role);
  queryClient.setQueryData(rootKeys.activeMember, {
    role,
    billingAccess: false,
  });
  queryClient.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: "member" },
    session: {
      ...MEMBER_SESSION.session,
      userId: "member",
      activeOrganizationId: "org-a",
    },
  });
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
              <SidebarProvider defaultOpen={sidebarOpen}>
                {children}
              </SidebarProvider>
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
  const toggle = await view.findByRole("button", {
    name: messages.billing.startTimer,
  });
  fireEvent.click(toggle);
  const description = await view.findByLabelText(messages.billing.narrative);
  fireEvent.change(description, { target: { value: "Prepare hearing" } });
  try {
    fireEvent.click(
      within(view.getByRole("dialog")).getByRole("button", {
        name: messages.billing.startTimer,
      }),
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
  // With no timer to go back to, the panel closes.
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
});

test("the sidebar timer does not re-render while no timer runs", async () => {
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
    timezoneId: "UTC",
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
    updatedAt: null,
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
      await view.findByRole("button", {
        name: messages.billing.globalTimer.title,
      }),
    );
    await view.findByText(matter.name);
    const confirm = () =>
      view.getByRole("button", { name: messages.common.logTime });
    await act(async () => {
      fireEvent.click(confirm());
    });
    await pressWhenEnabled(() => confirm());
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
    await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
    expect(writes).toEqual([prepare, submit, submit]);
    expect(view.queryByText(timer.description)).toBeNull();
    expect(view.queryByRole("alert")).toBeNull();
    expect(entries()).toEqual([entry]);
  } finally {
    stop();
  }
});

test.each([{ outcome: "saved" }, { outcome: "lost" }, { outcome: "refused" }])(
  "pausing reads the timers back once and leaves the week alone ($outcome)",
  async ({ outcome }) => {
    const running = {
      id: toSafeId<"timeTimer">("running-1"),
      matterId: null,
      description: "Draft the reply",
      state: "running",
      accumulatedSeconds: 60,
      lastResumedAt: "2026-09-29T10:00:00Z",
      startedAt: "2026-09-29T10:00:00Z",
      createdAt: "2026-09-29T10:00:00Z",
      updatedAt: "2026-09-29T10:00:00Z",
    } satisfies TimeTimer;
    serveNoTimers();
    const fallback = globalThis.fetch;
    const calls: string[] = [];
    let paused = false;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        calls.push(`${request.method} ${path}`);
        if (path === TIME_TIMERS_PATH) {
          return Response.json({
            items: [
              paused
                ? { ...running, state: "paused", lastResumedAt: null }
                : running,
            ],
            nextCursor: null,
          });
        }
        if (path === `${TIME_TIMERS_PATH}/${running.id}/pause`) {
          if (outcome === "refused") {
            return Response.json(
              { message: "Timer changed elsewhere" },
              { status: 409 },
            );
          }
          paused = true;
          if (outcome === "lost") {
            throw new TypeError("Pause response lost");
          }
          return Response.json({});
        }
        return await fallback(request);
      },
      { preconnect: originalFetch.preconnect },
    );
    const { view, queryClient } = mountTimer(() => undefined);
    const { queryKey, meta } = myTimeEntriesInfiniteOptions("org-a", "member", {
      startDate: "2026-09-29",
      endDate: "2026-09-29",
    });
    queryClient.getQueryCache().build(queryClient, { queryKey, meta });
    queryClient.setQueryData(queryKey, { pages: [], pageParams: [] });
    fireEvent.click(
      await view.findByRole("button", {
        name: messages.billing.globalTimer.title,
      }),
    );
    // The row and the panel both offer it; press the panel's.
    const pressable = (name: string) => view.queryAllByRole("button", { name });
    const { pause: pauseLabel, resume } = messages.billing.globalTimer;
    await waitFor(() => expect(pressable(pauseLabel)).toHaveLength(2));
    const pause = pressable(pauseLabel).at(-1) ?? panic("Expected the panel");
    const timerReads = () =>
      calls.filter((call) => call === `GET ${TIME_TIMERS_PATH}`).length;
    expect(timerReads()).toBe(1);
    await act(async () => {
      fireEvent.click(pause);
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(timerReads()).toBe(2);
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    const refused = outcome === "refused";
    expect(pressable(resume).length > 0).toBe(!refused);
    expect(pressable(pauseLabel).length > 0).toBe(refused);
    expect(view.queryByRole("alert") !== null).toBe(outcome !== "saved");
  },
);

test("timer commands from two controls reach the server in order", async () => {
  serveNoTimers();
  const fallback = globalThis.fetch;
  const paused = Promise.withResolvers<undefined>();
  const writes: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") {
        return await fallback(request);
      }
      const { pathname } = new URL(request.url);
      writes.push(pathname);
      if (pathname.endsWith("/pause")) {
        await paused.promise;
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
  const Controls = () => {
    const header = useTimerMutation();
    const form = useTimerMutation();
    return (
      <>
        <button
          type="button"
          onClick={() => header.mutate({ type: "pause", id: "one" })}
        >
          {messages.billing.globalTimer.pause}
        </button>
        <button
          type="button"
          onClick={() =>
            form.mutate({ type: "start", matterId: null, description: "Two" })
          }
        >
          {messages.billing.startTimer}
        </button>
      </>
    );
  };
  const { view } = mountTimer(() => undefined, <Controls />);
  const pausePath = `${TIME_TIMERS_PATH}/one/pause`;
  await act(async () => {
    fireEvent.click(view.getByText(messages.billing.globalTimer.pause));
  });
  await waitFor(() => expect(writes).toEqual([pausePath]));
  await act(async () => {
    fireEvent.click(view.getByText(messages.billing.startTimer));
  });
  expect(writes).toEqual([pausePath]);
  paused.resolve(undefined);
  await waitFor(() =>
    expect(writes).toEqual([pausePath, `${TIME_TIMERS_PATH}/start`]),
  );
});

test.each([
  { answer: "gone", code: "time_timer_not_found" },
  // The timer still exists; only its original matter is out of reach.
  { answer: "refused", code: undefined },
])("a not-found answer to discarding a timer ($answer)", async ({ code }) => {
  const timer = {
    id: toSafeId<"timeTimer">("paused-1"),
    matterId: null,
    description: "Draft the reply",
    state: "paused",
    accumulatedSeconds: 60,
    lastResumedAt: null,
    startedAt: "2026-09-29T10:00:00Z",
    createdAt: "2026-09-29T10:00:00Z",
    updatedAt: "2026-09-29T10:00:00Z",
  } satisfies TimeTimer;
  serveNoTimers();
  const fallback = globalThis.fetch;
  let gone = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "DELETE") {
        gone = code !== undefined;
        return Response.json({ code, message: "Not found" }, { status: 404 });
      }
      if (path === TIME_TIMERS_PATH && !gone) {
        return Response.json({ items: [timer], nextCursor: null });
      }
      return await fallback(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { view } = mountTimer(() => undefined);
  fireEvent.click(
    await view.findByRole("button", {
      name: messages.billing.globalTimer.title,
    }),
  );
  const discard = { name: messages.billing.globalTimer.discard };
  fireEvent.click(await view.findByRole("button", discard));
  fireEvent.click(await view.findByRole("button", discard));
  if (code === undefined) {
    await view.findByRole("alert");
    expect(view.queryByText(timer.description) === null).toBe(false);
    return;
  }
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  expect(view.queryByText(timer.description) === null).toBe(true);
  expect(view.queryByRole("alert")).toBeNull();
});

/** Ahead of any clock, so a running timer shows exactly what it has kept. */
const RESUMED_AT = "2099-01-01T00:00:00Z";

const timerAt = (
  id: string,
  state: TimeTimer["state"],
  updatedAt: string,
): TimeTimer => ({
  id: toSafeId<"timeTimer">(id),
  matterId: null,
  description: id,
  state,
  accumulatedSeconds: 3725,
  lastResumedAt: state === "running" ? updatedAt : null,
  startedAt: "2026-09-29T08:00:00Z",
  createdAt: "2026-09-29T08:00:00Z",
  updatedAt,
});

/** Serves timers that pause and resume, and records each command. */
const serveTimers = (
  initial: TimeTimer[],
  refusal?: { message: string },
  timeLockedThroughMonth: string | null = null,
) => {
  serveNoTimers(undefined, timeLockedThroughMonth);
  const fallback = globalThis.fetch;
  const commands: string[] = [];
  let timers = initial;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === TIME_TIMERS_PATH) {
        return Response.json({ items: timers, nextCursor: null });
      }
      const [, id, action] =
        /\/time-timers\/([^/]+)\/(pause|resume)$/u.exec(pathname) ?? [];
      if (id === undefined || action === undefined) {
        return await fallback(request);
      }
      commands.push(`${action} ${id}`);
      if (refusal) {
        return Response.json(refusal, { status: 409 });
      }
      timers = timers.map((timer) =>
        timer.id === id
          ? timerAt(id, action === "pause" ? "paused" : "running", RESUMED_AT)
          : timer,
      );
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
  return commands;
};

const { title, pause, resume } = messages.billing.globalTimer;
const { startTimer } = messages.billing;

test("the open sidebar pauses and resumes in one press, without the panel", async () => {
  const commands = serveTimers([timerAt("one", "running", RESUMED_AT)]);
  const { view } = mountTimer(() => undefined);
  const elapsed = await view.findByRole("button", { name: title });
  expect(elapsed.textContent).toBe("01:02:05");
  expect(view.queryByRole("button", { name: startTimer })).toBeNull();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: pause }));
  });
  await pressWhenEnabled(() => view.getByRole("button", { name: resume }));
  await view.findByRole("button", { name: pause });
  expect(commands).toEqual(["pause one", "resume one"]);
  expect(view.queryByRole("dialog")).toBeNull();
});

test("a refused pause leaves the timer running", async () => {
  const commands = serveTimers([timerAt("one", "running", RESUMED_AT)], {
    message: "Timer changed elsewhere",
  });
  const { view, queryClient } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: pause }));
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  expect(commands).toEqual(["pause one"]);
  expect(view.queryByRole("button", { name: pause }) === null).toBe(false);
});

test("the most recently changed paused timer is the one resumed", async () => {
  const commands = serveTimers([
    timerAt("newer", "paused", "2026-09-29T12:00:00Z"),
    timerAt("older", "paused", "2026-09-29T09:00:00Z"),
  ]);
  const { view } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: resume }));
  await waitFor(() => expect(commands).toEqual(["resume newer"]));
});

test("the rail offers nothing while idle", async () => {
  const paths = serveNoTimers();
  const { view, queryClient } = mountTimer(() => undefined, <TimesheetsRow />, {
    sidebarOpen: false,
  });
  await waitFor(() => expect(paths).toContain(TIME_TIMERS_PATH));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(view.queryAllByRole("button")).toHaveLength(0);
});

test.each([
  { state: "running", action: pause },
  { state: "paused", action: resume },
] as const)(
  "the rail shows a $state timer as one control that opens the panel",
  async ({ state, action }) => {
    serveTimers([timerAt("one", state, RESUMED_AT)]);
    const { view } = mountTimer(() => undefined, <TimesheetsRow />, {
      sidebarOpen: false,
    });
    const elapsed = await view.findByRole("button", { name: title });
    expect(elapsed.textContent).toBe("1:02:05");
    expect(view.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(elapsed);
    const panel = within(await view.findByRole("dialog"));
    await panel.findByRole("button", { name: action });
  },
);

test("timers that could not be read are not shown as none", async () => {
  serveNoTimers();
  const fallback = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return new URL(request.url).pathname === TIME_TIMERS_PATH
        ? Response.json({ message: "Unavailable" }, { status: 400 })
        : await fallback(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { view } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: title }));
  await view.findByRole("button", { name: messages.common.retry });
  expect(view.queryByRole("button", { name: startTimer }) === null).toBe(false);
});

test("the header shows a chip only while a timer is active", async () => {
  const paths = serveNoTimers();
  const idle = mountTimer(() => undefined, <TimerHeaderChip mode="chip" />);
  await waitFor(() => expect(paths).toContain(TIME_TIMERS_PATH));
  await waitFor(() => expect(idle.queryClient.isFetching()).toBe(0));
  expect(idle.view.queryAllByRole("button")).toHaveLength(0);
  cleanup();

  serveTimers([timerAt("one", "running", RESUMED_AT)]);
  const active = mountTimer(() => undefined, <TimerHeaderChip mode="chip" />);
  await active.view.findByRole("button", { name: title });
  cleanup();

  const reporting = mountTimer(
    () => undefined,
    <TimerHeaderChip mode="reporting" />,
  );
  await waitFor(() => expect(reporting.queryClient.isFetching()).toBe(0));
  expect(reporting.view.queryAllByRole("button")).toHaveLength(0);
});

test("the timesheet starts a timer from its own button", async () => {
  serveNoTimers();
  const { view } = mountTimer(() => undefined, <StartTimerButton />);
  fireEvent.click(view.getByRole("button", { name: startTimer }));
  await view.findByLabelText(messages.billing.narrative);
});

test("a member who cannot create time is offered no timer", async () => {
  const paths = serveNoTimers();
  const { view, queryClient } = mountTimer(
    () => undefined,
    <>
      <StartTimerButton />
      <TimerNavControls />
    </>,
    { role: "external" },
  );
  await waitFor(() => expect(paths).toContain(TIME_TIMERS_PATH));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(view.queryAllByRole("button")).toHaveLength(0);
});

test("a locked day closes the start button and says why", async () => {
  serveNoTimers(undefined, "2099-12-31");
  const { view } = mountTimer(() => undefined, <StartTimerButton />);
  const button = () => view.getByRole("button", { name: startTimer });
  await waitFor(() => expect(isDisabledControl(button())).toBe(true));
  expect(button().getAttribute("aria-describedby")).toBe(
    view.getByText(/^Time is locked through/u).id,
  );
  fireEvent.click(button());
  expect(view.queryByRole("dialog")).toBeNull();
});

const LOCKED_THROUGH = "2099-12-31";
const LOCKED_REASON = /^Time is locked through/u;

test("a locked day closes the sidebar's play button and says why", async () => {
  serveNoTimers(undefined, LOCKED_THROUGH);
  const { view } = mountTimer(() => undefined);
  await view.findByText(LOCKED_REASON);
  const button = view.getByRole("button", { name: startTimer });
  expect(isDisabledControl(button)).toBe(true);
  fireEvent.click(button);
  expect(view.queryByRole("dialog")).toBeNull();
});

test("a lock read while the start form is open closes it with the reason", async () => {
  const lock = Promise.withResolvers<string>();
  const paths = serveNoTimers(undefined, lock.promise);
  const { view } = mountTimer(() => undefined);
  const play = await view.findByRole("button", { name: startTimer });
  expect(isDisabledControl(play)).toBe(false);
  fireEvent.click(play);
  const panel = within(await view.findByRole("dialog"));
  lock.resolve(LOCKED_THROUGH);
  expect((await panel.findByRole("alert")).textContent).toMatch(LOCKED_REASON);
  const submit = panel.getByRole("button", { name: startTimer });
  expect(isDisabledControl(submit)).toBe(true);
  fireEvent.click(submit);
  expect(paths).not.toContain("/v1/time-timers/start");
  // The controls and the form share one read of the settings.
  expect(
    paths.filter((path) => path === "/v1/organization-settings"),
  ).toHaveLength(1);
});

test("a locked day closes starting in the panel, and leaves resuming to the API", async () => {
  const commands = serveTimers(
    [timerAt("one", "paused", "2026-09-29T12:00:00Z")],
    undefined,
    LOCKED_THROUGH,
  );
  const { view } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: title }));
  const panel = within(await view.findByRole("dialog"));
  await panel.findByText(LOCKED_REASON);
  expect(
    isDisabledControl(panel.getByRole("button", { name: startTimer })),
  ).toBe(true);
  const resumeInPanel = await panel.findByRole("button", { name: resume });
  expect(isDisabledControl(resumeInPanel)).toBe(false);
  fireEvent.click(resumeInPanel);
  await waitFor(() => expect(commands).toEqual(["resume one"]));
});

const LEASE = {
  id: toSafeId<"workspace">("lease"),
  name: "Lease",
  reference: "M-1",
  color: null,
  client: null,
};

/** Serves one paused timer until it is discarded, confirmed or `end`ed, over
 * `others`, which stay. */
const serveOneTimer = (
  timer: Partial<TimeTimer> = {},
  others: TimeTimer[] = [],
) => {
  serveTimers([
    {
      ...timerAt("one", "paused", "2026-09-29T12:00:00Z"),
      matterId: LEASE.id,
      accumulatedSeconds: 1800,
      ...timer,
    },
    ...others,
  ]);
  const fallback = globalThis.fetch;
  let isGone = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/workspaces/navigation") {
        return Response.json({
          items: [],
          workspaces: [LEASE],
          nextCursor: null,
          limit: 100,
          features: { timeBilling: true },
        });
      }
      if (path === `/v1/rates/${LEASE.id}/resolve`) {
        return Response.json({ hourlyRate: 10_000, currency: "EUR" });
      }
      if (request.method === "DELETE") {
        isGone = true;
        return Response.json({});
      }
      if (request.method === "PATCH") {
        return Response.json({});
      }
      if (path.endsWith("/confirm")) {
        isGone = true;
        return Response.json({
          id: "recorded-1",
          activityGroup: "client",
          durationMinutes: 30,
          billedMinutes: 30,
        });
      }
      return isGone && path === TIME_TIMERS_PATH
        ? Response.json({ items: others, nextCursor: null })
        : await fallback(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    /** The timer ends elsewhere, as in another tab. */
    end: () => {
      isGone = true;
    },
  };
};

type View = ReturnType<typeof mountTimer>["view"];

/** Discards the only timer in the panel, which closes with it. */
const discardLast = async (view: View) => {
  const trigger = await view.findByRole("button", { name: title });
  trigger.focus();
  fireEvent.click(trigger);
  const panel = within(await view.findByRole("dialog"));
  const discard = { name: messages.billing.globalTimer.discard };
  fireEvent.click(await panel.findByRole("button", discard));
  await panel.findByText(messages.billing.globalTimer.discardConfirmTitle);
  await pressWhenEnabled(() => panel.getByRole("button", discard));
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
};

const focusedLabel = () =>
  document.activeElement?.getAttribute("aria-label") ??
  document.activeElement?.textContent;

test("discarding the last timer closes the panel and returns to the play button", async () => {
  serveOneTimer();
  const { view } = mountTimer(() => undefined);
  await discardLast(view);
  await waitFor(() => expect(focusedLabel()).toBe(startTimer));
});

test("in the rail, where the control goes, focus moves to the row's link", async () => {
  serveOneTimer();
  const { view } = mountTimer(() => undefined, <TimesheetsRow />, {
    sidebarOpen: false,
  });
  await discardLast(view);
  await waitFor(() => expect(focusedLabel()).toBe(messages.billing.timesheets));
  expect(view.queryAllByRole("button")).toHaveLength(0);
});

test("in the narrow header, where the chip goes, focus moves to its neighbour", async () => {
  serveOneTimer();
  const { view } = mountTimer(
    () => undefined,
    <header>
      <SidebarTrigger />
      <TimerHeaderChip mode="chip" />
    </header>,
  );
  await discardLast(view);
  await waitFor(() =>
    expect(document.activeElement?.matches('[data-sidebar="trigger"]')).toBe(
      true,
    ),
  );
});

test.each([
  { place: "narrow header", surface: <TimerHeaderChip mode="chip" /> },
  { place: "sidebar", surface: <TimesheetsRow /> },
])(
  "the $place says that timers could not be read, and retries in place",
  async ({ surface }) => {
    serveNoTimers();
    const fallback = globalThis.fetch;
    const answer = Promise.withResolvers<Response>();
    let isRetried = false;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname !== TIME_TIMERS_PATH) {
          return await fallback(request);
        }
        return isRetried
          ? await answer.promise
          : Response.json({ message: "Unavailable" }, { status: 400 });
      },
      { preconnect: originalFetch.preconnect },
    );
    const { view } = mountTimer(() => undefined, surface);
    fireEvent.click(await view.findByRole("button", { name: title }));
    const retry = await view.findByRole("button", {
      name: messages.common.retry,
    });
    isRetried = true;
    fireEvent.click(retry);
    // The panel waits for the answer where it stands.
    const panel = within(view.getByRole("dialog"));
    await panel.findByText(messages.common.loading);
    answer.resolve(Response.json({ items: [], nextCursor: null }));
    await waitFor(() =>
      expect(panel.queryByText(messages.common.loading) === null).toBe(true),
    );
    expect(panel.queryByText("Unavailable") === null).toBe(true);
    expect(panel.queryByRole("button", { name: startTimer }) === null).toBe(
      false,
    );
  },
);

test.each([
  { place: "row", inPanel: false },
  { place: "panel", inPanel: true },
])(
  "two presses at once in the $place send one command",
  async ({ inPanel }) => {
    const commands = serveTimers([timerAt("one", "running", RESUMED_AT)]);
    const { view, queryClient } = mountTimer(() => undefined);
    let scope: Pick<View, "findByRole"> = view;
    if (inPanel) {
      fireEvent.click(await view.findByRole("button", { name: title }));
      scope = within(await view.findByRole("dialog"));
    }
    const button = await scope.findByRole("button", { name: pause });
    // One act: React renders nothing between the two presses.
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(commands).toEqual(["pause one"]));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(commands).toEqual(["pause one"]);
    expect(view.queryByRole("alert")).toBeNull();
  },
);

const pressEscape = async (view: View) => {
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
};

test("logging the last timer closes the panel and returns to the play button", async () => {
  serveOneTimer();
  const { view } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: title }));
  const panel = within(await view.findByRole("dialog"));
  await panel.findByText(LEASE.name);
  const confirm = () =>
    panel.getByRole("button", { name: messages.common.logTime });
  fireEvent.click(confirm());
  await panel.findByLabelText(messages.billing.narrative);
  await pressWhenEnabled(confirm);
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  await waitFor(() => expect(focusedLabel()).toBe(startTimer));
});

test("a member who cannot create time keeps the control under an open panel", async () => {
  const { end } = serveOneTimer();
  const { view, queryClient } = mountTimer(() => undefined, <TimesheetsRow />, {
    role: "external",
  });
  const trigger = await view.findByRole("button", { name: title });
  fireEvent.click(trigger);
  await view.findByRole("dialog");
  end();
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  await waitFor(() =>
    expect(trigger.getAttribute("aria-label")).toBe(startTimer),
  );
  expect(trigger.isConnected).toBe(true);
  await pressEscape(view);
  await waitFor(() => expect(focusedLabel()).toBe(messages.billing.timesheets));
  expect(view.queryAllByRole("button")).toHaveLength(0);
});

/**
 * A press as a mouse makes it: the focus moves on the way down, and the page
 * runs what each event queued before the next one comes.
 */
const pressByMouse = async (
  element: HTMLElement,
  moveFocus = () => element.focus(),
) => {
  const mouse = { pointerType: "mouse", detail: 1 };
  const steps = [
    () => fireEvent.pointerDown(element, mouse),
    () => fireEvent.mouseDown(element, mouse),
    moveFocus,
    () => fireEvent.pointerUp(element, mouse),
    () => fireEvent.mouseUp(element, mouse),
    () => fireEvent.click(element, mouse),
  ];
  for (const step of steps) {
    await act(async () => {
      step();
      await Promise.resolve();
    });
  }
};

test.each([
  { place: "sidebar", surface: <TimesheetsRow />, opener: title },
  {
    place: "narrow header",
    surface: (
      <header>
        <SidebarTrigger />
        <TimerHeaderChip mode="chip" />
      </header>
    ),
    opener: title,
  },
  { place: "timesheet", surface: <StartTimerButton />, opener: startTimer },
])(
  "a press outside the panel keeps the focus it took, and Escape returns it ($place)",
  async ({ surface, opener }) => {
    serveOneTimer();
    const { view } = mountTimer(
      () => undefined,
      <>
        {surface}
        <input aria-label="Outside" dir="ltr" />
      </>,
    );
    const trigger = await view.findByRole("button", { name: opener });
    fireEvent.click(trigger);
    await view.findByRole("dialog");
    await pressByMouse(view.getByLabelText("Outside"));
    await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
    // Focus returns in a microtask after the panel has gone.
    await act(async () => {
      await Promise.resolve();
    });
    expect(focusedLabel()).toBe("Outside");

    fireEvent.click(trigger);
    await view.findByRole("dialog");
    await pressEscape(view);
    await waitFor(() => expect(document.activeElement === trigger).toBe(true));
  },
);

test("a press outside keeps its focus where the control goes with the panel", async () => {
  const { end } = serveOneTimer();
  const { view, queryClient } = mountTimer(
    () => undefined,
    <>
      <TimesheetsRow />
      <input aria-label="Outside" dir="ltr" />
    </>,
    { sidebarOpen: false },
  );
  fireEvent.click(await view.findByRole("button", { name: title }));
  const panel = within(await view.findByRole("dialog"));
  end();
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  await panel.findByRole("button", { name: startTimer });
  await pressByMouse(view.getByLabelText("Outside"));
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  await act(async () => {
    await Promise.resolve();
  });
  expect(focusedLabel()).toBe("Outside");
});

test("a press on empty space leaves no focus of its own, so it returns", async () => {
  serveOneTimer();
  const { view } = mountTimer(
    () => undefined,
    <>
      <TimesheetsRow />
      <div data-testid="empty-space" />
    </>,
  );
  const trigger = await view.findByRole("button", { name: title });
  fireEvent.click(trigger);
  await view.findByRole("dialog");
  await pressByMouse(view.getByTestId("empty-space"), () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  await waitFor(() => expect(document.activeElement === trigger).toBe(true));
});

test("the panel leads with the running timer and keeps the others to a row", async () => {
  const commands = serveTimers([
    timerAt("older", "paused", "2026-09-29T12:00:00Z"),
    timerAt("current", "running", RESUMED_AT),
    timerAt("newer", "paused", "2026-09-29T13:00:00Z"),
  ]);
  const { view } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: title }));
  const dialog = await view.findByRole("dialog");
  const panel = within(dialog);
  await panel.findByText("current");
  // One action in full, for the timer the panel is about.
  expect(
    panel.getAllByRole("button", { name: messages.common.logTime }),
  ).toHaveLength(1);
  // The main action ends the row; discarding stands apart at its start.
  expect(
    panel
      .getAllByRole("button")
      .slice(0, 3)
      .map((button) => button.getAttribute("aria-label") ?? button.textContent),
  ).toEqual([
    messages.billing.globalTimer.discard,
    pause,
    messages.common.logTime,
  ]);
  await waitFor(() => expect(focusedLabel()).toBe(messages.common.logTime));
  const rows = panel.getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    "older01:02:05",
    "newer01:02:05",
  ]);
  const [older = panic("Expected a row")] = rows;
  // The row's menu holds what the running timer shows as buttons.
  fireEvent.click(
    within(older).getByRole("button", { name: messages.common.actions }),
  );
  const items = await view.findAllByRole("menuitem");
  expect(items.map((item) => item.textContent)).toEqual([
    messages.common.logTime,
    messages.billing.globalTimer.discard,
  ]);
  await act(async () => {
    fireEvent.click(within(older).getByRole("button", { name: resume }));
  });
  await waitFor(() => expect(commands).toEqual(["resume older"]));
});

test("a member who cannot delete time logs another timer in one press", async () => {
  serveTimers([
    timerAt("current", "running", RESUMED_AT),
    timerAt("other", "paused", "2026-09-29T13:00:00Z"),
  ]);
  const { view } = mountTimer(() => undefined, <TimesheetsRow />, {
    role: "intern",
  });
  fireEvent.click(await view.findByRole("button", { name: title }));
  const row = within(
    await within(await view.findByRole("dialog")).findByRole("listitem"),
  );
  expect(
    row.queryByRole("button", { name: messages.common.actions }),
  ).toBeNull();
  await pressWhenEnabled(() =>
    row.getByRole("button", { name: messages.common.logTime }),
  );
  await view.findByLabelText(messages.billing.narrative);
});

test("the matter names a timer that has no description", async () => {
  const { end } = serveOneTimer({ description: "" });
  const { view, queryClient } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: title }));
  const panel = within(await view.findByRole("dialog"));
  await panel.findByText(LEASE.name);
  expect(
    panel.queryByText(messages.billing.globalTimer.noDescription),
  ).toBeNull();
  // The timer ends elsewhere while its panel is open: starting is all there is.
  end();
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  await waitFor(() => expect(panel.getAllByRole("button").length).toBe(1));
  await pressWhenEnabled(() => panel.getByRole("button", { name: startTimer }));
  await panel.findByLabelText(messages.billing.narrative);
});

/** Presses as the keyboard does: on the focused control, with no pointer. */
const pressFocused = async (control: HTMLElement) => {
  await waitFor(() => expect(isDisabledControl(control)).toBe(false));
  await act(async () => {
    control.focus();
    fireEvent.keyDown(control, { key: "Enter" });
    fireEvent.click(control);
  });
};

/** The control in focus, by its label; the panel itself is "dialog". */
const focusedControl = () => {
  const focused = document.activeElement;
  if (focused?.getAttribute("role") === "dialog") {
    return "dialog";
  }
  const label =
    focused?.id === undefined || focused.id === ""
      ? null
      : document.querySelector(`label[for="${focused.id}"]`);
  return label?.textContent ?? focusedLabel();
};

const openPanelByKeyboard = async (view: View) => {
  await pressFocused(await view.findByRole("button", { name: title }));
  const panel = within(await view.findByRole("dialog"));
  await waitFor(() => expect(focusedControl()).toBe(messages.common.logTime));
  return panel;
};

const discard = messages.billing.globalTimer.discard;

test.each([
  {
    step: "log",
    opens: messages.common.logTime,
    first: messages.common.matter,
  },
  { step: "discard", opens: discard, first: messages.common.cancel },
  { step: "start", opens: startTimer, first: messages.common.matter },
])(
  "the $step step takes the focus to where it begins, and gives it back",
  async ({ opens, first }) => {
    serveOneTimer();
    const { view } = mountTimer(() => undefined);
    const panel = await openPanelByKeyboard(view);
    await pressFocused(await panel.findByRole("button", { name: opens }));
    await waitFor(() => expect(focusedControl()).toBe(first));
    await pressFocused(
      panel.getByRole("button", { name: messages.common.cancel }),
    );
    await waitFor(() => expect(focusedControl()).toBe(messages.common.logTime));
  },
);

test.each([
  { ending: "logged", opens: messages.common.logTime },
  { ending: "discarded", opens: discard },
])(
  "with one of two timers $ending, the focus moves to the other's main action",
  async ({ opens }) => {
    serveOneTimer({}, [timerAt("other", "paused", "2026-09-29T11:00:00Z")]);
    const { view } = mountTimer(() => undefined);
    const panel = await openPanelByKeyboard(view);
    await pressFocused(await panel.findByRole("button", { name: opens }));
    await panel.findByRole("button", { name: messages.common.cancel });
    await pressFocused(panel.getByRole("button", { name: opens }));
    await panel.findByText("other");
    expect(panel.queryAllByRole("listitem")).toHaveLength(0);
    await waitFor(() => expect(focusedControl()).toBe(messages.common.logTime));
  },
);

test("a step opened from another timer's menu takes the focus as well", async () => {
  serveOneTimer({}, [timerAt("other", "paused", "2026-09-29T11:00:00Z")]);
  const { view } = mountTimer(() => undefined);
  const panel = await openPanelByKeyboard(view);
  await pressFocused(
    panel.getByRole("button", { name: messages.common.actions }),
  );
  await pressFocused(await view.findByRole("menuitem", { name: discard }));
  await waitFor(() => expect(focusedControl()).toBe(messages.common.cancel));
});

test("a touch opens a step without a field in focus, so no keyboard rises", async () => {
  serveOneTimer();
  const { view } = mountTimer(() => undefined);
  const panel = await openPanelByKeyboard(view);
  const log = panel.getByRole("button", { name: messages.common.logTime });
  await act(async () => {
    fireEvent.pointerDown(log, { pointerType: "touch" });
    fireEvent.click(log);
  });
  await panel.findByLabelText(messages.billing.narrative);
  await waitFor(() => expect(focusedControl()).toBe("dialog"));
});

test("a refusal is told although the timer it was about is gone", async () => {
  const { end } = serveOneTimer();
  const fallback = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!new URL(request.url).pathname.endsWith("/resume")) {
        return await fallback(request);
      }
      // Another device ended the timer while this panel showed it.
      end();
      return Response.json(
        { code: "time_timer_not_found", message: "Timer not found" },
        { status: 404 },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const { view } = mountTimer(() => undefined);
  const panel = await openPanelByKeyboard(view);
  await pressFocused(panel.getByRole("button", { name: resume }));
  await waitFor(() =>
    expect(
      panel.queryByRole("button", { name: messages.common.logTime }) === null,
    ).toBe(true),
  );
  expect(panel.getAllByRole("alert").map((alert) => alert.textContent)).toEqual(
    [messages.billing.globalTimer.timerUnavailable],
  );
  await pressFocused(panel.getByRole("button", { name: startTimer }));
  await panel.findByLabelText(messages.billing.narrative);
});

test("a refused discard stays with its step", async () => {
  serveOneTimer();
  const fallback = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return request.method === "DELETE"
        ? Response.json({ message: "Timer refused" }, { status: 409 })
        : await fallback(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  const { view } = mountTimer(() => undefined);
  const panel = await openPanelByKeyboard(view);
  await pressFocused(panel.getByRole("button", { name: discard }));
  await panel.findByRole("button", { name: messages.common.cancel });
  await pressFocused(panel.getByRole("button", { name: discard }));
  await panel.findByRole("alert");
  await pressFocused(
    panel.getByRole("button", { name: messages.common.cancel }),
  );
  await waitFor(() => expect(focusedControl()).toBe(messages.common.logTime));
  expect(panel.queryAllByRole("alert")).toHaveLength(0);
});

test("a new timer keeps its narrative after Escape until Cancel", async () => {
  serveNoTimers(Promise.resolve(Response.json({})));
  const { view } = mountTimer(() => undefined);
  const open = async () => {
    fireEvent.click(await view.findByRole("button", { name: startTimer }));
    return await view.findByLabelText(messages.billing.narrative);
  };
  fireEvent.change(await open(), { target: { value: "Prepare hearing" } });
  await pressEscape(view);
  expect(await open()).toHaveProperty("value", "Prepare hearing");
  fireEvent.click(view.getByRole("button", { name: messages.common.cancel }));
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  expect(await open()).toHaveProperty("value", "");
});
test("a press outside keeps the narrative and billing choice on the timer", async () => {
  serveOneTimer();
  const { view } = mountTimer(
    () => undefined,
    <>
      <TimesheetsRow />
      <input aria-label="Outside" dir="ltr" />
    </>,
  );
  const open = async () => {
    fireEvent.click(await view.findByRole("button", { name: title }));
    const panel = within(await view.findByRole("dialog"));
    await panel.findByText(LEASE.name);
    fireEvent.click(
      panel.getByRole("button", { name: messages.common.logTime }),
    );
    return await panel.findByLabelText(messages.billing.narrative);
  };
  fireEvent.change(await open(), { target: { value: "Review lease" } });
  const billable = () =>
    view.getByRole("checkbox", { name: messages.billing.billable });
  fireEvent.click(billable());
  const choice = billable().getAttribute("aria-checked");
  await pressByMouse(view.getByLabelText("Outside"));
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
  expect(await open()).toHaveProperty("value", "Review lease");
  expect(billable().getAttribute("aria-checked")).toBe(choice);
});

test("starting a timer clears the draft before starting another", async () => {
  const paths = serveNoTimers(Promise.resolve(Response.json({})));
  const { view } = mountTimer(() => undefined);
  fireEvent.click(await view.findByRole("button", { name: startTimer }));
  fireEvent.change(await view.findByLabelText(messages.billing.narrative), {
    target: { value: "Prepare hearing" },
  });
  const panel = within(view.getByRole("dialog"));
  const start = () => panel.getByRole("button", { name: startTimer });
  await pressWhenEnabled(start);
  await waitFor(() => expect(paths).toContain("/v1/time-timers/start"));
  await waitFor(() =>
    expect(panel.queryByLabelText(messages.billing.narrative) === null).toBe(
      true,
    ),
  );
  await pressWhenEnabled(start);
  expect(
    await panel.findByLabelText(messages.billing.narrative),
  ).toHaveProperty("value", "");
});

test.each(["anonymous", "member:member:org-b"])(
  "timer draft is released when leaving for %s",
  async (visitor) => {
    const { resetAuthTransition } = await import("@/lib/session-cache-guard");
    serveNoTimers();
    const { view, queryClient } = mountTimer(() => undefined);
    const original = "member:member:org-a";
    await resetAuthTransition(queryClient, original);
    const open = async () => {
      fireEvent.click(await view.findByRole("button", { name: startTimer }));
      return await view.findByLabelText(messages.billing.narrative);
    };
    fireEvent.change(await open(), { target: { value: "Private entry" } });
    await pressEscape(view);
    await act(async () => {
      await resetAuthTransition(queryClient, visitor);
      await resetAuthTransition(queryClient, original);
    });
    expect(await open()).toHaveProperty("value", "");
  },
);
