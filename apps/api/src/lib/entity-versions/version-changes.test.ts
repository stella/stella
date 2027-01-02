import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { blockAtPlace } from "@stll/api-contract/document-place";

import {
  buildVersionChanges,
  readVersionChangeSection,
} from "./version-changes";

const text = (...lines: string[]) => lines.join("\n");
const paragraphs = (written: string) =>
  written.split("\n").map((line) => ({ text: line }));
const told = (prev: string, next: string) => {
  const { sections, repeated, sectionCount } = buildVersionChanges(
    paragraphs(prev),
    paragraphs(next),
  );
  return {
    repeated,
    sectionCount,
    sections: sections.map(({ heading, status, edits }) => [
      heading,
      status,
      edits,
    ]),
  };
};

test("edits are told by the clause they stand in", () => {
  expect(
    told(
      text("1. Cena", "Cena je 100 Kč.", "2. Lhůta", "Lhůta je 14 dnů."),
      text("1. Cena", "Cena je 100 Kč.", "2. Lhůta", "Lhůta je 21 dnů."),
    ),
  ).toEqual({
    repeated: [],
    sectionCount: 2,
    sections: [["2. Lhůta", "edited", 1]],
  });
});

test("a new clause renumbers the next ones without changing them", () => {
  expect(
    told(
      text("1. Cena", "Cena je pevná.", "2. Lhůta", "Lhůta je 14 dnů."),
      text(
        "1. Cena",
        "Cena je pevná.",
        "2. Mlčenlivost",
        "Strany zachovají tajemství.",
        "3. Lhůta",
        "Lhůta je 14 dnů.",
      ),
    ).sections,
  ).toEqual([["2. Mlčenlivost", "added", 1]]);
});

test("a removed clause is named", () => {
  expect(
    told(
      text("1. Cena", "Cena je pevná.", "2. Rozhodci", "Rozhodne rozhodce."),
      text("1. Cena", "Cena je pevná."),
    ).sections,
  ).toEqual([["2. Rozhodci", "removed", 1]]);
});

test("one word replaced throughout is one line, whatever its ending", () => {
  const clause = (party: string, partyTo: string, days: number) =>
    Array.from({ length: 6 }, (_, index) => [
      `${index + 1}. Závazek`,
      `${party} dodá zboží a ${partyTo} náleží cena do ${index === 3 ? days : 10} dnů.`,
    ]).flat();
  expect(
    told(
      clause("Dodavatel", "Dodavateli", 10).join("\n"),
      clause("Prodávající", "Prodávajícímu", 30).join("\n"),
    ),
  ).toEqual({
    repeated: [
      {
        from: "Dodavatel",
        to: "Prodávající",
        count: 12,
        others: [{ from: "Dodavateli", to: "Prodávajícímu" }],
      },
    ],
    sectionCount: 6,
    sections: [["4. Závazek", "edited", 1]],
  });
});

test("a long document is counted to its end", () => {
  const document = (first: number) =>
    Array.from({ length: 400 }, (_, index) => [
      `${index + 1}. Oddíl`,
      `${"Strany se dohodly na plnění podle této smlouvy. ".repeat(8)}Hodnota je ${first + index}.`,
    ])
      .flat()
      .join("\n");
  const { changedCount, sectionCount } = buildVersionChanges(
    paragraphs(document(1000)),
    paragraphs(document(5000)),
  );
  expect(sectionCount).toBe(400);
  expect(changedCount).toBe(400);
});

test("the same text has no changes", () => {
  expect(told("1. Cena\nStejné.", "1. Cena\nStejné.").sections).toEqual([]);
});

test("headings Word numbers itself are found by their look", () => {
  const contract = (
    days: string,
    added: { text: string; bold?: boolean }[] = [],
  ) => [
    { text: "Dodací lhůta", bold: true },
    { text: `Lhůta je ${days} dnů.` },
    ...added,
    { text: "Cena", style: "Heading1" },
    { text: "Cena je pevná." },
  ];
  const { sections, sectionCount } = buildVersionChanges(
    contract("14"),
    contract("21", [
      { text: "Mlčenlivost", bold: true },
      { text: "Strany zachovají tajemství." },
    ]),
  );
  expect(sectionCount).toBe(3);
  expect(sections.map(({ heading, status }) => [heading, status])).toEqual([
    ["Dodací lhůta", "edited"],
    ["Mlčenlivost", "added"],
  ]);
});

