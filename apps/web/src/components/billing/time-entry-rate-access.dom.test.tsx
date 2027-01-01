import { createRef, useImperativeHandle, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createFormatter } from "use-intl";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { TimeTimer } from "@/features/time-timers/timer.logic";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { Dialog, DialogPopup, DialogTitle, DialogTrigger } =
  await import("@stll/ui/dialog");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { focusManager, onlineManager, QueryClient } =
  await import("@tanstack/react-query");
const {
  seedTimeEntryForms,
  TIME_ENTRY_FORMS_CLIENT_CONFIG,
  TIME_ENTRY_MATTER,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { TimerForm } = await import("@/features/time-timers/timer-form");
const { APIError } = await import("@/lib/errors/api");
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
  mock.restore();
  onlineManager.setOnline(true);
});
afterAll(unregisterDomEnvironment);

/** The forms' own time zone, which decides what day "today" is. */
const TIMEZONE_ID = "UTC";
const HOURLY_RATE = 10_000;
const TODAY = Temporal.Now.plainDateISO(TIMEZONE_ID);
/** When the matter's next rates start: one for an activity, then a general one. */
const LATER_ACTIVITY_RATE_FROM = TODAY.add({ days: 2 }).toString();
const LATER_GENERAL_RATE = TODAY.add({ days: 31 });
const LATER_GENERAL_RATE_FROM = LATER_GENERAL_RATE.toString();
/** A rate written today ends the day before the next general one. */
const LAST_DAY = LATER_GENERAL_RATE.subtract({ days: 1 });
// As the forms' test frame formats dates.
const format = createFormatter({ locale: "en-GB", timeZone: TIMEZONE_ID });
const LAST_DAY_AT = new Date(`${LAST_DAY.toString()}T00:00:00Z`);
const LAST_DAY_AND_MONTH = format.dateTime(LAST_DAY_AT, {
  day: "numeric",
  month: "long",
});
const LAST_DAY_SHOWN = format.dateTime(LAST_DAY_AT, {
  day: "numeric",
  month: "long",
  year: "numeric",
});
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

/** What a form says beside its Billable field, by who reads it. */
const beside = (message: string) =>
  message.replace("{billable}", () => messages.billing.billable);
const ASK_FOR_A_RATE = beside(messages.billing.rates.clearBillableOrAsk);

