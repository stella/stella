import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { createDocxReadingPlace, readDocxPosition, restoreDocxPosition } =
  await import("./docx-reading-position");
const { useInspectorCommandStore } =
  await import("../inspector/inspector-command-store");

afterEach(() => {
  document.body.replaceChildren();
  useInspectorCommandStore.setState(useInspectorCommandStore.getInitialState());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const nextPaint = async () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

const reader = () => {
  const container = document.createElement("div");
  const root = document.createElement("div");
  root.dataset["folioScroll"] = "";
  root.style.visibility = "visible";
  Object.defineProperty(root, "clientHeight", { value: 500 });
  root.getBoundingClientRect = () => new DOMRect(0, 100, 400, 500);
  container.append(root);
  document.body.append(container);
  const show = (heights: number[]) => {
    let y = 110;
    const pages = heights.map((height, index) => {
      const top = y;
      const page = document.createElement("div");
      page.className = "layout-page";
      page.dataset["pageNumber"] = String(index + 1);
      page.getBoundingClientRect = () =>
        new DOMRect(0, top - root.scrollTop, 400, height);
      y += height + 10;
      return page;
    });
    root.replaceChildren(...pages);
  };
  return { container, root, show };
};

test("a return follows the same part of a page through fitting", async () => {
  const { container, root, show } = reader();
  show([800, 600, 900]);
  root.scrollTop = 970;
  const place = readDocxPosition(container);
  expect(place).toEqual({ page: 1, fraction: 0.25 });
  root.scrollTop = 0;
  root.style.visibility = "hidden";
  const stop = restoreDocxPosition(container, "file", place);
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(0);
  root.style.visibility = "visible";
  await nextPaint();
  expect(root.scrollTop).toBe(495);
  root.scrollTop = 80;
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(80);
  stop?.();
});

test("a citation supersedes a pending return even if consumed before paint", async () => {
  const { container, root, show } = reader();
  const place = createDocxReadingPlace(container);
  const stop = place.attach("file", {
    page: 1,
    fraction: 0.25,
  });
  const commands = useInspectorCommandStore.getState();
  commands.requestBlockScroll({ tabId: "file", blockId: "passage" });
  place.navigated();
  commands.clearPendingBlockScroll(
    useInspectorCommandStore.getState().blockScrollSeq,
  );
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(0);
  stop();
});

test("another document's request leaves the remembered place available", () => {
  const { container, root, show } = reader();
  show([400, 300, 450]);
  useInspectorCommandStore
    .getState()
    .requestBlockScroll({ tabId: "other", blockId: "passage" });
  restoreDocxPosition(container, "file", { page: 1, fraction: 0.25 });
  expect(root.scrollTop).toBe(495);
});

test("a shorter document does not jump when it grows again", async () => {
  const { container, root, show } = reader();
  show([400]);
  const stop = restoreDocxPosition(container, "file", {
    page: 1,
    fraction: 0.25,
  });
  root.scrollTop = 70;
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(70);
  stop?.();
});

test("a missing citation falls back to the remembered page", () => {
  const { container, root, show } = reader();
  show([400, 300, 450]);
  const commands = useInspectorCommandStore.getState();
  commands.requestBlockScroll({ tabId: "file", blockId: "gone" });
  const stop = restoreDocxPosition(container, "file", {
    page: 1,
    fraction: 0.25,
  });
  expect(root.scrollTop).toBe(0);
  commands.clearPendingBlockScroll(
    useInspectorCommandStore.getState().blockScrollSeq,
  );
  expect(root.scrollTop).toBe(495);
  stop?.();
});

test("replacing the editor in the same slot keeps the latest page", async () => {
  const { container, root, show } = reader();
  const place = createDocxReadingPlace(container);
  const release = place.attach("file", undefined);
  show([800, 600, 900]);
  root.scrollTop = 970;
  const latest = readDocxPosition(container);
  if (latest !== undefined) {
    place.remember(latest);
  }
  root.replaceChildren();
  root.scrollTop = 0;
  place.mounted();
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(495);
  release();
});

test("direct input cancels a return before layout", async () => {
  const { container, root, show } = reader();
  const stop = restoreDocxPosition(container, "file", {
    page: 1,
    fraction: 0.25,
  });
  root.dispatchEvent(new Event("wheel", { bubbles: true }));
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(0);
  stop?.();
});

test("a reused editor keeps its place through a narrower fit", async () => {
  const { container, root, show } = reader();
  Object.defineProperties(root, {
    offsetWidth: { value: 216 },
    clientWidth: { value: 216 },
  });
  show([800, 600, 900]);
  const first = root.querySelector<HTMLElement>(".layout-page");
  if (!first) {
    throw new Error("Missing page");
  }
  first.style.width = "400px";
  const stop = restoreDocxPosition(container, "file", {
    page: 1,
    fraction: 0.25,
  });
  expect(root.scrollTop).toBe(970);
  // Folio applies a centered zoom anchor in the layout effect of the new fit.
  show([400, 300, 450]);
  const fitted = root.querySelector<HTMLElement>(".layout-page");
  if (!fitted) {
    throw new Error("Missing fitted page");
  }
  fitted.getBoundingClientRect = () =>
    new DOMRect(0, 110 - root.scrollTop, 200, 400);
  root.scrollTop = 370;
  await nextPaint();
  expect(root.scrollTop).toBe(495);
  root.scrollTop = 60;
  show([800, 600, 900]);
  await nextPaint();
  expect(root.scrollTop).toBe(60);
  stop?.();
});

test("a shorter save retires the missing page for the tab and the next editor", () => {
  const { container, root, show } = reader();
  const reports: unknown[] = [];
  const place = createDocxReadingPlace(container);
  show([400]);
  const release = place.attach(
    "file",
    { page: 1, fraction: 0.25 },
    true,
    (value) => {
      reports.push(value);
    },
  );
  show([400, 300, 450]);
  place.mounted();
  expect(root.scrollTop).toBe(0);
  expect(reports).toEqual([0]);
  release();
});

const pendingFonts = (initiallyLoading = true) => {
  const fonts = new EventTarget();
  let loading = initiallyLoading;
  Object.defineProperty(fonts, "status", {
    get: () => (loading ? "loading" : "loaded"),
  });
  const previous = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: fonts,
  });
  return {
    start: () => {
      loading = true;
      fonts.dispatchEvent(new Event("loading"));
    },
    finish: () => {
      loading = false;
      fonts.dispatchEvent(new Event("loadingdone"));
    },
    reset: () => {
      if (previous) {
        Object.defineProperty(document, "fonts", previous);
      } else {
        Reflect.deleteProperty(document, "fonts");
      }
    },
  };
};

