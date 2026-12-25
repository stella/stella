import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import type { TimeEntryReport } from "@stll/api-contract/time-entry-report";
import { TIME_ENTRY_REPORT_INTERNAL_ROW_ID } from "@stll/api-contract/time-entry-report";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import arabic from "@/i18n/langs/ar.json";
import messages from "@/i18n/langs/en.json";

import type { ReportFilter } from "./report-query";
import type { ReportPeriod } from "./report.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/time/report" });
const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useI18nStore } = await import("@/i18n/i18n-store");
const { formatMinutesCompact } =
  await import("@/lib/workspaces/format-duration");
const { ReportLayout } = await import("./report.page");
const { ReportFiguresSkeleton } = await import("./report.pending");
const metrics = {
  recordedMinutes: 180,
  billableMinutes: 120,
  pendingEntries: 2,
  pendingWithOthers: 0,
  activeMembers: 1,
  unbilledValues: [{ currency: "EUR", value: 24_000 }],
};
const annaMonday = {
  rowId: "anna",
  rowName: "Anna",
  memberId: "anna",
  matterId: null,
  matterColor: null,
  clientType: null,
  parentId: null,
  bucket: "2026-10-26",
  minutes: 180,
};
const data = {
  rows: [
    annaMonday,
    {
      rowId: "anna:matter",
      rowName: "Harbour lease",
      memberId: "anna",
      matterId: "00000000-0000-4000-8000-000000000001",
      matterColor: null,
      clientType: null,
      parentId: "anna",
      bucket: "2026-10-26",
      minutes: 180,
    },
  ],
  summary: {
    reviewableEntries: 2,
    current: metrics,
    previous: {
      ...metrics,
      billableMinutes: 60,
      unbilledValues: [{ currency: "EUR", value: 12_000 }],
    },
  },
} satisfies TimeEntryReport;
// The week on show is over.
beforeEach(() => {
  setSystemTime(new Date("2026-12-24T12:00:00Z"));
});
afterEach(async () => {
  setSystemTime();
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WEEK = {
  from: "2026-10-26",
  to: "2026-11-01",
  groupBy: "member",
  bucket: "day",
} satisfies ReportFilter;
const mount = async (
  locale: "en" | "ar" = "en",
  value: TimeEntryReport | "too-large" = data,
  filter: ReportFilter = WEEK,
  {
    period = "week",
    timezoneId = "UTC",
  }: { period?: ReportPeriod; timezoneId?: string } = {},
) => {
  const result =
    value === "too-large"
      ? ({ type: "too-large" } as const)
      : ({ type: "report", report: value } as const);
  const root = createRootRoute();
  const route = createRoute({
    getParentRoute: () => root,
    path: "/time/report",
    component: () => (
      <IntlProvider
        locale={locale}
        messages={locale === "ar" ? arabic : messages}
        timeZone="UTC"
      >
        <FormattingProvider
          locale={locale === "ar" ? "ar-u-nu-arab" : "en-GB"}
          timeZone="UTC"
        >
          <ReportLayout
            data={result}
            filter={filter}
            timezoneId={timezoneId}
            period={period}
            onChange={() => undefined}
          />
        </FormattingProvider>
      </IntlProvider>
    ),
  });
  const approvals = createRoute({
    getParentRoute: () => root,
    path: "/time/approvals",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([route, approvals]),
    history: createMemoryHistory({ initialEntries: ["/time/report"] }),
  });
  await act(async () => {
    await router.load();
    render(<RouterProvider router={router} />);
  });
};

const text = () => document.body.textContent;

test("leads with the recorded time and links each cell to the entries behind it", async () => {
  await mount();
  expect(
    screen.getByRole("heading", { name: "Team time report" }),
  ).toBeTruthy();
  expect(text()).toContain("recorded by 1 person · 67% billable");
  const table = screen.getByRole("table");
  const anna = within(table).getByRole("row", { name: /Anna/u });
  const link = within(anna).getAllByRole("link").at(0)?.getAttribute("href");
  expect(link).toContain("date=2026-10-26");
  expect(link).toContain("member=anna");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Expand Anna" })),
  );
  const matter = within(table).getByRole("row", { name: /Harbour lease/u });
  expect(
    within(matter).getAllByRole("link").at(0)?.getAttribute("href"),
  ).toContain("matter=00000000-0000-4000-8000-000000000001");
});

test("one row is its own total; several add up once, however many are open", async () => {
  await mount();
  expect(screen.queryByRole("row", { name: /^Total/u })).toBeNull();
  await act(async () => cleanup());
  const ben = { rowId: "ben", rowName: "Ben", memberId: "ben" };
  await mount("en", {
    ...data,
    rows: [...data.rows, { ...annaMonday, ...ben, minutes: 60 }],
  });
  const total = () => screen.getByRole("row", { name: /^Total/u }).textContent;
  const closed = total();
  expect(closed).toContain("4:00");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Expand Anna" })),
  );
  expect(total()).toBe(closed);
});

