import { expect, test } from "bun:test";

import type { ReviewDiffSegment } from "@stll/ui/review-diff-text";

import type { VersionDiffSegment } from "@/components/versions/version-list";

import {
  changesInParagraph,
  clauseRows,
  clausesAtAGlance,
  paragraphSegments,
} from "./version-changes.logic";
import type { VersionChangeSection } from "./version-changes.logic";

type Runs = Extract<VersionDiffSegment, { kind: "changed" }>["runs"];

const MARKS = {
  equal: (text: string) => text,
  delete: (text: string) => `[-${text}-]`,
  insert: (text: string) => `[+${text}+]`,
};
const read = (change: readonly ReviewDiffSegment[]) =>
  change.map(({ type, text }) => MARKS[type](text)).join("");
const changed = (runs: Runs) => changesInParagraph(runs).map(read);

test("an edit inside an amount shows both whole amounts", () => {
  expect(
    changed([
      { kind: "same", text: "Celková odpovědnost je omezena částkou " },
      { kind: "del", text: "2" },
      { kind: "ins", text: "5" },
      { kind: "same", text: " 000 000 Kč za kalendářní rok." },
    ]),
  ).toEqual([
    "… je omezena částkou [-2 000 000-] [+5 000 000+] Kč za kalendářní …",
  ]);
  expect(
    changed([
      { kind: "same", text: "a cap of 1," },
      { kind: "del", text: "500" },
      { kind: "ins", text: "750" },
      { kind: "same", text: ",000 euros" },
    ]),
  ).toEqual(["a cap of [-1,500,000-] [+1,750,000+] euros"]);
});

test("an edit behind the decimal comma shows both whole numbers", () => {
  expect(
    changed([
      { kind: "same", text: "smluvní pokutu 0," },
      { kind: "del", text: "1" },
      { kind: "ins", text: "05" },
      { kind: "same", text: " % z ceny" },
    ]),
  ).toEqual(["smluvní pokutu [-0,1-] [+0,05+] % z ceny"]);
  expect(
    changed([
      { kind: "same", text: "due in " },
      { kind: "del", text: "14" },
      { kind: "ins", text: "21" },
      { kind: "same", text: ". Then it ends." },
    ]),
  ).toEqual(["due in [-14-] [+21+]. Then it …"]);
});

test("a number that only stands before another number stays itself", () => {
  expect(
    changed([
      { kind: "same", text: "within " },
      { kind: "del", text: "14" },
      { kind: "ins", text: "21" },
      { kind: "same", text: " days" },
    ]),
  ).toEqual(["within [-14-] [+21+] days"]);
});

test("marked words carry no outer spaces", () => {
  expect(
    changed([
      { kind: "same", text: "Smlouva se řídí českým právem." },
      { kind: "ins", text: " Spory rozhodují české soudy." },
    ]),
  ).toEqual(["… řídí českým právem. [+Spory rozhodují české soudy.+]"]);
});

test("edits far apart are separate changes, close ones are one", () => {
  expect(
    changed([
      { kind: "del", text: "a" },
      { kind: "ins", text: "b" },
      { kind: "same", text: " near " },
      { kind: "del", text: "c" },
      { kind: "ins", text: "d" },
      { kind: "same", text: " one two three four five six " },
      { kind: "ins", text: "e" },
    ]),
  ).toEqual([
    "[-a-] [+b+] near [-c-] [+d+] one two three …",
    "… four five six [+e+]",
  ]);
});

const DAYS: Runs = [
  { kind: "same", text: "Lhůta je " },
  { kind: "del", text: "14" },
  { kind: "ins", text: "21" },
  { kind: "same", text: " dnů od potvrzení objednávky dodavatelem." },
];
const clause = (
  heading: string,
  kind: VersionChangeSection["kind"],
  edits = 1,
): VersionChangeSection => ({
  index: 0,
  area: "body",
  heading,
  status: "edited",
  kind,
  edits,
  excerpt: [],
  place: null,
});

test("an opened paragraph keeps all its words", () => {
  expect(read(paragraphSegments(DAYS))).toBe(
    "Lhůta je [-14-] [+21+] dnů od potvrzení objednávky dodavatelem.",
  );
});

test("a very long paragraph shows only the words around its edits", () => {
  const long = { kind: "same" as const, text: " slovo".repeat(400) };
  expect(read(paragraphSegments([long, ...DAYS, long])).length).toBeLessThan(
    120,
  );
});

test("a closed version shows whole clauses, then figures, in document order", () => {
  expect(
    clausesAtAGlance([
      clause("1. Oznámení", "wording", 40),
      clause("2. Lhůta", "figure"),
      clause("3. Jakost", "wording", 12),
      clause("4. Mlčenlivost", "clause"),
      clause("5. Audit", "clause"),
    ]).map(({ heading }) => heading),
  ).toEqual(["2. Lhůta", "4. Mlčenlivost", "5. Audit"]);
  const notes = { ...clause("Notes", "wording"), area: "notes" as const };
  expect(
    clausesAtAGlance([
      clause("1. Lhůta", "figure"),
      clause("2. Cena", "figure"),
      clause("3. Jakost", "figure"),
      clause("4. Audit", "wording"),
      notes,
    ]).map(({ heading }) => heading),
  ).toEqual(["1. Lhůta", "2. Cena", "3. Jakost", "Notes"]);
});

test("neighbours removed or added together take one row", () => {
  const neighbours = <Status extends string>(status: Status, count: number) =>
    Array.from({ length: count }, () => status);
  const sections = [
    ...neighbours("edited", 1),
    ...neighbours("removed", 3),
    ...neighbours("added", 2),
    ...neighbours("moved", 3),
  ].map((status, index) => ({
    ...clause(String(index), "clause"),
    index,
    status,
  }));
  const told = (given: typeof sections) =>
    clauseRows(given).map((row) =>
      row.type === "run"
        ? `${row.status} ${row.sections.length}`
        : row.section.heading,
    );
  expect(told(sections)).toEqual(["0", "removed 3", "4", "5", "6", "7", "8"]);
  // An unchanged clause between them parts the run.
  const apart = sections.map((section) =>
    section.index > 2 ? { ...section, index: section.index + 1 } : section,
  );
  expect(told(apart).slice(0, 4)).toEqual(["0", "1", "2", "3"]);
});
