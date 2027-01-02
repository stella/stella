import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import type {
  DesktopMatterCandidatesResponse,
  DesktopTimeEntryMatterCandidate,
} from "@stll/api-contract/desktop-time-entries";
import { isDisabledControl } from "@stll/ui/disabled-control";

import type { ActivitySuggestion } from "../src/activity/activity-calendar-logic";
import type { ActivityDaySnapshot } from "../src/activity/activity-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const testing = await import("@testing-library/react");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { ActivityDayCalendar, useActivityDaySession } =
  await import("../src/activity/ActivityDayCalendar");
const { ActivityReview } = await import("../src/activity/ActivityReviewList");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");

/** One macrotask, for React's scheduler and the mocked IPC answers. */
const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

afterEach(async () => {
  await testing.act(nextMacrotask);
  testing.cleanup();
  clearMocks();
  localStorage.clear();
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const messages = defaultMessages.activity;
const MATTER = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Riverside lease renewal",
  reference: "RL-7",
  color: null,
  clientName: "Riverside tenants",
  signals: {
    lastWorkedAt: null,
    newlyAssignedAt: null,
    upcomingDeadline: null,
  },
  billableByDefault: true,
} satisfies DesktopTimeEntryMatterCandidate;

/** A day whose only matter was recorded for a minute: a brief touch. */
const SNAPSHOT = {
  date: "2026-10-07",
  draftedEntries: [],
  manualAssignments: [],
  skipped: [],
  pendingBatch: null,
  deletionStatus: "available",
  earliestDate: "2026-10-01",
  latestDate: "2026-10-07",
  excludedApps: [],
  otherAccountHistoryDays: 0,
  captureDetails: false,
  calendarSource: "off",
  detectCalls: true,
  appNameOnlyApps: [],
  browserApps: [],
  sourceAppVisuals: [],
  browserTitleApps: [],
  browserTitlesManaged: false,
  detailsAccess: "disabled",
  persistence: "encrypted",
  recordingStatus: "recording",
  retention: "month",
  segments: [
    {
      appIdentifier: "com.example.editor",
      appName: "Example Editor",
      matterId: MATTER.id,
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:01:00Z",
    },
  ],
  today: "2026-10-07",
  unreadable: false,
  newerFormatDay: null,
  gaps: [],
  outages: { status: "read", outages: [] },
  stoppedReason: null,
} satisfies ActivityDaySnapshot;

const CANDIDATES = {
  matters: [MATTER],
  timeMinimumUnitMinutes: 6,
} satisfies DesktopMatterCandidatesResponse;

const noop = () => undefined;

/** The calendar on the day's one review, as the window renders it. */
const Day = ({
  snapshot,
  onReviewStatusChange = noop,
}: {
  snapshot: ActivityDaySnapshot;
  onReviewStatusChange?: (status: string) => void;
}) => {
  const session = useActivityDaySession({
    onOpenDayTime: noop,
    onReviewStatusChange,
    snapshot,
  });
  return (
    <ActivityDayCalendar
      header={null}
      session={session}
      snapshot={snapshot}
      preferences={{ granularity: 15 }}
      onPreferencesChange={noop}
      onCopy={noop}
      onCaptureCommand={noop}
    />
  );
};

/** The arguments of every matter read, in order. */
let matterReads: { command: string; args: unknown }[] = [];

const renderDay = async (snapshot: ActivityDaySnapshot) => {
  matterReads = [];
  mockIPC((command, args) => {
    switch (command) {
      case "time_entry_candidates":
        matterReads.push({ command, args });
        return CANDIDATES;
      case "time_entry_resolve_matters":
        return [];
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      case "time_entry_day_entries":
        return { entries: [], forgotten: [] };
      default:
        return null;
    }
  });
  const view = testing.render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <Day snapshot={snapshot} />
    </DesktopIntlProvider>,
  );
  await testing.act(nextMacrotask);
  return view;
};

/** The brief touch's one action, once the matters have arrived. */
const addBriefTouch = async (view: ReturnType<typeof testing.render>) =>
  await testing.waitFor(() =>
    view.getByRole("button", {
      name: (name) =>
        name.startsWith(messages.addBriefTouch.split("{duration}")[0] ?? ""),
    }),
  );

