import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register();

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { EntryRow } = await import("./entry-row");

const LINE = 20;
const LONG =
  "Compared the schedule with the agreement and listed every open point";
const SHORT = "Call";

// Nothing is laid out here: words over 40 characters take four lines, of which
// a clamp shows two.
const linesOf = (element: Element) => (element.textContent.length > 40 ? 4 : 1);
const layout = () => [
  spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return linesOf(this) * LINE;
    },
  ),
  spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return (
        Math.min(
          linesOf(this),
          this.className.includes("line-clamp-2") ? 2 : 4,
        ) * LINE
      );
    },
  ),
];
let spies: ReturnType<typeof layout> = [];

beforeEach(() => {
  spies = layout();
});
afterEach(() => {
  cleanup();
  for (const spy of spies) {
    spy.mockRestore();
  }
});
afterAll(unregisterDomEnvironment);

const mountRow = (title: string) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <ul>
          <EntryRow
            actions={[]}
            details={[]}
            figure="1 hr"
            frame="plain"
            lines={2}
            title={title}
          />
        </ul>
      </FormattingProvider>
    </IntlProvider>,
  );

const words = () => screen.getByRole("button", { name: LONG });
const isOpen = () => words().getAttribute("aria-expanded") === "true";
const press = async (element: Element) =>
  await act(async () => {
    fireEvent.click(element);
  });

test("words cut to fit open in their place by a press, and close by another", async () => {
  mountRow(LONG);
  const target = () =>
    words().closest("label") ?? panic("The words are no target");
  expect(isOpen()).toBe(false);
  await press(target());
  expect(isOpen()).toBe(true);
  await press(target());
  expect(isOpen()).toBe(false);
});

test("the keyboard opens them from the words themselves", async () => {
  mountRow(LONG);
  words().focus();
  expect(document.activeElement).toBe(words());
  // A browser clicks the focused button on Enter and Space.
  await press(words());
  expect(isOpen()).toBe(true);
});

test("words that fit are no control", () => {
  mountRow(SHORT);
  expect(screen.queryByRole("button", { name: SHORT })).toBeNull();
  expect(screen.getByText(SHORT)).toBeTruthy();
});