test("leaves out the weekend until someone works on it", async () => {
  await mount();
  const days = () =>
    screen
      .getAllByRole("columnheader")
      .slice(1, -1)
      .map((cell) => cell.textContent);
  expect(days()).toHaveLength(5);
  await act(async () => cleanup());
  await mount("en", {
    ...data,
    rows: [...data.rows, { ...annaMonday, bucket: "2026-10-31" }],
  });
  expect(days()).toHaveLength(6);
  expect(days().at(-1)).toContain("31");
});

test("does not render amounts when billing visibility hides them", async () => {
  await mount();
  expect(text()).toContain(messages.billing.timeReport.notInvoiced);
  await act(async () => cleanup());
  await mount("en", {
    ...data,
    summary: {
      ...data.summary,
      current: { ...metrics, unbilledValues: null },
      previous: { ...metrics, unbilledValues: null },
    },
  });
  expect(text()).not.toContain(messages.billing.timeReport.notInvoiced);
});

test("renders the Arabic catalog and localized numeric cells", async () => {
  const { numberingSystem } = useI18nStore.getState();
  useI18nStore.getState().setNumberingSystem("arab");
  try {
    const time = formatMinutesCompact(180);
    expect(time).toContain("٣");
    await mount("ar");
    expect(
      screen.getByRole("heading", { name: arabic.billing.timeReport.title }),
    ).toBeTruthy();
    expect(screen.getByRole("table").textContent).toContain(time);
  } finally {
    useI18nStore.getState().setNumberingSystem(numberingSystem);
  }
});

test("compares a finished period only, and only when it changed", async () => {
  const less = {
    ...data,
    summary: {
      ...data.summary,
      current: metrics,
      previous: { ...metrics, recordedMinutes: 240 },
    },
  };
  await mount("en", less);
  expect(text()).toContain("less than the week before");
  await act(async () => cleanup());
  setSystemTime(new Date(`${WEEK.from}T12:00:00Z`));
  await mount("en", less);
  expect(text()).not.toContain("the week before");
  await act(async () => cleanup());
  await mount("en", {
    ...data,
    summary: { ...data.summary, current: metrics, previous: metrics },
  });
  expect(text()).not.toContain("the week before");
});

test("one press leads from the waiting entries to that week's approvals", async () => {
  await mount();
  expect(
    screen
      .getByRole("link", { name: "Review 2 waiting entries" })
      .getAttribute("href"),
  ).toContain("date=2026-10-26");
  await act(async () => cleanup());
  await mount("en", {
    ...data,
    summary: {
      ...data.summary,
      reviewableEntries: 0,
      current: { ...metrics, pendingEntries: 0 },
    },
  });
  expect(screen.queryByRole("link", { name: /waiting/u })).toBeNull();
});

test("offers no review of entries that wait for someone else", async () => {
  await mount("en", {
    ...data,
    summary: {
      ...data.summary,
      reviewableEntries: 0,
      current: { ...metrics, pendingWithOthers: 2 },
    },
  });
  expect(text()).toContain("2 entries wait for someone else's approval");
  expect(screen.queryByRole("link", { name: /waiting/u })).toBeNull();
  await act(async () => cleanup());
  // The viewer's own queue is the button's alone.
  await mount();
  expect(text()).not.toContain("someone else's approval");
});

test("a month, which has no review button, names every waiting entry", async () => {
  await mount(
    "en",
    {
      ...data,
      summary: {
        ...data.summary,
        reviewableEntries: 5,
        current: { ...metrics, pendingEntries: 5, pendingWithOthers: 0 },
      },
    },
    { ...WEEK, from: "2026-10-01", to: "2026-10-31", bucket: "week" },
    { period: "month" },
  );
  expect(text()).toContain("5 entries wait for approval");
  expect(screen.queryByRole("link", { name: /waiting/u })).toBeNull();
});