test("a brief touch can be added while Activity records", async () => {
  const view = await renderDay(SNAPSHOT);
  expect(isDisabledControl(await addBriefTouch(view))).toBe(false);
});

test("the matters are read for the reviewed day, which decides billing", async () => {
  await renderDay(SNAPSHOT);
  expect(matterReads).toEqual([
    { command: "time_entry_candidates", args: { date: SNAPSHOT.date } },
  ]);
});

test("while Activity cannot record, a brief touch cannot be added", async () => {
  const view = await renderDay({ ...SNAPSHOT, stoppedReason: "signedOut" });
  const button = await addBriefTouch(view);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  testing.fireEvent.click(button);
  await testing.act(nextMacrotask);
  // Nothing opened: the brief touch is still listed and no card took it.
  expect(await addBriefTouch(view)).toBe(button);
});

test("a stored retry goes back to editing once its pending batch is gone", async () => {
  mockIPC((command) => {
    switch (command) {
      case "time_entry_candidates":
        return CANDIDATES;
      case "time_entry_resolve_matters":
        return [];
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      default:
        return null;
    }
  });
  const statuses: string[] = [];
  const day = (snapshot: ActivityDaySnapshot) => (
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <Day
        snapshot={snapshot}
        onReviewStatusChange={(status) => {
          statuses.push(status);
        }}
      />
    </DesktopIntlProvider>
  );
  const pending = {
    ...SNAPSHOT,
    pendingBatch: {
      idempotencyKey: "batch-1",
      entries: [
        {
          matterId: MATTER.id,
          dateWorked: "2026-10-07",
          timezoneId: "UTC",
          durationMinutes: 6,
          narrative: "Lease review",
          billable: true,
        },
      ],
      ranges: [
        [{ start: "2026-10-07T09:00:00Z", end: "2026-10-07T09:01:00Z" }],
      ],
    },
  } satisfies ActivityDaySnapshot;
  const view = testing.render(day(pending));
  await testing.act(nextMacrotask);
  expect(statuses.at(-1)).toBe("retry");

  // Sent from another window, or discarded in settings: the snapshot no
  // longer carries the batch.
  view.rerender(day(SNAPSHOT));
  await testing.act(nextMacrotask);
  expect(statuses.at(-1)).toBe("editing");
  expect(statuses).not.toContain("submitting");
});

test("a brief touch added and then skipped can still be put back", async () => {
  mockIPC((command) => {
    switch (command) {
      case "time_entry_candidates":
        return CANDIDATES;
      case "time_entry_resolve_matters":
        return [];
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      case "time_entry_day_entries":
        return { entries: [], forgotten: [] };
      default:
        return null;
    }
  });
  const { result } = testing.renderHook(
    () =>
      useActivityDaySession({
        onOpenDayTime: noop,
        onReviewStatusChange: noop,
        snapshot: SNAPSHOT,
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <DesktopIntlProvider language="en" messages={defaultMessages}>
          {children}
        </DesktopIntlProvider>
      ),
    },
  );
  await testing.waitFor(() => {
    expect(result.current.review.briefTouches).toHaveLength(1);
  });
  const touch = result.current.review.briefTouches.at(0);
  if (touch === undefined) {
    throw new Error("The day has one brief touch");
  }
  let added: ActivitySuggestion | undefined;
  testing.act(() => {
    added = result.current.review.additions.addTouch(touch);
  });
  if (added === undefined) {
    throw new Error("Adding a brief touch returns its suggestion");
  }
  const { id } = added;
  expect(result.current.review.reviewItems.map((item) => item.id)).toContain(
    id,
  );
  testing.act(() => {
    if (added !== undefined) {
      result.current.skip(added);
    }
  });
  // Skipped, it leaves the queue and waits to be put back.
  expect(
    result.current.review.reviewItems.map((item) => item.id),
  ).not.toContain(id);
  expect(
    result.current.review.skippedItems.map((item) => item.id),
  ).toStrictEqual([id]);
});

