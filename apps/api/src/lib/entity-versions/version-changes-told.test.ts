import { expect, test } from "bun:test";

import {
  buildVersionChanges,
  NOTE_SOURCE,
  readVersionChangeSection,
} from "./version-changes";

type Source = Parameters<typeof buildVersionChanges>[0][number];

const lines = (...texts: string[]): Source[] =>
  texts.map((text) => ({ text, source: "body" }));

const row = (...cells: string[]): Source => ({
  text: `| ${cells.join(" | ")} |`,
  source: "body",
  tableRow: {
    kind: "cells",
    cells: cells.map((text) => ({
      paragraphs: text === "" ? [] : [{ text }],
    })),
  },
});

/** Every change as its section, opened, shows it. */
const shownChanges = (was: readonly Source[], is: readonly Source[]) =>
  buildVersionChanges(was, is).sections.flatMap(({ index }) =>
    (readVersionChangeSection(was, is, index)?.paragraphs ?? []).map(
      ({ runs }) =>
        runs
          .map(({ kind, text }) => {
            if (kind === "same") {
              return text;
            }
            return kind === "del" ? `[-${text}-]` : `[+${text}+]`;
          })
          .join(""),
    ),
  );

const inClauses = (...body: Source[]): Source[] => [
  ...lines("1. Cena"),
  ...body,
  ...lines("2. Doba", "Smlouva trvá rok."),
];

test.each([
  ["a date", "1.1.2025 nabývá účinnosti.", "1.7.2025 nabývá účinnosti."],
  [
    "a day",
    "1. ledna 2025 nabývá účinnosti.",
    "31. ledna 2025 nabývá účinnosti.",
  ],
  [
    "a spaced date",
    "5. 5. 2025 nabývá účinnosti.",
    "6. 5. 2025 nabývá účinnosti.",
  ],
  ["a rate", "1.5 % of the price is due.", "2.5 % of the price is due."],
  ["a factor", "1.5 times the fee is due.", "2.5 times the fee is due."],
  ["a sum", "1.500 Kč se platí předem.", "2.500 Kč se platí předem."],
  [
    "a reference",
    "Section 5.2 applies to delays.",
    "Section 7.2 applies to delays.",
  ],
  ["an initial", "V. Dvořák podepíše.", "I. Dvořák podepíše."],
])("%s that starts a paragraph is told", (_, was, is) => {
  const before = inClauses(...lines(was));
  const after = inClauses(...lines(is));
  expect(buildVersionChanges(before, after).changedCount).toBe(1);
  expect(shownChanges(before, after)).toHaveLength(1);
});

test("a day in a list of days is told", () => {
  const before = inClauses(
    ...lines("1. ledna 2025 záloha.", "2. ledna 2025 doplatek."),
  );
  const after = inClauses(
    ...lines("2. ledna 2025 záloha.", "3. ledna 2025 doplatek."),
  );
  expect(shownChanges(before, after)).toHaveLength(2);
});

test("a figure in the first cell of a row is told", () => {
  expect(
    shownChanges(
      inClauses(row("24.50", "per hour")),
      inClauses(row("42.50", "per hour")),
    ),
  ).toEqual(["[-24-][+42+].50 · per hour"]);
});

test("numbers that only moved are no change, at any depth", () => {
  const before = lines(
    "1. Cena",
    "1.1 Cena je pevná.",
    "1.2 Platí se předem.",
    "2. Lhůta",
    "2.1 Lhůta běží.",
    "2.2 Lhůta končí.",
    "g) písmeno g",
    "h) písmeno h",
    "i) písmeno i",
  );
  const after = lines(
    "1. Cena",
    "1.1 Cena zahrnuje daň.",
    "1.2 Cena je pevná.",
    "1.3 Platí se předem.",
    "2. Záruka",
    "2.1 Záruka trvá rok.",
    "3. Lhůta",
    "3.1 Lhůta běží.",
    "3.2 Lhůta končí.",
    "g) písmeno nové",
    "h) písmeno g",
    "ch) písmeno h",
    "i) písmeno i",
  );
  expect(shownChanges(before, after)).toEqual([
    "[+1.1 Cena zahrnuje daň.+]",
    "[+2.1 Záruka trvá rok.+]",
    "[+g) písmeno nové+]",
  ]);
});

