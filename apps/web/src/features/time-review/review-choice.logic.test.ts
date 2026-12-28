import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  EVERY_ENTRY,
  hasLeft,
  type ReviewChoice,
  targetsOf,
  withChecked,
  withoutSettled,
} from "./review-choice.logic";

const rowOf = (id: string, version = 1) => ({
  id,
  updatedAt: `2026-10-20T10:0${version}:00.000Z`,
  workspaceId: null,
});

const A = rowOf("a");
const B = rowOf("b");

const keyOf = ({ id, updatedAt }: ReturnType<typeof rowOf>) =>
  `${id}@${updatedAt}`;

type Row = ReturnType<typeof rowOf>;

/** What the person has chosen by hand; null is the whole list. */
type Chosen = ReadonlySet<string> | null;

type ChosenAfterOptions = {
  chosen: Chosen;
  entry: Row;
  value: boolean;
  shown: readonly Row[];
};

/** Their choice after a click on one checkbox of the shown list. */
const chosenAfter = ({
  chosen,
  entry,
  value,
  shown,
}: ChosenAfterOptions): Chosen => {
  const others = [...(chosen ?? [])].filter(
    (key) =>
      !key.startsWith(`${entry.id}@`) &&
      shown.some(({ id }) => key.startsWith(`${id}@`)),
  );
  const next = value ? [...others, keyOf(entry)] : others;
  return next.length === 0 ? null : new Set(next);
};

const shownOf = (shown: readonly Row[], chosen: Chosen) =>
  chosen === null ? shown : shown.filter((entry) => chosen.has(keyOf(entry)));

describe("the choice a list acts on", () => {
  test("nothing chosen is the whole list; one checked entry is that one", () => {
    expect(targetsOf(EVERY_ENTRY, [A, B])).toEqual([A, B]);
    const one = withChecked(EVERY_ENTRY, {
      entry: A,
      value: true,
      rows: [A, B],
    });
    expect(targetsOf(one, [A, B])).toEqual([A]);
    expect(withChecked(one, { entry: A, value: false, rows: [A, B] })).toEqual(
      EVERY_ENTRY,
    );
  });

  test("an entry that left acts on nothing, and the next choice lets go of it", () => {
    const one = withChecked(EVERY_ENTRY, {
      entry: A,
      value: true,
      rows: [A, B],
    });
    expect(targetsOf(one, [B])).toEqual([]);
    expect(hasLeft(one, [B])).toBe(true);
    const next = withChecked(one, { entry: B, value: true, rows: [B] });
    expect(targetsOf(next, [A, B])).toEqual([B]);
  });

  test("an approved entry leaves the choice, a refused one stays", () => {
    const both = withChecked(
      withChecked(EVERY_ENTRY, { entry: A, value: true, rows: [A, B] }),
      { entry: B, value: true, rows: [A, B] },
    );
    const refused = withoutSettled(both, [A]);
    expect(targetsOf(refused, [B])).toEqual([B]);
    expect(withoutSettled(refused, [B])).toEqual(EVERY_ENTRY);
  });

  test("the same entry approved in another version stays chosen", () => {
    const one = withChecked(EVERY_ENTRY, {
      entry: A,
      value: true,
      rows: [A, B],
    });
    expect(withoutSettled(one, [rowOf(A.id, 2)])).toEqual(one);
  });

  test("over any refresh, a press acts only on what was checked or on an all the person saw", async () => {
    const row = fc
      .record({
        id: fc.constantFrom("a", "b", "c", "d"),
        version: fc.integer({ min: 0, max: 2 }),
      })
      .map(({ id, version }) => rowOf(id, version));
    const rows = fc.uniqueArray(row, { selector: ({ id }) => id });
    const step = fc.oneof(
      fc.record({ type: fc.constant("refresh" as const), rows }),
      fc.record({
        type: fc.constant("check" as const),
        at: fc.nat({ max: 3 }),
        value: fc.boolean(),
      }),
      fc.record({ type: fc.constant("clear" as const) }),
    );
    await assertProperty(
      "over any refresh, a press acts only on what was checked or on an all the person saw",
      fc.property(
        rows,
        fc.array(step, { minLength: 1, maxLength: 12 }),
        (opened, steps) => {
          let shown = opened;
          let choice: ReviewChoice = EVERY_ENTRY;
          let checked: Chosen = null;
          for (const action of steps) {
            switch (action.type) {
              case "refresh":
                shown = action.rows;
                break;
              case "clear":
                choice = EVERY_ENTRY;
                checked = null;
                break;
              case "check": {
                const entry = shown.at(action.at);
                if (entry === undefined) {
                  break;
                }
                choice = withChecked(choice, {
                  entry,
                  value: action.value,
                  rows: shown,
                });
                checked = chosenAfter({
                  chosen: checked,
                  entry,
                  value: action.value,
                  shown,
                });
                break;
              }
              default:
                action satisfies never;
            }
            expect(targetsOf(choice, shown)).toEqual(shownOf(shown, checked));
          }
        },
      ),
    );
  });
});
