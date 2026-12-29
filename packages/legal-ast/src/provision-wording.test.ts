import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { Block, ProvisionWording } from "./document-ast.js";
import {
  anchorsRead,
  appliedAnchor,
  appliedAnchorsOn,
  chosenAnchors,
  provisionNumberAnchor,
} from "./provision-wording.js";
import { PL_SEJM_ANCHORS, SLOV_LEX_ANCHORS } from "./statute-anchor-scheme.js";

const heading = (anchorId: string, wording?: ProvisionWording): Block => ({
  id: anchorId,
  anchorId,
  type: "heading",
  level: 2,
  wording,
  inlines: [{ type: "text", text: anchorId }],
  plainText: anchorId,
});

const paragraph = (anchorId: string): Block => ({
  id: anchorId,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text: anchorId }],
  plainText: anchorId,
});

/** Article 65 in the given wordings, in printed order, between two others. */
const articlePrinted = (
  wordings: readonly (ProvisionWording | undefined)[],
) => ({
  scheme: PL_SEJM_ANCHORS,
  blocks: [
    heading("arti_64"),
    ...wordings.flatMap((wording, index) => {
      const anchorId = index === 0 ? "arti_65" : `arti_65~${index + 1}`;
      return [heading(anchorId, wording), paragraph(`${anchorId}-para_1`)];
    }),
    heading("arti_66"),
  ],
});

const permutations = <T>(items: readonly T[]): T[][] =>
  items.length < 2
    ? [[...items]]
    : items.flatMap((item, index) =>
        permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
      );

const until = (date: string | null) =>
  ({
    type: "until",
    date,
  }) as const;
const from = (date: string | null) =>
  ({
    type: "from",
    date,
  }) as const;

/** The one anchor a read settles on; a read that settles on none fails. */
const applied = (
  statute: Parameters<typeof appliedAnchor>[0],
  provision: Parameters<typeof appliedAnchor>[1],
): string => {
  const read = appliedAnchor(statute, provision);
  return read.type === "applied" ? read.anchorId : panic(read.reason);
};

const APRIL = "2027-04-01";
const JULY = "2027-07-01";