type ServeOptions = {
  refuseRate?: boolean;
  suggestions?: () => Response;
  beforeRate?: () => Promise<void>;
  savedRate?: number;
  first?: boolean;
  firstRefusal?: "route" | "matter";
  later?: boolean;
  laterPage?: "general" | "error" | "endless" | "firstError";
  concurrent?: boolean;
  loadError?: boolean;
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
  refuseRate = false,
  suggestions,
  beforeRate,
  savedRate = HOURLY_RATE,
  first = false,
  firstRefusal,
  later = false,
  laterPage,
  concurrent = false,
  loadError = false,
  beforeAnswer = async () => undefined,
}: ServeOptions) => {
  let added = false;
  const pages: string[] = [];
  let tableReads = 0;
  const rateWrites: unknown[] = [];
  const rateReads: string[] = [];
  const rate = { applies: matterHasRate, isRead: readsRate };
  const saves: { billable: boolean }[] = [];
  const save = async (body: unknown, saved: unknown) => {
    const billable =
      typeof body === "object" &&
      body !== null &&
      "billable" in body &&
      body.billable === true;
    saves.push({ billable });
    await beforeAnswer();
    return billable && !rate.applies && !added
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
      if (path.endsWith("/suggestions")) {
        rateReads.push(path);
        return suggestions ? suggestions() : Response.json({ items: [] });
      }
      if (path === "/seller-profiles") {
        return Response.json({ items: [], nextCursor: null });
      }
      if (request.method === "GET" && path.endsWith("/entries")) {
        if (laterPage) {
          const cursor = new URL(request.url).searchParams.get("cursor");
          pages.push(cursor ?? "");
          if (laterPage === "firstError" || (cursor && laterPage === "error")) {
            return Response.json({ message: "Offline" }, { status: 503 });
          }
          const match = cursor && laterPage === "general";
          return Response.json({
            items: [
              {
                userId: "user-1",
                activityCodeId: match ? null : "call",
                effectiveFrom: match
                  ? LATER_GENERAL_RATE_FROM
                  : LATER_ACTIVITY_RATE_FROM,
              },
            ],
            nextCursor: String(pages.length),
          });
        }
        return Response.json({
          items: later
            ? [
                {
                  userId: "user-1",
                  activityCodeId: "call",
                  effectiveFrom: LATER_ACTIVITY_RATE_FROM,
                },
                {
                  userId: "user-1",
                  activityCodeId: null,
                  effectiveFrom: LATER_GENERAL_RATE_FROM,
                },
              ]
            : [],
        });
      }
      if (path === `/rates/${TIME_ENTRY_MATTER.id}`) {
        if (loadError) {
          return Response.json({ code: "forbidden" }, { status: 403 });
        }
        tableReads += 1;
        if (first && !added) {
          return Response.json({ items: [] });
        }
        return Response.json({
          items: [
            {
              id: "table-1",
              name: "Standard",
              currency: "EUR",
              isDefault: true,
              entryCount: 0,
            },
          ],
        });
      }
      if (path.includes("get-full-organization")) {
        return Response.json({
          members: [
            {
              id: "member-1",
              userId: "user-1",
              user: { name: "Timekeeper", email: "timekeeper@example.test" },
            },
          ],
        });
      }
      if (path.startsWith("/billing-codes/")) {
        return Response.json({ items: [] });
      }
      if (request.method === "PUT" && path.startsWith("/rates/")) {
        rateWrites.push(await request.json());
        await beforeRate?.();
        if (
          firstRefusal &&
          rateWrites.length === 1 &&
          path.endsWith("/first")
        ) {
          return Response.json(
            firstRefusal === "route"
              ? { message: "Not Found" }
              : { code: "not_found", message: "Matter not found" },
            { status: 404 },
          );
        }
        if (concurrent && path.endsWith("/first")) {
          added = true;
          return Response.json(
            {
              code: "conflict",
              message: "This matter already has a rate table",
            },
            { status: 409 },
          );
        }
        if (refuseRate) {
          return Response.json(
            { code: "forbidden", message: "Forbidden" },
            { status: 403 },
          );
        }
        added = true;
        return Response.json({ id: "rate-1" });
      }
      if (/^\/rates\/[^/]+\/resolve$/u.test(path)) {
        rateReads.push(path);
        if (role === "member") {
          return Response.json(
            { code: "forbidden", message: "Forbidden" },
            { status: 403 },
          );
        }
        return Response.json(
          rate.isRead || added
            ? {
                hourlyRate: added ? savedRate : HOURLY_RATE,
                currency: "EUR",
                source: "matter",
              }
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
  return {
    addRate: () => {
      rate.applies = true;
      rate.isRead = true;
    },
    rateReads,
    saves,
    rateWrites,
    pages,
    tableReads: () => tableReads,
  };
};

const ManualForm = ({
  workspaceId = TIME_ENTRY_MATTER.id,
  edit,
  refuseEdit = false,
  moved,
  minutes = 30,
}: {
  workspaceId?: string;
  moved?: boolean;
  refuseEdit?: boolean;
  edit?: (text: string) => void;
  minutes?: number;
}) => {
  const create = useCreateTimeEntry();
  return (
    <ManualTimeEntryForm
      moved={moved}
      recordedDay={
        edit
          ? {
              dateWorked: Temporal.Now.plainDateISO(TIMEZONE_ID).toString(),
              timezoneId: TIMEZONE_ID,
            }
          : null
      }
      timezoneId={TIMEZONE_ID}
      defaultValues={{
        dateWorked: Temporal.Now.plainDateISO(TIMEZONE_ID).toString(),
        durationMinutes: minutes,
        narrative: "Review lease schedule",
        narrativeLanguage: null,
        billable: true,
      }}
      onCancel={() => undefined}
      onSubmit={async (values) => {
        if (edit) {
          edit(values.narrative);
          if (refuseEdit) {
            return Result.err(
              new APIError({
                status: 400,
                code: TIME_ENTRY_RATE_REQUIRED_CODE,
                message: "Rate required",
              }),
            );
          }
          return Result.ok(undefined);
        }
        const saved = await Result.tryPromise({
          try: async () =>
            await create.mutateAsync({
              ...values,
              workspaceId,
              timezoneId: TIMEZONE_ID,
            }),
          catch: (cause: unknown): unknown => cause,
        });
        return saved.map(() => undefined);
      }}
      pending={create.isPending}
      userId="user-1"
      workspaceId={workspaceId}
    />
  );
};

const renderManual = (element: React.ReactElement) => {
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
  );
  render(
    <TimeEntryFormsHost client={client} messages={messages}>
      {element}
    </TimeEntryFormsHost>,
  );
};
const showManual = async (element: React.ReactElement) => {
  renderManual(element);
  const input = await screen.findByLabelText("Hourly rate (EUR)");
  fireEvent.change(input, { target: { value: "100" } });
  return screen;
};

test("a rate saved for the earlier matter cannot log time in the next one", async () => {
  const started = Promise.withResolvers<undefined>();
  const finish = Promise.withResolvers<undefined>();
  const { saves } = serve({
    role: "owner",
    matterHasRate: false,
    beforeRate: async () => {
      started.resolve(undefined);
      await finish.promise;
    },
  });
  const matter = createRef<() => void>();
  const MovingEntry = () => {
    const [id, setId] = useState("matter-lease");
    useImperativeHandle(matter, () => () => setId("matter-next"), []);
    return <ManualForm workspaceId={id} />;
  };
  const editor = await showManual(<MovingEntry />);
  fireEvent.click(
    editor.getByRole("button", {
      name: messages.billing.rates.saveRateAndLogTime,
    }),
  );
  await started.promise;
  await act(async () => matter.current?.());
  await act(async () => finish.resolve(undefined));
  await waitFor(() =>
    expect(screen.queryAllByLabelText("Hourly rate (EUR)").length).toBe(0),
  );
  expect(screen.getByDisplayValue("Review lease schedule")).toBeTruthy();
  expect(saves).toEqual([]);
});

const chooseEuro = async () => {
  const field = screen.getByLabelText(messages.common.currency);
  fireEvent.click(field);
  const option = await screen.findByRole("option", { name: "EUR" });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.click(option);
  });
  expect(field.textContent).toContain("EUR");
};

