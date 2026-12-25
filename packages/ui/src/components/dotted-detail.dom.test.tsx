import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { DottedDetail } = await import("./dotted-detail");
const { TOOLTIP_OPEN_DELAY_MS } = await import("./tooltip");

afterEach(async () => {
  restoreRealTimers();
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORDS = "written by AI";
const TITLE = "Written by AI";
const DETAIL = "Synthetic detail of one short line.";

const mount = () => {
  const view = render(
    <p>
      Legal sentence,{" "}
      <DottedDetail detail={DETAIL} title={TITLE}>
        {WORDS}
      </DottedDetail>
    </p>,
  );
  // The card opens in a portal, so it is looked for in the whole document.
  const page = within(view.baseElement);
  return {
    page,
    words: page.getByRole("button", { name: WORDS }),
    card: () => page.queryByRole("dialog"),
  };
};
const elapse = async (ms: number) =>
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
const point = async (target: Element, pointerType: string) =>
  await act(async () => {
    fireEvent.pointerEnter(target, { pointerType });
    fireEvent.mouseEnter(target);
    fireEvent.mouseMove(target);
  });

describe("DottedDetail", () => {
  test("is a button named by its words, with the card closed", () => {
    const { card, words } = mount();
    expect(words.tagName).toBe("BUTTON");
    expect(words.getAttribute("type")).toBe("button");
    expect(words.tabIndex).toBe(0);
    expect(words.getAttribute("aria-expanded")).toBe("false");
    expect(card()).toBeNull();
  });

  test("a resting pointer opens the card, a passing one does not", async () => {
    jest.useFakeTimers();
    const { card, page, words } = mount();
    await point(words, "mouse");
    await elapse(TOOLTIP_OPEN_DELAY_MS - 50);
    expect(card()).toBeNull();
    await elapse(100);

    const opened = page.getByRole("dialog", { name: TITLE });
    expect(within(opened).getByText(DETAIL)).toBeDefined();
    // Read out with the card, not only shown in it.
    const describedBy = opened.getAttribute("aria-describedby") ?? "";
    expect(
      opened.ownerDocument.querySelector(`[id="${describedBy}"]`)?.textContent,
    ).toBe(DETAIL);
  });

  test("the card's text can be selected, unlike a tooltip's", async () => {
    const { page, words } = mount();
    await act(async () => {
      fireEvent.click(words);
    });
    const detail = await page.findByText(DETAIL);
    expect(detail.closest(".select-text")).not.toBeNull();
    expect(detail.closest('[data-slot="tooltip-popup"]')).toBeNull();
  });

  for (const [how, press] of [
    [
      "a tap",
      (words: HTMLElement) => {
        fireEvent.pointerDown(words, { pointerType: "touch" });
        fireEvent.pointerUp(words, { pointerType: "touch" });
        fireEvent.click(words, { detail: 1 });
      },
    ],
    // A native button turns both keys into a click with no pointer detail.
    [
      "Enter",
      (words: HTMLElement) => {
        words.focus();
        fireEvent.keyDown(words, { key: "Enter" });
        fireEvent.click(words, { detail: 0 });
      },
    ],
    [
      "Space",
      (words: HTMLElement) => {
        words.focus();
        fireEvent.keyDown(words, { key: " " });
        fireEvent.keyUp(words, { key: " " });
        fireEvent.click(words, { detail: 0 });
      },
    ],
  ] as const) {
    test(`${how} opens the card at once and Escape closes it`, async () => {
      const { card, page, words } = mount();
      await act(async () => press(words));
      const opened = await page.findByRole("dialog", { name: TITLE });
      expect(words.getAttribute("aria-expanded")).toBe("true");

      await act(async () => {
        fireEvent.keyDown(opened, { key: "Escape" });
      });
      await waitFor(() => {
        expect(words.getAttribute("aria-expanded")).toBe("false");
      });
      expect(card()).toBeNull();
    });
  }

  test("focus alone opens nothing, so tabbing past stays quiet", async () => {
    jest.useFakeTimers();
    const { card, words } = mount();
    await act(async () => words.focus());
    await elapse(TOOLTIP_OPEN_DELAY_MS * 2);
    expect(card()).toBeNull();
  });
});
