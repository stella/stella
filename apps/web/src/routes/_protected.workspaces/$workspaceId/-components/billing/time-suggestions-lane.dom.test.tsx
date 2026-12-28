import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import type { TimeEntrySuggestion } from "@stll/api-contract/time-entry-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useDayReading } = await import("@/lib/organization/day-reading");
const { TimeSuggestionsLane } = await import("./time-suggestions-lane");

beforeEach(() => {
  setSystemTime(new Date("2026-10-24T12:00:00.000Z"));
});
afterEach(() => {
  cleanup();
  setSystemTime();
});
afterAll(unregisterDomEnvironment);

const TODAY = "2026-10-24";

const suggestion = {
  fingerprint: "suggestion",
  startedAt: "2026-10-24T09:00:00.000Z",
  endedAt: "2026-10-24T09:07:00.000Z",
  durationMinutes: 15,
  engagedMinutes: 7,
  alreadyCovered: false,
  billableByDefault: true,
  signalCount: 1,
  evidence: [
    {
      type: "chat_thread",
      id: "thread",
      title: "Lease review",
      messageCount: 1,
      signals: [
        {
          source: "chat_message",
          resourceId: "message",
          timestamp: "2026-10-24T09:00:00.000Z",
        },
      ],
    },
  ],
} satisfies TimeEntrySuggestion;

type LaneProps = ComponentProps<typeof TimeSuggestionsLane>;

const Lane = (props: Pick<LaneProps, "date" | "onSelectDate" | "view">) => (
  <TimeSuggestionsLane
    acceptRefusal={null}
    busyFingerprints={new Set()}
    day={useDayReading("UTC")}
    onAccept={() => undefined}
    onDismiss={() => undefined}
    onEdit={() => undefined}
    {...props}
  />
);

const itemsView = (
  items: TimeEntrySuggestion[],
  minutes: { activeMinutes: number; loggedMinutes: number },
): LaneProps["view"] => ({
  type: "items",
  items: { date: TODAY, items, ...minutes },
  retry: () => {
    throw new TypeError("Nothing to read again here");
  },
});

const mountLane = (props: ComponentProps<typeof Lane>) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en-GB" timeZone="UTC">
        <Lane {...props} />
      </FormattingProvider>
    </IntlProvider>,
  );

test("shows rounded billed time with raw engaged time", async () => {
  const view = mountLane({
    date: TODAY,
    onSelectDate: () => undefined,
    view: itemsView([suggestion], { activeMinutes: 95, loggedMinutes: 60 }),
  });

  expect(view.getByText("15 min")).toBeTruthy();
  expect(view.getByText("· 7 min engaged, rounded up to 15 min")).toBeTruthy();
  expect(view.getByText("1 hr 35 min active · 1 hr logged")).toBeTruthy();

  // What the suggestions are waits behind the words of their name.
  const promise = messages.billing.suggestions.nothingRecorded;
  expect(view.queryByText(promise)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "your activity" }));
  expect(await view.findByText(promise)).toBeTruthy();
});

test("an earlier day is one press away, also from a day that suggests nothing", async () => {
  const chosen: string[] = [];
  mountLane({
    date: TODAY,
    onSelectDate: (date) => {
      chosen.push(date);
    },
    view: itemsView([], { activeMinutes: 0, loggedMinutes: 0 }),
  });
  expect(
    screen.getByText(messages.billing.suggestions.noneThisDay),
  ).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Today/u }));
  });
  // The floating calendar is not laid out here, so it has no visible roles.
  const day = await waitFor(
    () =>
      document.querySelector('button[data-date="2026-10-22"]') ??
      panic("The calendar shows no such day"),
  );
  await act(async () => {
    fireEvent.click(day);
  });
  expect(chosen).toEqual(["2026-10-22"]);
});
