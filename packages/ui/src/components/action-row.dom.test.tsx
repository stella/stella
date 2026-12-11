import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render } = await import("@testing-library/react");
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
  test.each([
    { groupStart: 0, divider: false },
    { groupStart: 120, divider: true },
  ])(
    "a group starting at $groupStart px keeps its divider: $divider",
    ({ groupStart, divider }) => {
      const rect = spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        const left = this.matches("[data-ui-row-divided]") ? groupStart : 0;
        return new DOMRect(left, 0, 80, 24);
      });
      try {
        const view = render(
          <ActionRow density="default">
            <ActionRowMeta>Worked for 8 s</ActionRowMeta>
            <ActionRowGroup lead="divider">
              <ActionRowMeta>Sources</ActionRowMeta>
            </ActionRowGroup>
          </ActionRow>,
        );
        expect(
          view.container.querySelector("[data-ui-row-divider]") !== null,
        ).toBe(divider);
      } finally {
        rect.mockRestore();
      }
    },
  );

  test("an item outside a row has no metrics to take", () => {
    expect(() => render(<ActionRowMeta>Alone</ActionRowMeta>)).toThrow(
      "ActionRowMeta renders inside ActionRow",
    );
  });
});
