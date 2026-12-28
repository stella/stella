import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import { ENTITY_VIEW_WORK_RISK } from "@stll/api-contract/entity-views";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import type { EntityViewEntry } from "@/components/entity-views/types";
import ar from "@/i18n/langs/ar.json" with { type: "json" };
import cs from "@/i18n/langs/cs.json" with { type: "json" };
import en from "@/i18n/langs/en.json" with { type: "json" };
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, render, screen, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { EntityViewDueDateCell } =
  await import("@/components/entity-views/due-date-cell");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { DueDateDisplay } = await import("./due-date-display");
const { TaskBadges } =
  await import("../../../routes/_protected.workspaces/$workspaceId/-components/tasks/task-badges");

beforeEach(() => {
  setSystemTime(new Date(`${today}T12:00:00Z`));
});
afterEach(() => {
  cleanup();
  setSystemTime();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const messages = { ar, cs, en };
const dueDate = "2026-08-14";
const today = "2026-08-16";
const timeZone = "America/Los_Angeles";

const member = {
  id: "member",
  activeOrganizationId: "organization-1",
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const renderDates = (
  children: ReactNode,
  locale: keyof typeof messages,
  organizationZone = timeZone,
) => {
  const client = new QueryClient();
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: member.activeOrganizationId,
      userId: member.id,
    }),
    {
      timeZone: organizationZone,
      declaredFeatureIds: [],
      deploymentFeatures: { legalLists: false, invoiceLinks: false },
      capabilities: {},
    },
  );
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider
        locale={locale}
        messages={messages[locale]}
        timeZone={timeZone}
      >
        <FormattingProvider locale={locale} timeZone={timeZone}>
          <AuthenticatedUserProvider user={member}>
            {children}
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const task = {
  entityId: toSafeId<"entity">("filing"),
  kind: "task",
  name: "File the statement of defence",
  parentId: null,
  createdAt: "2026-08-01T00:00:00Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: TASK_STATUS.OPEN,
  priority: null,
  listItemType: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  fields: {},
  cellMetadata: {},
  assignees: [],
  dueDate,
  agendaKind: "deadline",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
} satisfies Extract<EntityViewEntry, { type: "entity" }>["entity"];

const entry = {
  type: "entity",
  entity: task,
  workspaceId: "filing-matter",
  workspaceName: "Lease dispute",
  workspaceColor: null,
  workRisk: ENTITY_VIEW_WORK_RISK.AT_RISK,
} satisfies EntityViewEntry;

const formattedDate = (locale: string, date: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));

test.each([
  { locale: "en", wording: "Overdue" },
  { locale: "cs", wording: "Po termínu" },
  { locale: "ar", wording: "فات الموعد" },
] as const)(
  "the status is readable alongside the calendar date in $locale",
  ({ locale, wording }) => {
    renderDates(<DueDateDisplay date={dueDate} taskStatus={null} />, locale);
    const label = screen.getByRole("time");
    expect(label.textContent).toBe(
      `${wording} · ${formattedDate(locale, dueDate)}`,
    );
    expect(
      within(label).getByText(wording).classList.contains("text-destructive"),
    ).toBe(true);
    expect(label.getAttribute("datetime")).toBe(dueDate);
  },
);

test.each([
  { date: dueDate, status: TASK_STATUS.DONE },
  { date: dueDate, status: TASK_STATUS.CANCELLED },
  { date: today, status: TASK_STATUS.OPEN },
  { date: "2099-08-17", status: TASK_STATUS.OPEN },
])(
  "closed tasks and tasks due today or later display the date alone ($status, $date)",
  ({ date, status }) => {
    renderDates(<DueDateDisplay date={date} taskStatus={status} />, "en");
    expect(screen.getByRole("time").textContent).toBe(
      formattedDate("en", date),
    );
  },
);

test.each([
  { status: TASK_STATUS.OPEN, prefix: "Overdue · " },
  { status: TASK_STATUS.DONE, prefix: "" },
  { status: TASK_STATUS.CANCELLED, prefix: "" },
])(
  "the kanban badges and the table agree when the task is $status",
  ({ status, prefix }) => {
    const entity = { ...task, status };
    renderDates(
      <>
        <TaskBadges entity={entity} />
        <EntityViewDueDateCell entry={{ ...entry, entity }} />
      </>,
      "en",
    );
    const label = `${prefix}${formattedDate("en", dueDate)}`;
    expect(screen.getAllByRole("time").map((date) => date.textContent)).toEqual(
      [label, label],
    );
  },
);

test("a dated document is displayed without task due state", () => {
  renderDates(
    <EntityViewDueDateCell
      entry={{ ...entry, entity: { ...task, kind: "document", status: null } }}
    />,
    "en",
  );
  expect(screen.getByRole("time").textContent).toBe(
    formattedDate("en", dueDate),
  );
});

// 25 hours apart: the two are never on the same calendar day.
test.each([
  {
    browser: "Pacific/Pago_Pago",
    organization: "Pacific/Kiritimati",
    midnight: "2026-08-14T10:00:00Z",
  },
  {
    browser: "Pacific/Kiritimati",
    organization: "Pacific/Pago_Pago",
    midnight: "2026-08-15T11:00:00Z",
  },
])(
  "a due date passes at midnight in $organization, not in $browser",
  async ({ browser, organization, midnight }) => {
    const at = (offset: number) =>
      new Date(Temporal.Instant.from(midnight).epochMilliseconds + offset);
    const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(browser);
    try {
      setSystemTime(at(-60_000));
      renderDates(
        <DueDateDisplay date={dueDate} taskStatus={TASK_STATUS.OPEN} />,
        "en",
        organization,
      );
      const shown = formattedDate("en", dueDate);
      expect(screen.getByRole("time").textContent).toBe(shown);

      setSystemTime(at(60_000));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(screen.getByRole("time").textContent).toBe(`Overdue · ${shown}`);
    } finally {
      zone.mockRestore();
    }
  },
);
