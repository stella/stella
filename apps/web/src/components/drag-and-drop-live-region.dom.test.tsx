import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useFakeTimers } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "https://app.example.test" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DragAndDropLiveRegion, useAnnounceMovedItem } =
  await import("./drag-and-drop-live-region");

const ANNOUNCE_DELAY_MS = 1000;

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const Harness = () => {
  const announceMoved = useAnnounceMovedItem();
  return (
    <>
      <DragAndDropLiveRegion />
      <button
        data-testid="move-first"
        onClick={() => announceMoved({ index: 0, name: "First", total: 3 })}
        type="button"
      />
      <button
        data-testid="move-second"
        onClick={() => announceMoved({ index: 1, name: "Second", total: 3 })}
        type="button"
      />
    </>
  );
};

const mountHarness = () =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <Harness />
      </FormattingProvider>
    </IntlProvider>,
  );

describe("DragAndDropLiveRegion", () => {
  test("creates a status live region first and writes text only after the delay", () => {
    using _timers = useFakeTimers();
    const { getByTestId } = mountHarness();

    fireEvent.click(getByTestId("move-first"));

    const region = document.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region?.textContent).toBe("");

    jest.advanceTimersByTime(ANNOUNCE_DELAY_MS - 1);
    expect(region?.textContent).toBe("");

    jest.advanceTimersByTime(1);
    expect(region?.textContent).toContain("First");
  });

  test("replaces a pending announcement when a second message arrives", () => {
    using _timers = useFakeTimers();
    const { getByTestId } = mountHarness();

    fireEvent.click(getByTestId("move-first"));
    jest.advanceTimersByTime(ANNOUNCE_DELAY_MS / 2);
    fireEvent.click(getByTestId("move-second"));

    const region = document.querySelector('[role="status"]');
    jest.advanceTimersByTime(ANNOUNCE_DELAY_MS / 2);
    expect(region?.textContent).toBe("");

    jest.advanceTimersByTime(ANNOUNCE_DELAY_MS / 2);
    expect(region?.textContent).toContain("Second");
    expect(region?.textContent).not.toContain("First");

    // Repeating the same announcement clears text first so assistive tech sees a change.
    fireEvent.click(getByTestId("move-second"));
    expect(region?.textContent).toBe("");
    jest.advanceTimersByTime(ANNOUNCE_DELAY_MS);
    expect(region?.textContent).toContain("Second");
  });

  test("cleanup cancels a waiting announcement and removes the node", () => {
    using _timers = useFakeTimers();
    const { getByTestId, unmount } = mountHarness();

    fireEvent.click(getByTestId("move-first"));
    expect(document.querySelector('[role="status"]')).not.toBeNull();

    unmount();
    expect(document.querySelector('[role="status"]')).toBeNull();

    jest.advanceTimersByTime(ANNOUNCE_DELAY_MS * 2);
    expect(document.querySelector('[role="status"]')).toBeNull();
  });
});
