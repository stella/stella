import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { BrandOpening } = await import("./brand-opening");

afterEach(cleanup);

afterAll(async () => {
  await unregisterDomEnvironment();
});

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
        claim="Clarity in every case."
        leaving={false}
        onOpened={() => {
          opened += 1;
        }}
      />,
    );
    expect(getByRole("heading", { level: 1 }).textContent).toBe(
      "Clarity in every case.",
    );
    expect(queryByRole("button")).toBeNull();

    // A part of the picture settling is not the end of the opening.
    fireEvent.animationEnd(pane(container), { animationName: "opening-line" });
    expect(opened).toBe(0);
    fireEvent.animationEnd(pane(container), { animationName: WHOLE_OPENING });
    expect(opened).toBe(1);
  });

  test("leaves nothing behind that could cover the first step", () => {
    const { container } = render(
      <BrandOpening
        claim="Clarity in every case."
        leaving
        onOpened={() => {}}
      />,
    );
    const opening = pane(container);
    expect(opening.hasAttribute("inert")).toBe(true);
    // The slide ends before the fade does.
    fireEvent.animationEnd(opening, { animationName: "opening-slides" });
    expect(container.querySelector("[data-opening]")).not.toBeNull();
    fireEvent.animationEnd(opening, { animationName: LEAVES });
    expect(container.querySelector("[data-opening]")).toBeNull();
  });

  // Setup can be started again in the window that already played it.
  for (const stage of ["gone", "still leaving"] as const) {
    test(`plays and leaves again (the last one is ${stage})`, () => {
      const opening = (leaving: boolean) => (
        <BrandOpening
          claim="Clarity in every case."
          leaving={leaving}
          onOpened={() => {}}
        />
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