test("an unpriced edit keeps the competing rate visible after the refusal clears", async () => {
  const { rateWrites, tableReads } = serve({
    role: "owner",
    matterHasRate: false,
    first: true,
    concurrent: true,
    savedRate: 12_500,
  });
  const edits: string[] = [];
  renderManual(
    <ManualForm
      refuseEdit
      edit={(text) => {
        edits.push(text);
      }}
    />,
  );
  fireEvent.change(await screen.findByDisplayValue("Review lease schedule"), {
    target: { value: "Edited narrative" },
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.save }),
  );
  fireEvent.change(
    await screen.findByLabelText(messages.billing.rates.hourlyRate),
    { target: { value: "100" } },
  );
  await chooseEuro();
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.billing.rates.saveRateAndUpdateTime,
      }),
    );
  });
  await waitFor(() => expect(tableReads()).toBeGreaterThan(1));
  await screen.findByRole("button", { name: messages.common.save });
  const notice = await screen.findByText(
    /The hourly rate has since been set to/u,
  );
  expect(notice.textContent).toContain("125");
  expect(notice.textContent).toContain("100");
  expect(edits).toEqual(["Edited narrative"]);
  expect(rateWrites).toHaveLength(1);
});
test("a narrative edit keeps its recorded price even when no current rate exists", async () => {
  const { rateReads, rateWrites } = serve({
    role: "owner",
    matterHasRate: false,
  });
  const edits: string[] = [];
  renderManual(
    <ManualForm
      edit={(text) => {
        edits.push(text);
      }}
    />,
  );
  fireEvent.change(await screen.findByDisplayValue("Review lease schedule"), {
    target: { value: "Edited narrative" },
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.save }),
  );
  await waitFor(() => expect(edits).toEqual(["Edited narrative"]));
  expect(rateReads).toEqual([]);
  expect(rateWrites).toEqual([]);
});
test("the edit resumes with the changed narrative without creating a second entry", async () => {
  const { saves } = serve({ role: "owner", matterHasRate: false });
  const edits: string[] = [];
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
  );
  render(
    <TimeEntryFormsHost client={client} messages={messages}>
      <ManualForm
        moved
        edit={(text) => {
          edits.push(text);
        }}
      />
    </TimeEntryFormsHost>,
  );
  fireEvent.change(await screen.findByDisplayValue("Review lease schedule"), {
    target: { value: "Edited narrative" },
  });
  fireEvent.change(await screen.findByLabelText("Hourly rate (EUR)"), {
    target: { value: "100" },
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.billing.rates.saveRateAndUpdateTime,
    }),
  );
  await waitFor(() => expect(edits).toEqual(["Edited narrative"]));
  expect(saves).toEqual([]);
});

