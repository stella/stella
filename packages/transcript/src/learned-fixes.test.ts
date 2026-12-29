import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { correctionCases } from "./corrections-fixtures.test-support";
import {
  applyLearnedFixChanges,
  isPlausibleSlip,
  LEARNED_FIX_LIMIT,
  type LearnedFix,
  type LearnedFixChange,
  learnedFixKey,
} from "./learned-fixes";

const corrected = (from: string, to: string): LearnedFixChange => ({
  type: "corrected",
  from,
  to,
});

const fix = (
  from: string,
  to: string,
  status: LearnedFix["status"] = "on",
  seen = 2,
): LearnedFix => ({ from, to, seen, status });

describe("applyLearnedFixChanges", () => {
  test("a correction seen twice the same way turns on", () => {
    const once = applyLearnedFixChanges([], [corrected("Guláš", "Gulasch")]);
    expect(once).toEqual([fix("Guláš", "Gulasch", "learning", 1)]);
    expect(
      applyLearnedFixChanges(once, [corrected("guláš", "Gulasch")]),
    ).toEqual([fix("Guláš", "Gulasch", "on", 2)]);
  });

  test("a correction made another way contradicts the fix for good", () => {
    const fixes = applyLearnedFixChanges(
      [fix("Guláš", "Gulasch", "learning", 1)],
      [corrected("Guláš", "Gulash")],
    );
    expect(fixes).toEqual([fix("Guláš", "Gulasch", "contradicted", 1)]);
    expect(
      applyLearnedFixChanges(fixes, [corrected("Guláš", "Gulasch")]),
    ).toEqual([fix("Guláš", "Gulasch", "contradicted", 2)]);
  });

  test("turning a fix's words back contradicts it, unless it is off", () => {
    expect(
      applyLearnedFixChanges(
        [fix("Guláš", "Gulasch"), fix("Glanc", "Glantz", "off")],
        [corrected("Gulasch", "Guláš"), corrected("Glantz", "Glanc")],
      ).map(({ from, status }) => [from, status]),
    ).toEqual([
      ["Glanc", "off"],
      ["Guláš", "contradicted"],
      ["Gulasch", "learning"],
      ["Glantz", "learning"],
    ]);
  });

  test("a fix turned back moves last, so the limit takes an older unused fix first", () => {
    const others = Array.from({ length: LEARNED_FIX_LIMIT - 2 }, (_, index) =>
      fix(`slovo${String.fromCodePoint(97 + index)}`, "x", "on"),
    );
    const next = applyLearnedFixChanges(
      [
        fix("Guláš", "Gulasch"),
        fix("rozpracovano", "rozpracováno", "learning", 1),
        ...others,
      ],
      [corrected("Gulasch", "Guláš")],
    );
    expect(next).toHaveLength(LEARNED_FIX_LIMIT);
    expect(next.map(({ from }) => from)).not.toContain("rozpracovano");
    expect(next.at(-2)).toEqual(fix("Guláš", "Gulasch", "contradicted"));
  });

  test("a fix of case alone is learned, not taken for its own reversal", () => {
    const once = applyLearnedFixChanges([], [corrected("Devops", "DevOps")]);
    expect(
      applyLearnedFixChanges(once, [corrected("Devops", "DevOps")]),
    ).toEqual([fix("Devops", "DevOps", "on", 2)]);
    expect(
      applyLearnedFixChanges(
        [fix("Devops", "DevOps")],
        [corrected("DevOps", "Devops")],
      ).at(0)?.status,
    ).toBe("contradicted");
  });

  test("words kept as dictated contradict their fix", () => {
    expect(
      applyLearnedFixChanges(
        [fix("Guláš", "Gulasch"), fix("Glanc", "Glantz", "off")],
        [
          { type: "kept", from: "GULÁŠ" },
          { type: "kept", from: "glanc" },
        ],
      ),
    ).toEqual([
      fix("Glanc", "Glantz", "off"),
      fix("Guláš", "Gulasch", "contradicted"),
    ]);
  });

  test("a taught fix is on at once and replaces what was learned", () => {
    expect(
      applyLearnedFixChanges(
        [fix("Guláš", "Gulash", "contradicted", 3), fix("Glanc", "Glantz")],
        [{ type: "taught", from: "guláš", to: "Gulasch" }],
      ),
    ).toEqual([fix("Glanc", "Glantz"), fix("guláš", "Gulasch", "on", 4)]);
  });

  test("a switch sets the status of a known fix, moves it last and leaves others alone", () => {
    const fixes = [fix("Guláš", "Gulasch"), fix("Glanc", "Glantz")];
    expect(
      applyLearnedFixChanges(fixes, [
        { type: "switched", from: "guláš", status: "off" },
        { type: "switched", from: "Prvák", status: "on" },
      ]),
    ).toEqual([fix("Glanc", "Glantz"), fix("Guláš", "Gulasch", "off")]);
  });

  test("a fix switched off and on again is not the first to go past the limit", () => {
    const full = Array.from({ length: LEARNED_FIX_LIMIT }, (_, index) =>
      fix(`slovo${String.fromCodePoint(97 + index)}`, "x", "on"),
    );
    const next = applyLearnedFixChanges(full, [
      { type: "switched", from: "slovoa", status: "off" },
      { type: "switched", from: "slovoa", status: "on" },
      { type: "taught", from: "posledni", to: "poslední" },
    ]);
    expect(next.map(({ from }) => from)).toContain("slovoa");
    expect(next.map(({ from }) => from)).not.toContain("slovob");
  });

  test("a fix of an apostrophe alone turns on when seen twice", () => {
    const changes = [
      corrected("O’Clock", "O'Clock"),
      corrected("O’Clock", "O'Clock"),
    ];
    expect(applyLearnedFixChanges([], changes)).toEqual([
      fix("O’Clock", "O'Clock", "on", 2),
    ]);
  });

  test("changes give the same fixes in one call or one at a time at the limit", () => {
    const full = Array.from({ length: LEARNED_FIX_LIMIT }, (_, index) =>
      fix(`slovo${String.fromCodePoint(97 + index)}`, "x", "on"),
    );
    const changes = [
      corrected("nakonec", "na konec"),
      corrected("nakonec", "na konec"),
    ];
    const batched = applyLearnedFixChanges(full, changes);
    let single: LearnedFix[] = full;
    for (const change of changes) {
      single = applyLearnedFixChanges(single, [change]);
    }
    expect(batched).toEqual(single);
    expect(batched).toHaveLength(LEARNED_FIX_LIMIT);
  });

  test("past the limit the oldest unused fix goes first", () => {
    const full = Array.from({ length: LEARNED_FIX_LIMIT }, (_, index) =>
      fix(`slovo${String.fromCodePoint(97 + index)}`, "x", "on"),
    );
    const withLearning = [
      ...full.slice(0, 5),
      fix("rozpracovano", "rozpracováno", "learning", 1),
      ...full.slice(6),
    ];
    const next = applyLearnedFixChanges(withLearning, [
      corrected("nakonec", "na konec"),
    ]);
    expect(next).toHaveLength(LEARNED_FIX_LIMIT);
    expect(next.map(({ from }) => from)).not.toContain("rozpracovano");
    expect(next.at(-1)?.from).toBe("nakonec");
    const allOn = applyLearnedFixChanges(full, [
      { type: "taught", from: "posledni", to: "poslední" },
    ]);
    expect(allOn.at(0)?.from).toBe("slovob");
  });

  test("past the limit a fix switched off is unused, and the oldest one goes", () => {
    const others = Array.from({ length: LEARNED_FIX_LIMIT - 2 }, (_, index) =>
      fix(`slovo${String.fromCodePoint(97 + index)}`, "x", "on"),
    );
    const next = applyLearnedFixChanges(
      [
        fix("Glanc", "Glantz", "off"),
        fix("rozpracovano", "rozpracováno", "learning", 1),
        ...others,
      ],
      [{ type: "taught", from: "posledni", to: "poslední" }],
    );
    expect(next).toHaveLength(LEARNED_FIX_LIMIT);
    expect(next.map(({ from }) => from)).not.toContain("Glanc");
    expect(next.map(({ from }) => from)).toContain("rozpracovano");
  });

  test("the same changes always give the same fixes", () => {
    const changes: LearnedFixChange[] = [
      corrected("Guláš", "Gulasch"),
      { type: "kept", from: "Glanc" },
      corrected("Guláš", "Gulasch"),
      { type: "switched", from: "Guláš", status: "off" },
    ];
    const first = applyLearnedFixChanges([], changes);
    expect(applyLearnedFixChanges([], changes)).toEqual(first);
    expect(first).toEqual([fix("Guláš", "Gulasch", "off", 2)]);
  });
});