test("a return opens immediately and holds the page fraction through font layout once", async () => {
  const fonts = pendingFonts();
  try {
    const { container, root, show } = reader();
    show([400, 300, 450]);
    const stop = restoreDocxPosition(container, "file", {
      page: 1,
      fraction: 0.25,
    });
    expect(root.scrollTop).toBe(495);
    show([800, 600, 900]);
    fonts.finish();
    await nextPaint();
    expect(root.scrollTop).toBe(970);
    root.scrollTop = 70;
    fonts.finish();
    await nextPaint();
    expect(root.scrollTop).toBe(70);
    stop?.();
  } finally {
    fonts.reset();
  }
});

test.each([
  "settle",
  "failed",
  "wheel",
  "pointerdown",
  "keydown",
  "beforeinput",
])("a passage through a font load with %s", async (action) => {
  const fonts = pendingFonts();
  try {
    const { container, root, show } = reader();
    show([800, 600, 900]);
    const line = document.createElement("span");
    line.className = "folio-passage-highlight";
    let y = 1100;
    line.getBoundingClientRect = () =>
      new DOMRect(0, y - root.scrollTop, 100, 10);
    root.append(line);
    root.scrollTop = 750;
    const place = createDocxReadingPlace(container);
    const release = place.attach("file", undefined);
    place.navigated(() => {
      throw new Error("The mark is still visible");
    });
    await nextPaint();
    expect(root.scrollTop).toBe(750);
    const input = action !== "settle" && action !== "failed";
    if (input) {
      root.dispatchEvent(new Event(action, { bubbles: true }));
      root.scrollTop = 80;
    }
    if (action !== "failed") {
      y += 120;
    }
    root.dispatchEvent(new Event("scrollend"));
    fonts.finish();
    root.dispatchEvent(new Event("scrollend"));
    await nextPaint();
    const expected = action === "settle" ? 870 : 750;
    expect(root.scrollTop).toBe(input ? 80 : expected);
    release();
  } finally {
    fonts.reset();
  }
});

test("scrolling after a return cancels the later font adjustment", async () => {
  const fonts = pendingFonts();
  try {
    const { container, root, show } = reader();
    show([400, 300, 450]);
    const stop = restoreDocxPosition(container, "file", {
      page: 1,
      fraction: 0.25,
    });
    expect(root.scrollTop).toBe(495);
    root.dispatchEvent(new Event("wheel", { bubbles: true }));
    root.scrollTop = 70;
    show([800, 600, 900]);
    fonts.finish();
    await nextPaint();
    expect(root.scrollTop).toBe(70);
    stop?.();
  } finally {
    fonts.reset();
  }
});