test("incomplete time keeps the rate typed and saves neither record", async () => {
  const { rateWrites, saves } = serve({ role: "owner", matterHasRate: false });
  await showManual(<ManualForm minutes={0} />);
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.billing.rates.saveRateAndLogTime,
    }),
  );
  expect(screen.getByDisplayValue("100")).toBeTruthy();
  expect(rateWrites).toEqual([]);
  expect(saves).toEqual([]);
});
test("an invalid typed day cannot save a rate on the previous date", async () => {
  const { rateWrites, saves } = serve({ role: "owner", matterHasRate: false });
  await showManual(<ManualForm />);
  const date = screen.getByRole("textbox", { name: messages.common.date });
  fireEvent.change(date, { target: { value: "31/02/2026" } });
  fireEvent.blur(date);
  expect(Object.hasOwn(date.dataset, "dateDraft")).toBe(true);
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.billing.rates.saveRateAndLogTime,
    }),
  );
  expect(rateWrites).toEqual([]);
  expect(saves).toEqual([]);
});
const openTimeDialog = async () => {
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
    { role: "owner" },
  );
  render(
    <TimeEntryFormsHost client={client} messages={messages}>
      <TooltipProvider>
        <Dialog defaultOpen>
          <DialogTrigger>{messages.billing.addEntry}</DialogTrigger>
          <DialogPopup>
            <DialogTitle>{messages.billing.addEntry}</DialogTitle>
            <ManualForm />
          </DialogPopup>
        </Dialog>
      </TooltipProvider>
    </TimeEntryFormsHost>,
  );
  return await screen.findByLabelText("Hourly rate (EUR)");
};
const closeTimeDialog = () =>
  fireEvent.click(screen.getByRole("button", { name: messages.common.close }));
