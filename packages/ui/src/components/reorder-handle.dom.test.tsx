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
  } drag crosses multiple rows, cancels cleanly and closes an open menu`, async () => {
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
    fireEvent.click(a);
    expect(a.getAttribute("aria-expanded")).toBe("true");
    start();
    fireEvent.pointerMove(a, end);
    fireEvent.pointerUp(a, end);
    fireEvent.click(a, { detail: 1 });
    expect(a.getAttribute("aria-expanded")).toBe("false");
    expect(order()).toEqual(["B", "C", "A"]);
    expect(moves).toEqual([[0, 2]]);
    await waitFor(() => expect(view.queryByRole("menu") === null).toBe(true));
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
  const saved = { itemId: "A" };
  const list = (
    items: string[],
    confirmedMove: { itemId: string } | null = null,
  ) => (
    <ReorderList
      itemIds={items}
      confirmedMove={confirmedMove}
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
  view.rerender(list(["B", "A"]));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["A", "B"]));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["B", "A"]));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["A", "B"]));
  fireEvent.keyDown(view.getByRole("button", { name: "A" }), {
    key: "ArrowDown",
  });
  view.rerender(list(["B", "A"], saved));
  expect(view.getByText("A of 2")).toBeDefined();
  view.rerender(list(["A"], saved));
  view.rerender(list(["B", "A"], saved));
  expect(view.queryByText("A of 2")).toBeNull();
  view.rerender(list(["B", "A", "C"], saved));
  expect(view.queryByText("A of 3")).toBeNull();
  expect(view.queryByText("A of 2")).toBeNull();
});

test("a second pointer press closes the menu on the grip", async () => {
  const { grip, view } = renderList();
  const button = grip("A");
  const press = () => {
    const point = {
      pointerType: "mouse",
      pointerId: 7,
      isPrimary: true,
      button: 0,
      clientY: 20,
    };
    fireEvent.pointerDown(button, point);
    fireEvent.mouseDown(button);
    fireEvent.pointerUp(button, point);
    fireEvent.mouseUp(button);
    fireEvent.click(button, { detail: 1 });
  };
  press();
  await view.findByRole("menuitem", { name: "Move down" });
  press();
  await waitFor(() =>
    expect(button.getAttribute("aria-expanded")).toBe("false"),
  );
});

test("an insertion during a save preserves confirmation even with a later move outstanding", () => {
  const list = (items: string[], confirmedMove: { itemId: string } | null) => (
    <ReorderList
      itemIds={items}
      confirmedMove={confirmedMove}
      onMove={() => undefined}
      moveUpLabel="Up"
      moveDownLabel="Down"
    >
      {items.map((id, index) => (
        <Row key={id} id={id} index={index} />
      ))}
    </ReorderList>
  );
  const view = render(list(["A", "B"], null));
  fireEvent.keyDown(view.getByRole("button", { name: "A" }), {
    key: "ArrowDown",
  });
  view.rerender(list(["B", "A", "C"], null));
  fireEvent.keyDown(view.getByRole("button", { name: "C" }), {
    key: "ArrowUp",
  });
  expect(view.queryByText("A at 2")).toBeNull();
  const saved = { itemId: "A" };
  view.rerender(list(["B", "A", "C"], saved));
  expect(view.getByText("A at 2")).toBeDefined();
  expect(view.queryByText("C at 2")).toBeNull();
});

test("two refused moves returning to the starting position stay silent", () => {
  const list = (items: string[]) => (
    <ReorderList
      itemIds={items}
      confirmedMove={null}
      onMove={() => undefined}
      moveUpLabel="Up"
      moveDownLabel="Down"
    >
      {items.map((id, index) => (
        <Row key={id} id={id} index={index} />
      ))}
    </ReorderList>
  );
  const view = render(list(["A", "B"]));
  fireEvent.keyDown(view.getByRole("button", { name: "A" }), {
    key: "ArrowDown",
  });
  view.rerender(list(["B", "A"]));
  fireEvent.keyDown(view.getByRole("button", { name: "A" }), {
    key: "ArrowUp",
  });
  view.rerender(list(["A", "B"]));
  expect(view.queryByText("A at 1")).toBeNull();
  expect(view.queryByText("A at 2")).toBeNull();
});

for (const exit of [
  "release",
  "Escape",
  "blur",
  "window blur",
  "lost capture",
  "cancel",
] as const) {
  test(`a lifted row restores its surface on ${exit}`, () => {
    const { grip, view } = renderList();
    const a = grip("A");
    const row = view.getAllByRole("listitem").at(0);
    if (!row) {
      return panic("Missing row");
    }
    Object.defineProperty(a, "setPointerCapture", { value: () => undefined });
    for (const fill of ["", "teal"]) {
      row.style.backgroundColor = fill;
      const before = row.style.cssText;
      const point = {
        pointerType: "mouse",
        pointerId: 1,
        isPrimary: true,
        button: 0,
        clientX: 12,
      };
      a.focus();
      fireEvent.pointerDown(a, { ...point, clientY: 20 });
      fireEvent.pointerMove(a, { ...point, clientY: 58 });
      expect(row.style.translate).not.toBe("");
      expect(row.style.backgroundColor).toBe(fill || "var(--card)");
      switch (exit) {
        case "release":
          fireEvent.pointerUp(a, point);
          break;
        case "Escape":
          fireEvent.keyDown(a, { key: "Escape" });
          break;
        case "blur":
          fireEvent.blur(a);
          break;
        case "window blur":
          fireEvent(window, new Event("blur"));
          break;
        case "lost capture":
          fireEvent.lostPointerCapture(a, point);
          break;
        case "cancel":
          fireEvent.pointerCancel(a, point);
          break;
      }
      expect(row.style.cssText).toBe(before);
    }
  });
}

test("a translucent tint and its image keep their inline priorities", () => {
  const { grip, view } = renderList();
  const handle = grip("A");
  const row = view.getAllByRole("listitem").at(0);
  if (!row) {
    return panic("Missing row");
  }
  Object.defineProperty(handle, "setPointerCapture", {
    value: () => undefined,
  });
  row.style.setProperty("background-color", "rgba(0, 0, 0, 0.25)", "important");
  row.style.setProperty(
    "background-image",
    "linear-gradient(teal, transparent)",
    "important",
  );
  const original = row.style.cssText;
  const point = {
    pointerType: "mouse",
    pointerId: 1,
    isPrimary: true,
    button: 0,
    clientX: 12,
  };
  fireEvent.pointerDown(handle, { ...point, clientY: 20 });
  fireEvent.pointerMove(handle, { ...point, clientY: 58 });
  expect(row.style.backgroundColor).toBe("var(--card)");
  expect(row.style.backgroundImage).toContain("teal");
  fireEvent.pointerCancel(handle, point);
  expect(row.style.cssText).toBe(original);
});
