import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render } = await import("@testing-library/react");
const {
  ActionRow,
  ActionRowButton,
  ActionRowGroup,
  ActionRowMeta,
  ActionRowSeparator,
} = await import("./action-row");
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
          <ActionRowSeparator />
          <ActionRowMeta>Worked for 8 s</ActionRowMeta>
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

  test("an item outside a row has no metrics to take", () => {
    expect(() => render(<ActionRowMeta>Alone</ActionRowMeta>)).toThrow(
      "ActionRowMeta renders inside ActionRow",
    );
  });
});