test("closing with only a typed rate asks before discarding it, then reopens empty", async () => {
  const { rateWrites, saves } = serve({ role: "owner", matterHasRate: false });
  const field = await openTimeDialog();
  fireEvent.change(field, { target: { value: "250" } });
  closeTimeDialog();
  await screen.findByText(messages.common.unsavedChangesClose);
  expect(screen.getByDisplayValue("250")).toBe(field);
  closeTimeDialog();
  await waitFor(() => expect(screen.queryAllByRole("dialog").length).toBe(0));
  fireEvent.click(
    screen.getByRole("button", { name: messages.billing.addEntry }),
  );
  const fresh = await screen.findByLabelText("Hourly rate (EUR)");
  expect(screen.getAllByDisplayValue("")).toContain(fresh);
  expect(rateWrites).toEqual([]);
  expect(saves).toEqual([]);
});
test("picking a suggestion alone asks before discarding the draft", async () => {
  serve({
    role: "owner",
    matterHasRate: false,
    suggestions: () =>
      Response.json({
        items: [
          {
            name: "Emma Grant",
            usual: true,
            hourlyRate: 25_000,
            currency: "EUR",
          },
        ],
      }),
  });
  await openTimeDialog();
  fireEvent.click(await screen.findByRole("button", { name: /Emma Grant/u }));
  closeTimeDialog();
  await screen.findByText(messages.common.unsavedChangesClose);
  expect(screen.getByDisplayValue("250.00")).toBeDefined();
});
test("an untouched rate field closes immediately", async () => {
  serve({ role: "owner", matterHasRate: false });
  await openTimeDialog();
  closeTimeDialog();
  await waitFor(() => expect(screen.queryAllByRole("dialog").length).toBe(0));
  expect(screen.queryByText(messages.common.unsavedChangesClose)).toBeNull();
});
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
        onCancel={() => undefined}
        onDone={() => undefined}
        timer={TIMER}
      />
    ),
    submit: messages.common.logTime,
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
      expect(isDisabledControl(await submitButton())).toBe(false),
    );
  };
  const press = async (name: string) => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  };

  const clearBillable = async () => {
    await act(async () => {
      fireEvent.click(
        screen.getByRole("checkbox", { name: messages.billing.billable }),
      );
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
    await screen.findByText(ASK_FOR_A_RATE, {
      selector: "p",
    });
    expect(screen.queryByText(/The new one applies from/u)).toBeNull();
    expect((await submitButton()).getAttribute("aria-disabled")).toBe("true");
    await clearBillable();
    await ready();
    await press(subject.submit);
    await waitFor(() =>
      expect(saves).toEqual([{ billable: true }, { billable: false }]),
    );
    expect(rateReads).toEqual([]);
  });

  const openRate = async () =>
    await screen.findByLabelText("Hourly rate (EUR)");
  test("choosing a rate fills the field without saving and keeps the alternatives editable", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      suggestions: () =>
        Response.json({
          items: [
            {
              name: "Emma Grant",
              usual: true,
              hourlyRate: 25_000,
              currency: "EUR",
            },
            {
              name: "Daniel Chen",
              usual: false,
              hourlyRate: 30_050,
              currency: "EUR",
            },
            {
              name: "Alice Reed",
              usual: false,
              hourlyRate: 21_000,
              currency: "EUR",
            },
          ],
        }),
    });
    mount("owner").show();
    const input = await openRate();
    const usual = await screen.findByRole("button", { name: /Emma Grant/u });
    fireEvent.click(usual);
    expect(usual.getAttribute("aria-pressed")).toBe("true");
    const colleague = screen.getByRole("button", { name: /Daniel Chen/u });
    fireEvent.click(colleague);
    expect(usual.getAttribute("aria-pressed")).toBe("false");
    expect(colleague.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /Alice Reed/u })).toBeDefined();
    fireEvent.change(input, { target: { value: "199" } });
    expect(colleague.getAttribute("aria-pressed")).toBe("false");
    expect(saves).toEqual([]);
    expect(rateWrites).toEqual([]);
  });
  test("a usual rate supplies the first table's currency only when picked", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      first: true,
      savedRate: 25_000,
      suggestions: () =>
        Response.json({
          items: [
            {
              name: "Emma Grant",
              usual: true,
              hourlyRate: 25_000,
              currency: "EUR",
            },
          ],
        }),
    });
    mount("owner").show();
    const pick = await screen.findByRole("button", { name: /Emma Grant/u });
    const currency = screen.getByLabelText(messages.common.currency);
    expect(currency.textContent).toContain(messages.common.choose);
    fireEvent.click(pick);
    expect(currency.textContent).toContain("EUR");
    expect(saves).toEqual([]);
    expect(rateWrites).toEqual([]);
    await press(messages.billing.rates.saveRateAndLogTime);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(rateWrites[0]).toMatchObject({
      currency: "EUR",
      hourlyRate: 25_000,
    });
  });
  test("a failed suggestion read still allows a manually priced entry", async () => {
    const { rateWrites, saves, rateReads } = serve({
      role: "owner",
      matterHasRate: false,
      suggestions: () =>
        Response.json({ message: "Unavailable" }, { status: 503 }),
    });
    mount("owner").show();
    const field = await openRate();
    await waitFor(() =>
      expect(rateReads.some((path) => path.endsWith("/suggestions"))).toBe(
        true,
      ),
    );
    fireEvent.change(field, { target: { value: "100" } });
    await press(messages.billing.rates.saveRateAndLogTime);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(rateWrites).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
  test("the field is inline and cancel creates neither a rate nor time", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
    });
    mount("owner").show();
    const field = await openRate();
    expect(field.closest('[role="dialog"]')).toBeNull();
    fireEvent.change(field, { target: { value: "100" } });
    await press(messages.common.cancel);
    expect(rateWrites).toEqual([]);
    expect(saves).toEqual([]);
  });
  test("saving the rate rechecks it and logs this time only once", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
    });
    mount("owner").show();
    const input = await openRate();
    fireEvent.change(input, { target: { value: "100" } });
    const save = screen.getByRole("button", {
      name: messages.billing.rates.saveRateAndLogTime,
    });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(saves).toEqual([{ billable: true }]));
    expect(rateWrites).toHaveLength(1);
    expect(rateWrites[0]).toMatchObject({
      effectiveFrom:
        subject.form === "timer"
          ? "2026-01-05"
          : Temporal.Now.plainDateISO(TIMEZONE_ID).toString(),
      userId: "user-1",
      hourlyRate: HOURLY_RATE,
    });
  });
  test("the first table requires currency and starts with a single rate", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      first: true,
    });
    mount("owner").show();
    const input = await screen.findByLabelText(
      messages.billing.rates.hourlyRate,
    );
    const currency = screen.getByLabelText(messages.common.currency);
    expect(currency.textContent).toContain(messages.common.choose);
    fireEvent.change(input, { target: { value: "100" } });
    await press(messages.billing.rates.saveRateAndLogTime);
    expect(rateWrites).toHaveLength(0);
    await chooseEuro();
    await press(messages.billing.rates.saveRateAndLogTime);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(rateWrites).toHaveLength(1);
    expect(rateWrites[0]).toMatchObject({
      currency: "EUR",
      hourlyRate: HOURLY_RATE,
      userId: "user-1",
      name: messages.billing.rates.rates,
    });
  });
  for (const { firstRefusal, expected } of [
    { firstRefusal: "route", expected: messages.billing.rates.rateUnavailable },
    { firstRefusal: "matter", expected: messages.errors.matterNotFound },
  ] as const) {
    test(`a missing ${firstRefusal} keeps the first rate and time entry intact`, async () => {
      const { rateWrites, saves } = serve({
        role: "owner",
        matterHasRate: false,
        first: true,
        firstRefusal,
      });
      mount("owner").show();
      const input = await screen.findByLabelText(
        messages.billing.rates.hourlyRate,
      );
      fireEvent.change(input, { target: { value: "100" } });
      await chooseEuro();
      await press(messages.billing.rates.saveRateAndLogTime);
      const missing = messages.errors.matterNotFound;
      await screen.findByText(expected);
      expect(screen.getByDisplayValue("100")).toBeTruthy();
      expect(
        screen.getByLabelText(messages.common.currency).textContent,
      ).toContain("EUR");
      expect(
        screen.getByDisplayValue(
          subject.form === "timer"
            ? TIMER.description
            : "Review lease schedule",
        ),
      ).toBeTruthy();
      expect(rateWrites).toHaveLength(1);
      expect(saves).toEqual([]);
      if (firstRefusal === "route") {
        expect(screen.queryByText(missing)).toBeNull();
        await press(messages.common.tryAgain);
        await waitFor(() => expect(saves).toHaveLength(1));
        expect(rateWrites).toHaveLength(2);
        expect(rateWrites[1]).toEqual(rateWrites[0]);
        expect(saves[0]).toMatchObject({ billable: true });
      }
    });
  }
  test("a competing first rate leaves both amounts for the person to decide", async () => {
    const { rateWrites, saves, tableReads } = serve({
      role: "owner",
      matterHasRate: false,
      first: true,
      concurrent: true,
      savedRate: 12_500,
    });
    mount("owner").show();
    fireEvent.change(
      await screen.findByLabelText(messages.billing.rates.hourlyRate),
      { target: { value: "100" } },
    );
    await chooseEuro();
    await press(messages.billing.rates.saveRateAndLogTime);
    const notice = await screen.findByText(
      /The hourly rate has since been set to/u,
    );
    await waitFor(() => expect(document.activeElement === notice).toBe(true));
    expect(notice.textContent).toContain("125");
    expect(notice.textContent).toContain("100");
    expect(tableReads()).toBeGreaterThan(1);
    expect(
      screen.getByDisplayValue(
        subject.form === "timer" ? TIMER.description : "Review lease schedule",
      ),
    ).toBeTruthy();
    expect(saves).toEqual([]);
    await ready();
    await press(subject.submit);
    await waitFor(() => expect(saves).toEqual([{ billable: true }]));
    expect(rateWrites).toHaveLength(1);
  });
  test("the first later general rate on the next page ends the period", async () => {
    const { pages, rateWrites } = serve({
      role: "owner",
      matterHasRate: false,
      laterPage: "general",
    });
    mount("owner").show();
    fireEvent.change(await openRate(), { target: { value: "100" } });
    expect(pages).toEqual(["", "1"]);
    expect(screen.getByText(new RegExp(LAST_DAY_SHOWN, "u"))).toBeTruthy();
    await press(messages.billing.rates.saveRateAndLogTime);
    await waitFor(() =>
      expect(rateWrites[0]).toMatchObject({ effectiveTo: LAST_DAY.toString() }),
    );
  });
  for (const { laterPage, count } of [
    { laterPage: "firstError", count: 1 },
    { laterPage: "error", count: 2 },
    { laterPage: "endless", count: 10 },
  ] as const) {
    test(`an incomplete rate list (${laterPage}) claims no end date`, async () => {
      const { pages, rateWrites } = serve({
        role: "owner",
        matterHasRate: false,
        laterPage,
      });
      mount("owner").show();
      fireEvent.change(await openRate(), { target: { value: "100" } });
      expect(pages).toHaveLength(count);
      expect(
        screen.queryByText(new RegExp(` to ${LAST_DAY_AND_MONTH}`, "u")),
      ).toBeNull();
      await press(messages.billing.rates.saveRateAndLogTime);
      await waitFor(() =>
        expect(rateWrites[0]).toMatchObject({ effectiveTo: null }),
      );
    });
  }
  test("only the next general rate limits this period", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      later: true,
    });
    mount("owner").show();
    fireEvent.change(await openRate(), { target: { value: "100" } });
    expect(screen.getByText(new RegExp(LAST_DAY_SHOWN, "u"))).toBeTruthy();
    await press(messages.billing.rates.saveRateAndLogTime);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(rateWrites[0]).toMatchObject({ effectiveTo: LAST_DAY.toString() });
    expect(rateWrites[0]).not.toHaveProperty("activityCodeId");
  });
  test("a failed rate read leaves the time draft in place", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      loadError: true,
    });
    mount("owner").show();
    await screen.findByRole("button", { name: messages.common.tryAgain });
    expect(
      screen.getByDisplayValue(
        subject.form === "timer" ? TIMER.description : "Review lease schedule",
      ),
    ).toBeTruthy();
    expect(rateWrites).toEqual([]);
    expect(saves).toEqual([]);
  });
  test("reading the rates again without a connection says so at once", async () => {
    serve({ role: "owner", matterHasRate: false, loadError: true });
    const toast = spyOn(stellaToast, "add").mockReturnValue("rates-toast");
    mount("owner").show();
    await screen.findByRole("button", { name: messages.common.tryAgain });
    onlineManager.setOnline(false);
    await press(messages.common.tryAgain);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: messages.common.loadFailed,
          description: messages.common.networkError,
          type: "error",
        }),
      ),
    );
  });
  test("a rate saved just before the connection is lost asks to check the entry", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      beforeRate: async () => {
        onlineManager.setOnline(false);
        await Promise.resolve();
      },
    });
    mount("owner").show();
    fireEvent.change(await openRate(), { target: { value: "100" } });
    await press(messages.billing.rates.saveRateAndLogTime);
    await screen.findByText(messages.billing.rates.rateSavedCheckEntry);
    expect(rateWrites).toHaveLength(1);
    expect(saves).toEqual([]);
  });
  test("a refused rate keeps both drafts and does not log time", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      refuseRate: true,
    });
    mount("owner").show();
    const input = await openRate();
    fireEvent.change(input, { target: { value: "100" } });
    await press(messages.billing.rates.saveRateAndLogTime);
    await waitFor(() => expect(rateWrites).toHaveLength(1));
    expect(screen.getByDisplayValue("100")).toBeTruthy();
    expect(saves).toEqual([]);
  });

  test("a different resolved amount keeps the time for review", async () => {
    const { rateWrites, saves } = serve({
      role: "owner",
      matterHasRate: false,
      savedRate: 12_345,
    });
    mount("owner").show();
    fireEvent.change(await openRate(), { target: { value: "100" } });
    await press(messages.billing.rates.saveRateAndLogTime);
    await screen.findByText(messages.billing.rates.rateSavedCheckEntry);
    expect(rateWrites).toHaveLength(1);
    expect(saves).toEqual([]);
  });

  test("an owner sees a missing rate before saving", async () => {
    const { rateReads, saves } = serve({ role: "owner", matterHasRate: false });
    mount("owner").show();
    await screen.findByText(/The new one applies from/u, {
      selector: "p",
    });
    expect(rateReads.length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: subject.submit })).toBeNull();
    const entry = screen
      .getByRole("button", { name: messages.billing.rates.saveRateAndLogTime })
      .closest("form");
    if (!entry) {
      throw new Error("Missing time form");
    }
    fireEvent.submit(entry);
    expect(saves).toEqual([]);
    await clearBillable();
    await ready();
    expect(screen.queryByText(/The new one applies from/u)).toBeNull();
    await press(subject.submit);
    await waitFor(() => expect(saves).toEqual([{ billable: false }]));
  });

  test("Billable keeps the entered amount and currency when toggled", async () => {
    const { saves, rateWrites } = serve({
      role: "owner",
      matterHasRate: false,
      first: true,
    });
    mount("owner").show();
    fireEvent.change(
      await screen.findByLabelText(messages.billing.rates.hourlyRate),
      { target: { value: "250" } },
    );
    await chooseEuro();
    await clearBillable();
    await ready();
    expect(screen.queryByDisplayValue("250")).toBeNull();
    await clearBillable();
    await screen.findByDisplayValue("250");
    expect(
      screen.getByLabelText(messages.common.currency).textContent,
    ).toContain("EUR");
    expect(saves).toEqual([]);
    expect(rateWrites).toEqual([]);
  });

  test("an owner who comes back from adding the rate can save", async () => {
    const { addRate, saves } = serve({ role: "owner", matterHasRate: false });
    mount("owner").show();
    await screen.findByText(/The new one applies from/u, { selector: "p" });
    try {
      await act(async () => focusManager.setFocused(false));
      addRate();
      await act(async () => focusManager.setFocused(true));
      await ready();
    } finally {
      focusManager.setFocused(undefined);
    }
    expect(screen.queryByText(/The new one applies from/u)).toBeNull();
    await press(subject.submit);
    await waitFor(() => expect(saves).toEqual([{ billable: true }]));
  });

  test("a member can try again once a colleague set the rate", async () => {
    const { addRate, saves } = serve({ role: "member", matterHasRate: false });
    mount("member").show();
    await ready();
    await press(subject.submit);
    await screen.findByText(ASK_FOR_A_RATE, { selector: "p" });
    addRate();
    await press(messages.common.tryAgain);
    await ready();
    await press(subject.submit);
    await waitFor(() =>
      expect(saves).toEqual([{ billable: true }, { billable: true }]),
    );
  });

  test("a member who tries again without a connection keeps the refusal", async () => {
    serve({ role: "member", matterHasRate: false });
    const toast = spyOn(stellaToast, "add").mockReturnValue("rates-toast");
    mount("member").show();
    await ready();
    await press(subject.submit);
    await screen.findByText(ASK_FOR_A_RATE, { selector: "p" });
    onlineManager.setOnline(false);
    await press(messages.common.tryAgain);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ description: messages.common.networkError }),
      ),
    );
    expect(
      screen.queryAllByText(ASK_FOR_A_RATE, { selector: "p" }),
    ).toHaveLength(1);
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
    await screen.findByText(/The new one applies from/u, {
      selector: "p",
    });
    expect(rateReads.length).toBeGreaterThan(readsBefore);
    expect(saves).toEqual([{ billable: true }]);
    expect(screen.queryByRole("button", { name: subject.submit })).toBeNull();

    // Another read alone does not take the notice away; the person does.
    await reread.run();
    expect(
      screen.getByText(/The new one applies from/u, {
        selector: "p",
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: messages.common.tryAgain }),
    ).toBeNull();
    expect(
      screen.getByRole("button", {
        name: messages.billing.rates.saveRateAndLogTime,
      }),
    ).toBeTruthy();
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
    await screen.findByText(/The new one applies from/u, {
      selector: "p",
    });
    expect(saves).toEqual([]);
  });
});