test("typed numbers that came or went are told once, as minor", () => {
  const typed = lines(
    "1. Cena",
    "(1) Cena je pevná.",
    "(2) Platí se předem.",
    "2. Doba",
    "Smlouva trvá rok.",
  );
  const automatic = typed.map(({ text }) => ({
    text: text.replace(/^(?:\d\.|\(\d\)) /u, ""),
    ...(/^\d\./u.test(text) ? { bold: true } : {}),
  }));
  for (const [was, is, sign] of [
    [typed, automatic, "-"],
    [automatic, typed, "+"],
  ] as const) {
    const { changedCount, sections } = buildVersionChanges(was, is);
    expect(changedCount).toBe(0);
    expect(sections).toMatchObject([
      { area: "numbers", heading: null, kind: "minor", edits: 4 },
    ]);
    expect(sections.at(0)?.place).not.toBeNull();
    expect(shownChanges(was, is)).toEqual([
      `[${sign}1. ${sign}]Cena`,
      `[${sign}(1) ${sign}]Cena je pevná.`,
      `[${sign}(2) ${sign}]Platí se předem.`,
      `[${sign}2. ${sign}]Doba`,
    ]);
  }
});

test.each([
  ["1.1 times the fee is due.", "2.1 times the fee is due."],
  ["Section 1.1 applies to delays.", "Section 2.1 applies to delays."],
  [
    "1.0 times the annual fee is the cap.",
    "1.1 times the annual fee is the cap.",
  ],
  ["2.1 times the fee is due.", "2.2 times the fee is due."],
  ["1. patro je pronajato.", "2. patro je pronajato."],
  ["(1) measure is due.", "(2) measure is due."],
  [
    "15. den každého měsíce je dnem splatnosti.",
    "25. den každého měsíce je dnem splatnosti.",
  ],
])("one line is no series: %s", (was, is) => {
  for (const clause of ["1. Price", "2. Price"]) {
    const document = (text: string) =>
      lines(
        ...(clause === "1. Price" ? [] : ["1. Scope", "All goods."]),
        clause,
        text,
        clause === "1. Price" ? "2. Term" : "3. Term",
        "One year.",
      );
    expect(
      buildVersionChanges(document(was), document(is)).sections,
    ).toMatchObject([{ heading: clause, kind: "figure" }]);
  }
});

test("a moved payment day is not hidden by a comma beside it", () => {
  const document = (day: number, comma: string) =>
    inClauses(
      ...lines(
        `Cena je splatná měsíčně${comma} a to převodem.`,
        `${day}. den každého měsíce je dnem splatnosti.`,
      ),
    );
  const { sections } = buildVersionChanges(document(15, ""), document(25, ","));
  expect(sections).toMatchObject([
    {
      kind: "figure",
      excerpt: [
        { kind: "del", text: "15. " },
        { kind: "ins", text: "25. " },
        { kind: "same" },
      ],
    },
  ]);
});

test("references that start neighbouring lines are told", () => {
  const document = (first: number) =>
    inClauses(
      ...lines(
        ...[0, 1, 2].map((at) => `Section ${first}.${at + 1} applies here.`),
      ),
    );
  expect(shownChanges(document(1), document(2))).toHaveLength(3);
});

test("a gap in the numbers of clauses does not tell each clause after it", () => {
  const document =
    (...numbers: number[]) =>
    (added: boolean) =>
      lines(
        ...numbers.flatMap((number, at) => [
          `${number}. Oddíl ${added && at === 1 ? "nový" : LETTERS.charAt(at - (added && at > 1 ? 1 : 0))}`,
          "Text oddílu.",
        ]),
      );
  const sections = buildVersionChanges(
    document(1, 2, 3, 5, 6, 7)(false),
    document(1, 2, 3, 4, 6, 7, 8)(true),
  ).sections;
  expect(sections).toMatchObject([
    { heading: "2. Oddíl nový", status: "added" },
  ]);
});

const contractOf = (pairs: readonly (readonly [string, number])[]) =>
  pairs
    .flatMap(([word, count]) => Array.from({ length: count }, () => word))
    .flatMap((word, at) =>
      lines(`${at + 1}. Oddíl ${at}`, `Zde je ${word} uveden.`),
    );