test("a skip is kept with the day, so the review opened again still has it", async () => {
  const stored = new Set<string>();
  mockIPC((command, args) => {
    switch (command) {
      case "time_entry_candidates":
        return CANDIDATES;
      case "time_entry_resolve_matters":
        return [];
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      case "time_entry_day_entries":
        return { entries: [], forgotten: [] };
      case "activity_set_skipped": {
        const id = String(Reflect.get(args ?? {}, "id"));
        if (Reflect.get(args ?? {}, "skipped") === true) {
          stored.add(id);
        } else {
          stored.delete(id);
        }
        return null;
      }
      default:
        return null;
    }
  });
  const day = {
    ...SNAPSHOT,
    segments: [
      {
        appIdentifier: "com.example.editor",
        appName: "Example Editor",
        matterId: MATTER.id,
        start: "2026-10-07T09:00:00Z",
        end: "2026-10-07T09:10:00Z",
      },
    ],
  } satisfies ActivityDaySnapshot;
  const session = (snapshot: ActivityDaySnapshot) =>
    testing.renderHook(
      () =>
        useActivityDaySession({
          onOpenDayTime: noop,
          onReviewStatusChange: noop,
          snapshot,
        }),
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <DesktopIntlProvider language="en" messages={defaultMessages}>
            {children}
          </DesktopIntlProvider>
        ),
      },
    );
  const first = session(day);
  await testing.waitFor(() => {
    expect(first.result.current.matching).toBe(false);
  });
  const item = first.result.current.review.reviewItems.at(0);
  if (item === undefined) {
    throw new Error("The day lists its matter");
  }
  testing.act(() => {
    first.result.current.skip(item);
  });
  await testing.act(nextMacrotask);
  first.unmount();
  // The window opens the day again from what the store now holds.
  const second = session({ ...day, skipped: [...stored] });
  await testing.waitFor(() => {
    expect(second.result.current.matching).toBe(false);
  });
  expect(
    second.result.current.review.skippedItems.map(({ id }) => id),
  ).toStrictEqual([item.id]);
  expect(second.result.current.review.reviewItems).toStrictEqual([]);
});

/** A matter the shortlist holds, whose time bills nothing by default. */
const UNBILLED = {
  ...MATTER,
  id: "22222222-2222-4222-8222-222222222222",
  name: "Pro bono clinic",
  reference: "PB-1",
  billableByDefault: false,
} satisfies DesktopTimeEntryMatterCandidate;
/** A matter found only by search; the day's resolve gives its default. */
const SEARCHED = {
  ...MATTER,
  id: "33333333-3333-4333-8333-333333333333",
  name: "Harbour licence",
  reference: "HL-2",
  billableByDefault: false,
} satisfies DesktopTimeEntryMatterCandidate;

/** The part of a submitted batch these tests read. */
const SUBMITTED_BATCH = v.object({
  request: v.object({
    items: v.array(
      v.object({
        entry: v.object({ billable: v.boolean(), matterId: v.string() }),
      }),
    ),
  }),
});

/** A matter search offered that the member can no longer record on. */
const UNREACHABLE = {
  ...MATTER,
  id: "44444444-4444-4444-8444-444444444444",
  name: "Closed estate",
  reference: "CE-3",
  billableByDefault: true,
} satisfies DesktopTimeEntryMatterCandidate;

/** Ten minutes on the shortlisted matter, then ten no matter claimed. */
const BILLING_SNAPSHOT = {
  ...SNAPSHOT,
  segments: [
    {
      appIdentifier: "com.example.editor",
      appName: "Example Editor",
      matterId: MATTER.id,
      start: "2026-10-07T09:00:00Z",
      end: "2026-10-07T09:10:00Z",
    },
    {
      appIdentifier: "com.example.browser",
      appName: "Example Browser",
      start: "2026-10-07T11:00:00Z",
      end: "2026-10-07T11:10:00Z",
    },
  ],
} satisfies ActivityDaySnapshot;

/** Answers a resolve read of `SEARCHED`: accessible, as the day's read
 * gives it. */
const resolveSearched = (ids: unknown) =>
  Array.isArray(ids) && ids.includes(SEARCHED.id)
    ? [{ type: "accessible", matter: SEARCHED }]
    : [];

/** The day's session over a native boundary that answers the shortlist,
 * resolves matters by `resolve` and records each entry the session
 * submits. */
