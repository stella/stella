import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { Temporal } from "@stll/time";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/my-week" });

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WeekNavigator } = await import("./week-navigator");

afterEach(async () => {
  await act(async () => cleanup());
  restoreRealTimers();
});
afterAll(unregisterDomEnvironment);

const markedDay = () =>
  document.querySelector<HTMLElement>('button[data-date][aria-current="date"]')
    ?.dataset["date"];

// 25 hours apart: midnight in one is never midnight in the other.
test.each([
  {
    browser: "Pacific/Pago_Pago",
    page: "Pacific/Kiritimati",
    beforeMidnight: "2026-01-06T09:59:00.000Z",
    days: ["2026-01-06", "2026-01-07"],
  },
  {
    browser: "Pacific/Kiritimati",
    page: "Pacific/Pago_Pago",
    beforeMidnight: "2026-01-06T10:59:00.000Z",
    days: ["2026-01-05", "2026-01-06"],
  },
])(
  "an open calendar moves today on at midnight in $page, not in $browser",
  async ({ browser, page, beforeMidnight, days: [before, after] }) => {
    jest.useFakeTimers({ now: new Date(beforeMidnight) });
    const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(browser);
    try {
      render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en-GB" timeZone="UTC">
            <WeekNavigator
              date="2026-01-06"
              onSelectDate={() => undefined}
              onToday={() => undefined}
              timezoneId={page}
            />
          </FormattingProvider>
        </IntlProvider>,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /5 .*11/u }));
      });
      expect(markedDay()).toBe(before);
      await act(async () => {
        jest.advanceTimersByTime(3 * 60_000);
      });
      expect(markedDay()).toBe(after);
    } finally {
      zone.mockRestore();
    }
  },
);