test.each([
  ["Licensor", "Licensee", "Licensee", "Licensor"],
  ["Employer", "Buyer", "Employee", "Buyer"],
  ["thirty", "forty", "thirteen", "forty"],
  ["Provider", "Supplier", "provision", "supply"],
  ["seven", "eight", "seventy", "eighty"],
  ["Assignor", "Seller", "Assignee", "Seller"],
])("%s to %s is not %s to %s", (from, to, otherFrom, otherTo) => {
  const { changedCount, repeated } = buildVersionChanges(
    contractOf([
      [from, 3],
      [otherFrom, 2],
    ]),
    contractOf([
      [to, 3],
      [otherTo, 2],
    ]),
  );
  expect(repeated).toEqual([]);
  expect(changedCount).toBe(5);
});

test.each([
  ["Provider", "Supplier", "Providers", "Suppliers"],
  ["Odběratel", "Zákazník", "Odběratelem", "Zákazníkem"],
  ["smlouva", "dohoda", "smlouvy", "dohody"],
])("%s to %s is also %s to %s", (from, to, otherFrom, otherTo) => {
  const { changedCount, repeated } = buildVersionChanges(
    contractOf([
      [from, 3],
      [otherFrom, 2],
    ]),
    contractOf([
      [to, 3],
      [otherTo, 2],
    ]),
  );
  expect(repeated).toEqual([
    { from, to, count: 5, others: [{ from: otherFrom, to: otherTo }] },
  ]);
  expect(changedCount).toBe(0);
});

test("a replacement and its opposite are told apart", () => {
  const { changedCount, repeated } = buildVersionChanges(
    contractOf([
      ["services", 5],
      ["Services", 1],
    ]),
    contractOf([
      ["Services", 5],
      ["services", 1],
    ]),
  );
  expect(repeated).toEqual([
    { from: "services", to: "Services", count: 5, others: [] },
  ]);
  expect(changedCount).toBe(1);
});

test("a word told with another is named, the most frequent first", () => {
  const { repeated } = buildVersionChanges(
    contractOf([
      ["nájem", 2],
      ["nájmem", 1],
      ["nájemce", 2],
      ["Nájem", 3],
    ]),
    contractOf([
      ["pacht", 2],
      ["pachtem", 1],
      ["pachtýř", 2],
      ["Pacht", 3],
    ]),
  );
  expect(repeated).toEqual([
    {
      from: "nájem",
      to: "pacht",
      count: 7,
      others: [
        { from: "Nájem", to: "Pacht" },
        { from: "nájemce", to: "pachtýř" },
      ],
    },
  ]);
});

test.each([
  ["(1) ", "(2) ", "(5) "],
  ["1. ", "2. ", "5. "],
  ["1) ", "2) ", "5) "],
  ["(a) ", "(b) ", "(e) "],
])(
  "the label %s of a paragraph that moved up is minor",
  (first, second, far) => {
    const before = inClauses(
      ...lines(`${first}The cap is EUR 100.`, `${second}Buyer pays all costs.`),
    );
    const after = inClauses(...lines(`${first}Buyer pays all costs.`));
    const [section] = buildVersionChanges(before, after).sections;
    expect(section).toMatchObject({
      kind: "wording",
      excerpt: [{ kind: "del", text: "The cap is EUR 100." }],
    });
    const relabelled = buildVersionChanges(
      inClauses(...lines(`${first}Seller pays.`, `${second}Buyer pays.`)),
      inClauses(...lines(`${first}Seller pays.`, `${far}Buyer pays.`)),
    ).sections;
    expect(relabelled).toMatchObject([{ kind: "minor", edits: 1 }]);
  },
);

test("a replacement made throughout is still told in a note and a header", () => {
  const document = (party: string): Source[] => [
    ...contractOf([[party, 6]]),
    { text: `${party} pays.`, source: NOTE_SOURCE },
    { text: `${party} draft`, source: "header" },
  ];
  const { repeated, sections } = buildVersionChanges(
    document("Seller"),
    document("Purchaser"),
  );
  expect(repeated).toEqual([
    { from: "Seller", to: "Purchaser", count: 6, others: [] },
  ]);
  expect(sections).toMatchObject([
    { area: "margins", edits: 1 },
    { area: "notes", edits: 1 },
  ]);
});

