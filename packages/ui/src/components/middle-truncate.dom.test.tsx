/**
 * Attaching and detaching the truncation: every mount and every new value sets
 * its observers up once and takes them down once, in a document that lays text
 * out and in one that does not. What the cut looks like needs a real browser
 * (`middle-truncate.playwright.spec.ts`).
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render } = await import("@testing-library/react");
const { MiddleTruncate } = await import("./middle-truncate");

afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => unregisterDomEnvironment());

/** One in two parts, one whole, one empty. */
const VALUES = ["Share_Acquisition_Agreement.pdf", "A.md", ""];

type Watched = { observers: number; fontListeners: number };

/** Counts what the component holds while it is mounted. */
const watch = () => {
  const held: Watched = { observers: 0, fontListeners: 0 };
  spyOn(ResizeObserver.prototype, "observe").mockImplementation(() => {
    held.observers += 1;
  });
  spyOn(ResizeObserver.prototype, "disconnect").mockImplementation(() => {
    held.observers -= 1;
  });
  spyOn(document.fonts, "addEventListener").mockImplementation(() => {
    held.fontListeners += 1;
  });
  spyOn(document.fonts, "removeEventListener").mockImplementation(() => {
    held.fontListeners -= 1;
  });
  return held;
};

test.each(["absent", "present"] as const)(
  "holds its observers only while mounted (layout %s)",
  (layout) => {
    // Text twice as wide as its box: the first fit measures and cuts.
    if (layout === "present") {
      spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(200);
    }
    const held = watch();
    for (let mount = 0; mount < 2; mount += 1) {
      const [first = "", ...later] = VALUES;
      const view = render(<MiddleTruncate value={first} />);
      for (const value of [first, ...later, first]) {
        view.rerender(<MiddleTruncate value={value} />);
        expect(view.container.textContent).toBe(value);
        expect(view.container.querySelector("[data-overflow]") !== null).toBe(
          layout === "present",
        );
        expect(held).toEqual({ observers: 1, fontListeners: 1 });
      }
      view.unmount();
      expect(held).toEqual({ observers: 0, fontListeners: 0 });
    }
  },
);