test("a finished month is compared with as many days before it", async () => {
  await mount(
    "en",
    {
      ...data,
      summary: {
        ...data.summary,
        current: metrics,
        previous: { ...metrics, recordedMinutes: 240 },
      },
    },
    { ...WEEK, from: "2026-10-01", to: "2026-10-31", bucket: "week" },
    { period: "month" },
  );
  expect(text()).toContain("less than in the days before");
});

test("a period without recorded time is one line, not a report of zeros", async () => {
  await mount("en", { ...data, rows: [] });
  expect(screen.getByText(messages.billing.timeReport.empty)).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
  expect(text()).not.toContain("recorded by");
  // An assigned approver still reaches the colleagues' entries they decide on.
  expect(
    screen.getByRole("link", { name: "Review 2 waiting entries" }),
  ).toBeTruthy();
});

const mountSkeleton = (
  filter: ReportFilter,
  period: ReportPeriod,
  today: string,
) => {
  const { container } = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en-GB" timeZone="UTC">
        <ReportFiguresSkeleton filter={filter} period={period} today={today} />
      </FormattingProvider>
    </IntlProvider>,
  );
  const summary = container.firstElementChild;
  return {
    actions: (summary?.children.length ?? 0) - 1,
    lines: summary?.querySelectorAll("p").length,
  };
};

test("the loading view reserves the lines and the button its period can have", () => {
  const month = { ...WEEK, from: "2026-10-01", to: "2026-10-31" };
  // The figure and what it is; a finished period adds the comparison.
  expect(mountSkeleton(WEEK, "week", "2026-12-24")).toEqual({
    actions: 1,
    lines: 3,
  });
  expect(mountSkeleton(WEEK, "week", WEEK.to)).toEqual({
    actions: 1,
    lines: 2,
  });
  expect(mountSkeleton(month, "month", "2026-12-24")).toEqual({
    actions: 0,
    lines: 3,
  });
});

test("a week column's heading may take two lines", async () => {
  await mount("en", data, { ...WEEK, bucket: "week" });
  expect(screen.getAllByRole("columnheader").at(1)?.className).toContain(
    "whitespace-normal",
  );
  await act(async () => cleanup());
  await mount();
  expect(screen.getAllByRole("columnheader").at(1)?.className).toContain(
    "whitespace-nowrap",
  );
});

test("names internal work and links only cells the approvals week can scope", async () => {
  const internal = {
    rowId: TIME_ENTRY_REPORT_INTERNAL_ROW_ID,
    rowName: null,
    memberId: null,
    matterId: null,
    matterColor: null,
    clientType: null,
    parentId: null,
    bucket: "2026-10-01",
    minutes: 60,
  };
  const client = {
    ...internal,
    rowId: "00000000-0000-4000-8000-000000000002",
    rowName: "Harbour client",
  };
  await mount(
    "en",
    { ...data, rows: [client, internal] },
    {
      ...WEEK,
      groupBy: "client",
      bucket: "month",
    },
  );
  const table = screen.getByRole("table");
  expect(within(table).getByRole("row", { name: /^Internal/u })).toBeTruthy();
  expect(within(table).queryAllByRole("link")).toEqual([]);
});

test("a phone shows each total beside the name, and the days under it", async () => {
  const matchMedia = window.matchMedia.bind(window);
  window.matchMedia = () => matchMedia("(max-width: 1px)");
  try {
    await mount("en");
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(2);
    const row = within(table).getByRole("row", { name: /Anna/u });
    expect(within(row).getAllByRole("cell")).toHaveLength(2);
    // Only the day that has time, and the total.
    expect(within(row).getAllByRole("listitem")).toHaveLength(1);
    expect(within(row).getAllByText("3:00")).toHaveLength(2);
  } finally {
    window.matchMedia = matchMedia;
  }
});

