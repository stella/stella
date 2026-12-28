import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://workspace.stella.test" });
const { act, cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { MenuItem } = await import("../components/menu");
const { WorkspaceViewSwitcher } =
  await import("../../../workspace-ui/src/view-switcher");

// happy-dom's drag events carry no pointer position; a browser's are mouse
// events.
Reflect.set(window, "DragEvent", MouseEvent);
// happy-dom lays nothing out. The row has room for every tab, and each tab is
// 100px wide from 0, so x = 10 is in its left half and x = 90 in its right.
const originalRect = HTMLElement.prototype.getBoundingClientRect;
HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(
  this: HTMLElement,
) {
  const isRow =
    this.parentElement?.dataset["slot"] === "workspace-view-switcher";
  return new DOMRect(0, 0, isRow ? 1000 : 100, 32);
};
const LEFT_HALF = 10;
const RIGHT_HALF = 90;

afterEach(cleanup);
afterAll(async () => {
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  await unregisterDomEnvironment();
});

const VIEWS = [
  { id: "table", name: "All matters" },
  { id: "calendar", name: "Deadlines" },
  { id: "filesystem", name: "Files" },
];

type SwitcherProps = ComponentProps<typeof WorkspaceViewSwitcher>;

const renderSwitcher = ({
  ariaLabel = "Saved views",
  direction = "ltr",
  isBlocked = false,
}: Partial<Pick<SwitcherProps, "ariaLabel" | "direction">> & {
  isBlocked?: boolean;
} = {}) => {
  const chosen: string[] = [];
  const reordered: string[][] = [];
  const view = render(
    <WorkspaceViewSwitcher
      activeViewId="table"
      ariaLabel={ariaLabel}
      direction={direction}
      onViewChange={(viewId) => {
        chosen.push(viewId);
      }}
      overflowLabel="Show more"
      renderIcon={() => null}
      reorder={{
        isBlocked,
        onReorder: (viewIds) => {
          reordered.push(viewIds);
        },
      }}
      views={VIEWS}
    />,
  );
  const strip = within(view.getByRole("tablist", { name: ariaLabel }));
  return {
    chosen,
    reordered,
    tab: (name: string) => strip.getByRole("tab", { name }),
  };
};

const nextFrame = async () => {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
};

type DragOptions = { from: HTMLElement; onto: HTMLElement; clientX: number };

/** Drags one tab onto another the way a browser reports it. */
const drag = async ({ from, onto, clientX }: DragOptions) => {
  const source = from.closest('[draggable="true"]');
  if (source === null) {
    throw new TypeError("The dragged tab is not draggable");
  }
  const at = { clientX, clientY: 16, dataTransfer: new DataTransfer() };
  await act(async () => {
    fireEvent.dragStart(source, at);
    await nextFrame();
    fireEvent.dragEnter(onto, at);
    fireEvent.dragOver(onto, at);
    await nextFrame();
    fireEvent.drop(onto, at);
    fireEvent.dragEnd(source, at);
  });
};

test("choosing a view asks the host; the open view stays selected until the host changes it", () => {
  const { chosen, tab } = renderSwitcher();

  fireEvent.click(tab("Deadlines"));

  expect(chosen).toEqual(["calendar"]);
  expect(tab("All matters").getAttribute("aria-selected")).toBe("true");
  expect(tab("Deadlines").getAttribute("aria-selected")).toBe("false");
});

test("a person who may not reorder has nothing to drag, and still chooses a view", () => {
  const chosen: string[] = [];
  const view = render(
    <WorkspaceViewSwitcher
      activeViewId="table"
      ariaLabel="Saved views"
      direction="ltr"
      onViewChange={(viewId) => {
        chosen.push(viewId);
      }}
      overflowLabel="Show more"
      renderIcon={() => null}
      reorder={null}
      views={VIEWS}
    />,
  );

  expect(view.container.querySelector('[draggable="true"]')).toBeNull();
  fireEvent.click(view.getByRole("tab", { name: "Files" }));
  expect(chosen).toEqual(["filesystem"]);
});

test("only the view with actions has a menu, and the view being renamed shows its field", async () => {
  const view = render(
    <WorkspaceViewSwitcher
      actionMenu={{
        label: "Actions",
        renderItems: ({ id, name }) =>
          id === "table" ? <MenuItem>{`Archive ${name}`}</MenuItem> : null,
      }}
      activeViewId="table"
      ariaLabel="Saved views"
      direction="ltr"
      editing={{
        viewId: "calendar",
        renderLabel: ({ name }) => (
          <input aria-label="Name" defaultValue={name} dir="ltr" />
        ),
      }}
      onViewChange={() => undefined}
      overflowLabel="Show more"
      renderIcon={() => null}
      reorder={null}
      views={VIEWS}
    />,
  );

  expect(view.getByRole("textbox", { name: "Name" })).toHaveProperty(
    "value",
    "Deadlines",
  );
  fireEvent.click(view.getByRole("button", { name: "Actions" }));
  await view.findByRole("menuitem", { name: "Archive All matters" });
});

describe("dragging a view", () => {
  test.each([
    {
      direction: "ltr",
      half: "right",
      clientX: RIGHT_HALF,
      order: ["calendar", "filesystem", "table"],
    },
    {
      direction: "ltr",
      half: "left",
      clientX: LEFT_HALF,
      order: ["calendar", "table", "filesystem"],
    },
    {
      direction: "rtl",
      half: "left",
      clientX: LEFT_HALF,
      order: ["calendar", "filesystem", "table"],
    },
    {
      direction: "rtl",
      half: "right",
      clientX: RIGHT_HALF,
      order: ["calendar", "table", "filesystem"],
    },
  ] as const)(
    "onto the $half half of the last tab in $direction saves $order",
    async ({ direction, clientX, order }) => {
      const { reordered, tab } = renderSwitcher({ direction });

      await drag({ from: tab("All matters"), onto: tab("Files"), clientX });

      expect(reordered).toEqual([[...order]]);
    },
  );

  test("into another switcher that shows the same views changes neither", async () => {
    const first = renderSwitcher({ ariaLabel: "Contract views" });
    const second = renderSwitcher({ ariaLabel: "Litigation views" });

    await drag({
      from: first.tab("All matters"),
      onto: second.tab("Files"),
      clientX: RIGHT_HALF,
    });

    expect(first.reordered).toEqual([]);
    expect(second.reordered).toEqual([]);
  });

  test("while the host blocks reordering changes nothing", async () => {
    const { reordered, tab } = renderSwitcher({ isBlocked: true });

    await drag({
      from: tab("All matters"),
      onto: tab("Files"),
      clientX: RIGHT_HALF,
    });

    expect(reordered).toEqual([]);
  });
});
