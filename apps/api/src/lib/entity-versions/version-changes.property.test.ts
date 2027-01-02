import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  buildVersionChanges,
  readVersionChangeSection,
  searchVersionChanges,
} from "./version-changes";

type Source = Parameters<typeof buildVersionChanges>[0][number];

/** One paragraph of a generated document. `number` is what a list counts; all
 *  other digits are text. */
type Piece =
  | { type: "text"; text: string }
  | { type: "item"; text: string }
  | { type: "heading"; text: string }
  | { type: "row"; cells: string[] }
  | { type: "margin"; text: string };

const word = fc.constantFrom(
  "cena",
  "lhůta",
  "pokuta",
  "Buyer",
  "price",
  "nahradí",
  "škodu",
  "within",
);
const figure = fc.constantFrom("5", "50", ".5", "-5", "1.5", "1,000", "10 000");
/** Openings that look like a number of a list and are none. */
const opening = fc.constantFrom(
  "",
  "1.5 % ",
  "2.5 % ",
  "1. ledna 2025 ",
  "31. ledna 2025 ",
  "1.1.2025 ",
  "Section 5.2 ",
  "Section 7.2 ",
  "1.5 times ",
);
const sentence = fc
  .tuple(opening, fc.array(word, { minLength: 1, maxLength: 6 }), figure)
  .map(([start, words, number]) => `${start}${words.join(" ")} ${number} dnů.`);
const cell = fc.oneof(fc.constant(""), word, figure);
const piece: fc.Arbitrary<Piece> = fc.oneof(
  {
    weight: 4,
    arbitrary: sentence.map((text) => ({ type: "text" as const, text })),
  },
  {
    weight: 3,
    arbitrary: fc.array(word, { minLength: 2, maxLength: 4 }).map((words) => ({
      type: "item" as const,
      text: `Strana ${words.join(" ")}.`,
    })),
  },
  {
    weight: 2,
    arbitrary: fc.array(word, { minLength: 1, maxLength: 2 }).map((words) => ({
      type: "heading" as const,
      text: `Článek ${words.join(" ")}`,
    })),
  },
  {
    weight: 2,
    arbitrary: fc
      .array(cell, { minLength: 3, maxLength: 3 })
      .filter((cells) => cells.some((one) => one !== ""))
      .map((cells) => ({ type: "row" as const, cells })),
  },
  {
    weight: 1,
    arbitrary: sentence.map((text) => ({ type: "margin" as const, text })),
  },
);

type Edit =
  | { type: "drop" | "moveCell"; at: number }
  | { type: "put" | "swap"; at: number; piece: Piece };

const edit: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ type: fc.constant("drop" as const), at: fc.nat() }),
  fc.record({ type: fc.constant("put" as const), at: fc.nat(), piece }),
  fc.record({ type: fc.constant("swap" as const), at: fc.nat(), piece }),
  fc.record({ type: fc.constant("moveCell" as const), at: fc.nat() }),
);

const edited = (pieces: readonly Piece[], edits: readonly Edit[]): Piece[] => {
  const result = [...pieces];
  for (const one of edits) {
    const at = result.length === 0 ? 0 : one.at % result.length;
    const old = result[at];
    switch (one.type) {
      case "drop":
        result.splice(at, 1);
        break;
      case "put":
        result.splice(at, 0, one.piece);
        break;
      case "swap":
        result.splice(at, 1, one.piece);
        break;
      case "moveCell":
        if (old?.type === "row") {
          result[at] = {
            type: "row",
            cells: [...old.cells.slice(1), ...old.cells.slice(0, 1)],
          };
        }
        break;
      default:
        one satisfies never;
    }
  }
  return result;
};

type Written = Source & {
  /** What must be told where it differs; the number of a list is left out. */
  said: string;
};

const ROW = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;

