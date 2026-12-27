import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { readDocxPosition, restoreDocxPosition } =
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

const nextPaint = () =>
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
  const stop = restoreDocxPosition(container, "file", {
    page: 1,
    fraction: 0.25,
  });
  const commands = useInspectorCommandStore.getState();
  commands.requestBlockScroll({ tabId: "file", blockId: "passage" });
  commands.clearPendingBlockScroll(
    useInspectorCommandStore.getState().blockScrollSeq,
  );
  show([400, 300, 450]);
  await nextPaint();
  expect(root.scrollTop).toBe(0);
  stop?.();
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
