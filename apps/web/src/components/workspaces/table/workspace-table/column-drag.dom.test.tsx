import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { draggable } = await import("@/lib/drag-and-drop/element-registration");
const { WorkspaceGridCell, WorkspaceGridHead, WorkspaceGridRow } =
  await import("../workspace-grid");
const { registerColumnReorder, columnMotion } = await import("./column-drag");
const { TABLE_COLUMN_DRAG_TYPE } = await import("./internals-helpers");

const originalDragEvent = window.DragEvent;
// happy-dom's DragEvent does not carry the pointer coordinates.
Reflect.set(window, "DragEvent", MouseEvent);
afterEach(cleanup);
afterAll(async () => {
  Reflect.set(window, "DragEvent", originalDragEvent);
  await unregisterDomEnvironment();
});

test("unequal tracks change slots at their original midpoints and clamp at both ends", () => {
  const sizes = [{ width: 80 }, { width: 160 }, { width: 90 }, { width: 120 }];
  expect(columnMotion(sizes, 1, 44)).toEqual({ to: 1, offset: 44 });
  expect(columnMotion(sizes, 1, 45)).toEqual({ to: 2, offset: 45 });
  expect(columnMotion(sizes, 1, 149)).toEqual({ to: 2, offset: 149 });
  expect(columnMotion(sizes, 1, 150)).toEqual({ to: 3, offset: 150 });
  expect(columnMotion(sizes, 1, 500)).toEqual({ to: 3, offset: 210 });
  expect(columnMotion(sizes, 1, -39)).toEqual({ to: 1, offset: -39 });
  expect(columnMotion(sizes, 1, -100)).toEqual({ to: 0, offset: -80 });
});

const frame = async () =>
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
const ids = ["pinned", "author", "date"];
const mount = () => {
  const ui = render(
    <div data-testid="wrapper">
      <div role="grid">
        <WorkspaceGridRow>
          {ids.map((id, i) => (
            <WorkspaceGridHead
              key={id}
              aria-colindex={i + 1}
              data-reorder-column={id}
              data-reorder-group={i === 0 ? "start" : "center"}
            >
              {id}
            </WorkspaceGridHead>
          ))}
        </WorkspaceGridRow>
        {["one", "two"].map((row) => (
          <WorkspaceGridRow key={row}>
            {ids.map((id, i) => (
              <WorkspaceGridCell
                key={id}
                aria-colindex={i + 1}
                style={{ gridColumn: i + 1 }}
              >
                {row}-{id}
              </WorkspaceGridCell>
            ))}
          </WorkspaceGridRow>
        ))}
        <WorkspaceGridRow>
          <WorkspaceGridCell
            data-testid="merged"
            aria-colindex={3}
            style={{ gridColumn: "3 / -1" }}
          />
        </WorkspaceGridRow>
      </div>
    </div>,
  );
  const el = ui.getByTestId("wrapper");
  for (const header of ui.getAllByRole("columnheader")) {
    header.getBoundingClientRect = () => new DOMRect(0, 0, 100, 40);
  }
  const commits: string[][] = [];
  const unregister = registerColumnReorder(el, (...args) => {
    commits.push(args);
  });
  const source = ui.getByText("author");
  const release = draggable({
    element: source,
    getInitialData: () => ({
      type: TABLE_COLUMN_DRAG_TYPE,
      columnId: "author",
      pinning: "center",
    }),
  });
  const dataTransfer = new DataTransfer();
  const at = (clientX: number) => ({ clientX, clientY: 20, dataTransfer });
  const over = async (x: number) => {
    fireEvent.dragOver(ui.getByText("date"), at(x));
    await frame();
  };
  return {
    ui,
    source,
    commits,
    at,
    over,
    dispose: () => {
      release();
      unregister();
    },
  };
};

test.each([true, false])(
  "the whole column moves, neighbors make room, and only a drop saves (drop %s)",
  async (drop) => {
    const { ui, source, commits, at, over, dispose } = mount();
    try {
      fireEvent.dragStart(source, at(120));
      await frame();
      await over(185);
      for (const prefix of ["", "one-", "two-"]) {
        expect(ui.getByText(`${prefix}author`).style.translate).toBe("65px");
        expect(ui.getByText(`${prefix}date`).style.translate).toBe("-100px");
        expect(
          ui.getByText(`${prefix}pinned`).dataset["columnMotion"],
        ).toBeUndefined();
      }
      expect(ui.getByTestId("merged").dataset["columnMotion"]).toBeUndefined();
      await over(135);
      expect(ui.getByText("one-date").style.translate).toBe("0px");
      await over(190);
      expect(commits).toEqual([]);
      if (drop) {
        fireEvent.drop(ui.getByText("date"), at(190));
      }
      fireEvent.dragEnd(source, at(190));
      expect(commits).toEqual(drop ? [["author", "date", "right"]] : []);
      expect(ui.container.querySelector("[data-column-motion]")).toBeNull();
      expect(source.style.getPropertyValue("translate")).toBe("");
    } finally {
      dispose();
    }
  },
);

test("scrolling keeps the grabbed point under the pointer in a right-to-left grid", async () => {
  const { ui, source, commits, at, over, dispose } = mount();
  const wrapper = ui.getByTestId("wrapper");
  wrapper.style.direction = "rtl";
  wrapper.style.overflowY = "auto";
  try {
    fireEvent.dragStart(source, at(180));
    await frame();
    wrapper.scrollLeft = -40;
    await over(155);
    expect(ui.getByText("one-author").style.translate).toBe("-65px");
    expect(ui.getByText("one-date").style.translate).toBe("100px");
    fireEvent.drop(ui.getByText("date"), at(155));
    fireEvent.dragEnd(source, at(155));
    expect(commits).toEqual([["author", "date", "right"]]);
  } finally {
    dispose();
  }
});

test("scroll offsets survive re-entry and new rows join the preview", async () => {
  const { ui, source, commits, at, over, dispose } = mount();
  const wrapper = ui.getByTestId("wrapper");
  wrapper.style.overflowY = "auto";
  try {
    wrapper.scrollLeft = 10;
    fireEvent.dragStart(source, at(120));
    await frame();
    wrapper.scrollLeft = 50;
    await over(145);
    fireEvent.dragOver(document.body, at(350));
    await frame();
    expect(source.dataset["columnMotion"]).toBeUndefined();
    await over(145);
    await over(145);
    expect(source.style.translate).toBe("65px");
    const cell = ui.getByText("one-author");
    const replacement = document.createElement("div");
    replacement.setAttribute("role", "gridcell");
    replacement.setAttribute("aria-colindex", "2");
    cell.replaceWith(replacement);
    await frame();
    expect(replacement.style.translate).toBe("65px");
    expect(cell.dataset["columnMotion"]).toBeUndefined();
    fireEvent.drop(ui.getByText("date"), at(145));
    fireEvent.dragEnd(source, at(145));
    expect(commits).toEqual([["author", "date", "right"]]);
    expect(replacement.dataset["columnMotion"]).toBeUndefined();
  } finally {
    dispose();
  }
});