describe("the learning cases shared with the desktop", () => {
  test("give the same fixes", () => {
    expect(correctionCases.learning.length).toBeGreaterThan(0);
    for (const { name, fixes, changes, expected } of correctionCases.learning) {
      expect([name, applyLearnedFixChanges(fixes, changes)]).toEqual([
        name,
        expected,
      ]);
    }
  });
});

describe("learnedFixKey", () => {
  test("compares case, apostrophes and spacing away", () => {
    expect(learnedFixKey(" O’Clock  Hall ")).toBe("o'clock hall");
  });
});

describe("isPlausibleSlip", () => {
  test("the cases shared with the desktop hold both ways", () => {
    expect(correctionCases.slips.length).toBeGreaterThan(0);
    for (const { from, to, plausible } of correctionCases.slips) {
      expect([
        from,
        to,
        isPlausibleSlip(from, to),
        isPlausibleSlip(to, from),
      ]).toEqual([from, to, plausible, plausible]);
    }
  });

  test("a correction to other words teaches nothing, a taught fix always does", () => {
    const twice = [
      corrected("Sunday", "Saturday"),
      corrected("Sunday", "Saturday"),
    ];
    expect(applyLearnedFixChanges([], twice)).toEqual([]);
    expect(
      applyLearnedFixChanges(
        [fix("Prvak", "Prwak", "learning", 1)],
        [corrected("Prvak", "Doprava")],
      ),
    ).toEqual([fix("Prvak", "Prwak", "learning", 1)]);
    expect(
      applyLearnedFixChanges(
        [],
        [{ type: "taught", from: "Sunday", to: "Saturday" }],
      ),
    ).toEqual([fix("Sunday", "Saturday", "on", 1)]);
  });

  /** Letters with no other spelling of their sound, nor part of one. */
  const PLAIN = Array.from("abdgiklmnopru");
  const noDoubles = (letters: readonly string[]) =>
    letters.every((letter, index) => letter !== letters[index - 1]);
  const plainWord = (minLength: number, maxLength: number) =>
    fc
      .array(fc.constantFrom(...PLAIN), { minLength, maxLength })
      .filter(noDoubles);

  /** Other ways to write a letter that sound the same: case, accents, a sound's other spelling. */
  const ALIKE: Readonly<Record<string, readonly string[]>> = {
    a: ["A", "á", "ä"],
    d: ["D", "ď"],
    f: ["F", "ph", "Ph"],
    i: ["I", "í", "y", "ý"],
    n: ["N", "ň"],
    o: ["O", "ó", "ö"],
    r: ["R", "ř"],
    u: ["U", "ú", "ů", "ü"],
    v: ["V", "w", "W"],
  };
  const alikeLetter = (letter: string) =>
    fc
      .tuple(fc.constantFrom(letter, ...(ALIKE[letter] ?? [])), fc.boolean())
      .map(([written, doubled]) =>
        doubled ? `${written}${written}` : written,
      );

  test("a word written another way that sounds the same is a slip", async () => {
    await assertProperty(
      "a word written another way that sounds the same is a slip",
      fc.property(
        fc
          .array(fc.constantFrom(...PLAIN, "f", "v"), {
            minLength: 4,
            maxLength: 12,
          })
          .filter(noDoubles)
          .chain((letters) =>
            fc.tuple(
              fc.constant(letters.join("")),
              fc
                .tuple(...letters.map(alikeLetter))
                .map((written) => written.join("")),
              fc.nat({ max: letters.length }),
            ),
          ),
        ([word, written, space]) => {
          const spaced = `${written.slice(0, space)} ${written.slice(space)}`;
          expect(isPlausibleSlip(word, written)).toBe(true);
          expect(isPlausibleSlip(spaced, word)).toBe(true);
        },
      ),
    );
  });

  test("a word with two letters apart changed is no slip", async () => {
    await assertProperty(
      "a word with two letters apart changed is no slip",
      fc.property(
        plainWord(4, 13).chain((letters) =>
          fc.tuple(
            fc.constant(letters),
            fc
              .nat({ max: letters.length - 3 })
              .chain((first) =>
                fc.tuple(
                  fc.constant(first),
                  fc.integer({ min: first + 2, max: letters.length - 1 }),
                ),
              ),
            fc.constantFrom(...PLAIN),
            fc.constantFrom(...PLAIN),
          ),
        ),
        ([letters, [first, second], one, other]) => {
          const changed = letters.map((letter, index) => {
            if (index === first) {
              return one;
            }
            return index === second ? other : letter;
          });
          fc.pre(
            changed[first] !== letters[first] &&
              changed[second] !== letters[second] &&
              noDoubles(changed),
          );
          expect(isPlausibleSlip(letters.join(""), changed.join(""))).toBe(
            false,
          );
        },
      ),
    );
  });

  test("a short word with one letter changed is no slip", async () => {
    await assertProperty(
      "a short word with one letter changed is no slip",
      fc.property(
        plainWord(4, 6),
        fc.nat(),
        fc.constantFrom(...PLAIN),
        (letters, at, letter) => {
          const index = at % letters.length;
          const changed = letters.with(index, letter);
          fc.pre(letter !== letters[index] && noDoubles(changed));
          expect(isPlausibleSlip(letters.join(""), changed.join(""))).toBe(
            false,
          );
        },
      ),
    );
  });

  test("a slip turned back is a slip", async () => {
    const text = fc.string({
      unit: fc.constantFrom(...Array.from("aeiouyvwsczhtrkpfnáéřšůü '-1")),
      maxLength: 14,
    });
    await assertProperty(
      "a slip turned back is a slip",
      fc.property(text, text, (from, to) => {
        expect(isPlausibleSlip(from, to)).toBe(isPlausibleSlip(to, from));
      }),
    );
  });
});