const billingSession = async (
  resolve: (ids: unknown) => unknown = resolveSearched,
  /** How many shortlist reads fail before one succeeds. */
  shortlistFailures = 0,
) => {
  let failures = shortlistFailures;
  const submitted: { billable: boolean; matterId: string }[] = [];
  mockIPC((command, args) => {
    switch (command) {
      case "time_entry_candidates":
        if (failures > 0) {
          failures -= 1;
          throw new Error("candidates failed");
        }
        return { ...CANDIDATES, matters: [MATTER, UNBILLED] };
      case "time_entry_resolve_matters":
        return resolve(Reflect.get(args ?? {}, "ids"));
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      case "time_entry_day_entries":
        return { entries: [], forgotten: [] };
      case "time_entry_submit_batch_confirmed": {
        const { request } = v.parse(SUBMITTED_BATCH, args);
        const entries = request.items.map(({ entry }) => entry);
        submitted.push(...entries);
        return {
          entries: entries.map(({ matterId }, index) => ({
            id: `entry-${String(index)}`,
            matterId,
          })),
          markerSaved: true,
        };
      }
      default:
        return null;
    }
  });
  const hook = testing.renderHook(
    () =>
      useActivityDaySession({
        onOpenDayTime: noop,
        onReviewStatusChange: noop,
        snapshot: BILLING_SNAPSHOT,
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <DesktopIntlProvider language="en" messages={defaultMessages}>
          {children}
        </DesktopIntlProvider>
      ),
    },
  );
  await testing.waitFor(() => {
    expect(hook.result.current.matching).toBe(false);
  });
  expect(hook.result.current.review.reviewItems).toHaveLength(2);
  /** The queue's item on `matterId`, or the one no matter claimed. */
  const item = (matterId: string | null) => {
    const found = hook.result.current.review.reviewItems.find(
      (suggestion) => (suggestion.matter?.id ?? null) === matterId,
    );
    if (found === undefined) {
      throw new Error("The day lists the item");
    }
    return found;
  };
  /** Accepts the item with a description and returns what was submitted. */
  const accept = async (suggestion: ActivitySuggestion) => {
    testing.act(() => {
      hook.result.current.narratives.update(suggestion, {
        narrative: "Reviewed the draft",
      });
    });
    await testing.act(nextMacrotask);
    testing.act(() => {
      hook.result.current.acceptance(noop).accept(suggestion);
    });
    await testing.act(nextMacrotask);
    return submitted;
  };
  return { hook, item, accept };
};

test("a matter found only by search takes the day's billing default", async () => {
  const { hook, item, accept } = await billingSession();
  const work = item(null);
  testing.act(() => {
    hook.result.current.chooseMatter(work, SEARCHED);
  });
  for (let read = 0; read < 3; read++) {
    await testing.act(nextMacrotask);
  }
  expect(await accept(work)).toStrictEqual([
    { billable: false, matterId: SEARCHED.id },
  ]);
});

test("a new matter's billing default replaces the one before it", async () => {
  const { hook, item, accept } = await billingSession();
  const work = item(MATTER.id);
  testing.act(() => {
    hook.result.current.chooseMatter(work, UNBILLED);
  });
  expect(await accept(work)).toStrictEqual([
    { billable: false, matterId: UNBILLED.id },
  ]);
});

test("the member's own billing choice stays when the matter changes", async () => {
  const { hook, item, accept } = await billingSession();
  const work = item(null);
  testing.act(() => {
    hook.result.current.chooseMatter(work, MATTER);
  });
  testing.act(() => {
    hook.result.current.narratives.update(work, { billable: false });
  });
  testing.act(() => {
    hook.result.current.chooseMatter(work, UNBILLED);
  });
  testing.act(() => {
    hook.result.current.chooseMatter(work, MATTER);
  });
  expect(await accept(work)).toStrictEqual([
    { billable: false, matterId: MATTER.id },
  ]);
});

