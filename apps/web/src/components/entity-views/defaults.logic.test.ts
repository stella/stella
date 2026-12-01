import { expect, test } from "bun:test";

import type { ConditionNode } from "@stll/conditions";

import {
  defaultEntityViews,
  isDefaultEntityViewFilter,
} from "./defaults.logic";

test("the inbox layouts treat only their baseline agenda kind as implicit", () => {
  const layouts = defaultEntityViews({ kanban: "Board", table: "Table" });
  for (const { layout } of layouts) {
    expect(layout.filters.filter(isDefaultEntityViewFilter)).toEqual(
      layout.filters,
    );
    expect(layout.filters).toHaveLength(1);
  }

  const otherFilters = [
    {
      type: "predicate",
      operand: { type: "kind" },
      op: "in",
      value: ["document"],
    },
    {
      type: "predicate",
      operand: { type: "kind" },
      op: "in",
      value: ["task", "document"],
    },
    { type: "predicate", operand: { type: "kind" }, op: "is_empty" },
    {
      type: "predicate",
      operand: { type: "builtin", field: "agendaKind" },
      op: "in",
      value: ["deadline"],
    },
  ] satisfies ConditionNode[];

  expect(otherFilters.filter(isDefaultEntityViewFilter)).toEqual([]);
});
