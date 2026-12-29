import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { foldSearchMatchText } from "@stll/text-normalize";
import type { OutlineItem } from "@stll/ui/outline-rail";

import {
  clampSelectedIndex,
  outlineMatchItems,
  rankOutlineMatches,
} from "@/components/legal-reader/outline-jump-field.logic";

/**
 * A § act, with the near-misses `10` drags in: the suffixed section, the
 * three-digit sections it prefixes, a section merely containing it, and a
 * container whose printed range does.
 */
const items: OutlineItem[] = [
  {
    id: "cast-1",
    label: "Část první",
    level: 0,
    meta: "§ 1–310",
    title: "Obecná část",
  },
  { id: "hlava-1", label: "Hlava I", level: 1, meta: "§ 1–9" },
  {
    id: "p-10",
    label: "§ 10",
    level: 2,
    title: "Zastoupení členem domácnosti",
  },
  { id: "p-10a", label: "§ 10a", level: 2 },
  { id: "p-100", label: "§ 100", level: 2 },
  { id: "p-105", label: "§ 105", level: 2 },
  { id: "p-210", label: "§ 210", level: 2 },
];

const matchedIds = (query: string): string[] =>
  rankOutlineMatches(items, query, "plain").matches.map(
    (match) => match.item.id,
  );

describe("rankOutlineMatches", () => {
  test("puts the section a bare number names above the ones containing it", () => {
    expect(matchedIds("10")).toEqual([
      "p-10",
      "p-10a",
      "p-100",
      "p-105",
      "cast-1",
      "p-210",
    ]);
    expect(rankOutlineMatches(items, "10", "plain").exactId).toBe("p-10");
  });

  test("spelling out the marker keeps the numbering, drops the incidental", () => {
    // § 210 and the part whose range prints `310` state the digits `10`
    // without being about § 10; a spelled-out designation is not a substring.
    expect(matchedIds("§ 10")).toEqual(["p-10", "p-10a", "p-100", "p-105"]);
    expect(rankOutlineMatches(items, "§10", "plain").exactId).toBe("p-10");
  });

  test("a suffixed section is named exactly, not as a prefix", () => {
    expect(rankOutlineMatches(items, "10a", "plain").exactId).toBe("p-10a");
    expect(matchedIds("10a").at(0)).toBe("p-10a");
  });

  test("a marker the act does not number by names nothing", () => {
    const articles: OutlineItem[] = [
      { id: "art-10", label: "Art. 10", level: 0 },
    ];

    expect(rankOutlineMatches(items, "čl. 10", "plain")).toEqual({
      exactId: null,
      matches: [],
    });
    expect(rankOutlineMatches(articles, "§ 10", "plain").matches).toEqual([]);
  });

  test("a bare number reaches whichever marker the act prints", () => {
    const articles: OutlineItem[] = [
      { id: "art-10", label: "Art. 10", level: 0 },
    ];

    expect(rankOutlineMatches(articles, "10", "plain").exactId).toBe("art-10");
  });

  test("a raised index names another article than the digits read flat", () => {
    const articles: OutlineItem[] = [
      { id: "arti_385", label: "Art. 385", level: 0 },
      { id: "arti_385_1", label: "Art. 385^1", level: 0 },
      { id: "arti_385_2", label: "Art. 385²", level: 0 },
      { id: "arti_3851", label: "Art. 3851", level: 0 },
    ];
    for (const [query, id] of [
      ["385", "arti_385"],
      ["art. 385", "arti_385"],
      ["385¹", "arti_385_1"],
      ["385^1", "arti_385_1"],
      ["385[1]", "arti_385_1"],
      ["Art. 385¹", "arti_385_1"],
      ["art. 385^1", "arti_385_1"],
      ["art. 385[1]", "arti_385_1"],
      ["art. 385[2]", "arti_385_2"],
      ["3851", "arti_3851"],
    ] as const) {
      expect({
        query,
        id: rankOutlineMatches(articles, query, "raised").exactId,
      }).toEqual({ query, id });
    }
  });

  test("a raised footnote call leaves an article the one it names", () => {
    const articles: OutlineItem[] = [
      { id: "arti_54", label: "Art. 54²⁾", level: 0 },
      { id: "arti_54_2", label: "Art. 54²", level: 0 },
    ];
    for (const [query, id] of [
      ["54", "arti_54"],
      ["art. 54²⁾", "arti_54"],
      ["54²", "arti_54_2"],
    ] as const) {
      expect({
        query,
        id: rankOutlineMatches(articles, query, "raised").exactId,
      }).toEqual({ query, id });
    }
  });

  test("a footnote mark on a section leaves it the section it names", () => {
    const sections: OutlineItem[] = [
      { id: "p-10", label: "§ 10¹", level: 0 },
      { id: "p-101", label: "§ 101", level: 0 },
    ];
    expect(rankOutlineMatches(sections, "§ 10", "plain").exactId).toBe("p-10");
    expect(rankOutlineMatches(sections, "10", "plain").exactId).toBe("p-10");
    expect(rankOutlineMatches(sections, "§ 101", "plain").exactId).toBe(
      "p-101",
    );
  });

  test("titles match without their diacritics, and name nothing exactly", () => {
    const byTitle = rankOutlineMatches(items, "zastoupeni clenem", "plain");

    expect(byTitle.matches.map((match) => match.item.id)).toEqual(["p-10"]);
    expect(byTitle.exactId).toBeNull();
  });

  test.each([
    ["Čapkově", ["czech"]],
    ["capkov", ["czech"]],
    ["C\u030capkov", ["czech"]],
    ["[a+b]", ["punctuation"]],
    ["a.b", []],
    ["strasse", ["german"]],
    ["filing", ["ligature"]],
    ["σ", ["greek"]],
    ["😀", ["astral"]],
    // A half-emoji query becomes U+FFFD instead of matching inside the emoji.
    ["\ud83d", ["unpaired"]],
    // Distinct lone surrogates normalize to the same replacement character.
    ["\ud800", ["unpaired"]],
    ["capek novak", []],
  ])(
    "keeps punctuation literal and folds the search key for %s",
    (query, expected) => {
      const entries: OutlineItem[] = [
        { id: "czech", label: "O Čapkově návrhu", level: 0 },
        { id: "punctuation", label: "[a+b]", level: 0 },
        { id: "german", label: "Straße", level: 0 },
        { id: "ligature", label: "ﬁling", level: 0 },
        { id: "greek", label: "ΟΣ", level: 0 },
        { id: "astral", label: "😀", level: 0 },
        { id: "unpaired", label: "\ud801", level: 0 },
        { id: "words", label: "Čapek a Novák", level: 0 },
      ];
      expect(
        rankOutlineMatches(entries, query, "plain").matches.map(
          ({ item }) => item.id,
        ),
      ).toEqual(expected);
      expect(rankOutlineMatches([], query, "plain").matches).toEqual([]);
    },
  );

  test("an empty field leaves the outline to the caller", () => {
    expect(rankOutlineMatches(items, "   ", "plain")).toEqual({
      exactId: null,
      matches: [],
    });
  });

  test("a query the act has no answer for matches nothing", () => {
    expect(rankOutlineMatches(items, "§ 9999", "plain")).toEqual({
      exactId: null,
      matches: [],
    });
    expect(rankOutlineMatches(items, "zzz", "plain").matches).toEqual([]);
  });
});