test("a matter found by search is read for billing without holding the day's matching", async () => {
  const held = Promise.withResolvers<unknown>();
  const { hook, item, accept } = await billingSession(async (ids) =>
    Array.isArray(ids) && ids.includes(SEARCHED.id) ? await held.promise : [],
  );
  const work = item(null);
  testing.act(() => {
    hook.result.current.chooseMatter(work, SEARCHED);
  });
  await testing.act(nextMacrotask);
  // The review stays as it is, and the entry waits for its billing.
  expect(hook.result.current.matching).toBe(false);
  expect(hook.result.current.narratives.editFor(work).billable).toBe("reading");
  expect(hook.result.current.review.day.openMatters.has(SEARCHED.id)).toBe(
    false,
  );
  expect(await accept(work)).toStrictEqual([]);
  await testing.act(async () => {
    held.resolve([{ type: "accessible", matter: SEARCHED }]);
    await nextMacrotask();
  });
  expect(hook.result.current.narratives.editFor(work).billable).toBe(false);
  // Choosing it never makes it a match for the rest of the day.
  expect(hook.result.current.review.day.openMatters.has(SEARCHED.id)).toBe(
    false,
  );
});

test("a matter the member cannot record on, or whose read failed, says so instead of waiting", async () => {
  let fails = true;
  const { hook, item } = await billingSession((ids) => {
    if (!Array.isArray(ids)) {
      return [];
    }
    if (ids.includes(SEARCHED.id) && fails) {
      fails = false;
      throw new Error("resolve failed");
    }
    return ids.includes(SEARCHED.id)
      ? [{ type: "accessible", matter: SEARCHED }]
      : [{ type: "inaccessible", id: UNREACHABLE.id }];
  });
  const work = item(null);
  testing.act(() => {
    hook.result.current.chooseMatter(work, SEARCHED);
  });
  await testing.waitFor(() => {
    expect(hook.result.current.narratives.editFor(work).billable).toBe(
      "failed",
    );
  });
  // The day's review stands.
  expect(hook.result.current.review.reviewItems).toHaveLength(2);
  // Choosing the matter again asks again.
  testing.act(() => {
    hook.result.current.chooseMatter(work, SEARCHED);
  });
  await testing.waitFor(() => {
    expect(hook.result.current.narratives.editFor(work).billable).toBe(false);
  });
  testing.act(() => {
    hook.result.current.chooseMatter(work, UNREACHABLE);
  });
  await testing.waitFor(() => {
    expect(hook.result.current.narratives.editFor(work).billable).toBe(
      "unavailable",
    );
  });
});

test("when the day's matters could not be read, choosing a matter again reads them again", async () => {
  const { hook, item } = await billingSession(resolveSearched, 2);
  const work = item(null);
  // The first choice asks again, and that read fails too.
  testing.act(() => {
    hook.result.current.chooseMatter(work, SEARCHED);
  });
  await testing.act(nextMacrotask);
  expect(hook.result.current.narratives.editFor(work).billable).toBe("failed");
  testing.act(() => {
    hook.result.current.chooseMatter(work, SEARCHED);
  });
  await testing.waitFor(() => {
    expect(hook.result.current.narratives.editFor(work).billable).toBe(false);
  });
});

test("time recorded on a matter after its entry was created starts from the template, not the saved entry's text", async () => {
  mockIPC((command) => {
    switch (command) {
      case "time_entry_candidates":
        return CANDIDATES;
      case "time_entry_resolve_matters":
        return [];
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      case "time_entry_day_entries":
        return { entries: [], forgotten: [] };
      case "time_entry_submit_batch_confirmed":
        return {
          entries: [{ id: "entry-1", matterId: MATTER.id }],
          markerSaved: true,
        };
      default:
        return null;
    }
  });
  const morning = {
    appIdentifier: "com.example.editor",
    appName: "Example Editor",
    matterId: MATTER.id,
    start: "2026-10-07T09:00:00Z",
    end: "2026-10-07T09:30:00Z",
  };
  const first: ActivityDaySnapshot = { ...SNAPSHOT, segments: [morning] };
  const { result, rerender } = testing.renderHook(
    ({ snapshot }: { snapshot: ActivityDaySnapshot }) =>
      useActivityDaySession({
        onOpenDayTime: noop,
        onReviewStatusChange: noop,
        snapshot,
      }),
    {
      initialProps: { snapshot: first },
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <DesktopIntlProvider language="en" messages={defaultMessages}>
          {children}
        </DesktopIntlProvider>
      ),
    },
  );
  await testing.waitFor(() => {
    expect(result.current.matching).toBe(false);
    expect(result.current.review.reviewItems).toHaveLength(1);
  });
  const item =
    result.current.review.reviewItems.at(0) ??
    panic("The day has one review row");
  expect(item.matter?.id).toBe(MATTER.id);
  const template = result.current.narratives.editFor(item).narrative;
  testing.act(() => {
    result.current.narratives.update(item, {
      narrative: "Lease renewal: drafted the tenant's reply",
    });
  });
  testing.act(() => {
    result.current.acceptance(noop).accept(item);
  });
  await testing.waitFor(() => {
    expect(result.current.submission.type).toBe("saved");
  });

  // The afternoon goes on the same matter; the saved entry keeps the morning.
  rerender({
    snapshot: {
      ...first,
      draftedEntries: [
        { start: morning.start, end: morning.end, entryId: "entry-1" },
      ],
      segments: [
        morning,
        {
          ...morning,
          start: "2026-10-07T14:00:00Z",
          end: "2026-10-07T14:30:00Z",
        },
      ],
    },
  });
  await testing.waitFor(() => {
    expect(result.current.matching).toBe(false);
    expect(result.current.review.reviewItems).toHaveLength(1);
  });
  const afternoon =
    result.current.review.reviewItems.at(0) ??
    panic("The afternoon is one review row");
  expect(afternoon.id).toBe(item.id);
  expect(result.current.narratives.editFor(afternoon).narrative).toBe(template);
});