describe("the wording a day reads", () => {
  test.each([
    ["the day before the change", [until(APRIL), from(APRIL)], "2027-03-31", 0],
    ["the day of the change", [until(APRIL), from(APRIL)], APRIL, 1],
    ["the day after the change", [until(APRIL), from(APRIL)], "2027-04-02", 1],
    [
      "before both of two changes",
      [until(APRIL), from(APRIL), from(JULY)],
      "2027-03-31",
      0,
    ],
    [
      "between two changes",
      [until(APRIL), from(APRIL), from(JULY)],
      "2027-06-30",
      1,
    ],
    [
      "on the second of two changes",
      [until(APRIL), from(APRIL), from(JULY)],
      JULY,
      2,
    ],
    ["an undated text after a change", [undefined, from(APRIL)], APRIL, 1],
    ["the first of two endings", [until(APRIL), until(JULY)], "2027-03-31", 0],
    ["the second of two endings", [until(APRIL), until(JULY)], "2027-06-30", 1],
  ] as const)("%s, in every printed order", (_, wordings, day, expected) => {
    for (const order of permutations([...wordings.keys()])) {
      const statute = articlePrinted(order.map((index) => wordings[index]));
      const printedAt = order.indexOf(expected);
      const anchorId = printedAt === 0 ? "arti_65" : `arti_65~${printedAt + 1}`;

      expect(applied(statute, { anchorId: "arti_65", day })).toBe(anchorId);
      expect(applied(statute, { anchorId: "arti_65-para_1", day })).toBe(
        `${anchorId}-para_1`,
      );
    }
  });

  test.each([
    ["before_first_wording", [from(APRIL)], "2027-03-31"],
    ["before_first_wording", [from(APRIL), from(JULY)], "2027-03-31"],
    ["after_last_wording", [until(APRIL)], APRIL],
    ["wording_gap", [until(APRIL), from(JULY)], "2027-05-01"],
    ["wording_overlap", [until(JULY), from(APRIL)], "2027-05-01"],
    ["wording_overlap", [from(APRIL), from(APRIL)], JULY],
    ["wording_overlap", [until(JULY), until(JULY)], APRIL],
    ["wording_date_unknown", [until(null), from(null)], JULY],
    ["wording_date_unknown", [undefined, from(APRIL)], "2027-03-31"],
    ["wording_date_unknown", [from(APRIL), from(null)], JULY],
    ["wording_date_unknown", [until(null), from(APRIL)], JULY],
  ] as const)(
    "%s keeps every wording with its date",
    (reason, wordings, day) => {
      for (const order of permutations([...wordings.keys()])) {
        const read: unknown = appliedAnchor(
          articlePrinted(order.map((index) => wordings[index])),
          { anchorId: "arti_65-para_1", day },
        );
        expect(read).toEqual({
          type: "undetermined",
          reason,
          printed: order.map((index, position) => ({
            anchorId:
              position === 0
                ? "arti_65-para_1"
                : `arti_65~${position + 1}-para_1`,
            wording: wordings[index] ?? null,
          })),
        });
      }
    },
  );

  const changing = articlePrinted([until(APRIL), from(APRIL)]);

  test("another provision, and one printed once, stay as asked", () => {
    const on = appliedAnchorsOn(changing, JULY);
    expect(
      ["arti_64", "arti_66", "arti_6"].flatMap((id) =>
        anchorsRead(on(id)).map(String),
      ),
    ).toEqual(["arti_64", "arti_66", "arti_6"]);
  });

  test("a wording asked for by its own anchor stays itself", () => {
    expect(
      applied(changing, { anchorId: "arti_65~2", day: "2027-01-01" }),
    ).toBe("arti_65~2");
  });

  test("repeated numbers without dated wording are never exchanged", () => {
    const repeated = articlePrinted([undefined, undefined]);
    expect(applied(repeated, { anchorId: "arti_65", day: JULY })).toBe(
      "arti_65",
    );
  });

  test("a wording picked off the page is read whatever the day", () => {
    for (const anchorId of ["arti_65", "arti_65~2"]) {
      const read = chosenAnchors(changing, { type: "printed", anchorId });
      expect(["arti_65", "arti_65-para_1", "arti_66"].map(read)).toMatchObject([
        { type: "applied", anchorId },
        { type: "applied", anchorId: `${anchorId}-para_1` },
        { type: "applied", anchorId: "arti_66" },
      ]);
    }
    const onDay = chosenAnchors(changing, { type: "on_day", day: APRIL });
    expect(onDay("arti_65")).toMatchObject({
      type: "applied",
      anchorId: "arti_65~2",
    });
  });

  test("a printed heading is filed under its number", () => {
    expect(provisionNumberAnchor(changing, "arti_65~2")).toBe("arti_65");
    expect(provisionNumberAnchor(changing, "arti_64")).toBe("arti_64");
  });

  test("a grammar without restatements keeps every anchor", () => {
    const statute = {
      scheme: SLOV_LEX_ANCHORS,
      blocks: [
        heading("paragraf-1", until(APRIL)),
        heading("paragraf-1~2", from(APRIL)),
      ],
    };
    expect(applied(statute, { anchorId: "paragraf-1", day: JULY })).toBe(
      "paragraf-1",
    );
  });
});