describe("outlineMatchItems", () => {
  test("flattens the results and steps back everything but the named one", () => {
    const result = outlineMatchItems(rankOutlineMatches(items, "10", "plain"));

    expect(result.map((item) => item.level)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(result.map((item) => item.emphasis)).toEqual([
      undefined,
      "secondary",
      "secondary",
      "secondary",
      "secondary",
      "secondary",
    ]);
  });

  test("leaves every result primary when the query names nothing", () => {
    const result = outlineMatchItems(
      rankOutlineMatches(items, "zastoupeni clenem", "plain"),
    );

    expect(result.map((item) => item.emphasis)).toEqual([undefined]);
  });

  test("carries the entry's own text through to the row", () => {
    const [first] = outlineMatchItems(rankOutlineMatches(items, "10", "plain"));

    expect(first?.label).toBe("§ 10");
    expect(first?.title).toBe("Zastoupení členem domácnosti");
  });
});

describe("clampSelectedIndex", () => {
  test("a selection the list outgrew lands on its last entry", () => {
    // The reader had selected the eighth match and the act's next
    // consolidation states three: the highlight must not vanish.
    expect(clampSelectedIndex({ count: 3, index: 7 })).toBe(2);
  });

  test("a list with nothing in it selects nothing to move", () => {
    expect(clampSelectedIndex({ count: 0, index: 4 })).toBe(0);
  });

  test("moving past either end stays at that end", () => {
    expect(clampSelectedIndex({ count: 3, index: -1 })).toBe(0);
    expect(clampSelectedIndex({ count: 3, index: 1 })).toBe(1);
  });
});

const searchText = fc.string({
  unit: fc.constantFrom(
    "a",
    "A",
    "Č",
    "ě",
    "ß",
    "ﬁ",
    "Σ",
    "ς",
    "1",
    "[",
    "]",
    "+",
    ".",
    " ",
    "\n",
    "\u030c",
    "😀",
    "\ud800",
    "\ud801",
  ),
  size: "medium",
});

test("outline literal engine agrees with folded substring oracle", async () => {
  await assertProperty(
    "outline literal engine agrees with folded substring oracle",
    fc.property(fc.array(searchText), searchText, (texts, query) => {
      const entries = texts.map((title, index) => ({
        id: String(index),
        label: "entry",
        level: 0,
        title,
      }));
      const fold = (value: string) => foldSearchMatchText(value.toWellFormed());
      const expected =
        fold(query.trim()) === ""
          ? []
          : entries.filter(({ title }) =>
              fold(`entry ${title} `).includes(fold(query.trim())),
            );
      expect(
        rankOutlineMatches(entries, query, "plain").matches.map(
          ({ item }) => item,
        ),
      ).toEqual(expected);
    }),
  );
});

test("drops queries that fold to an empty search key", () => {
  expect(
    rankOutlineMatches(
      [{ id: "astral", label: "😀", level: 0 }],
      "\u030c",
      "plain",
    ),
  ).toEqual({ exactId: null, matches: [] });
});

test("matches a long literal query across outline entries", () => {
  const query = "Čapek".repeat(512);
  const entries = [
    { id: "long", label: "entry", level: 0, title: `Návrh ${query} závěr` },
    { id: "other", label: "entry", level: 0, title: "Čapkův návrh" },
  ];
  expect(
    rankOutlineMatches(entries, query, "plain").matches.map(
      ({ item }) => item.id,
    ),
  ).toEqual(["long"]);
});