test("moved numbering of paragraphs is no edit", () => {
  expect(
    told(
      text(
        "1. Audit",
        "1.1 Jednou ročně.",
        "2. Cena",
        "2.1 Pevná.",
        "(a) Ano.",
      ),
      text("1. Cena", "1.1 Pevná.", "(b) Ano."),
    ).sections,
  ).toEqual([["1. Audit", "removed", 1]]);
});

test("the same words added throughout are one line, whole phrases included", () => {
  const contract = (how: string, when: string) =>
    Array.from({ length: 5 }, (_, index) => [
      `${index + 1}. Oznámení`,
      `Strana to oznámí${how}.`,
      `Vadu odstraní ${when}, nejpozději však včas.`,
    ])
      .flat()
      .join("\n");
  expect(
    told(
      contract("", "bez zbytečného odkladu"),
      contract(" také elektronicky", "do 5 pracovních dnů"),
    ),
  ).toEqual({
    repeated: [
      { from: "", to: "také elektronicky", count: 5, others: [] },
      {
        from: "bez zbytečného odkladu",
        to: "do 5 pracovních dnů",
        count: 5,
        others: [],
      },
    ],
    sectionCount: 5,
    sections: [],
  });
});

test("a clause that moved is told as moved, not as removed and new", () => {
  expect(
    told(
      text("1. Audit", "Jednou ročně.", "2. Cena", "Pevná.", "3. Doba", "Rok."),
      text("1. Cena", "Pevná.", "2. Doba", "Rok.", "3. Audit", "Jednou ročně."),
    ).sections,
  ).toEqual([["3. Audit", "moved", 0]]);
});

test("a renamed clause keeps its text and tells its new name", () => {
  expect(
    told(
      text("1. Cena", "Cena je pevná a konečná.", "2. Doba", "Rok."),
      text("1. Kupní cena", "Cena je pevná a konečná.", "2. Doba", "Rok."),
    ).sections,
  ).toEqual([["1. Kupní cena", "edited", 1]]);
});

test("a text without headings is told by paragraph", () => {
  const { changedCount, sections, unit } = buildVersionChanges(
    paragraphs(text("Cena je 100 Kč.", "Beze změny.", "Lhůta je 14 dnů.")),
    paragraphs(text("Cena je 200 Kč.", "Beze změny.", "Lhůta je 21 dnů.")),
  );
  expect([unit, changedCount, sections.map(({ kind }) => kind)]).toEqual([
    "paragraph",
    2,
    ["figure", "figure"],
  ]);
});

test("the answer stays small however much changed, and counts it all", () => {
  const document = (word: string) =>
    Array.from({ length: 3000 }, (_, index) => [
      `${index + 1}. Oddíl ${index}`,
      `${word} ${index} ${"dlouhý text ".repeat(200)}`,
    ]).flat();
  const before = paragraphs(document("Původní").join("\n"));
  const after = paragraphs(
    document("x")
      .map((line, index) => line.replace("x", () => `Nový${index}`))
      .join("\n"),
  );
  const changes = buildVersionChanges(before, after);
  expect(changes.changedCount).toBe(3000);
  expect(JSON.stringify(changes).length).toBeLessThan(600_000);
  expect(readVersionChangeSection(before, after, 2999)).not.toBeNull();
  expect(readVersionChangeSection(before, after, 9999)).toBeNull();
});

test("the change itself is shown, not the editor's note about it", () => {
  const { sections } = buildVersionChanges(
    paragraphs(
      text(
        "1. Parking",
        "A secured station is open.",
        "2. Receipt",
        "Keep it.",
      ),
    ),
    paragraphs(
      text(
        "1. Parking",
        "A paid station is open.",
        "[Rule 1 amended in Gazette 5 Nov 2013 p. 4946.]",
        "2. Receipt",
        "Keep it.",
      ),
    ),
  );
  expect(sections).toMatchObject([{ heading: "1. Parking", kind: "wording" }]);
  expect(
    sections
      .at(0)
      ?.excerpt.map(({ text: run }) => run)
      .join(""),
  ).toContain("secured");
});

test("a note in brackets is no heading", () => {
  const { sections } = buildVersionChanges(
    paragraphs(
      text(
        "1. Fees",
        "[Heading inserted 2015]",
        "The fee is 42 euros.",
        "2. End",
        "Done.",
      ),
    ),
    paragraphs(
      text(
        "1. Fees",
        "[Heading inserted 2016]",
        "The fee is 43 euros.",
        "2. End",
        "Done.",
      ),
    ),
  );
  expect(sections).toMatchObject([{ heading: "1. Fees", kind: "figure" }]);
});

