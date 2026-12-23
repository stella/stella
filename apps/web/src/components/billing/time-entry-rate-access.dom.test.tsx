import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import type { TimeTimer } from "@/features/time-timers/timer.logic";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const {
  seedTimeEntryForms,
  TIME_ENTRY_FORMS_CLIENT_CONFIG,
  TIME_ENTRY_MATTER,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { TimerForm } = await import("@/features/time-timers/timer-form");
const { roleOptions } = await import("@/lib/auth-queries");
const { ratesQueryRoot } = await import("@/lib/resource-query-roots.logic");
const { toSafeId } = await import("@/lib/safe-id");
const { useCreateTimeEntry } =
  await import("@/lib/workspaces/mutations/time-entries");
const { formatCurrencyAmount } = await import("./format-currency");
const { ManualTimeEntryForm } = await import("./manual-time-entry-form");

const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

/** The forms' own time zone, which decides what day "today" is. */
const TIMEZONE_ID = "UTC";
const HOURLY_RATE = 10_000;
const TIMER = {
  id: toSafeId<"timeTimer">("paused-1"),
  matterId: TIME_ENTRY_MATTER.id,
  description: "Review schedule",
  state: "paused",
  accumulatedSeconds: 1800,
  lastResumedAt: null,
  startedAt: "2026-01-05T10:00:00Z",
  createdAt: "2026-01-05T10:00:00Z",
  updatedAt: "2026-01-05T10:30:00Z",
} satisfies TimeTimer;

type Role = "owner" | "member";

type ServeOptions = {
  role: Role;
  matterHasRate: boolean;
  /** What a rate read answers, when it differs from what a save finds. */
  readsRate?: boolean;
  /** Runs once a save arrived and before it is answered. */
  beforeAnswer?: () => Promise<void>;
};

/** The API's answers: rates only to who may read them, and no billable time
 * without one. Returns the rate reads and the time it was asked to save. */
const serve = ({
  role,
  matterHasRate,
  readsRate = matterHasRate,
  beforeAnswer = async () => undefined,
}: ServeOptions) => {
  const rateReads: string[] = [];
  const saves: { billable: boolean }[] = [];
  const save = async (body: unknown, saved: unknown) => {
    const billable =
      typeof body === "object" &&
      body !== null &&
      "billable" in body &&
      body.billable === true;
    saves.push({ billable });
    await beforeAnswer();
    return billable && !matterHasRate
      ? Response.json(
          {
            code: TIME_ENTRY_RATE_REQUIRED_CODE,
            message: "Billable time entries need an effective rate",
          },
          { status: 400 },
        )
      : Response.json(saved);
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname.replace(/^.*\/v1/u, "");
      if (/^\/rates\/[^/]+\/resolve$/u.test(path)) {
        rateReads.push(path);
        if (role === "member") {
          return Response.json(
            { code: "forbidden", message: "Forbidden" },
            { status: 403 },
          );
        }
        return Response.json(
          readsRate
            ? { hourlyRate: HOURLY_RATE, currency: "EUR", source: "matter" }
            : { hourlyRate: null, currency: null, source: null },
        );
      }
      if (path === "/organization-settings") {
        return Response.json(citationCheckSettings("hidden"));
      }
      if (request.method === "PATCH" && path === `/time-timers/${TIMER.id}`) {
        return Response.json(TIMER);
      }
      if (path === `/time-timers/${TIMER.id}/confirm`) {
        return await save(await request.json(), {
          id: "entry-1",
          activityGroup: "client",
          durationMinutes: 30,
          billedMinutes: 30,
        });
      }
      if (request.method === "PUT" && path.startsWith("/time-entries/")) {
        return await save(await request.json(), { id: "entry-1" });
      }
      return Response.json({ code: "not_found" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  return { rateReads, saves };
};

const ManualForm = () => {
  const create = useCreateTimeEntry();
  return (
    <ManualTimeEntryForm
      recordedDay={null}
      timezoneId={TIMEZONE_ID}
      defaultValues={{
        dateWorked: Temporal.Now.plainDateISO(TIMEZONE_ID).toString(),
        durationMinutes: 30,
        narrative: "Review lease schedule",
        narrativeLanguage: null,
        billable: true,
      }}
      onCancel={() => undefined}
      onSubmit={async (values) => {
        const saved = await Result.tryPromise({
          try: async () =>
            await create.mutateAsync({
              ...values,
              workspaceId: TIME_ENTRY_MATTER.id,
              timezoneId: TIMEZONE_ID,
            }),
          catch: (cause: unknown): unknown => cause,
        });
        return saved.map(() => undefined);
      }}
      pending={create.isPending}
      userId="user-1"
      workspaceId={TIME_ENTRY_MATTER.id}
    />
  );
};

const FORMS = [
  {
    form: "manual entry",
    element: <ManualForm />,
    submit: messages.common.save,
  },
  {
    form: "timer",
    element: (
      <TimerForm
        initialMatter={{
          id: TIME_ENTRY_MATTER.id,
          name: TIME_ENTRY_MATTER.name,
          clientName: null,
          color: null,
        }}
        onDone={() => undefined}
        timer={TIMER}
      />
    ),
    submit: messages.billing.globalTimer.confirm,
  },
];

describe.each(FORMS)("billable time in the $form form", (subject) => {
  const mount = (role: Role) => {
    const client = seedTimeEntryForms(
      new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
      { role },
    );
    return {
      client,
      show: () =>
        render(
          <TimeEntryFormsHost client={client} messages={messages}>
            {subject.element}
          </TimeEntryFormsHost>,
        ),
    };
  };
  const submitButton = async () =>
    await screen.findByRole("button", { name: subject.submit });
  const ready = async () => {
    await submitButton();
    await waitFor(async () =>
      expect((await submitButton()).getAttribute("aria-disabled")).toBeNull(),
    );
  };
  const press = async (name: string) => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  };

  test("a member who may not read rates saves it without asking for one", async () => {
    const { rateReads, saves } = serve({ role: "member", matterHasRate: true });
    mount("member").show();
    await ready();
    expect(screen.queryByRole("alert")).toBeNull();
    await press(subject.submit);
    await waitFor(() => expect(saves).toEqual([{ billable: true }]));
    expect(rateReads).toEqual([]);
    expect(
      screen.queryByText(formatCurrencyAmount(HOURLY_RATE, "EUR")),
    ).toBeNull();
  });

  test("a member learns from the refusal who can set the missing rate", async () => {
    const { rateReads, saves } = serve({
      role: "member",
      matterHasRate: false,
    });
    mount("member").show();
    await ready();
    await press(subject.submit);
    await screen.findByText(messages.billing.rates.askForRate, {
      selector: "p",
    });
    expect(
      screen.queryByText(messages.billing.rates.effectiveRateRequired),
    ).toBeNull();
    expect((await submitButton()).getAttribute("aria-disabled")).toBe("true");
    await press(messages.billing.rates.logNonBillable);
    await ready();
    await press(subject.submit);
    await waitFor(() =>
      expect(saves).toEqual([{ billable: true }, { billable: false }]),
    );
    expect(rateReads).toEqual([]);
  });

  test("an owner sees a missing rate before saving", async () => {
    const { rateReads, saves } = serve({ role: "owner", matterHasRate: false });
    mount("owner").show();
    await screen.findByText(messages.billing.rates.effectiveRateRequired, {
      selector: "p",
    });
    expect(rateReads.length).toBeGreaterThan(0);
    await press(subject.submit);
    expect(saves).toEqual([]);
  });

  test("a refusal is shown although a rate was read while saving", async () => {
    const reread: { run: () => Promise<void> } = {
      run: async () => undefined,
    };
    const { rateReads, saves } = serve({
      role: "owner",
      matterHasRate: false,
      readsRate: true,
      beforeAnswer: async () => await reread.run(),
    });
    const { client, show } = mount("owner");
    show();
    await ready();
    const readsBefore = rateReads.length;
    reread.run = async () =>
      await act(async () => {
        const rates = { queryKey: ratesQueryRoot(TIME_ENTRY_MATTER.id) };
        const [before] = client.getQueryCache().findAll(rates);
        const readAt = before?.state.dataUpdatedAt ?? 0;
        await client.refetchQueries(rates);
        // Both reads may fall in one millisecond; this one is the later.
        client.setQueriesData(rates, (read: unknown) => read, {
          updatedAt: readAt + 1,
        });
      });
    await press(subject.submit);
    await screen.findByText(messages.billing.rates.effectiveRateRequired, {
      selector: "p",
    });
    expect(rateReads.length).toBeGreaterThan(readsBefore);
    expect(saves).toEqual([{ billable: true }]);
    expect((await submitButton()).getAttribute("aria-disabled")).toBe("true");

    // Another read alone does not take the notice away; the person does.
    await reread.run();
    expect(
      screen.getByText(messages.billing.rates.effectiveRateRequired, {
        selector: "p",
      }),
    ).toBeTruthy();
    await press(messages.common.retry);
    await ready();
  });

  test("an owner whose role is still loading cannot save past a missing rate", async () => {
    const { saves } = serve({ role: "owner", matterHasRate: false });
    const { client, show } = mount("owner");
    const role = Promise.withResolvers<"owner">();
    client.removeQueries({ queryKey: roleOptions.queryKey });
    // The form's observers join this read instead of asking the server.
    const reading = client.query({
      ...roleOptions,
      queryFn: async () => await role.promise,
    });
    show();
    expect((await submitButton()).getAttribute("aria-disabled")).toBe("true");
    await press(subject.submit);
    expect(saves).toEqual([]);
    await act(async () => {
      role.resolve("owner");
      await reading;
    });
    await screen.findByText(messages.billing.rates.effectiveRateRequired, {
      selector: "p",
    });
    expect(saves).toEqual([]);
  });
});