test("an entry saved on a retry also lets later time start from the template", async () => {
  let attempts = 0;
  mockIPC((command) => {
    switch (command) {
      case "time_entry_candidates":
        return CANDIDATES;
      case "time_entry_resolve_matters":
        return [];
      case "activity_get_matter_learning":
        return { type: "unavailable" };
      case "time_entry_day_entries":
        return { entries: [], forgotten: [] };
      case "time_entry_submit_batch_confirmed":
        attempts += 1;
        if (attempts === 1) {
          throw new Error("offline");
        }
        return {
          entries: [{ id: "entry-1", matterId: MATTER.id }],
          markerSaved: true,
        };
      default:
        return null;
    }
  });
  const morning = {
    appIdentifier: "com.example.editor",
    appName: "Example Editor",
    matterId: MATTER.id,
    start: "2026-10-07T09:00:00Z",
    end: "2026-10-07T09:30:00Z",
  };
  const first: ActivityDaySnapshot = { ...SNAPSHOT, segments: [morning] };
  const { result, rerender } = testing.renderHook(
    ({ snapshot }: { snapshot: ActivityDaySnapshot }) =>
      useActivityDaySession({
        onOpenDayTime: noop,
        onReviewStatusChange: noop,
        snapshot,
      }),
    {
      initialProps: { snapshot: first },
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <DesktopIntlProvider language="en" messages={defaultMessages}>
          {children}
        </DesktopIntlProvider>
      ),
    },
  );
  await testing.waitFor(() => {
    expect(result.current.matching).toBe(false);
    expect(result.current.review.reviewItems).toHaveLength(1);
  });
  const item =
    result.current.review.reviewItems.at(0) ??
    panic("The day has one review row");
  expect(item.matter?.id).toBe(MATTER.id);
  const template = result.current.narratives.editFor(item).narrative;
  testing.act(() => {
    result.current.narratives.update(item, {
      narrative: "Lease renewal: drafted the tenant's reply",
    });
  });
  let saved = 0;
  testing.act(() => {
    result.current
      .acceptance(() => {
        saved += 1;
      })
      .accept(item);
  });
  await testing.waitFor(() => {
    expect(result.current.submission.type).toBe("retry");
  });
  expect(saved).toBe(0);
  testing.act(() => {
    const { submission } = result.current;
    if (submission.type !== "retry") {
      panic("The failed batch can be retried");
    }
    result.current.submitBatch(submission);
  });
  await testing.waitFor(() => {
    expect(result.current.submission.type).toBe("saved");
  });
  expect(saved).toBe(1);

  // The afternoon goes on the same matter; the saved entry keeps the morning.
  rerender({
    snapshot: {
      ...first,
      draftedEntries: [
        { start: morning.start, end: morning.end, entryId: "entry-1" },
      ],
      segments: [
        morning,
        {
          ...morning,
          start: "2026-10-07T14:00:00Z",
          end: "2026-10-07T14:30:00Z",
        },
      ],
    },
  });
  await testing.waitFor(() => {
    expect(result.current.matching).toBe(false);
    expect(result.current.review.reviewItems).toHaveLength(1);
  });
  const afternoon =
    result.current.review.reviewItems.at(0) ??
    panic("The afternoon is one review row");
  expect(afternoon.id).toBe(item.id);
  expect(result.current.narratives.editFor(afternoon).narrative).toBe(template);
});