test("a new sentence that holds a number is no changed figure", () => {
  const { sections } = buildVersionChanges(
    paragraphs(text("1. Burns", "The injury is covered.", "2. End", "Done.")),
    paragraphs(
      text(
        "1. Burns",
        "The injury is covered.",
        "It must occur after 1 July 2024.",
        "2. End",
        "Done.",
      ),
    ),
  );
  expect(sections).toMatchObject([{ heading: "1. Burns", kind: "wording" }]);
});

test("a lone word added in many clauses is told in each of them", () => {
  const clauses = Array.from({ length: 6 }, (_, at) => `${at + 1}. Clause`);
  const { repeated, changedCount } = buildVersionChanges(
    paragraphs(
      text(...clauses.flatMap((name, at) => [name, `Condition ${at} is met;`])),
    ),
    paragraphs(
      text(
        ...clauses.flatMap((name, at) => [name, `Condition ${at} is met; or`]),
      ),
    ),
  );
  expect(repeated).toEqual([]);
  expect(changedCount).toBe(6);
});

test("a table row is read by its cells and is no heading", () => {
  const row = (price: string) => ({
    text: `| 3. Change of ownership | $${price} |`,
    tableRow: { kind: "cells" },
  });
  const { sections } = buildVersionChanges(
    [
      ...paragraphs(text("1. Fees")),
      row("307.50"),
      ...paragraphs(text("2. End", "Done.")),
    ],
    [
      ...paragraphs(text("1. Fees")),
      row("313.10"),
      ...paragraphs(text("2. End", "Done.")),
    ],
  );
  expect(sections).toMatchObject([{ heading: "1. Fees", kind: "figure" }]);
  expect(JSON.stringify(sections)).not.toContain("|");
});

test("the same number in other words is no changed figure", () => {
  const { sections } = buildVersionChanges(
    paragraphs(text("1. Fees", "See the 1st column.", "2. End", "Done.")),
    paragraphs(text("1. Fees", "See column 1.", "2. End", "Done.")),
  );
  expect(sections).toMatchObject([{ heading: "1. Fees", kind: "wording" }]);
});

test.each([
  ["due by 24 July 2015 at noon", "due by 16 September 2016 at noon", "figure"],
  [
    "within thirty (30) days of it",
    "within forty-five (45) days of it",
    "figure",
  ],
  [
    "a term used in Schedule 2 that is also used in the list",
    "a term used in column 1 of an item of the list",
    "wording",
  ],
])("%p to %p is told as a change of %s", (from, to, kind) => {
  const { sections } = buildVersionChanges(
    paragraphs(text("1. Terms", from, "2. End", "Done.")),
    paragraphs(text("1. Terms", to, "2. End", "Done.")),
  );
  expect(sections).toMatchObject([{ heading: "1. Terms", kind }]);
});

const clausesOf = (texts: readonly string[]) =>
  texts.map((line) => ({ text: line, source: "body" }));

test("each change names its own paragraph of this version", () => {
  const before = clausesOf([
    "1. Předmět",
    "Zboží se dodá do skladu.",
    "2. Cena",
    "Cena činí 10 000 Kč.",
    "3. Záruka",
    "Záruka trvá 12 měsíců.",
    "4. Doručování",
    "Zboží se dodá do skladu.",
  ]);
  const after = clausesOf([
    "1. Předmět",
    "Zboží se dodá do skladu.",
    "2. Cena",
    "Cena činí 12 000 Kč.",
    "3. Doručování",
    "Zboží se dodá do skladu.",
    "Náklady nese prodávající.",
    "4. Mlčenlivost",
    "Strany zachovají mlčenlivost.",
  ]);
  const { sections } = buildVersionChanges(before, after);
  const shown = sections.map(({ heading, place, status }) => [
    status,
    heading,
    place === null
      ? null
      : after.indexOf(
          blockAtPlace(after, place)?.block ?? panic("No such paragraph"),
        ),
  ]);
  expect(shown).toEqual([
    ["edited", "2. Cena", 3],
    // What stood before the dropped clause.
    ["removed", "3. Záruka", 3],
    ["edited", "3. Doručování", 6],
    ["added", "4. Mlčenlivost", 8],
  ]);
});

/** The first clause the overview lists, opened. */
const openedClause = (
  ...versions: [
    was: Parameters<typeof buildVersionChanges>[0],
    is: Parameters<typeof buildVersionChanges>[1],
  ]
): ReturnType<typeof readVersionChangeSection> => {
  const { sections, unit } = buildVersionChanges(...versions);
  expect(unit).toBe("clause");
  return readVersionChangeSection(...versions, sections.at(0)?.index ?? -1);
};

