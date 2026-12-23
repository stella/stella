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

/** The animation the opening's own box runs: it lasts as long as the
 *  opening, and its end is what opens it. */
const WHOLE_OPENING = /\[data-opening\] \{\s*animation: ([\w-]+)/u.exec(
  STYLES,
)?.[1];

const pane = (container: HTMLElement) => {
  const opening = container.querySelector("[data-opening]");
  if (!opening) {
    throw new TypeError("The opening is not on view");
  }
  return opening;
};

/** The test DOM's own transition event does not say which property ended. */
const transitionEnd = (element: Element, propertyName: string) => {
  const event = new Event("transitionend", { bubbles: true });
  Object.defineProperty(event, "propertyName", { value: propertyName });
  fireEvent(element, event);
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
    transitionEnd(opening, "transform");
    expect(container.querySelector("[data-opening]")).not.toBeNull();
    transitionEnd(opening, "opacity");
    expect(container.querySelector("[data-opening]")).toBeNull();
  });
});