test.each([
  { reason: "missingRate", message: "batchMissingRate" },
  {
    reason: "missingRateAskAdministrator",
    message: "batchMissingRateAskAdministrator",
  },
  { reason: "other", message: "batchFailed" },
] as const)(
  "a batch refused for $reason says what to do and stays editable",
  async ({ reason, message }) => {
    mockIPC(async (command) => {
      switch (command) {
        case "time_entry_candidates":
          return CANDIDATES;
        case "time_entry_resolve_matters":
          return [];
        case "activity_get_matter_learning":
          return { type: "unavailable" };
        case "time_entry_day_entries":
          return { entries: [], forgotten: [] };
        case "time_entry_submit_batch_confirmed":
          throw Object.assign(new Error("batch refused"), {
            type: "rejected",
            reason,
          });
        default:
          return null;
      }
    });
    let renders = 0;
    const { result, rerender } = testing.renderHook(
      () => {
        renders += 1;
        return useActivityDaySession({
          onOpenDayTime: noop,
          onReviewStatusChange: noop,
          snapshot: {
            ...SNAPSHOT,
            segments: [
              {
                appIdentifier: "com.example.editor",
                appName: "Example Editor",
                matterId: MATTER.id,
                start: "2026-10-07T09:00:00Z",
                end: "2026-10-07T09:30:00Z",
              },
            ],
          },
        });
      },
      {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <DesktopIntlProvider language="en" messages={defaultMessages}>
            {children}
          </DesktopIntlProvider>
        ),
      },
    );
    await testing.waitFor(() => {
      expect(result.current.matching).toBe(false);
      expect(result.current.review.reviewItems).toHaveLength(1);
    });
    const item =
      result.current.review.reviewItems.at(0) ??
      panic("The day has one review row");
    testing.act(() => {
      result.current.acceptance(noop).accept(item);
    });
    await testing.waitFor(() => {
      expect(result.current.errorMessage).toBe(
        defaultMessages.activity[message],
      );
    });
    const settled = renders;
    rerender();
    expect(renders - settled).toBe(1);
    expect(result.current.errorMessage).toBe(defaultMessages.activity[message]);
    expect(result.current.submission.type).toBe("editing");
  },
);

test("a day that only waits for a restart says so, in the notice and the reason", async () => {
  const rendered = await renderDay({
    ...SNAPSHOT,
    newerFormatDay: "restart",
    segments: [
      {
        appIdentifier: "com.example.editor",
        appName: "Example Editor",
        matterId: MATTER.id,
        start: "2026-10-07T09:00:00Z",
        end: "2026-10-07T09:30:00Z",
      },
    ],
  });
  expect(
    rendered.container.querySelector("[data-activity-newer-format-day]")
      ?.textContent,
  ).toBe(defaultMessages.activity.unmergedDay);
  const suggestion = rendered.container.querySelector(
    'button[data-state="suggestion"]',
  );
  expect(
    rendered.container.querySelector(
      `[id="${suggestion?.getAttribute("aria-describedby") ?? ""}"]`,
    )?.textContent,
  ).toBe(defaultMessages.activity.unmergedDayEntryDisabled);
});

