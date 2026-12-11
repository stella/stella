import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { act, cleanup, render } = await import("@testing-library/react");
const { ActionRow, ActionRowButton, ActionRowGroup, ActionRowMeta } =
  await import("./action-row");
const { EntityActions, EntityActionsButton } = await import("./entity-actions");

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

const DENSITIES = ["compact", "default"] as const;

/** A class token that sets a size at one breakpoint and not another. */
const RESPONSIVE_METRIC = /^(sm|md|lg):(h|size|text)-/u;

describe("ActionRow", () => {
  test.each(DENSITIES)(
    "sets every %s item from the row, alike at every breakpoint",
    (density) => {
      const view = render(
        <ActionRow density={density}>
          <ActionRowGroup>
            <ActionRowButton>Copy</ActionRowButton>
            <ActionRowButton variant="outline">Continue</ActionRowButton>
          </ActionRowGroup>
          <ActionRowGroup lead="divider">
            <ActionRowMeta>Worked for 8 s</ActionRowMeta>
          </ActionRowGroup>
          <EntityActions actions={[{ label: "Rename" }]} label="More">
            <EntityActionsButton />
          </EntityActions>
        </ActionRow>,
      );
      const row = view.container.firstElementChild;
      if (!(row instanceof HTMLElement)) {
        throw new TypeError("ActionRow renders no root element");
      }
      expect(row.matches(`[data-ui-row][data-density="${density}"]`)).toBe(
        true,
      );
      const items = [...view.container.querySelectorAll("[data-ui-row-item]")];
      // Two buttons, the meta text and the "…" button the row adopted.
      expect(items).toHaveLength(4);
      const ownSize = (element: Element | null) =>
        (element?.className ?? "")
          .split(/\s+/u)
          .filter((token) => /^text-(xs|sm|base)$/u.test(token));
      // An item sets the row's size or, like the meta text, inherits it.
      const sizeOf = (element: Element) => {
        const own = ownSize(element);
        return own.length > 0 ? own : ownSize(row);
      };
      const rowSize = ownSize(row);
      expect(rowSize).toHaveLength(1);
      for (const element of items.slice(0, 3)) {
        expect(sizeOf(element)).toEqual(rowSize);
      }
      for (const element of items) {
        // A breakpoint may restate the row's metric, never change it.
        for (const token of element.className.split(/\s+/u)) {
          if (RESPONSIVE_METRIC.test(token)) {
            expect(element.className.split(/\s+/u)).toContain(
              token.replace(/^\w+:/u, ""),
            );
          }
        }
      }
    },
  );

  // The row reads where each divided group starts: a group whose inline
  // start is the row's leads its line, and a divider there would too.
  describe("a divided group", () => {
    const ROW_WIDTH = 300;
    const GROUP_WIDTH = 80;
    let groupStart = 0;
    const observers = new Set<() => void>();
    class ResizeObserverStub {
      readonly #callback: () => void;
      constructor(callback: () => void) {
        this.#callback = callback;
      }
      observe() {
        observers.add(this.#callback);
      }
      disconnect() {
        observers.delete(this.#callback);
      }
    }
    const resizeAll = () => {
      for (const notify of observers) {
        notify();
      }
    };
    const placeGroups = () =>
      spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        function (this: HTMLElement) {
          return this.matches("[data-ui-row-divided]")
            ? new DOMRect(groupStart, 0, GROUP_WIDTH, 24)
            : new DOMRect(0, 0, ROW_WIDTH, 24);
        },
      );
    const divider = (root: ParentNode) =>
      root.querySelector(":scope [data-ui-row-divider]");

    test("drops its divider while it starts a line, and draws it again", () => {
      const previous = globalThis.ResizeObserver;
      Reflect.set(globalThis, "ResizeObserver", ResizeObserverStub);
      const rect = placeGroups();
      try {
        groupStart = 0;
        const view = render(
          <ActionRow density="default">
            <ActionRowMeta>Worked for 8 s</ActionRowMeta>
            <ActionRowGroup lead="divider">
              <ActionRowMeta>Sources</ActionRowMeta>
            </ActionRowGroup>
          </ActionRow>,
        );
        expect(divider(view.container)).toBeNull();
        groupStart = 120;
        act(resizeAll);
        expect(divider(view.container)).not.toBeNull();
        groupStart = 0;
        act(resizeAll);
        expect(divider(view.container)).toBeNull();
      } finally {
        rect.mockRestore();
        Reflect.set(globalThis, "ResizeObserver", previous);
        observers.clear();
      }
    });

    test("starts a right-to-left line at the row's right edge", () => {
      const rect = placeGroups();
      try {
        // Right-aligned with the row: the first on its line.
        groupStart = ROW_WIDTH - GROUP_WIDTH;
        const view = render(
          <ActionRow density="default" style={{ direction: "rtl" }}>
            <ActionRowMeta>Worked for 8 s</ActionRowMeta>
            <ActionRowGroup lead="divider">
              <ActionRowMeta>Sources</ActionRowMeta>
            </ActionRowGroup>
          </ActionRow>,
        );
        expect(divider(view.container)).toBeNull();
        cleanup();
        groupStart = 0;
        const after = render(
          <ActionRow density="default" style={{ direction: "rtl" }}>
            <ActionRowMeta>Worked for 8 s</ActionRowMeta>
            <ActionRowGroup lead="divider">
              <ActionRowMeta>Sources</ActionRowMeta>
            </ActionRowGroup>
          </ActionRow>,
        );
        expect(divider(after.container)).not.toBeNull();
      } finally {
        rect.mockRestore();
      }
    });
  });

  test("an item outside a row has no metrics to take", () => {
    expect(() => render(<ActionRowMeta>Alone</ActionRowMeta>)).toThrow(
      "ActionRowMeta renders inside ActionRow",
    );
  });
});