test("a rate draft belongs to one timer and is cleared by Cancel", async () => {
  serve({ role: "owner", matterHasRate: false });
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
    { role: "owner" },
  );
  const open = async (id: string) => {
    const view = render(
      <TimeEntryFormsHost client={client} messages={messages}>
        <TimerForm
          initialMatter={{
            id: TIME_ENTRY_MATTER.id,
            name: TIME_ENTRY_MATTER.name,
            clientName: null,
            color: null,
          }}
          onCancel={() => undefined}
          onDone={() => undefined}
          timer={{ ...TIMER, id: toSafeId<"timeTimer">(id) }}
        />
      </TimeEntryFormsHost>,
    );
    const field = await screen.findByLabelText("Hourly rate (EUR)");
    return { field, close: view.unmount };
  };
  const first = await open("first");
  fireEvent.change(first.field, { target: { value: "250" } });
  first.close();
  const other = await open("second");
  expect(other.field).toHaveProperty("value", "");
  other.close();
  const back = await open("first");
  expect(back.field).toHaveProperty("value", "250");
  fireEvent.click(screen.getByRole("button", { name: messages.common.cancel }));
  back.close();
  expect((await open("first")).field).toHaveProperty("value", "");
});

test("a moved timer keeps the words but requires choosing the matter again", async () => {
  serve({ role: "owner", matterHasRate: false });
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
    { role: "owner" },
  );
  const open = (matterId: typeof TIMER.matterId, name: string) =>
    render(
      <TimeEntryFormsHost client={client} messages={messages}>
        <TimerForm
          initialMatter={{ id: matterId, name, clientName: null, color: null }}
          onCancel={() => undefined}
          onDone={() => undefined}
          timer={{ ...TIMER, matterId }}
        />
      </TimeEntryFormsHost>,
    );
  const first = open(TIMER.matterId, TIME_ENTRY_MATTER.name);
  fireEvent.change(await screen.findByLabelText(messages.billing.narrative), {
    target: { value: "Review lease" },
  });
  first.unmount();
  open(toSafeId<"workspace">("other"), "Other matter");
  expect(
    await screen.findByLabelText(messages.billing.narrative),
  ).toHaveProperty("value", "Review lease");
  expect(screen.queryByDisplayValue("Other matter") === null).toBe(true);
  expect(screen.getByLabelText(messages.common.matter)).toHaveProperty(
    "value",
    "",
  );
});
