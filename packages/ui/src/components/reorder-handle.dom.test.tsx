import { useRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { ReorderHandle, ReorderList } = await import("./reorder-handle");
afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const Row = ({
  id,
  index,
  total,
}: {
  id: string;
  index: number;
  total?: number;
}) => {
  const rowRef = useRef<HTMLLIElement>(null);
  return (
    <li ref={rowRef}>
      <ReorderHandle
        itemId={id}
        rowRef={rowRef}
        label={id}
        positionLabel={
          total ? `${id} of ${String(total)}` : `${id} at ${String(index + 1)}`
        }
      />
      {id}
    </li>
  );
};
const renderList = (initial = ["A", "B", "C"]) => {
  const moves: number[][] = [];
  const List = () => {
    const [items, setItems] = useState(initial);
    return (
      <ul>
        <ReorderList
          itemIds={items}
          moveUpLabel="Move up"
          moveDownLabel="Move down"
          onMove={(from, to) => {
            const id = items.at(from);
            if (!id) {
              panic("Invalid index");
            }
            moves.push([from, to]);
            setItems(items.toSpliced(from, 1).toSpliced(to, 0, id));
          }}
        >
          {items.map((id, index) => (
            <Row key={id} id={id} index={index} />
          ))}
        </ReorderList>
      </ul>
    );
  };
  const view = render(<List />);
  const grip = (name: string) => view.getByRole("button", { name });
  const order = () =>
    view.getAllByRole("listitem").map((row) => row.lastChild?.textContent);
  return { moves, grip, order, view };
};
test("a single item has no reorder action", () => {
  expect(renderList(["A"]).view.queryByRole("button")).toBeNull();
});
test("the keyboard respects both ends, follows the moved item and announces its place", () => {
  const { grip, moves, order, view } = renderList();
  const a = grip("A");
  fireEvent.keyDown(a, { key: "ArrowUp" });
  fireEvent.keyDown(grip("C"), { key: "ArrowDown" });
  expect(moves).toEqual([]);
  fireEvent.keyDown(a, { key: "ArrowDown" });
  expect(order()).toEqual(["B", "A", "C"]);
  expect(document.activeElement).toBe(a);
  expect(view.getByText("A at 2").getAttribute("aria-live")).toBe("polite");
  fireEvent.keyDown(a, { key: "ArrowUp" });
  expect(order()).toEqual(["A", "B", "C"]);
  expect(moves).toEqual([
    [0, 1],
    [1, 0],
  ]);
});
test("a press opens the move choices and acts on the selected row only", async () => {
  const { grip, order, view, moves } = renderList();
  fireEvent.click(grip("A"));
  await waitFor(() =>
    expect(
      view
        .getByRole("menuitem", { name: "Move up" })
        .getAttribute("aria-disabled"),
    ).toBe("true"),
  );
  fireEvent.click(view.getByRole("menuitem", { name: "Move down" }));
  await waitFor(() => expect(order()).toEqual(["B", "A", "C"]));
  expect(moves).toEqual([[0, 1]]);
});
for (const pointerType of ["touch", "mouse"]) {
  test(`${
    pointerType
  } drag crosses multiple rows, cancels cleanly and never opens the menu`, () => {
    const { grip, moves, order, view } = renderList();
    const a = grip("A");
    Object.defineProperty(a, "setPointerCapture", { value: () => undefined });
    for (const [index, row] of view.getAllByRole("listitem").entries()) {
      row.getBoundingClientRect = () => new DOMRect(0, index * 44, 240, 44);
    }
    const pointer = {
      pointerType,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: 12,
    };
    const start = () => fireEvent.pointerDown(a, { ...pointer, clientY: 20 });
    const end = { ...pointer, clientY: 112 };
    start();
    fireEvent.pointerMove(a, end);
    fireEvent.pointerCancel(a, end);
    fireEvent.pointerUp(a, end);
    expect(moves).toEqual([]);
    start();
    fireEvent.pointerMove(a, end);
    fireEvent.pointerUp(a, end);
    fireEvent.click(a, { detail: 1 });
    expect(order()).toEqual(["B", "C", "A"]);
    expect(moves).toEqual([[0, 2]]);
    expect(view.queryByRole("menu")).toBeNull();
  });
}

test("only the latest move owns focus and its announcement", () => {
  const { grip, view } = renderList();
  fireEvent.keyDown(grip("B"), { key: "ArrowUp" });
  fireEvent.keyDown(grip("A"), { key: "ArrowUp" });
  fireEvent.keyDown(grip("A"), { key: "ArrowDown" });
  expect(document.activeElement).toBe(grip("A"));
  expect(view.queryByText("B at 1")).toBeNull();
  expect(view.getByText("A at 2")).toBeDefined();
});
test("moving by keyboard keeps the handle visible in a scrolling list", () => {
  const { grip } = renderList();
  const a = grip("A");
  const calls: ScrollIntoViewOptions[] = [];
  a.scrollIntoView = (options) => {
    if (typeof options === "object") {
      calls.push(options);
    }
  };
  fireEvent.keyDown(a, { key: "ArrowDown" });
  expect(calls).toEqual([{ block: "nearest", inline: "nearest" }]);
});
test("a touch press that shifts slightly still opens the move choices", async () => {
  const { grip, view, moves } = renderList();
  const a = grip("A");
  Object.defineProperty(a, "setPointerCapture", { value: () => undefined });
  const point = {
    pointerType: "touch",
    pointerId: 2,
    isPrimary: true,
    button: 0,
    clientX: 12,
  };
  fireEvent.pointerDown(a, { ...point, clientY: 20 });
  fireEvent.pointerMove(a, { ...point, clientY: 27 });
  fireEvent.pointerUp(a, { ...point, clientY: 27 });
  fireEvent.click(a, { detail: 1 });
  await waitFor(() => expect(view.queryByRole("menu") !== null).toBe(true));
  expect(moves).toEqual([]);
});

test("an unrelated addition never announces a completed move again", () => {
  const list = (items: string[], pending = false) => (
    <ReorderList
      itemIds={items}
      pending={pending}
      moveUpLabel="Up"
      moveDownLabel="Down"
      onMove={() => undefined}
    >
      {items.map((id, index) => (
        <Row key={id} id={id} index={index} total={items.length} />
      ))}
    </ReorderList>
  );
  const view = render(list(["A", "B"]));
  fireEvent.keyDown(view.getByRole("button", { name: "A" }), {
    key: "ArrowDown",
  });
  view.rerender(list(["B", "A"], true));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["A", "B"]));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["B", "A"]));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["A", "B"]));
  fireEvent.keyDown(view.getByRole("button", { name: "A" }), {
    key: "ArrowDown",
  });
  view.rerender(list(["B", "A"]));
  expect(view.getByText("A of 2")).toBeDefined();
  view.rerender(list(["A"]));
  view.rerender(list(["B", "A"]));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["B", "A", "C"]));
  expect(view.queryByText("A of 3")).toBeNull();
  expect(view.queryByText("A of 2")).toBeNull();
});
