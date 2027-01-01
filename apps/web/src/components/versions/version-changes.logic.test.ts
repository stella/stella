import { expect, test } from "bun:test";

import type { ReviewDiffSegment } from "@stll/ui/review-diff-text";

import type { VersionDiffSegment } from "@/components/versions/version-list";

import { versionChanges } from "./version-changes.logic";

type Runs = Extract<VersionDiffSegment, { kind: "changed" }>["runs"];

const MARKS = {
  equal: (text: string) => text,
  delete: (text: string) => `[-${text}-]`,
  insert: (text: string) => `[+${text}+]`,
};
const read = (change: readonly ReviewDiffSegment[]) =>
  change.map(({ type, text }) => MARKS[type](text)).join("");
const changed = (runs: Runs) =>
  versionChanges([{ kind: "changed", runs }]).map(({ segments }) =>
    read(segments),
  );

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

test("unchanged context is never a change", () => {
  expect(
    versionChanges([
      { kind: "unchanged", text: "1. Subject" },
      { kind: "gap", text: "" },
    ]),
  ).toEqual([]);
});

test("a change names the clause heading right above it, and no other", () => {
  const edit = {
    kind: "changed",
    runs: [
      { kind: "del", text: "14" },
      { kind: "ins", text: "21" },
    ],
  } as const satisfies VersionDiffSegment;
  const headings = (text: string) =>
    versionChanges([
      { kind: "unchanged", text },
      { ...edit, runs: [...edit.runs] },
    ]).map(({ heading }) => heading);
  expect(headings("2. Dodací lhůta")).toEqual(["2. Dodací lhůta"]);
  expect(headings("6. Rozhodné právo\nSmlouva se řídí českým právem.")).toEqual(
    [null],
  );
});

test("a new clause brings its own heading", () => {
  expect(
    versionChanges([
      { kind: "added", text: "5. Odpovědnost\nOdpovědnost je omezena." },
    ]),
  ).toEqual([
    {
      heading: "5. Odpovědnost",
      segments: [{ type: "insert", text: "Odpovědnost je omezena." }],
    },
  ]);
});
