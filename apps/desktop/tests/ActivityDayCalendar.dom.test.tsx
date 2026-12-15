import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type {
  DesktopMatterCandidatesResponse,
  DesktopTimeEntryMatterCandidate,
} from "@stll/api-contract/desktop-time-entries";

import type { ActivitySuggestion } from "../src/activity/activity-calendar-logic";
import type { ActivityDaySnapshot } from "../src/activity/activity-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const testing = await import("@testing-library/react");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { ActivityDayCalendar, useActivityDaySession } =
  await import("../src/activity/ActivityDayCalendar");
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
  expect((await addBriefTouch(view)).getAttribute("aria-disabled")).not.toBe(
    "true",
  );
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
