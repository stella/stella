import { useExternalSyncEffect } from "@stll/ui/effects";

/** The element the app renders into. Every other child of the body is a
 *  floating layer portaled beside it (a popover, tooltip, toast or bar). */
export const APP_ROOT_ID = "app";

/** Marks a floating layer the pointer passes through while text is being
 *  drag-selected; `styles/app.css` turns its pointer events off. */
export const SELECTION_DRAG_INERT_ATTRIBUTE = "data-selection-drag-inert";

type DragState =
  | { status: "idle" }
  | { status: "pressed"; origin: Element }
  | { status: "selecting"; origin: Element; inert: Element[] };

/** The child of `body` that holds `node`, or null outside the body. */
const layerOf = (body: HTMLElement, node: Node): Element | null => {
  let current: Node | null = node;
  while (current !== null && current.parentNode !== body) {
    current = current.parentNode;
  }
  return current instanceof Element ? current : null;
};

/**
 * Keeps a floating layer from becoming the end of a text selection that is
 * being dragged. Floating layers are portaled to the end of the body, after
 * everything else in document order, and some open under the pointer during
 * the drag (the selection bar follows the growing selection; a tooltip or a
 * reference peek opens on hover). Once the pointer crosses one, the browser
 * moves the selection's focus into it, so for a moment the selection covers
 * everything from its start to the end of the page, side panes and composer
 * included, until the layer closes and the selection snaps back.
 *
 * While a press that started in one layer is extending a selection, every
 * other floating layer, including ones that open during the drag, lets the
 * pointer through to the text under it. The app root keeps its pointer
 * events, so a selection started in a popover still extends natively into
 * the page.
 */
export const installTextSelectionDragGuard = (doc: Document) => {
  const { body } = doc;
  let state: DragState = { status: "idle" };

  const markInert = (layer: Node, origin: Element, inert: Element[]) => {
    if (
      layer instanceof Element &&
      layer !== origin &&
      layer.id !== APP_ROOT_ID
    ) {
      layer.setAttribute(SELECTION_DRAG_INERT_ATTRIBUTE, "");
      inert.push(layer);
    }
  };

  const observer = new MutationObserver((records) => {
    if (state.status !== "selecting") {
      return;
    }
    const { origin, inert } = state;
    for (const record of records) {
      for (const node of record.addedNodes) {
        markInert(node, origin, inert);
      }
    }
  });

  const release = () => {
    if (state.status === "selecting") {
      observer.disconnect();
      for (const layer of state.inert) {
        layer.removeAttribute(SELECTION_DRAG_INERT_ATTRIBUTE);
      }
    }
    state = { status: "idle" };
  };

  const onPointerDown = (event: PointerEvent) => {
    release();
    if (
      !event.isPrimary ||
      event.button !== 0 ||
      !(event.target instanceof Node)
    ) {
      return;
    }
    const layer = layerOf(body, event.target);
    if (layer !== null) {
      state = { status: "pressed", origin: layer };
    }
  };

  const onSelectionChange = () => {
    if (
      state.status !== "pressed" ||
      doc.getSelection()?.isCollapsed !== false
    ) {
      return;
    }
    const { origin } = state;
    const inert: Element[] = [];
    for (const layer of body.children) {
      markInert(layer, origin, inert);
    }
    observer.observe(body, { childList: true });
    state = { status: "selecting", origin, inert };
  };

  const controller = new AbortController();
  const { signal } = controller;
  doc.addEventListener("pointerdown", onPointerDown, { capture: true, signal });
  doc.addEventListener("selectionchange", onSelectionChange, { signal });
  doc.addEventListener("pointerup", release, { capture: true, signal });
  doc.addEventListener("pointercancel", release, { capture: true, signal });
  // A press on selected text can start a native drag of the words instead.
  doc.addEventListener("dragstart", release, { capture: true, signal });
  doc.defaultView?.addEventListener("blur", release, { signal });
  return () => {
    controller.abort();
    release();
  };
};

/** Mounts {@link installTextSelectionDragGuard} for the app's lifetime. */
export const TextSelectionDragGuard = () => {
  useExternalSyncEffect(() => installTextSelectionDragGuard(document), []);
  return null;
};
