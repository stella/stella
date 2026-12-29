import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { StellaWordmark } = await import("./stella-wordmark");
const { BrandOpening } = await import("./brand-opening");

afterEach(() => {
  cleanup();
  mock.restore();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the wordmark stays decorative unless named directly or by reference", () => {
  const { container, getByRole } = render(
    <div>
      <span id="brand">Referenced name</span>
      <StellaWordmark locale="en" />
      <StellaWordmark locale="ar" aria-label="Direct name" role="img" />
      <StellaWordmark locale="ar" aria-labelledby="brand" role="img" />
    </div>,
  );
  expect(getByRole("img", { name: "Direct name" })).toBeTruthy();
  expect(getByRole("img", { name: "Referenced name" })).toBeTruthy();
  expect(
    [...container.querySelectorAll("svg")].map((mark) =>
      mark.getAttribute("aria-hidden"),
    ),
  ).toEqual(["true", null, null]);
});

const SENTENCE = "Whatever the app says first.";

for (const [locale, paths, transforms] of [
  ["ar", 9, 2],
  ["ar-EG", 9, 2],
  ["en", 8, 0],
] as const) {
  test(`the whole wordmark and each glass rib use the ${locale} artwork`, () => {
    const { container } = render(
      <BrandOpening
        claim={SENTENCE}
        leaving={false}
        locale={locale}
        onOpened={() => {}}
      />,
    );
    const marks = container.querySelectorAll("[data-opening-mark] svg");
    expect(marks.length).toBe(13);
    for (const mark of marks) {
      expect(mark.querySelectorAll("path").length).toBe(paths);
      expect(mark.querySelectorAll("path[transform]").length).toBe(transforms);
    }
  });
}

const STYLES = await Bun.file(
  new URL("brand-opening.css", import.meta.url),
).text();

/** The animations the opening's own box runs: the first lasts as long as the
 *  opening, and its end is what opens it; the other takes it away. */
const WHOLE_OPENING = /\[data-opening\] \{\s*animation: ([\w-]+)/u.exec(
  STYLES,
)?.[1];
const LEAVES = /\[data-opening="leaving"\] \{\s*animation: ([\w-]+)/u.exec(
  STYLES,
)?.[1];

const pane = (container: HTMLElement) => {
  const opening = container.querySelector("[data-opening]");
  if (!opening) {
    throw new TypeError("The opening is not on view");
  }
  return opening;
};

describe("BrandOpening", () => {
  test("shows the claim, asks for nothing and opens once it has been read", () => {
    let opened = 0;
    const { container, getByRole, queryByRole } = render(
      <BrandOpening
        claim={SENTENCE}
        leaving={false}
        onOpened={() => {
          opened += 1;
        }}
      />,
    );
    expect(getByRole("heading", { level: 1 }).textContent).toBe(SENTENCE);
    expect(queryByRole("button")).toBeNull();

    // A part of the picture settling is not the end of the opening.
    fireEvent.animationEnd(pane(container), { animationName: "opening-line" });
    expect(opened).toBe(0);
    fireEvent.animationEnd(pane(container), { animationName: WHOLE_OPENING });
    expect(opened).toBe(1);
  });

  test("leaves nothing behind that could cover the first step", () => {
    const { container } = render(
      <BrandOpening claim={SENTENCE} leaving onOpened={() => {}} />,
    );
    const opening = pane(container);
    expect(opening.hasAttribute("inert")).toBe(true);
    // The slide ends before the fade does.
    fireEvent.animationEnd(opening, { animationName: "opening-slides" });
    expect(container.querySelector("[data-opening]")).not.toBeNull();
    fireEvent.animationEnd(opening, { animationName: LEAVES });
    expect(container.querySelector("[data-opening]")).toBeNull();
  });

  test("listens for a press only while it is on view", () => {
    const added = spyOn(window, "addEventListener");
    const removed = spyOn(window, "removeEventListener");
    const presses = ([type]: readonly unknown[]) =>
      type === "keydown" || type === "pointerdown";
    const listening = () =>
      added.mock.calls.filter(presses).length -
      removed.mock.calls.filter(presses).length;
    const opening = (leaving: boolean) => (
      <BrandOpening claim={SENTENCE} leaving={leaving} onOpened={() => {}} />
    );
    const { container, rerender, unmount } = render(opening(false));
    expect(listening()).toBe(2);
    rerender(opening(true));
    expect(listening()).toBe(2);
    fireEvent.animationEnd(pane(container), { animationName: LEAVES });
    expect(listening()).toBe(0);
    rerender(opening(false));
    expect(listening()).toBe(2);
    unmount();
    expect(listening()).toBe(0);
  });

  // Setup can be started again in the window that already played it.
  for (const stage of ["gone", "still leaving"] as const) {
    test(`plays and leaves again (the last one is ${stage})`, () => {
      const opening = (leaving: boolean) => (
        <BrandOpening claim={SENTENCE} leaving={leaving} onOpened={() => {}} />
      );
      const { container, rerender } = render(opening(false));
      rerender(opening(true));
      if (stage === "gone") {
        fireEvent.animationEnd(pane(container), { animationName: LEAVES });
        expect(container.querySelector("[data-opening]")).toBeNull();
      }

      rerender(opening(false));
      expect(container.querySelector("[data-opening=shown]")).not.toBeNull();
      expect(pane(container).hasAttribute("inert")).toBe(false);
      fireEvent.animationStart(pane(container), {
        animationName: WHOLE_OPENING,
      });

      // It is seen leaving this time too, and is gone after it.
      rerender(opening(true));
      expect(container.querySelector("[data-opening=leaving]")).not.toBeNull();
      fireEvent.animationEnd(pane(container), { animationName: LEAVES });
      expect(container.querySelector("[data-opening]")).toBeNull();
    });
  }
});