test("each paragraph of an opened change names its own place", () => {
  const before = clausesOf([
    "1. Cena",
    "A b c d.",
    "Zruší se.",
    "Zůstává.",
    "E f g h.",
    "2. Záruka",
    "Platí.",
  ]);
  const after = clausesOf([
    "1. Cena",
    "A b c x.",
    "Zůstává.",
    "Nový.",
    "E f g y.",
    "2. Záruka",
    "Platí.",
  ]);
  const section = openedClause(before, after);
  expect(
    section?.paragraphs.map(({ place, runs }) => [
      runs.map(({ kind, text: run }) => (kind === "same" ? "" : run)).join(""),
      place === null
        ? null
        : after.indexOf(
            blockAtPlace(after, place)?.block ?? panic("No such paragraph"),
          ),
    ]),
  ).toEqual([
    ["dx", 1],
    ["Zruší se.", 1],
    ["Nový.", 3],
    ["hy", 4],
  ]);
});

test("an opened clause shows each paragraph with its number", () => {
  const before = clausesOf([
    "1. Cena",
    "(1) Cena je stálá.",
    "(2) Lhůta je 14 dnů.",
    "(a) Zruší se.",
    "(b) Zůstává.",
    "2. Záruka",
    "Platí.",
  ]);
  const after = clausesOf([
    "1. Cena",
    "(1) Cena je stálá.",
    "(1a) Nový.",
    "(2) Lhůta je 30 dnů.",
    "(a) Zůstává.",
    "2. Záruka",
    "Platí.",
  ]);
  expect(
    openedClause(before, after)?.paragraphs.map(({ runs }) =>
      runs.map(({ kind, text: run }) => `${kind}:${run}`).join("|"),
    ),
  ).toEqual([
    "ins:(1a) Nový.",
    "same:(2) |same:Lhůta je |del:14|ins:30|same: dnů.",
    "del:(a) Zruší se.",
  ]);
});

describe("minor edits", () => {
  const kindOf = (was: string, is: string) =>
    buildVersionChanges(
      paragraphs(text("1. Cena", was, "2. Lhůta", "Platí.")),
      paragraphs(text("1. Cena", is, "2. Lhůta", "Platí.")),
    ).sections.map(({ kind }) => kind);

  test.each([
    ["a comma", "Cena je stálá a pevná.", "Cena je stálá, a pevná."],
    ["a full stop", "Cena je stálá", "Cena je stálá."],
    [
      "quotation marks",
      'Dále jen "Cena" bez daně.',
      "Dále jen „Cena“ bez daně.",
    ],
  ])("%s is one", (_, was, is) => {
    expect(kindOf(was, is)).toEqual(["minor"]);
  });

  test.each([
    ["a moved decimal comma", "Cena je 1,000 Kč.", "Cena je 10,00 Kč."],
    ["a minus", "Úprava je 5 %.", "Úprava je -5 %."],
    ["a currency", "Cena je 100 $.", "Cena je 100 €."],
    [
      "a defined term",
      "Platí Kupující dle smlouvy.",
      "Platí kupující dle smlouvy.",
    ],
    ["a bracketed clause", "Cena je stálá.", "Cena je stálá. [Cena roste.]"],
  ])("%s is none", (_, was, is) => {
    expect(kindOf(was, is)).not.toContain("minor");
  });
});

test("the page header and footer stand apart from the clauses", () => {
  const version = (day: string) => [
    { text: `Smlouva ${day}`, source: "header" },
    { text: "1. Cena", source: "body" },
    { text: `Platí od ${day}.`, source: "body" },
    { text: "2. Záruka", source: "body" },
    { text: "Platí.", source: "body" },
    { text: `Strana 1 Verze ${day}`, source: "footer" },
  ];
  const before = version("1. ledna");
  const after = version("2. ledna");
  const changes = buildVersionChanges(before, after);
  expect(changes.changedCount).toBe(1);
  expect(changes.sectionCount).toBe(2);
  expect(
    changes.sections.map(({ area, heading, kind, place }) => [
      area,
      heading,
      kind,
      place === null ? null : blockAtPlace(after, place)?.block.text,
    ]),
  ).toEqual([
    ["body", "1. Cena", "figure", "Platí od 2. ledna."],
    ["margins", null, "minor", null],
  ]);
  const margins = changes.sections.at(-1);
  expect(
    readVersionChangeSection(before, after, margins?.index ?? -1)
      ?.paragraphCount,
  ).toBe(2);
});
