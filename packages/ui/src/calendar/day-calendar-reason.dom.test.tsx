import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { getDayBounds } from "./day-calendar.logic";

// The tooltip syncs its state in layout effects, which need a document when
// it is first loaded.
GlobalRegistrator.register();
const { act, cleanup, render } = await import("@testing-library/react");
const { DayCalendar } = await import("./day-calendar");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const DATE = "2026-10-30";
const HOURS = { endHour: 18, startHour: 8 };
const TIME_ZONE = "Europe/Prague";
const { startMs } = getDayBounds({ date: DATE, ...HOURS, timeZone: TIME_ZONE });
const pressed: string[] = [];

const day = (disabledReason?: string) => (
  <>
    <button type="button">Before</button>
    <DayCalendar
      ariaLabel="Friday"
      columns={[
        {
          blocks: [
            {
              accessibleLabel: "Suggested: Service agreement, 1.0 h",
              ...(disabledReason === undefined ? {} : { disabledReason }),
              endMs: startMs + 3_600_000,
              id: "suggestion",
              kind: "entry",
              onActivate: () => {
                pressed.push("suggestion");
              },
              startMs,
              state: "suggestion",
              title: "Service agreement",
              tone: { type: "neutral" },
            },
          ],
          id: "entries",
          label: "Time entries",
          rangeSelection: { type: "disabled" },
          type: "blocks",
        },
      ]}
      date={DATE}
      granularity={15}
      hours={HOURS}
      locale="en-GB"
      nowMs={startMs}
      onSelectRange={() => undefined}
      selection={null}
      timeZone={TIME_ZONE}
    />
  </>
);

const popup = () =>
  document.querySelector('[data-slot="tooltip-popup"]')?.textContent;

test("a suggestion keeps its button and focus while its reason comes and goes", async () => {
  const view = render(day());
  const current = () =>
    view.getByRole("button", { name: "Suggested: Service agreement, 1.0 h" });
  const button = current();
  const focusAgain = async () => {
    await act(async () => view.getByText("Before").focus());
    await act(async () => button.focus());
  };

  // Without a reason there is nothing to show, so no empty popup opens.
  await focusAgain();
  expect(document.activeElement).toBe(button);
  expect(popup()).toBeUndefined();
  await act(async () => button.click());
  expect(pressed).toEqual(["suggestion"]);

  for (const reason of ["Update to enter time", undefined, "Restart"]) {
    view.rerender(day(reason));
    expect(current()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe(
      reason === undefined ? null : "true",
    );
    // The description names an element that is there, or there is none.
    const describedBy = button.getAttribute("aria-describedby");
    expect(
      describedBy === null
        ? undefined
        : view.container.querySelector(`[id="${describedBy}"]`)?.textContent,
    ).toBe(reason);
    expect(view.container.querySelectorAll("span[hidden]")).toHaveLength(
      reason === undefined ? 0 : 1,
    );
    await focusAgain();
    expect(popup()).toBe(reason);
  }
});