test("a later font request can virtualize the mark without changing the page count", async () => {
  const fonts = pendingFonts(false);
  try {
    const { container, root, show } = reader();
    show([400, 300, 450]);
    const mark = document.createElement("span");
    mark.className = "folio-passage-highlight";
    root.append(mark);
    const place = createDocxReadingPlace(container);
    const release = place.attach("file", undefined);
    let reveals = 0;
    place.navigated(() => {
      reveals += 1;
    });
    await nextPaint();
    fonts.start();
    mark.remove();
    fonts.finish();
    await nextPaint();
    expect(reveals).toBe(1);
    release();
  } finally {
    fonts.reset();
  }
});

test.each([true, false])(
  "a smooth jump keeps its destination through font reflow with stale scrollend %s",
  async (stale) => {
    const fonts = pendingFonts();
    try {
      const { container, root, show } = reader();
      show([800, 600, 900]);
      const line = document.createElement("span");
      line.className = "folio-passage-highlight";
      let y = 1100;
      line.getBoundingClientRect = () =>
        new DOMRect(0, y - root.scrollTop, 100, 10);
      root.append(line);
      root.scrollTop = stale ? 100 : 620;
      const place = createDocxReadingPlace(container);
      const release = place.attach("file", undefined);
      place.navigated(() => {
        throw new Error("The mark is still visible");
      });
      await nextPaint();
      if (stale) {
        root.dispatchEvent(new Event("scrollend"));
      }
      root.scrollTop = 750;
      y += 120;
      fonts.finish();
      root.dispatchEvent(new Event("scrollend"));
      await nextPaint();
      expect(root.scrollTop).toBe(870);
      release();
    } finally {
      fonts.reset();
    }
  },
);

test.each([
  [true, false, false],
  [false, false, false],
  [true, true, false],
  [false, false, true],
] as const)(
  "a late mark with completed jump %s, earlier clamp %s and stale scrollend %s",
  async (finished, clamped, stale) => {
    const fonts = pendingFonts();
    try {
      const { container, root, show } = reader();
      show([800, 600, 900]);
      let height = clamped ? 1200 : 2300;
      Object.defineProperty(root, "scrollHeight", { get: () => height });
      const place = createDocxReadingPlace(container);
      const release = place.attach("file", undefined);
      root.scrollTop = 750;
      place.navigated(() => {
        throw new Error("The overlay will move");
      });
      await nextPaint();
      if (stale) {
        root.scrollTop = 620;
        root.dispatchEvent(new Event("scrollend"));
        root.scrollTop = 750;
      }
      if (finished) {
        height = 2300;
        fonts.finish();
        fonts.start();
        await nextPaint();
        root.dispatchEvent(new Event("scrollend"));
      }
      const line = (y: number) => {
        const span = document.createElement("span");
        span.className = "folio-passage-highlight";
        span.getBoundingClientRect = () =>
          new DOMRect(0, y - root.scrollTop, 100, 10);
        return span;
      };
      const overlay = document.createElement("div");
      root.append(overlay);
      overlay.append(line(1070));
      if (clamped) {
        height = 1200;
        root.scrollTop = 700;
      }
      fonts.finish();
      height = 1900;
      root.scrollTop = 700;
      await nextPaint();
      expect(root.scrollTop).toBe(700);
      root.dispatchEvent(new Event("scrollend"));
      overlay.replaceChildren(line(860));
      await nextPaint();
      expect(root.scrollTop).toBe(finished ? 540 : 510);
      release();
    } finally {
      fonts.reset();
    }
  },
);

test("a first mark after repagination cannot become the old destination", async () => {
  const fonts = pendingFonts();
  try {
    const { container, root, show } = reader();
    show([800, 600, 900]);
    let height = 2300;
    Object.defineProperty(root, "scrollHeight", { get: () => height });
    const place = createDocxReadingPlace(container);
    const release = place.attach("file", undefined);
    let reveals = 0;
    place.navigated(() => {
      reveals += 1;
    });
    await nextPaint();
    fonts.finish();
    height = 1900;
    const line = document.createElement("span");
    line.className = "folio-passage-highlight";
    root.append(line);
    root.dispatchEvent(new Event("scrollend"));
    await nextPaint();
    expect(reveals).toBe(1);
    release();
  } finally {
    fonts.reset();
  }
});
