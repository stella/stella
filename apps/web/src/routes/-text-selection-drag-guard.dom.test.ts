import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test" });
const {
  APP_ROOT_ID,
  SELECTION_DRAG_INERT_ATTRIBUTE,
  installTextSelectionDragGuard,
} = await import("@/routes/-text-selection-drag-guard");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const cleanups: (() => void)[] = [];
const uninstall = () => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
};
afterEach(() => {
  uninstall();
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

const layer = (id: string, text = id) => {
  const element = document.createElement("div");
  element.id = id;
  element.textContent = text;
  document.body.append(element);
  return element;
};

const mount = () => {
  const app = layer(APP_ROOT_ID, "words in the transcript");
  const peek = layer("peek");
  cleanups.push(installTextSelectionDragGuard(document));
  return { app, peek };
};

const press = (target: Element, init: PointerEventInit = {}) =>
  target.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      isPrimary: true,
      ...init,
    }),
  );

const select = (node: Node, end: number) => {
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, end);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
};

const inertIds = () =>
  Array.from(
    document.querySelectorAll(`[${SELECTION_DRAG_INERT_ATTRIBUTE}]`),
    (element) => element.id,
  );

test("a drag in the app lets every other layer pass the pointer, including layers that open mid-drag", async () => {
  const { app } = mount();
  const text = app.firstChild;
  if (text === null) {
    throw new Error("fixture text missing");
  }
  press(app);
  select(text, 5);
  expect(inertIds()).toEqual(["peek"]);
  layer("toolbar");
  // MutationObserver callbacks run as a microtask.
  await Promise.resolve();
  expect(inertIds()).toEqual(["peek", "toolbar"]);
  document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  expect(inertIds()).toEqual([]);
});

test("a drag that starts in a layer keeps that layer and the app under the pointer", () => {
  const { peek } = mount();
  const text = peek.firstChild;
  if (text === null) {
    throw new Error("fixture text missing");
  }
  layer("tooltip");
  press(peek);
  select(text, 3);
  expect(inertIds()).toEqual(["tooltip"]);
});

test("a press that selects nothing, or a secondary button, changes no layer", () => {
  const { app } = mount();
  const text = app.firstChild;
  if (text === null) {
    throw new Error("fixture text missing");
  }
  press(app);
  document.dispatchEvent(new Event("selectionchange"));
  expect(inertIds()).toEqual([]);
  document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  press(app, { button: 2 });
  select(text, 5);
  expect(inertIds()).toEqual([]);
});

test("a native drag of the words, a lost window or uninstalling releases the layers", () => {
  const { app } = mount();
  const text = app.firstChild;
  if (text === null) {
    throw new Error("fixture text missing");
  }
  for (const end of [
    () => document.dispatchEvent(new Event("dragstart", { bubbles: true })),
    () => window.dispatchEvent(new Event("blur")),
    uninstall,
  ]) {
    press(app);
    select(text, 5);
    expect(inertIds()).toEqual(["peek"]);
    end();
    expect(inertIds()).toEqual([]);
  }
});
