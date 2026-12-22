import { describe, expect, test } from "bun:test";

import type { Block, ProvisionWording } from "./document-ast.js";
import {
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

const until = (date: string | null) => ({ type: "until", date }) as const;
const from = (date: string | null) => ({ type: "from", date }) as const;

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
    [
      "an undated text before a change",
      [undefined, from(APRIL)],
      "2027-03-31",
      0,
    ],
    ["an undated text after a change", [undefined, from(APRIL)], APRIL, 1],
    ["a beginning without a date", [until(null), from(null)], JULY, 0],
    ["the first of two endings", [until(APRIL), until(JULY)], "2027-03-31", 0],
    ["the second of two endings", [until(APRIL), until(JULY)], "2027-06-30", 1],
  ] as const)("%s, in every printed order", (_, wordings, day, expected) => {
    for (const order of permutations([...wordings.keys()])) {
      const statute = articlePrinted(order.map((index) => wordings[index]));
      const printedAt = order.indexOf(expected);
      const anchorId = printedAt === 0 ? "arti_65" : `arti_65~${printedAt + 1}`;

      expect<string>(appliedAnchor(statute, { anchorId: "arti_65", day })).toBe(
        anchorId,
      );
      expect<string>(
        appliedAnchor(statute, { anchorId: "arti_65-para_1", day }),
      ).toBe(`${anchorId}-para_1`);
    }
  });

  const changing = articlePrinted([until(APRIL), from(APRIL)]);

  test("another provision, and one printed once, stay as asked", () => {
    const on = appliedAnchorsOn(changing, JULY);
    expect(
      ["arti_64", "arti_66", "arti_6"].map((id) => String(on(id))),
    ).toEqual(["arti_64", "arti_66", "arti_6"]);
  });

  test("a wording asked for by its own anchor stays itself", () => {
    expect<string>(
      appliedAnchor(changing, { anchorId: "arti_65~2", day: "2027-01-01" }),
    ).toBe("arti_65~2");
  });

  test("repeated numbers without dated wording are never exchanged", () => {
    const repeated = articlePrinted([undefined, undefined]);
    expect<string>(
      appliedAnchor(repeated, { anchorId: "arti_65", day: JULY }),
    ).toBe("arti_65");
  });

  test("a wording picked off the page is read whatever the day", () => {
    for (const anchorId of ["arti_65", "arti_65~2"]) {
      const read = chosenAnchors(changing, { type: "printed", anchorId });
      expect<string>(read("arti_65")).toBe(anchorId);
      expect<string>(read("arti_65-para_1")).toBe(`${anchorId}-para_1`);
      expect<string>(read("arti_66")).toBe("arti_66");
    }
    const onDay = chosenAnchors(changing, { type: "on_day", day: APRIL });
    expect<string>(onDay("arti_65")).toBe("arti_65~2");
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
    expect<string>(
      appliedAnchor(statute, { anchorId: "paragraf-1", day: JULY }),
    ).toBe("paragraf-1");
  });
});