test("a figure of a bracketed term is no part of a note", () => {
  const kindOf = (was: string, is: string) =>
    buildVersionChanges(
      inClauses(...lines(was)),
      inClauses(...lines(is)),
    ).sections.at(0)?.kind;
  expect(
    kindOf(
      "[Smlouvu lze změnit do 30 dnů.]",
      "[Smlouvu lze změnit do 60 dnů.]",
    ),
  ).toBe("figure");
  expect(
    kindOf("[Rule 4 amended 1 mars 2013.]", "[Rule 5 amended 2 mars 2014.]"),
  ).toBe("wording");
  expect(
    kindOf(
      "[Amended by No. 2 s. 16; No. 35 of 2010.]",
      "[Amended by No. 2 Sch. 3 cl. 39; No. 35 of 2010.]",
    ),
  ).toBe("wording");
});

test("a clause under a number no order explains is told", () => {
  expect(
    shownChanges(
      lines("1. Cena", "Cena je pevná.", "2. Doba", "Rok."),
      lines("1. Cena", "Cena je pevná.", "7. Doba", "Rok."),
    ),
  ).toEqual(["[-2. -][+7. +]Doba"]);
});

test("a mark that moves to another column is told", () => {
  const before = inClauses(
    row("Duty", "Seller", "Buyer"),
    row("Insurance", "X", ""),
  );
  const after = inClauses(
    row("Duty", "Seller", "Buyer"),
    row("Insurance", "", "X"),
  );
  expect(shownChanges(before, after)).toEqual(["Insurance · [+· +]X"]);
});

test("a lone heading is told like any other paragraph", () => {
  const price = (amount: string) => [
    { text: "Platí se předem." },
    { text: `Cena ${amount} Kč`, bold: true },
  ];
  const before = price("100 000");
  const after = price("900 000");
  const { sections, unit } = buildVersionChanges(before, after);
  expect(unit).toBe("paragraph");
  expect(sections).toMatchObject([{ kind: "figure" }]);
  expect(shownChanges(before, after)).toEqual(["Cena [-100-][+900+] 000 Kč"]);
  expect(
    shownChanges(
      lines("Platí se předem."),
      lines("Platí se předem.", "2. Smluvní pokuta činí 5 000 Kč"),
    ),
  ).toEqual(["[+2. Smluvní pokuta činí 5 000 Kč+]"]);
});

test.each([
  [
    "a tenfold rate",
    "Interest accrues at .5% a month.",
    "Interest accrues at 5% a month.",
  ],
  ["a rate without its point", "Úrok je .5 % ročně.", "Úrok je 5 % ročně."],
  ["a sign apart from its number", "Úprava je 5 %.", "Úprava je - 5 %."],
  ["a sign on its number", "Úprava je 5 %.", "Úprava je -5 %."],
])("%s is another figure", (_, was, is) => {
  expect(
    buildVersionChanges(inClauses(...lines(was)), inClauses(...lines(is)))
      .sections,
  ).toMatchObject([{ heading: "1. Cena", kind: "figure" }]);
});

test("spaces alone are told, and are minor", () => {
  expect(
    buildVersionChanges(
      inClauses(...lines("Sleva je 5 %.")),
      inClauses(...lines("Sleva je 5%.")),
    ).sections,
  ).toMatchObject([{ kind: "minor", edits: 1 }]);
});

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

test("a replacement beyond the listed ones is told by its clauses", () => {
  // 25 replacements, each made in five clauses of its own.
  const document = (version: "old" | "new") =>
    Array.from({ length: 125 }, (_, index) => {
      const letter = LETTERS[Math.floor(index / 5)] ?? "";
      const word =
        version === "old" ? `${letter}${letter}old` : `${letter}${letter}new`;
      return lines(
        `${index + 1}. Clause ${index}`,
        `The ${word} stays on shelf ${index}.`,
      );
    }).flat();
  const { changedCount, repeated } = buildVersionChanges(
    document("old"),
    document("new"),
  );
  expect(repeated).toHaveLength(20);
  expect(changedCount).toBe(25);
});

test("never more changed clauses than clauses", () => {
  const { changedCount, sectionCount } = buildVersionChanges(
    lines("Smlouva A", "1. Cena", "Cena 1.", "2. Doba", "Doba 1."),
    lines("Smlouva B", "1. Cena", "Cena 2.", "2. Doba", "Doba 2."),
  );
  expect([changedCount, sectionCount]).toEqual([3, 3]);
  const short = buildVersionChanges(
    lines("První věta.", "Druhá věta.", "Třetí věta."),
    lines("Úplně jiný text."),
  );
  expect(short.changedCount).toBeLessThanOrEqual(short.sectionCount);
});