/** Headings and items count on, as an author would number them. */
const written = (pieces: readonly Piece[]): Written[] => {
  let clause = 0;
  let item = 0;
  return pieces.map((one) => {
    switch (one.type) {
      case "text":
        return { text: one.text, source: "body", said: one.text };
      case "margin":
        return { text: one.text, source: "footer", said: one.text };
      case "item":
        item += 1;
        return {
          text: `(${item}) ${one.text}`,
          source: "body",
          said: one.text,
        };
      case "heading":
        clause += 1;
        item = 0;
        return {
          text: `${clause}. ${one.text}`,
          source: "body",
          said: one.text,
        };
      case "row":
        return {
          text: ROW(one.cells),
          source: "body",
          tableRow: {
            kind: "cells",
            cells: one.cells.map((text) => ({
              paragraphs: text === "" ? [] : [{ text }],
            })),
          },
          // Cells after the last text place nothing.
          said: one.cells.join(" · ").replace(/[ ·]+$/u, ""),
        };
      default:
        one satisfies never;
        return { text: "", said: "" };
    }
  });
};

const squeezed = (text: string) => text.replaceAll(/[\s·]+/gu, "");

/** How often each paragraph stands in one version and not in the other. */
const surplus = (ours: readonly Written[], theirs: readonly Written[]) => {
  const left = new Map<string, number>();
  for (const { said } of theirs) {
    left.set(said, (left.get(said) ?? 0) + 1);
  }
  return ours.filter(({ said }) => {
    const count = left.get(said) ?? 0;
    left.set(said, count - 1);
    return count <= 0;
  });
};

test("version-changes.every-difference-is-told", async () => {
  await assertProperty(
    "version-changes.every-difference-is-told",
    fc.property(
      fc.array(piece, { minLength: 1, maxLength: 14 }),
      fc.array(edit, { minLength: 1, maxLength: 5 }),
      (pieces, edits) => {
        const was = written(pieces);
        const is = written(edited(pieces, edits));
        const changes = buildVersionChanges(was, is);
        const gone = surplus(was, is);
        const come = surplus(is, was);
        if (gone.length + come.length > 0) {
          expect(
            changes.sections.length + changes.repeated.length,
          ).toBeGreaterThan(0);
        }
        expect(changes.changedCount).toBeLessThanOrEqual(changes.sectionCount);

        const told = { old: "", now: "" };
        let omitted = 0;
        for (const { heading, index, status } of changes.sections) {
          const opened = readVersionChangeSection(was, is, index);
          const name = squeezed(heading ?? "");
          told.old += status === "added" ? "" : `\n${name}`;
          told.now += status === "removed" ? "" : `\n${name}`;
          omitted +=
            (opened?.paragraphCount ?? 0) - (opened?.paragraphs.length ?? 0);
          for (const { runs } of opened?.paragraphs ?? []) {
            const side = (without: "ins" | "del") =>
              squeezed(
                runs
                  .filter(({ kind }) => kind !== without)
                  .map(({ text }) => text)
                  .join(""),
              );
            told.old += `\n${side("ins")}`;
            told.now += `\n${side("del")}`;
          }
        }
        expect(omitted).toBe(0);
        if (changes.repeated.length > 0) {
          return;
        }
        for (const { said } of gone) {
          expect(told.old).toContain(squeezed(said));
        }
        for (const { said } of come) {
          expect(told.now).toContain(squeezed(said));
        }
      },
    ),
    { numRuns: 1000 },
  );
});

/** A lone number proves no list, so every list gets three items or more. */
const withWholeLists = (pieces: readonly Piece[]): Piece[] => {
  const whole: Piece[] = [];
  let items = 0;
  const close = () => {
    for (; items > 0 && items < 3; items += 1) {
      whole.push({ type: "item", text: `Strana doplněná ${items}.` });
    }
    items = 0;
  };
  for (const one of pieces) {
    if (one.type === "heading") {
      close();
    }
    items += one.type === "item" ? 1 : 0;
    whole.push(one);
  }
  close();
  return whole;
};

