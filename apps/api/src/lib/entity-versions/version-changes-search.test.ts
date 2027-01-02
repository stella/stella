import { expect, test } from "bun:test";

import {
  buildVersionChanges,
  readVersionChangeSection,
  searchVersionChanges,
} from "./version-changes";

const lines = (...texts: string[]) => texts.map((text) => ({ text }));

const shown = (runs: readonly { text: string }[]) =>
  runs.map(({ text }) => text).join("");

const before = lines(
  "1. Řešení sporů",
  "Strany jednají dva týdny o smíru, který navrhne kterákoli z nich písemně a včas.",
  "Spory rozhodují obecné soudy.",
  "2. Záruka",
  "Záruka trvá rok a zaniká neodborným zásahem.",
  "3. Cena",
  "Cena je pevná.",
);
const after = lines(
  "1. Řešení sporů",
  "Strany jednají čtyři celé kalendářní měsíce o smíru, který navrhne kterákoli z nich písemně a včas.",
  "Spory rozhoduje rozhodčí soud.",
  "2. Záruka",
  "Záruka trvá rok.",
  "3. Cena",
  "Cena je pevná.",
);

test("finds a word of a clause's second edit and shows it", () => {
  const overview = buildVersionChanges(before, after).sections.at(0);
  expect(shown(overview?.excerpt ?? [])).not.toContain("rozhodčí");
  const { sectionCount, sections } = searchVersionChanges(
    before,
    after,
    "ROZHODCI",
  );
  expect(sectionCount).toBe(1);
  expect(sections).toMatchObject([{ heading: "1. Řešení sporů" }]);
  expect(shown(sections.at(0)?.excerpt ?? [])).toContain("rozhodčí");
});

test("finds a word only the old version held", () => {
  const { sections } = searchVersionChanges(before, after, "neodborným");
  expect(sections).toMatchObject([{ heading: "2. Záruka" }]);
  expect(
    sections
      .at(0)
      ?.excerpt.some(
        ({ kind, text }) => kind === "del" && text.includes("neodborným"),
      ),
  ).toBe(true);
});

test("finds a clause by its name, and nothing for words that did not change", () => {
  expect(searchVersionChanges(before, after, "reseni").sections).toMatchObject([
    { heading: "1. Řešení sporů" },
  ]);
  for (const query of ["pevná", "arbitrage", "...", " "]) {
    expect(searchVersionChanges(before, after, query)).toEqual({
      sections: [],
      sectionCount: 0,
      repeated: [],
    });
  }
});

test("finds a repeated replacement by any of its forms", () => {
  const contract = (who: string, whom: string) =>
    lines(
      ...Array.from({ length: 6 }, (_, index) => [
        `${index + 1}. Závazek`,
        `${who} dodá zboží a ${whom} náleží cena.`,
      ]).flat(),
    );
  const was = contract("Dodavatel", "Dodavateli");
  const is = contract("Prodávající", "Prodávajícímu");
  for (const query of ["dodavatel", "dodavateli", "prodavajicimu"]) {
    expect(searchVersionChanges(was, is, query)).toEqual({
      sections: [],
      sectionCount: 0,
      repeated: [
        {
          from: "Dodavatel",
          to: "Prodávající",
          count: 12,
          others: [{ from: "Dodavateli", to: "Prodávajícímu" }],
        },
      ],
    });
  }
});

test("finds clauses beyond those the overview lists, and opens them", () => {
  const document = (word: string) =>
    lines(
      ...Array.from({ length: 700 }, (_, index) => [
        `${index + 1}. Oddíl ${index}`,
        `Hodnota ${word}${index} platí.`,
      ]).flat(),
    );
  const was = document("a");
  const is = document("b");
  const overview = buildVersionChanges(was, is);
  const last = searchVersionChanges(was, is, "b699");
  const index = last.sections.at(0)?.index ?? -1;
  expect(overview.sections.some((section) => section.index === index)).toBe(
    false,
  );
  expect(
    shown(
      readVersionChangeSection(was, is, index)?.paragraphs.at(0)?.runs ?? [],
    ),
  ).toContain("b699");
  const many = searchVersionChanges(was, is, "hodnota");
  expect(many.sections).toHaveLength(100);
  expect(many.sectionCount).toBe(700);
});

test("shows the words around a hit in a long paragraph, not all of it", () => {
  const filler = "obecná ujednání trvají ".repeat(60);
  const { sections } = searchVersionChanges(
    lines(`Cena je 5. ${filler}Platí mlčenlivost. ${filler}`),
    lines(`Cena je 6. ${filler}Platí exkluzivita. ${filler}`),
    "exkluzivita",
  );
  const excerpt = shown(sections.at(0)?.excerpt ?? []);
  expect(excerpt).toContain("exkluzivita");
  expect(excerpt).toContain("mlčenlivost");
  expect(excerpt.length).toBeLessThan(400);
});