describe("any wordings on any day", () => {
  const day = fc
    .integer({ min: 0, max: 5 })
    .map((offset) => `2027-04-0${offset + 1}`);
  const stated: fc.Arbitrary<ProvisionWording> = fc.record({
    type: fc.constantFrom("until" as const, "from" as const),
    date: fc.option(day, { nil: null, freq: 6 }),
  });
  const wordings = fc
    .array(fc.option(stated, { nil: undefined, freq: 8 }), {
      minLength: 1,
      maxLength: 4,
    })
    .filter((printed) => printed.some((wording) => wording !== undefined));

  const covers = (wording: ProvisionWording | undefined, on: string) =>
    typeof wording?.date === "string" &&
    (wording.type === "from" ? wording.date <= on : wording.date > on);

  const wordingAt = (
    printed: readonly (ProvisionWording | undefined)[],
    anchorId: string,
  ) => printed[Number(anchorId.split("~").at(1) ?? "1") - 1];

  test("dated wordings: an applied wording covers the day and none covers it nearer", async () => {
    await assertProperty(
      "dated wordings: an applied wording covers the day and none covers it nearer",
      fc.property(wordings, day, (printed, on) => {
        const read = appliedAnchor(articlePrinted(printed), {
          anchorId: "arti_65",
          day: on,
        });
        if (read.type === "undetermined") {
          expect(read.printed.map(({ wording }) => wording)).toEqual(
            printed.map((wording) => wording ?? null),
          );
          return;
        }
        const chosen = wordingAt(printed, read.anchorId);
        expect(covers(chosen, on)).toBe(true);
        const rivals = printed.filter(
          (wording) => wording !== chosen && covers(wording, on),
        );
        for (const rival of rivals) {
          // Every other claim on the day is of the same kind and farther off.
          expect(rival?.type).toBe(chosen?.type);
          expect(
            chosen?.type === "from"
              ? (rival?.date ?? "") < (chosen.date ?? "")
              : (rival?.date ?? "") > (chosen?.date ?? ""),
          ).toBe(true);
        }
      }),
    );
  });

  test("dated wordings: an undetermined day states why no wording is settled", async () => {
    await assertProperty(
      "dated wordings: an undetermined day states why no wording is settled",
      fc.property(wordings, day, (printed, on) => {
        const read = appliedAnchor(articlePrinted(printed), {
          anchorId: "arti_65",
          day: on,
        });
        const claims = printed.filter((wording) => covers(wording, on));
        const dates = claims.map((wording) => String(wording?.date)).toSorted();
        const kinds = new Set(claims.map((wording) => wording?.type));
        const nearest = kinds.has("from") ? dates.at(-1) : dates.at(0);
        const expected = () => {
          if (printed.some((wording) => wording?.date === null)) {
            return "wording_date_unknown";
          }
          if (
            kinds.size > 1 ||
            dates.filter((date) => date === nearest).length > 1
          ) {
            return "wording_overlap";
          }
          if (claims.length > 0) {
            return null;
          }
          if (printed.includes(undefined)) {
            return "wording_date_unknown";
          }
          const types = new Set(printed.map((wording) => wording?.type));
          if (types.size === 2) {
            return "wording_gap";
          }
          return types.has("from")
            ? "before_first_wording"
            : "after_last_wording";
        };
        expect(read.type === "applied" ? null : read.reason).toBe(expected());
      }),
    );
  });

  test("dated wordings: the printed order never changes what a day reads", async () => {
    await assertProperty(
      "dated wordings: the printed order never changes what a day reads",
      fc.property(
        wordings.chain((printed) =>
          fc.tuple(
            fc.constant(printed),
            fc.shuffledSubarray([...printed.keys()], {
              minLength: printed.length,
            }),
          ),
        ),
        day,
        ([printed, order], on) => {
          const shuffled = order.map((index) => printed[index]);
          const outcome = (
            blocks: readonly (ProvisionWording | undefined)[],
          ) => {
            const read = appliedAnchor(articlePrinted(blocks), {
              anchorId: "arti_65",
              day: on,
            });
            return read.type === "applied"
              ? { type: read.type, wording: read.wording }
              : { type: read.type, reason: read.reason };
          };
          expect(outcome(shuffled)).toEqual(outcome(printed));
        },
      ),
    );
  });
});
