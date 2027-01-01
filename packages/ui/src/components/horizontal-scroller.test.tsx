import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();

class TestResizeObserver {
  static callback: ResizeObserverCallback | undefined;
  static observed = new Set<Element>();
  constructor(callback: ResizeObserverCallback) {
    TestResizeObserver.callback = callback;
  }
  disconnect() {
    TestResizeObserver.observed.clear();
  }
  observe(target: Element) {
    TestResizeObserver.observed.add(target);
  }
  unobserve(target: Element) {
    TestResizeObserver.observed.delete(target);
  }
  static notify(entries: ResizeObserverEntry[] = []) {
    const stub: ResizeObserver = {
      disconnect: () => undefined,
      observe: () => undefined,
      unobserve: () => undefined,
    };
    TestResizeObserver.callback?.(entries, stub);
  }
}

/** A viewport's entry: its border box, and the content box its padding leaves. */
const viewportEntry = (
  target: Element,
  { width, padding }: { width: number; padding: number },
): ResizeObserverEntry => {
  const sizeOf = (inlineSize: number) => [{ inlineSize, blockSize: 24 }];
  return {
    target,
    borderBoxSize: sizeOf(width),
    contentBoxSize: sizeOf(width - 2 * padding),
    contentRect: DOMRect.fromRect({ x: padding, width: width - 2 * padding }),
    devicePixelContentBoxSize: sizeOf(width - 2 * padding),
  };
};

const divOf = (node: Element | null | undefined): HTMLDivElement => {
  if (!(node instanceof HTMLDivElement)) {
    throw new TypeError("Expected the scroller element");
  }
  return node;
};
globalThis.ResizeObserver = TestResizeObserver;

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { HorizontalScroller, fitsRow, scrollState, wheelDeltaPixels } =
  await import("./horizontal-scroller");

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

test("reports logical start, middle, end, no overflow, and RTL", () => {
  expect(scrollState(0, 300, 100, "ltr")).toEqual({
    canScrollStart: false,
    canScrollEnd: true,
  });
  expect(scrollState(100, 300, 100, "ltr")).toEqual({
    canScrollStart: true,
    canScrollEnd: true,
  });
  expect(scrollState(200, 300, 100, "ltr")).toEqual({
    canScrollStart: true,
    canScrollEnd: false,
  });
  expect(scrollState(0, 100, 100, "ltr")).toEqual({
    canScrollStart: false,
    canScrollEnd: false,
  });
  expect(scrollState(-200, 300, 100, "rtl")).toEqual({
    canScrollStart: true,
    canScrollEnd: false,
  });
});

test("decides overflow from the full row, not the viewport the controls narrowed", () => {
  // A 300px row whose controls take 30px: content that shrank to 290px fits
  // the row once the controls are gone, so no control is needed, although it
  // is wider than the 270px viewport the controls left.
  expect(fitsRow(290, 300)).toBe(true);
  expect(scrollState(0, 290, 270, "ltr").canScrollEnd).toBe(true);
  // Content wider than the whole row still needs them.
  expect(fitsRow(310, 300)).toBe(false);
});

test("shows directional controls and scrolls forward", () => {
  const scrollBy = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollBy: { value: scrollBy },
  });
  act(() => TestResizeObserver.notify());
  expect(view.getByLabelText("Previous").getAttribute("aria-disabled")).toBe(
    "true",
  );
  expect(view.getByLabelText("Previous").tabIndex).toBe(-1);
  expect(view.getByLabelText("Next").tabIndex).toBe(0);
  fireEvent.click(view.getByLabelText("Next"));
  expect(scrollBy).toHaveBeenCalledWith({ behavior: "smooth", left: 80 });
  Object.defineProperty(viewport, "scrollLeft", {
    configurable: true,
    value: 100,
  });
  fireEvent.scroll(viewport);
  expect(view.getByLabelText("Previous").getAttribute("aria-disabled")).toBe(
    "false",
  );
});

