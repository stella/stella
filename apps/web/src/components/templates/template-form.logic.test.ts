import { describe, expect, test } from "bun:test";

import type { ResolvedField } from "./template-discover-types";
import {
  buildInitialValues,
  groupFieldsByPrefix,
  runLeadingSingleFlight,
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
  };

  test("a complete fill reports the document as created and nothing else", () => {
    expect(savedFillNotices(complete)).toEqual([{ kind: "created" }]);
  });

  test("a partial fill is reported incomplete, never created, with every reason", () => {
    expect(
      savedFillNotices({
        completionStatus: "partial",
        unmatchedPlaceholders: ["signature", "date"],
        aiFieldErrors: [{ fieldPath: "summary" }],
        undecidedConditions: [
          { path: "is_consumer", label: "Consumer contract" },
          { path: "has_penalty", label: "" },
        ],
        structureErrors: [{}, {}],
      }),
    ).toEqual([
      { kind: "createdIncomplete" },
      { kind: "unmatchedPlaceholders", list: "signature, date" },
      { kind: "aiFieldsNotDrafted", list: "summary" },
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
      { kind: "createdIncomplete" },
      { kind: "structureErrors", count: 1 },
    ]);
  });
});

describe("runLeadingSingleFlight", () => {
  test("coalesces every concurrent caller into one operation", async () => {
    const state: { current: Promise<void> | null } = { current: null };
    let calls = 0;
    const operation = async () => {
      calls += 1;
    };

    const concurrent = Array.from({ length: 100 }, async () => {
      await runLeadingSingleFlight(state, operation);
    });

    expect(calls).toBe(1);
    await Promise.all(concurrent);

    await runLeadingSingleFlight(state, operation);
    expect(calls).toBe(2);
  });

  test("releases the gate after rejection", async () => {
    const state: { current: Promise<void> | null } = { current: null };
    let shouldReject = true;
    const operation = async () => {
      if (shouldReject) {
        throw new Error("expected operation failure");
      }
    };

    const rejection = await Promise.allSettled([
      runLeadingSingleFlight(state, operation),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection instanceof Error ? rejection.message : "").toBe(
      "expected operation failure",
    );
    shouldReject = false;

    await runLeadingSingleFlight(state, operation);
    expect(state.current).toBeNull();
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
      { path: "name", kind: "string", count: 1 },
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