test("matters come by size, people by name", async () => {
  const matter = {
    ...annaMonday,
    rowId: "00000000-0000-4000-8000-00000000000a",
    rowName: "Air rights",
    memberId: null,
    matterId: "00000000-0000-4000-8000-00000000000a",
    minutes: 30,
  };
  const larger = {
    ...matter,
    rowId: "00000000-0000-4000-8000-00000000000b",
    rowName: "Zoning",
    matterId: "00000000-0000-4000-8000-00000000000b",
    minutes: 90,
  };
  const names = () =>
    screen
      .getAllByRole("row")
      .slice(1, 3)
      .map((row) => row.textContent);
  await mount(
    "en",
    { ...data, rows: [matter, larger] },
    { ...WEEK, groupBy: "matter", bucket: "day" },
  );
  expect(names().at(0)).toContain("Zoning");
  await act(async () => cleanup());
  await mount("en", {
    ...data,
    rows: [
      {
        ...annaMonday,
        rowId: "ben",
        rowName: "Ben",
        memberId: "ben",
        minutes: 600,
      },
      annaMonday,
    ],
  });
  expect(names().at(0)).toContain("Anna");
});

test("offers the CSV instead of a grid too large to render", async () => {
  const rows = Array.from({ length: 4100 }, (_, index) => ({
    rowId: `member-${index}`,
    rowName: `Member ${index}`,
    memberId: `member-${index}`,
    matterId: null,
    matterColor: null,
    clientType: null,
    parentId: null,
    bucket: "2026-10-26",
    minutes: 60,
  }));
  await mount("en", { ...data, rows });
  const table = screen.getByRole("table");
  expect(table.textContent).toContain(messages.billing.timeReport.tooManyCells);
  expect(within(table).queryByRole("row", { name: /Member 1/u })).toBeNull();
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.actions }),
    ),
  );
  expect(
    await screen.findByRole("menuitem", {
      name: messages.workspaces.views.exportCsv,
    }),
  ).toBeTruthy();
});

test("lists an expanded member's matters right under that member", async () => {
  const member = (id: string, name: string) => ({
    rowId: id,
    rowName: name,
    memberId: id,
    matterId: null,
    matterColor: null,
    clientType: null,
    parentId: null,
    bucket: "2026-10-26",
    minutes: 60,
  });
  const matter = (parent: string, name: string, matterId: string) => ({
    rowId: `${parent}:${matterId}`,
    rowName: name,
    memberId: parent,
    matterId,
    matterColor: null,
    clientType: null,
    parentId: parent,
    bucket: "2026-10-26",
    minutes: 60,
  });
  // The API sends every member row before any matter row.
  await mount("en", {
    ...data,
    rows: [
      member("ben", "Ben"),
      member("anna", "Anna"),
      matter("ben", "Merger", "00000000-0000-4000-8000-000000000002"),
      matter("anna", "Harbour lease", "00000000-0000-4000-8000-000000000001"),
    ],
  });
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Expand Anna" })),
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Expand Ben" })),
  );
  const names = within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1, -1)
    .map((row) => /Anna|Harbour lease|Ben|Merger/u.exec(row.textContent)?.[0]);
  expect(names).toEqual(["Anna", "Harbour lease", "Ben", "Merger"]);
});

test("explains a range too large to load instead of failing the page", async () => {
  await mount("en", "too-large");
  expect(screen.getByRole("status").textContent).toBe(
    messages.billing.timeReport.tooLargeToLoad,
  );
  expect(screen.queryByRole("table")).toBeNull();
  expect(
    screen.getByRole("heading", { name: "Team time report" }),
  ).toBeTruthy();
});

test.each([
  { timezoneId: "Pacific/Pago_Pago", today: "2026-10-27" },
  { timezoneId: "Pacific/Kiritimati", today: "2026-10-29" },
])(
  "both range calendars mark today in $timezoneId, the page's zone",
  async ({ timezoneId, today }) => {
    setSystemTime(new Date("2026-10-28T10:30:00.000Z"));
    await mount("en", data, WEEK, { period: "custom", timezoneId });
    for (const label of [messages.search.dateFrom, messages.search.dateTo]) {
      const trigger = screen.getByRole("button", {
        name: new RegExp(`^${label}\\b`, "u"),
      });
      fireEvent.click(trigger);
      // The floating calendar is not laid out here, so it has no visible roles.
      const todayMarked = () =>
        document.querySelector(
          `button[data-date="${today}"][aria-current="date"]`,
        ) !== null;
      await waitFor(() => expect(todayMarked()).toBe(true));
      fireEvent.click(trigger);
      await waitFor(() => expect(todayMarked()).toBe(false));
    }
  },
);
