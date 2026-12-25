import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RenderResult } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { CappedItemsPlacement } from "./capped-items";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { CappedItems } = await import("./capped-items");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

const LIMIT = 3;
const LABELS = {
  showLess: "Show less",
  showMore: (hidden: number) => `Show ${String(hidden)} more`,
};

type ListProps = {
  count: number;
  linked?: boolean;
  placement?: CappedItemsPlacement;
};

const Matters = ({
  count,
  linked = false,
  placement = "compact",
}: ListProps) => (
  <ul>
    <CappedItems
      items={Array.from({ length: count }, (_, index) => `Matter ${index + 1}`)}
      labels={LABELS}
      limit={LIMIT}
      placement={placement}
    >
      {(name) => (
        <li key={name}>{linked ? <a href="/matter">{name}</a> : name}</li>
      )}
    </CappedItems>
  </ul>
);

const shownMatters = (view: RenderResult) =>
  view.queryAllByText(/^Matter \d+$/u).length;
const focused = () => document.activeElement?.textContent;

describe("CappedItems", () => {
  test.each([
    [0, 0],
    [LIMIT, LIMIT],
    // Hiding one row would take a row to say so.
    [LIMIT + 1, LIMIT + 1],
    [LIMIT + 2, LIMIT],
  ])("of %d rows shows %d", (count, shown) => {
    const view = render(<Matters count={count} />);
    expect(shownMatters(view)).toBe(shown);
    expect(view.queryAllByRole("button")).toHaveLength(shown < count ? 1 : 0);
  });

  for (const placement of ["list", "compact", "inline"] as const) {
    test(`opens and folds back (${placement})`, () => {
      const view = render(<Matters count={LIMIT * 2} placement={placement} />);
      const more = view.getByRole("button", { name: "Show 3 more" });
      expect(more.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(more);
      expect(shownMatters(view)).toBe(LIMIT * 2);
      expect(focused()).toBe("Matter 4");

      const less = view.getByRole("button", { name: "Show less" });
      expect(less.getAttribute("aria-expanded")).toBe("true");
      less.focus();
      fireEvent.click(less);
      expect(shownMatters(view)).toBe(LIMIT);
      expect(focused()).toBe("Show 3 more");
    });
  }

  test("folds back however few rows it opened", () => {
    const view = render(<Matters count={LIMIT * 2 - 1} />);
    fireEvent.click(view.getByRole("button", { name: "Show 2 more" }));
    expect(shownMatters(view)).toBe(LIMIT * 2 - 1);
    const less = view.getByRole("button", { name: "Show less" });
    // Under the last row, where reading ends.
    expect(less.closest("li")).toBe(
      view.getByText("Matter 5").parentElement?.lastElementChild,
    );
    fireEvent.click(less);
    expect(shownMatters(view)).toBe(LIMIT);
  });

  test("moves focus to the first new row, not to the link in it", () => {
    const view = render(<Matters count={LIMIT * 2} linked />);
    fireEvent.click(view.getByRole("button", { name: "Show 3 more" }));
    expect(document.activeElement).toBe(
      view.getByRole("link", { name: "Matter 4" }).closest("li"),
    );
  });

  test("stands in running text without list markup", () => {
    const view = render(
      <p>
        <CappedItems
          items={["a", "b", "c", "d", "e"]}
          labels={{ showMore: LABELS.showMore }}
          limit={LIMIT}
          placement="text"
        >
          {(name) => (
            <span className="block" key={name}>
              {name}
            </span>
          )}
        </CappedItems>
      </p>,
    );
    expect(view.container.querySelector("li")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Show 2 more" }));
    expect(focused()).toBe("d");
  });
});
