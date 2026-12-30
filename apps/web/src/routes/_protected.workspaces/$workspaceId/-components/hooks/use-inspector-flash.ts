import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type {
  InspectorTab,
  InspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";

export const inspectorTabForEntity = (
  state: InspectorTabsStore,
  entityId: string,
) => {
  if (!state.activeId) {
    return undefined;
  }
  const tab = state.tabs.find((item) => item.id === state.activeId);
  return (tab?.type === "pdf" ? tab.entityId : tab?.id) === entityId
    ? tab
    : undefined;
};

/**
 * Scrolls an element into view and flashes a 2px primary outline on it
 * (inset box-shadow, 500ms), above any pinned cells it has. Table rows get
 * the outline on their cells, since `<tr>` does not render box-shadow. Reduced motion jumps instead of
 * scrolling smoothly; the outline fade is a color change, not motion.
 */
export const flashElement = (el: HTMLElement) => {
  const prefersReducedMotion = globalThis.matchMedia(
    "(prefers-reduced-motion: reduce)",
  ).matches;
  el.scrollIntoView({
    block: "nearest",
    behavior: prefersReducedMotion ? "instant" : "smooth",
  });

  const c = "var(--color-primary)";
  const t = "transparent";
  const options: KeyframeAnimationOptions = {
    duration: 500,
    easing: "ease-out",
  };

  // <tr> elements don't render box-shadow; animate
  // each child <td> to form a unified row outline.
  if (el.tagName === "TR") {
    const cells = el.children;
    const last = cells.length - 1;
    for (let i = 0; i <= last; i++) {
      // top + bottom on every cell; left on first,
      // right on last
      const parts = [
        "inset 0 2px 0 0",
        "inset 0 -2px 0 0",
        ...(i === 0 ? ["inset 2px 0 0 0"] : []),
        ...(i === last ? ["inset -2px 0 0 0"] : []),
      ];
      const on = parts.map((p) => `${p} ${c}`).join(", ");
      const off = parts.map((p) => `${p} ${t}`).join(", ");

      const cell = cells[i];
      if (cell instanceof HTMLElement) {
        cell.animate([{ boxShadow: on }, { boxShadow: off }], options);
      }
    }
    return;
  }

  const frames = [
    { boxShadow: `inset 0 0 0 2px ${c}` },
    { boxShadow: `inset 0 0 0 2px ${t}` },
  ];
  if (getComputedStyle(el).position === "static") {
    el.animate(frames, options);
    return;
  }
  // The element's own shadow would paint under its pinned cells.
  const ring = document.createElement("span");
  ring.ariaHidden = "true";
  ring.className = "pointer-events-none absolute inset-0 z-[22]";
  ring.style.borderRadius = "inherit";
  el.append(ring);
  const removeRing = () => {
    ring.remove();
  };
  const animation = ring.animate(frames, options);
  animation.addEventListener("finish", removeRing);
  animation.addEventListener("cancel", removeRing);
};

/**
 * Flashes an element when the inspector activates the given entity.
 * Uses an inset box-shadow animation (500ms) and scrolls the element
 * into view. Works in table rows, tree rows, kanban cards, calendar
 * chips, and overview rows.
 */
export const useInspectorFlash = (
  entityId: string,
  ref: React.RefObject<HTMLElement | null>,
  target?: (element: HTMLElement, tab: InspectorTab) => Element | null,
) => {
  const onChange = useLatestCallback(
    (state: InspectorTabsStore, prev: InspectorTabsStore) => {
      if (state.activationSeq === prev.activationSeq) {
        return;
      }

      const tab = inspectorTabForEntity(state, entityId);
      const el = ref.current;
      if (!tab || !el) {
        return;
      }

      const node = target ? target(el, tab) : el;
      if (node instanceof HTMLElement) {
        flashElement(node);
      }
    },
  );

  useMountEffect(() => useInspectorTabsStore.subscribe(onChange));
};