test("shows the controls when content overflows a padded row", () => {
  const view = render(
    <HorizontalScroller
      className="px-4"
      previousLabel="Previous"
      nextLabel="Next"
    >
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  const row = divOf(viewport.parentElement);
  // A 300px row with 16px padding on each side leaves the viewport 268px.
  Object.defineProperty(row, "clientWidth", { value: 300 });
  Object.defineProperties(viewport, {
    clientWidth: { value: 268 },
    scrollWidth: { value: 290 },
    getBoundingClientRect: {
      value: () => DOMRect.fromRect({ x: 16, y: 0, width: 268, height: 24 }),
    },
  });
  act(() => TestResizeObserver.notify());
  expect(view.getByLabelText("Next").getAttribute("aria-disabled")).toBe(
    "false",
  );
});

test("drops its controls once the content fits the row without them", () => {
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  const boxOf = (element: Element, left: number, right: number) => {
    Object.defineProperty(element, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        DOMRect.fromRect({ x: left, y: 0, width: right - left, height: 24 }),
    });
  };
  let contentWidth = 320;
  let viewportWidth = 308;
  Object.defineProperties(viewport, {
    clientWidth: { get: () => viewportWidth },
    scrollWidth: { get: () => contentWidth + 8 },
  });
  // A 300px row: the viewport alone reaches 4px past it on both sides.
  act(() =>
    TestResizeObserver.notify([
      viewportEntry(viewport, { width: 308, padding: 4 }),
    ]),
  );
  viewportWidth = 282;
  boxOf(view.getByLabelText("Previous"), 0, 0);
  boxOf(view.getByLabelText("Next"), 274, 300);

  contentWidth = 302;
  act(() => TestResizeObserver.notify());
  expect(view.queryByLabelText("Next")).not.toBeNull();

  contentWidth = 300;
  act(() => TestResizeObserver.notify());
  expect(view.queryByLabelText("Next")).toBeNull();

  // Back without controls, the same row reads the same content the same way.
  viewportWidth = 308;
  act(() => TestResizeObserver.notify());
  expect(view.queryByLabelText("Next")).toBeNull();
  contentWidth = 302;
  act(() => TestResizeObserver.notify());
  expect(view.queryByLabelText("Next")).not.toBeNull();
});

test("keeps its controls for content a fraction wider than a right-to-left row", () => {
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  const content = divOf(viewport.firstElementChild);
  viewport.style.direction = "rtl";
  const place = (element: HTMLElement, left: number, width: number) =>
    Object.defineProperties(element, {
      offsetLeft: { configurable: true, value: Math.round(left) },
      offsetWidth: { configurable: true, value: Math.round(width) },
      getBoundingClientRect: {
        configurable: true,
        value: () => DOMRect.fromRect({ x: left, y: 0, width, height: 24 }),
      },
    });
  // A 304.5px row from 14.5 to 319, and 306.9px of content in a viewport that
  // reaches 4px past the row on both sides.
  let clientWidth = 313;
  Object.defineProperties(viewport, {
    clientWidth: { get: () => clientWidth },
    scrollWidth: { value: 315 },
  });
  place(viewport, 10.5, 312.5);
  place(content, 10.5 + 312.5 - 4 - 306.9, 306.9);
  act(() =>
    TestResizeObserver.notify([
      viewportEntry(viewport, { width: 312.5, padding: 4 }),
    ]),
  );
  expect(view.queryByLabelText("Next")).not.toBeNull();

  // The next control stands at the row's left end and takes 30px.
  clientWidth = 283;
  place(view.getByLabelText("Previous"), 319, 0);
  place(view.getByLabelText("Next"), 14.5, 26);
  place(viewport, 40.5, 282.5);
  place(content, 40.5 + 282.5 - 4 - 306.9, 306.9);
  act(() =>
    TestResizeObserver.notify([
      viewportEntry(viewport, { width: 282.5, padding: 4 }),
    ]),
  );
  expect(view.queryByLabelText("Next")).not.toBeNull();
});

test("converts vertical wheel input and reveals focused content", () => {
  const scrollBy = mock(() => undefined);
  const scrollIntoView = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const item = view.getByText("Item");
  const viewport = divOf(item.parentElement?.parentElement);
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollBy: { value: scrollBy },
  });
  item.scrollIntoView = scrollIntoView;
  fireEvent.wheel(viewport, { deltaX: 0, deltaY: 24 });
  expect(scrollBy).toHaveBeenCalledWith({ left: 24 });
  fireEvent.focus(item);
  expect(scrollIntoView).toHaveBeenCalledWith({
    block: "nearest",
    inline: "nearest",
  });
});

test("keeps a visible subtle scrollbar", () => {
  const { getByText } = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <span>Item</span>
    </HorizontalScroller>,
  );
  const viewport = getByText("Item").parentElement?.parentElement;
  expect(viewport?.className).toContain("scrollbar-subtle");
  expect(viewport?.className).not.toContain("scrollbar-none");
});

test("scrolls a right-to-left row towards its inline end on a downward wheel", () => {
  const scrollBy = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  viewport.style.direction = "rtl";
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollBy: { value: scrollBy },
  });
  fireEvent.wheel(viewport, { deltaX: 0, deltaY: 24 });
  expect(scrollBy).toHaveBeenCalledWith({ left: -24 });
});