test("the lines only a Markdown table needs are no text", () => {
  const scaffold = (text: string, kind: string): Source => ({
    text,
    source: "body",
    tableRow: { kind },
  });
  expect(
    shownChanges(
      inClauses(...lines("Ceník:")),
      inClauses(
        ...lines("Ceník:"),
        scaffold("|  |  |", "syntheticHeader"),
        scaffold("| --- | --- |", "delimiter"),
        row("Hodina", "900 Kč"),
      ),
    ),
  ).toEqual(["[+Hodina · 900 Kč+]"]);
});

test("a heading put into a clause leaves the text below it unchanged", () => {
  const before = lines(
    "1. Cena",
    "Cena je pevná.",
    "Platí se předem.",
    "Pokuta činí 100 Kč.",
    "2. Doba",
    "Rok.",
  );
  const after = lines(
    "1. Cena",
    "Cena je pevná.",
    "2. Platba",
    "Platí se předem.",
    "Pokuta činí 100 Kč.",
    "3. Doba",
    "Rok.",
  );
  const told = (was: Source[], is: Source[]) =>
    buildVersionChanges(was, is).sections.map(({ edits, heading, status }) => [
      heading,
      status,
      edits,
    ]);
  expect(told(before, after)).toEqual([["2. Platba", "added", 0]]);
  expect(told(after, before)).toEqual([["2. Platba", "removed", 0]]);
});

test.each(["berschrift1", "Titre1", "Ttulo2", "Nagwek1", "Rubrik1", "1"])(
  "a clause name in the style %s is one",
  (style) => {
    const contract = (days: number) => [
      { text: "Gegenstand", style },
      { text: "Der Verkäufer liefert." },
      { text: "Fristen", style },
      { text: `Die Frist beträgt ${days} Tage.` },
    ];
    expect(
      buildVersionChanges(contract(14), contract(21)).sections,
    ).toMatchObject([{ heading: "Fristen", kind: "figure" }]);
  },
);

test("a term in brackets is no editor's note", () => {
  expect(
    buildVersionChanges(
      inClauses(...lines("[The cap is EUR 1,000,000.]", "A paid station.")),
      inClauses(...lines("[The cap is EUR 2,000,000.]", "An open station.")),
    ).sections,
  ).toMatchObject([{ kind: "figure" }]);
});

test("notes stand apart, and notes that could not be read are still told", () => {
  const note = (text: string): Source => ({ text, source: NOTE_SOURCE });
  const body = inClauses(...lines("Cena je pevná."));
  const before = [...body, note("The cap is EUR 100.")];
  const after = [...body, note("The cap is EUR 900.")];
  const { changedCount, sections } = buildVersionChanges(before, after);
  expect(changedCount).toBe(0);
  expect(sections).toMatchObject([
    { area: "notes", heading: null, kind: "figure", edits: 1, place: null },
  ]);
  expect(shownChanges(before, after)).toEqual([
    "The cap is EUR [-100-][+900+].",
  ]);
  const unread = buildVersionChanges(body, body, { notes: "unread" });
  expect(unread.sections).toMatchObject([
    { area: "notes", heading: null, edits: 0, excerpt: [] },
  ]);
  expect(
    readVersionChangeSection(body, body, unread.sections.at(0)?.index ?? -1),
  ).toEqual({
    paragraphs: [],
    paragraphCount: 0,
  });
});

test("a paragraph with twins says how many there are", () => {
  const before = inClauses(...lines("Platí.", "Cena je 1.", "Platí."));
  const after = inClauses(...lines("Platí.", "Platí.", "Platí."));
  expect(buildVersionChanges(before, after).sections).toMatchObject([
    { place: { key: "Platí", twins: 3 } },
  ]);
});

test("work past its time stops, however large the document", () => {
  const document = (word: string) =>
    Array.from({ length: 5000 }, (_, index) => ({
      text: `${word} ${index} ${"text ".repeat(20)}`,
    }));
  let asked = 0;
  buildVersionChanges(document("old"), document("new"), {
    isOver: () => {
      asked += 1;
      return asked > 10;
    },
  });
  expect(asked).toBeGreaterThan(10);
  expect(asked).toBeLessThan(100);
});