test("a newer-format day shows sidecar segments with one plain notice and disables entering", async () => {
  const snapshot: ActivityDaySnapshot = {
    ...SNAPSHOT,
    newerFormatDay: "update",
    segments: [
      {
        appIdentifier: "com.example.editor",
        appName: "Example Editor",
        matterId: MATTER.id,
        start: "2026-10-07T09:00:00Z",
        end: "2026-10-07T09:30:00Z",
      },
    ],
  };
  const rendered = await renderDay(snapshot);
  const notice = rendered.container.querySelector(
    "[data-activity-newer-format-day]",
  );
  expect(notice?.textContent).toBe(defaultMessages.activity.newerFormatDay);
  expect(notice?.getAttribute("role")).toBeNull();
  expect(notice?.className).not.toContain("text-destructive");

  // The suggestion is off with the update reason, and a press (Enter and
  // Space press a button too) opens no card.
  const suggestionBlock = rendered.container.querySelector<HTMLButtonElement>(
    'button[data-state="suggestion"]',
  );
  expect(suggestionBlock?.getAttribute("aria-disabled")).toBe("true");
  const blockReasonId = suggestionBlock?.getAttribute("aria-describedby") ?? "";
  expect(
    rendered.container.querySelector(`#${blockReasonId}`)?.textContent,
  ).toBe(defaultMessages.activity.newerFormatDayEntryDisabled);
  testing.fireEvent.click(
    suggestionBlock ?? panic("The day has one suggestion block"),
  );
  expect(
    rendered.container.querySelector("[data-activity-entry-times]"),
  ).toBeNull();

  const { result } = testing.renderHook(
    () =>
      useActivityDaySession({
        onOpenDayTime: noop,
        onReviewStatusChange: noop,
        snapshot,
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <DesktopIntlProvider language="en" messages={defaultMessages}>
          {children}
        </DesktopIntlProvider>
      ),
    },
  );
  await testing.waitFor(() => {
    expect(result.current.matching).toBe(false);
  });
  expect(result.current.editingDisabledReason).toBe(
    defaultMessages.activity.newerFormatDayEntryDisabled,
  );

  // Review list view also shows the one plain notice line and disables every
  // way into the entry form (Make time entry, Review next, row selection, and
  // Add time manually) with the same reason.
  const ReviewWrapper = ({ day }: { day: ActivityDaySnapshot }) => {
    const session = useActivityDaySession({
      onOpenDayTime: noop,
      onReviewStatusChange: noop,
      snapshot: day,
    });
    return (
      <ActivityReview
        captureNotice={null}
        onOpenSettings={noop}
        onOpenTimesheet={noop}
        session={session}
        snapshot={day}
      />
    );
  };
  const reviewView = testing.render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ReviewWrapper day={snapshot} />
    </DesktopIntlProvider>,
  );
  await testing.waitFor(() => {
    expect(
      reviewView.queryByRole("button", {
        name: defaultMessages.activity.review.makeEntry,
      }),
    ).not.toBeNull();
  });
  const reviewNotice = reviewView.container.querySelector(
    "[data-activity-newer-format-day]",
  );
  expect(reviewNotice?.textContent).toBe(
    defaultMessages.activity.newerFormatDay,
  );
  expect(reviewNotice?.getAttribute("role")).toBeNull();

  for (const label of [
    defaultMessages.activity.review.makeEntry,
    defaultMessages.activity.review.reviewNext,
    defaultMessages.activity.review.addManually,
  ]) {
    const button = reviewView.getByRole("button", { name: label });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const describedBy = button.getAttribute("aria-describedby") ?? "";
    expect(
      reviewView.container.querySelector(`#${describedBy}`)?.textContent,
    ).toBe(defaultMessages.activity.newerFormatDayEntryDisabled);
    testing.fireEvent.click(button);
  }
  const checkbox = reviewView.getByRole("checkbox");
  expect(checkbox.getAttribute("aria-disabled")).toBe("true");
  testing.fireEvent.click(checkbox);
  expect(
    reviewView.container.querySelector("[data-activity-entry-editor]"),
  ).toBeNull();

  // Other disabled reasons (e.g. recording stopped) still allow opening rows.
  reviewView.unmount();
  const stoppedView = testing.render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ReviewWrapper
        day={{
          ...snapshot,
          newerFormatDay: null,
          stoppedReason: "notAvailable",
        }}
      />
    </DesktopIntlProvider>,
  );
  await testing.waitFor(() => {
    expect(
      stoppedView.queryByRole("button", {
        name: defaultMessages.activity.review.makeEntry,
      }),
    ).not.toBeNull();
  });
  const stoppedMakeEntry = stoppedView.getByRole("button", {
    name: defaultMessages.activity.review.makeEntry,
  });
  expect(stoppedMakeEntry.getAttribute("aria-disabled")).toBeNull();
  const stoppedReviewNext = stoppedView.getByRole("button", {
    name: defaultMessages.activity.review.reviewNext,
  });
  expect(stoppedReviewNext.getAttribute("aria-disabled")).toBeNull();
});