/** Words by what they mean; only forms of one meaning are one word. */
const MEANINGS = [
  ["Provider", "Providers"],
  ["Licensor", "Licensors"],
  ["Licensee"],
  ["Employer"],
  ["Employee"],
  ["thirty"],
  ["thirteen"],
  ["seven"],
  ["seventy"],
  ["Odběratel", "Odběratele", "Odběratelem"],
  ["smlouva", "smlouvy"],
] as const;
const meaningOf = (one: string) =>
  MEANINGS.findIndex((forms) => forms.some((form) => form === one));
const form = fc.constantFrom(...MEANINGS.flat());

test("version-changes.replacements-keep-their-meaning", async () => {
  await assertProperty(
    "version-changes.replacements-keep-their-meaning",
    fc.property(
      fc
        .array(
          fc.record({
            pair: fc.tuple(form, form),
            count: fc.integer({ min: 1, max: 6 }),
          }),
          { minLength: 1, maxLength: 6 },
        )
        .map((groups) =>
          groups.flatMap(({ count, pair }) =>
            Array.from({ length: count }, () => pair),
          ),
        ),
      (swaps) => {
        const document = (side: 0 | 1) => [
          ...swaps.flatMap((swap, at) => [
            { text: `${at + 1}. Oddíl ${at}` },
            { text: `Zde stojí ${swap[side]} jako slovo.` },
          ]),
          // One heading alone would not make clauses.
          { text: `${swaps.length + 1}. Závěr` },
          { text: "Beze změny." },
        ];
        const { repeated, sections } = buildVersionChanges(
          document(0),
          document(1),
        );
        const listed = new Set(sections.map(({ heading }) => heading));
        const untold = swaps.filter(
          ([from, to], at) =>
            from !== to && !listed.has(`${at + 1}. Oddíl ${at}`),
        );
        for (const [from, to] of untold) {
          expect(
            repeated.some(
              (one) =>
                meaningOf(one.from) === meaningOf(from) &&
                meaningOf(one.to) === meaningOf(to),
            ),
          ).toBe(true);
        }
        expect(repeated.reduce((sum, { count }) => sum + count, 0)).toBe(
          untold.length,
        );
      },
    ),
    { numRuns: 500 },
  );
});

test("version-changes.renumbering-is-silent", async () => {
  await assertProperty(
    "version-changes.renumbering-is-silent",
    fc.property(
      fc.array(piece, { minLength: 1, maxLength: 14 }),
      fc.nat(),
      (generated, pick) => {
        const pieces = withWholeLists(generated);
        const was = written(pieces);
        expect(buildVersionChanges(was, was).sections).toEqual([]);
        // A new first item shifts the numbers after it, and only itself is told.
        const at = pick % (pieces.length + 1);
        const added = { type: "item", text: "Strana zcela nová." } as const;
        const { sections } = buildVersionChanges(
          was,
          written([...pieces.slice(0, at), added, ...pieces.slice(at)]),
        );
        expect(sections).toMatchObject([{ edits: 1, status: "edited" }]);
      },
    ),
    { numRuns: 500 },
  );
});

test("version-changes.found-sections-open", async () => {
  await assertProperty(
    "version-changes.found-sections-open",
    fc.property(
      fc.array(piece, { minLength: 1, maxLength: 14 }),
      fc.array(edit, { minLength: 1, maxLength: 5 }),
      word,
      (pieces, edits, query) => {
        const was = written(pieces);
        const is = written(edited(pieces, edits));
        const { sections, sectionCount } = searchVersionChanges(was, is, query);
        expect(sections).toHaveLength(sectionCount);
        for (const { heading, index } of sections) {
          const opened = readVersionChangeSection(was, is, index);
          const all = [
            heading ?? "",
            ...(opened?.paragraphs ?? []).flatMap(({ runs }) =>
              (["ins", "del"] as const).map((without) =>
                runs
                  .filter(({ kind }) => kind !== without)
                  .map(({ text }) => text)
                  .join(""),
              ),
            ),
          ].join("\n");
          expect(all.toLowerCase()).toContain(query.toLowerCase());
        }
      },
    ),
    { numRuns: 300 },
  );
});