test("updates its controls when content changes at a fixed viewport size", () => {
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item 0</button>
    </HorizontalScroller>,
  );
  const content = divOf(view.getByText("Item 0").parentElement);
  const viewport = divOf(content.parentElement);
  expect(TestResizeObserver.observed.has(content)).toBe(true);
  let scrollWidth = 100;
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { get: () => scrollWidth },
  });
  const contentResized = () => act(() => TestResizeObserver.notify());
  contentResized();
  expect(view.queryByLabelText("Next")).toBeNull();

  scrollWidth = 300;
  contentResized();
  expect(view.getByLabelText("Next")).toBeTruthy();

  scrollWidth = 100;
  contentResized();
  expect(view.queryByLabelText("Next")).toBeNull();
});

test("leaves ctrl+wheel to the page for pinch zoom", () => {
  const scrollBy = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollBy: { value: scrollBy },
  });
  const pinch = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaX: 0,
    deltaY: 24,
  });
  // The DOM test environment drops modifier keys from wheel event init.
  Object.defineProperty(pinch, "ctrlKey", { value: true });
  const allowed = viewport.dispatchEvent(pinch);
  expect(allowed).toBe(true);
  expect(scrollBy).not.toHaveBeenCalled();
});

test("converts line and page wheel deltas to pixels", () => {
  const node = { clientWidth: 200 };
  expect(wheelDeltaPixels({ deltaMode: 0, deltaY: 24 }, node)).toBe(24);
  expect(wheelDeltaPixels({ deltaMode: 1, deltaY: 3 }, node)).toBe(48);
  expect(wheelDeltaPixels({ deltaMode: 2, deltaY: 1 }, node)).toBe(200);
});

test("hands the wheel back to the page at the edge it would move past", () => {
  const scrollBy = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  let scrollLeft = 0;
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollLeft: { get: () => scrollLeft },
    scrollBy: { value: scrollBy },
  });
  const wheel = (deltaY: number) =>
    fireEvent.wheel(viewport, { cancelable: true, deltaX: 0, deltaY });

  expect(wheel(-24)).toBe(true);
  scrollLeft = 200;
  expect(wheel(24)).toBe(true);
  expect(scrollBy).not.toHaveBeenCalled();
  expect(wheel(-24)).toBe(false);

  viewport.style.direction = "rtl";
  scrollLeft = 0;
  expect(wheel(-24)).toBe(true);
  scrollLeft = -200;
  expect(wheel(24)).toBe(true);
  expect(wheel(-24)).toBe(false);
});

test("lets keyboard users reach and operate an overflowing row of static content", () => {
  const scrollBy = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <span>Static item</span>
    </HorizontalScroller>,
  );
  const viewport = divOf(
    view.getByText("Static item").parentElement?.parentElement,
  );
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollBy: { value: scrollBy },
  });
  act(() => TestResizeObserver.notify());
  const next = view.getByLabelText("Next");
  expect(next.tabIndex).toBe(0);
  next.focus();
  expect(document.activeElement).toBe(next);
  fireEvent.click(next);
  expect(scrollBy).toHaveBeenCalledWith({ behavior: "smooth", left: 80 });
});

test("keeps focus on a control that scrolled the row to its edge", () => {
  const scrollBy = mock(() => undefined);
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <span>Static item</span>
    </HorizontalScroller>,
  );
  const viewport = divOf(
    view.getByText("Static item").parentElement?.parentElement,
  );
  let scrollLeft = 0;
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
    scrollLeft: { get: () => scrollLeft },
    scrollBy: { value: scrollBy },
  });
  act(() => TestResizeObserver.notify());
  const next = view.getByLabelText("Next");
  next.focus();
  scrollLeft = 200;
  fireEvent.scroll(viewport);

  expect(document.activeElement).toBe(next);
  expect(next.getAttribute("aria-disabled")).toBe("true");
  expect(next.tabIndex).toBe(-1);
  expect(next.className).toContain("focus-visible:opacity-100");
  expect(view.getByLabelText("Previous").tabIndex).toBe(0);
  fireEvent.click(next);
  expect(scrollBy).not.toHaveBeenCalled();
});

test("keeps its controls beside the row, taking room only while they can scroll", () => {
  const view = render(
    <HorizontalScroller previousLabel="Previous" nextLabel="Next">
      <button type="button">Item</button>
    </HorizontalScroller>,
  );
  const viewport = divOf(view.getByText("Item").parentElement?.parentElement);
  Object.defineProperties(viewport, {
    clientWidth: { value: 100 },
    scrollWidth: { value: 300 },
  });
  act(() => TestResizeObserver.notify());
  const previous = view.getByLabelText("Previous");
  const next = view.getByLabelText("Next");

  // Siblings of the viewport in reading order, so no control overlays an item.
  expect([...(viewport.parentElement?.children ?? [])]).toEqual([
    previous,
    viewport,
    next,
  ]);
  for (const control of [previous, next]) {
    expect(control.className).not.toContain("absolute");
  }
  expect(previous.className).toContain("w-0");
  expect(next.className).not.toContain("w-0");
});
