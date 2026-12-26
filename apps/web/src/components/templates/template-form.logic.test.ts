import { describe, expect, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";

import type { ResolvedField } from "./template-discover-types";
import {
  buildInitialValues,
  groupFieldsByPrefix,
  savedFillNotices,
  visibleItemFields,
} from "./template-form.logic";

describe("notices for a fill saved into a matter", () => {
  const complete = {
    completionStatus: "complete" as const,
    unmatchedPlaceholders: [],
    aiFieldErrors: [],
    undecidedConditions: [],
    structureErrors: [],
    ranOn: null,
  };

  test("a complete fill reports the document as created and nothing else", () => {
    expect(savedFillNotices(complete)).toEqual([
      { kind: "created", ranOn: null },
    ]);
  });

  test("a document whose texts a computer wrote says so, whole or in part", () => {
    const desktop = { target: "desktop", harness: "claude-code" } as const;
    expect(savedFillNotices({ ...complete, ranOn: desktop })).toEqual([
      {
        kind: "created",
        ranOn: {
          key: "ai.ranOnYourComputer",
          values: { harness: "Claude Code" },
        },
      },
    ]);
    expect(
      savedFillNotices({
        ...complete,
        ranOn: {
          target: "mixed",
          places: [desktop, { target: "cloud" }],
          calls: { desktop: 2, cloud: 3 },
        },
      }),
    ).toEqual([
      {
        kind: "created",
        ranOn: {
          key: "ai.ranPartlyOnYourComputer",
          values: { harness: "Claude Code", desktop: "2", total: "5" },
        },
      },
    ]);
    expect(
      savedFillNotices({ ...complete, ranOn: { target: "cloud" } }),
    ).toEqual([{ kind: "created", ranOn: null }]);
  });

  test("a partial fill is reported incomplete, never created, with every reason", () => {
    expect(
      savedFillNotices({
        completionStatus: "partial",
        unmatchedPlaceholders: ["signature", "date"],
        aiFieldErrors: [
          { fieldPath: "summary" },
          { fieldPath: "scope", code: AI_FAILURE_CODES.local_runner_lost },
        ],
        undecidedConditions: [
          { path: "is_consumer", label: "Consumer contract" },
          { path: "has_penalty", label: "" },
        ],
        structureErrors: [{}, {}],
        ranOn: null,
      }),
    ).toEqual([
      { kind: "createdIncomplete", ranOn: null },
      { kind: "unmatchedPlaceholders", list: "signature, date" },
      {
        kind: "aiFieldsNotDrafted",
        list: "summary, scope",
        code: AI_FAILURE_CODES.local_runner_lost,
      },
      // An empty authored label falls back to the condition's path.
      { kind: "aiConditionsUndecided", list: "Consumer contract, has_penalty" },
      { kind: "structureErrors", count: 2 },
    ]);
  });

  test("a directive that could not be applied alone makes the fill incomplete", () => {
    expect(
      savedFillNotices({
        ...complete,
        completionStatus: "partial",
        structureErrors: [{}],
      }),
    ).toEqual([
      { kind: "createdIncomplete", ranOn: null },
      { kind: "structureErrors", count: 1 },
    ]);
  });
});

describe("fill-form grouping", () => {
  const field = (path: string, label?: string): ResolvedField => ({
    path,
    kind: "string",
    count: 1,
    ...(label === undefined ? {} : { label }),
  });

  test("titles a group with the parent field's label when the template fills it", () => {
    const groups = groupFieldsByPrefix([
      field("landlord", "Landlord"),
      field("landlord.name"),
      field("note"),
    ]);

    expect(groups).toEqual([
      {
        kind: "named",
        prefix: "landlord",
        legend: "Landlord",
        fields: [field("landlord", "Landlord"), field("landlord.name")],
        children: [field("landlord.name")],
      },
      { kind: "ungrouped", fields: [field("note")] },
    ]);
  });

  test("falls back to the authored prefix without a labelled parent", () => {
    const groups = groupFieldsByPrefix([
      field("tenant.name"),
      field("tenant", "   "),
    ]);

    expect(groups.at(0)).toMatchObject({ legend: "tenant" });
  });

  test("keeps the parent field out of the registry-autofill scope", () => {
    const groups = groupFieldsByPrefix([field("seat"), field("seat.city")]);

    expect(groups.at(0)).toMatchObject({
      fields: [field("seat"), field("seat.city")],
      children: [field("seat.city")],
    });
  });

  test("groups nothing when no path is dotted", () => {
    expect(groupFieldsByPrefix([field("a"), field("b")])).toEqual([
      { kind: "ungrouped", fields: [field("a"), field("b")] },
    ]);
  });
});

describe("per-item field visibility", () => {
  const persons: ResolvedField = {
    path: "persons",
    kind: "array",
    count: 1,
    itemAliases: ["p"],
    itemFields: [
      { path: "vip", kind: "boolean", count: 1 },
      { path: "name", kind: "string", count: 1, aiAdapt: true },
      { path: "summary", kind: "string", count: 1, aiPrompt: "Summarize" },
      { path: "total", kind: "string", count: 1, formula: "fee * 2" },
      { path: "title", kind: "string", count: 1, visibleWhen: "p.vip" },
      { path: "salutation", kind: "string", count: 1, visibleWhen: "vip" },
      { path: "closing", kind: "string", count: 1, visibleWhen: "loop.last" },
      { path: "fee", kind: "string", count: 1, visibleWhen: "show_fees" },
    ],
  };
  const visible = (values: Record<string, unknown>, index: number) =>
    visibleItemFields({
      field: persons,
      index,
      itemCount: 2,
      values,
      conditions: [],
    }).map((sub) => sub.path);

  test("a required row with an empty drafting prompt remains editable", () => {
    const item = {
      path: "role",
      kind: "string",
      count: 1,
      required: true,
      aiPrompt: "",
    } as const;
    expect(
      visibleItemFields({
        field: { ...persons, itemFields: [item] },
        index: 0,
        itemCount: 1,
        values: {},
        conditions: [],
      }),
    ).toEqual([item]);
  });

  test("each item asks only for the fields its own branch renders", () => {
    const values = {
      "persons[0].vip": true,
      "persons[1].vip": false,
      show_fees: true,
    };
    expect(visible(values, 0)).toEqual([
      "vip",
      "name",
      "title",
      "salutation",
      "fee",
    ]);
    expect(visible(values, 1)).toEqual(["vip", "name", "closing", "fee"]);
  });

  test("a condition on the document's values applies to every item", () => {
    expect(visible({ show_fees: false }, 0)).toEqual(["vip", "name"]);
  });

  test("an item's own field is read before a document field of the same name", () => {
    expect(visible({ vip: true, "persons[0].vip": false }, 0)).not.toContain(
      "salutation",
    );
    expect(visible({ vip: true }, 0)).toContain("salutation");
  });
});

describe("fill-form value snapshots", () => {
  test("initial values keep scalar defaults and leave repeat indices absent", () => {
    const fields = [
      { path: "name", kind: "string", count: 1 },
      { path: "approved", kind: "boolean", count: 1 },
      { path: "amount", kind: "string", inputType: "number", count: 1 },
      { path: "people", kind: "array", count: 1 },
    ] satisfies ResolvedField[];
    expect(buildInitialValues(fields)).toEqual({
      name: "",
      approved: false,
      amount: "",
    });
  });
});
