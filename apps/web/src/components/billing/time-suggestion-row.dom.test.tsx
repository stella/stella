import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { TimeEntrySuggestion } from "@stll/api-contract/time-entry-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TimeSuggestionRow } = await import("./time-suggestion-row");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const suggestion: TimeEntrySuggestion = {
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
};

const renderRow = (rowSuggestion: TimeEntrySuggestion = suggestion) => {
  const calls: string[] = [];
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en-GB" timeZone="UTC">
        <ul>
          <TimeSuggestionRow
            acceptRefusal={null}
            busy={false}
            onAccept={() => {
              calls.push("accept");
            }}
            onDismiss={() => {
              calls.push("dismiss");
            }}
            onEdit={() => {
              calls.push("edit");
            }}
            suggestion={rowSuggestion}
          />
        </ul>
      </FormattingProvider>
    </IntlProvider>,
  );
  const body = view.getByRole("button", {
    name: new RegExp(`^${messages.common.accept}`, "u"),
  });
  return { body, calls, view };
};

test("the row answers its plain shortcuts once per press", () => {
  const { body, calls } = renderRow();

  fireEvent.keyDown(body, { key: "e" });
  fireEvent.keyDown(body, { key: "Backspace" });

  expect(calls).toEqual(["edit", "dismiss"]);
  expect(
    body.closest("[role=toolbar]")?.getAttribute("aria-keyshortcuts"),
  ).toBe("E Delete Backspace");
});

test("time is logged only by the button that says so", () => {
  const { body, calls, view } = renderRow();

  fireEvent.click(
    view.getByText("Lease review", { exact: false, selector: "li > span *" }),
  );
  expect(calls).toEqual([]);

  fireEvent.click(body);
  expect(calls).toEqual(["accept"]);
});

test("command chords, modified deletes and held keys leave the row alone", () => {
  const { body, calls } = renderRow();

  // Command chords and modified deletes belong to the browser.
  fireEvent.keyDown(body, { key: "e", ctrlKey: true });
  fireEvent.keyDown(body, { key: "e", metaKey: true });
  fireEvent.keyDown(body, { key: "Delete", altKey: true });
  fireEvent.keyDown(body, { key: "Backspace", ctrlKey: true });
  fireEvent.keyDown(body, { key: "Delete", metaKey: true });
  // A held key repeats; only its first press counts.
  fireEvent.keyDown(body, { key: "Delete", repeat: true });

  expect(calls).toEqual([]);
});

test("a suggestion inside one minute shows its time once, without seconds", () => {
  const { view } = renderRow({
    ...suggestion,
    startedAt: "2026-11-11T08:19:06.121Z",
    endedAt: "2026-11-11T08:19:38.253Z",
  });

  expect(view.container.textContent.split("08:19")).toHaveLength(2);
  expect(view.container.textContent).not.toContain("08:19:");
});

test("the work is named once, then when it was and whether it is logged", () => {
  const { view } = renderRow();

  expect(view.container.textContent.split("Lease review")).toHaveLength(2);
  expect(view.container.textContent).toContain("09:00 – 09:07 · ");
});

test("a suggestion across minutes keeps the short range", () => {
  const { view } = renderRow();

  expect(view.container.textContent).toContain("09:00 – 09:07");
});

test.each([
  [5, 6, "5 min engaged, rounded up to 6 min"],
  [7, 15, "7 min engaged, rounded up to 15 min"],
  [6, 6, "6 min engaged"],
])(
  "shows the proposed duration for %i minutes of work and a %i minute entry",
  (engagedMinutes, durationMinutes, expected) => {
    const { view } = renderRow({
      ...suggestion,
      engagedMinutes,
      durationMinutes,
    });
    expect(view.getByText(`${durationMinutes} min`)).toBeTruthy();
    expect(view.container.textContent).toContain(expected);
    expect(view.container.textContent).toContain(
      `${engagedMinutes} min engaged`,
    );
    if (engagedMinutes === durationMinutes) {
      expect(view.container.textContent).not.toContain("rounded");
    }
  },
);
