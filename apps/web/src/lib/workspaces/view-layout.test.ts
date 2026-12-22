import { describe, expect, test } from "bun:test";

import type { ViewLayout } from "@/lib/types";

import {
  cellCitationColumnHidden,
  cellCitationViewId,
  correspondenceViewId,
  previewViewLayoutPatch,
} from "./view-layout";

const view = (id: string, type: string) => ({ id, layout: { type } });

describe("the view a correspondence message links back to", () => {
  test("is the matter's correspondence view wherever it sits", () => {
    expect(
      correspondenceViewId([
        view("overview", "overview"),
        view("table", "table"),
        view("mail", "correspondence"),
      ]),
    ).toBe("mail");
  });

  test("falls back to the overview when the matter removed it", () => {
    expect(
      correspondenceViewId([view("table", "table"), view("home", "overview")]),
    ).toBe("home");
  });

  test("falls back to the first view, then to none", () => {
    expect(correspondenceViewId([view("table", "table")])).toBe("table");
    expect(correspondenceViewId([])).toBeNull();
  });
});

describe("the view a cited review cell opens in", () => {
  const table = (id: string, hiddenProperties: string[] = []) => ({
    id,
    layout: { type: "table", hiddenProperties },
  });
  const tree = {
    id: "tree",
    layout: { type: "filesystem", hiddenProperties: [] },
  };
  const views = [tree, table("a", ["cap"]), table("b"), table("c")];

  test("keeps the table on screen when it shows the column", () => {
    expect(cellCitationViewId(views, "cap", "c")).toBe("c");
  });

  test("otherwise takes the first table that shows the column", () => {
    expect(cellCitationViewId(views, "cap", "a")).toBe("b");
    expect(cellCitationViewId(views, "cap", "tree")).toBe("b");
  });

  test("falls back to any table, then to none", () => {
    expect(cellCitationViewId([table("a", ["cap"])], "cap", undefined)).toBe(
      "a",
    );
    expect(cellCitationViewId([tree], "cap", undefined)).toBeNull();
  });

  test("says when the table it opened in hides the column", () => {
    const hiding = [table("a", ["cap"])];
    const viewId = cellCitationViewId(hiding, "cap", undefined);
    expect(viewId).toBe("a");
    expect(cellCitationColumnHidden(hiding, "a", "cap")).toBe(true);
    expect(cellCitationColumnHidden(views, "b", "cap")).toBe(false);
    expect(cellCitationColumnHidden(views, "missing", "cap")).toBe(false);
  });
});

describe("a view layout with an update applied", () => {
  const board = {
    version: 1,
    type: "kanban",
    filters: [],
    sorts: [{ propertyId: "_name", desc: false }],
    hiddenProperties: ["_kind"],
    calculations: [],
    groupByPropertyId: "_status",
    subgroupByPropertyId: "_kind",
  } as const satisfies ViewLayout;

  test("changes the parts sent and keeps the others", () => {
    expect(
      previewViewLayoutPatch(board, { type: "kanban", hiddenProperties: [] }),
    ).toEqual({ ...board, hiddenProperties: [] });
  });

  test("clears an optional part sent as null", () => {
    expect(
      previewViewLayoutPatch(board, {
        type: "kanban",
        subgroupByPropertyId: null,
      }),
    ).not.toHaveProperty("subgroupByPropertyId");
  });

  test("leaves a layout converted to another type as it is", () => {
    expect(previewViewLayoutPatch(board, { type: "table", sorts: [] })).toBe(
      board,
    );
  });
});
