import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block } from "@stll/legal-ast/document-ast";
import { locateQuote } from "@stll/legal-ast/quote-locate";
import { assertProperty } from "@stll/property-testing";

import { corpusBlockTextProjection } from "@/api/lib/case-law/corpus-plain-text";
import { LIMITS } from "@/api/lib/limits";

import { locateDecisionBlocks } from "./case-law-decision-outline";
import {
  normalizeQuote,
  quoteInputWithinBudget,
  rawQuoteSegments,
  verifyQuote,
} from "./verify-quote.logic";

const run = (text: string, quote: string) =>
  verifyQuote({ text, quote, located: [], url: null });
const paragraph = (text: string, number: number): Block => ({
  type: "paragraph",
  id: `p${number}`,
  anchorId: `p${number}`,
  number,
  plainText: text,
  inlines: [{ type: "text", text }],
});

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}]/u;

describe("quotation verification", () => {
  test("normalizes typography without changing letters, case or punctuation", () => {
    expect(
      normalizeQuote("„č.\u00a0j. 15 – správ-\nní\u00ad řízení“").text,
    ).toBe('"č. j. 15 - správní řízení"');
    expect(
      run("„č.j. 15 – správ-\nní řízení“", '"č. j. 15 - správní řízení"')
        .status,
    ).toBe("exact");
    expect(run("správ-\nní", "správ-").status).toBe("exact");
    for (const quote of ["rizeni", "Řízení", "řízené"]) {
      expect(run("řízení", quote).verified).toBe(false);
    }
  });
  test("a quote is whole words: a fragment of a longer word is not found", () => {
    expect(run("Žalovaný nesplnil povinnost.", "ne").verified).toBe(false);
    expect(run("Žalovaný nesplnil povinnost.", "splnil").verified).toBe(false);
    expect(run("Žalovaný ne splnil povinnost.", "ne").verified).toBe(true);
    expect(run("Soud ne-rozhodl.", "ne").verified).toBe(true);
  });
  test("the same letters with other gaps are named as such and never verified", () => {
    for (const [stored, quoted] of [
      ["Žalovaný nesplnil povinnost.", "ne splnil"],
      ["Žalovaný ne splnil povinnost.", "nesplnil"],
      ["Přišel na pomoc včas.", "napomoc"],
      ["Obžalovaný jepovinný zaplatit.", "je povinný"],
      [
        "Obžalovaný jepovinný zaplatit „škodu“ – ihned.",
        'je povinný zaplatit "škodu" - ihned',
      ],
      [
        "Soud jepovinný. Dále nic. Vše nesplnil dnes.",
        "je povinný … ne splnil",
      ],
    ] as const) {
      const result = run(stored, quoted);
      expect(result).toMatchObject({
        status: "fuzzy",
        verified: false,
        onlyGapsDiffer: true,
      });
      for (const segment of result.segments) {
        const passage =
          "closest" in segment ? (segment.closest?.text ?? "") : "";
        expect(stored).toContain(passage);
        expect(passage).not.toBe(segment.text);
        expect(normalizeQuote(passage).text.replaceAll(" ", "")).toBe(
          segment.text.replaceAll(" ", ""),
        );
      }
    }
    for (const [stored, quoted] of [
      ["Obžalovaný nejepovinný zaplatit.", "je povinný"],
      ["Celkem 1 23 Kč.", "12 3 Kč"],
      ["Celkem 1 000 Kč.", "1000 Kč"],
      ["Podle § 5 a nic.", "§ 5a nic"],
      ["Podle a\u0301 5 nic.", "a\u03015 nic"],
      ["Podle art. 505^9 k.p.c.", "art. 5059 k.p.c."],
      ["Soud nesplnil. Vše jepovinný.", "je povinný … ne splnil"],
    ] as const) {
      const result = run(stored, quoted);
      expect(result.verified).toBe(false);
      expect(result).not.toHaveProperty("onlyGapsDiffer");
    }
  });
  test("any text with letter gaps added or removed is exact or named as gaps only", async () => {
    await assertProperty(
      "any text with letter gaps added or removed is exact or named as gaps only",
      fc.property(
        fc.array(
          fc.constantFrom("soud", "je", "povinný", "ne", "splnil", "😀"),
          {
            minLength: 1,
            maxLength: 12,
          },
        ),
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        (words, gaps) => {
          const stored = `Úvod: ${words.join(" ")}.`;
          const quoted = words
            .map((word, index) => `${word}${gaps[index] === true ? " " : ""}`)
            .join("")
            .trim();
          const result = run(stored, quoted);
          expect(result.status === "exact" || "onlyGapsDiffer" in result).toBe(
            true,
          );
        },
      ),
    );
  });
  test("a raised index is quoted with a caret or a raised sign, never as plain digits", () => {
    const text = "Zgodnie z art. 505^9 k.p.c. sąd oddala.";
    for (const quote of [
      "art. 505^9 k.p.c.",
      "art. 505⁹ k.p.c.",
      "art. 505⁹",
    ]) {
      const result = run(text, quote);
      expect(result.status).toBe("exact");
      if (result.status !== "exact") {
        return;
      }
      const at = result.segments.at(0)?.occurrences.at(0);
      expect(text.slice(at?.start, at?.end)).toBe(quote.replace("⁹", "^9"));
    }
    for (const quote of ["art. 5059 k.p.c.", "art. 505", "9 k.p.c.", "505⁸"]) {
      expect(run(text, quote).verified).toBe(false);
    }
    expect(run("Zgodnie z art. 5059 k.p.c.", "art. 505^9").verified).toBe(
      false,
    );
    expect(run("Podle art. 505^99 k.p.c.", "art. 505⁹").verified).toBe(false);
    expect(run("Podle art. 505^\u{1D7E1} k.p.c.", "art. 505").verified).toBe(
      false,
    );
    expect(run("Podle art. 505⁹ k.p.c.", "^").verified).toBe(false);
    expect(run("Podle art. 505⁹⁹ k.p.c.", "art. 505⁹9").verified).toBe(false);
    for (const quote of ["^", "^2", "m"]) {
      expect(run("Plocha je m^2 celkem.", quote).verified).toBe(true);
    }
    expect(run("Podle art. 505⁹⁹ k.p.c.", "art. 505^").verified).toBe(false);
    expect(normalizeQuote("505⁹")).toEqual({
      text: "505^9",
      starts: [0, 1, 2, 3, 3],
      ends: [1, 2, 3, 4, 4],
    });
    const many = Array.from(
      { length: LIMITS.caseLawQuoteMaxTokens },
      () => "505⁹",
    ).join(" ");
    expect(quoteInputWithinBudget(many)).toBe(true);
    expect(quoteInputWithinBudget(`${many} 505⁹`)).toBe(false);
    expect(quoteInputWithinBudget(many.replaceAll("⁹", "⁹a"))).toBe(true);
    const printed = "Podle art. 505⁹ a plochy 20 m².";
    const result = run(printed, "505^9 a plochy 20 m²");
    expect(result.status).toBe("exact");
    if (result.status === "exact") {
      const at = result.segments.at(0)?.occurrences.at(0);
      expect(printed.slice(at?.start, at?.end)).toBe("505⁹ a plochy 20 m²");
    }
  });
  test("names how many occurrences there are and returns a bounded number", () => {
    const result = run("a ".repeat(LIMITS.caseLawQuoteMaxOccurrences + 5), "a");
    expect(result.status).toBe("exact");
    if (result.status !== "exact") {
      return;
    }
    const segment = result.segments.at(0);
    expect(segment?.occurrenceCount).toBe(
      LIMITS.caseLawQuoteMaxOccurrences + 5,
    );
    expect(segment?.occurrences).toHaveLength(
      LIMITS.caseLawQuoteMaxOccurrences,
    );
  });
  test("a leading or trailing ellipsis marks a cut, not a segment", () => {
    expect(run("Soud rozhodl.", "… Soud rozhodl").verified).toBe(true);
    expect(run("Soud rozhodl.", "Soud rozhodl …").verified).toBe(true);
  });
  test("returns every overlapping occurrence and original positions", () => {
    const result = run("a a a", "a a");
    expect(result.status).toBe("exact");
    if (result.status !== "exact") {
      return;
    }
    expect(
      result.segments.at(0)?.occurrences.map(({ start, end }) => [start, end]),
    ).toEqual([
      [0, 3],
      [2, 5],
    ]);
  });
  test("locates a quote crossing paragraphs with canonical labels and deep links", () => {
    const text = "První odstavec.\n\nDruhý odstavec.";
    const blocks = [
      paragraph("První odstavec.", 10),
      paragraph("Druhý odstavec.", 11),
    ];
    const result = verifyQuote({
      text,
      quote: "odstavec. Druhý",
      located: locateDecisionBlocks(blocks, text),
      url: "https://example.test/decision",
    });
    expect(result.status).toBe("exact");
    if (result.status !== "exact") {
      return;
    }
    expect(result.segments.at(0)?.occurrences.at(0)?.paragraphs).toEqual([
      {
        position: 1,
        label: "10",
        headingPath: [],
        url: "https://example.test/decision#par=10",
      },
      {
        position: 2,
        label: "11",
        headingPath: [],
        url: "https://example.test/decision#par=11",
      },
    ]);
  });
  test.each(["...", "…", "[…]", "(...)"])(
    "matches ordered ellipsis segments with %s",
    (marker) => {
      const result = run("alpha beta alpha gamma beta", `alpha ${marker} beta`);
      expect(result.status).toBe("exact");
      if (result.status !== "exact") {
        return;
      }
      expect(
        result.segments.map(({ occurrences }) =>
          occurrences.map(({ start }) => start),
        ),
      ).toEqual([
        [0, 11],
        [6, 23],
      ]);
      expect(run("beta alpha", `alpha ${marker} beta`).verified).toBe(false);
    },
  );
  test("an altered word is unverified and shows passage-to-quote differences", () => {
    const result = run(
      "Soud návrh zamítl pro opožděnost podání.",
      "Soud návrh přijal pro opožděnost podání.",
    );
    expect(result.status).toBe("fuzzy");
    expect(result.verified).toBe(false);
    if (result.status === "exact") {
      return;
    }
    expect(
      result.segments
        .at(0)
        ?.closest?.differences.filter(({ type }) => type !== "equal"),
    ).toEqual([
      { type: "dropped", words: ["zamítl"] },
      { type: "added", words: ["přijal"] },
    ]);
  });
  test("rejects empty ellipses and over-budget comparison segments", () => {
    expect(quoteInputWithinBudget("[…] ...")).toBe(false);
    expect(quoteInputWithinBudget("word ".repeat(129))).toBe(false);
  });
  test("quotation-substrings-preserve-paragraph-position", async () => {
    await assertProperty(
      "quotation-substrings-preserve-paragraph-position",
      fc.property(
        fc
          .array(
            fc.constantFrom(
              "a",
              "ž",
              "ě",
              "Ú",
              "9",
              ".",
              " ",
              "č.j.",
              "správ-\nní",
              "\u00ad",
              "„",
              "“",
              "–",
              "\u00a0",
            ),
            {
              minLength: 1,
              maxLength: 50,
            },
          )
          .filter((chars) => chars.join("").trim().length > 0),
        fc.nat(),
        fc.nat(),
        (chars, first, second) => {
          const source = paragraph(chars.join(""), 2);
          const body = corpusBlockTextProjection([source])(source);
          const prefix = "Záhlaví\n\n";
          const text = `${prefix}${body}\n\nKonec`;
          let start = Math.min(first % body.length, second % body.length);
          let end = Math.max(first % body.length, second % body.length) + 1;
          // A quote is whole words, so widen the slice to its word edges.
          while (
            start > 0 &&
            WORD_CHARACTER.test(body.charAt(start - 1)) &&
            WORD_CHARACTER.test(body.charAt(start))
          ) {
            start -= 1;
          }
          while (
            end < body.length &&
            WORD_CHARACTER.test(body.charAt(end - 1)) &&
            WORD_CHARACTER.test(body.charAt(end))
          ) {
            end += 1;
          }
          const quote = body.slice(start, end);
          fc.pre(quoteInputWithinBudget(quote));
          const result = verifyQuote({
            text,
            quote,
            located: locateDecisionBlocks(
              [paragraph("Záhlaví", 1), source, paragraph("Konec", 3)],
              text,
            ),
            url: null,
          });
          expect(result.status).toBe("exact");
          if (result.status !== "exact") {
            return;
          }
          expect(result.verified).toBe(true);
          expect(
            result.segments
              .at(0)
              ?.occurrences.some(
                ({ start: foundStart, paragraphs }) =>
                  foundStart ===
                    prefix.length +
                      start +
                      quote.indexOf(rawQuoteSegments(quote).at(0) ?? "") &&
                  paragraphs.at(0)?.position === 2,
              ),
          ).toBe(true);
        },
      ),
    );
  });
  test("quotation-word-changes-never-verify", async () => {
    await assertProperty(
      "quotation-word-changes-never-verify",
      fc.property(
        fc.array(
          fc.constantFrom("soud", "návrh", "odmítl", "žalobu", "řízení"),
          { minLength: 1, maxLength: 30 },
        ),
        fc.nat(),
        (words, position) => {
          const changed = words
            .map((word, index) =>
              index === position % words.length ? "NEEXISTUJÍCÍ" : word,
            )
            .join(" ");
          expect(run(words.join(" "), changed).verified).toBe(false);
        },
      ),
    );
  });
});

test.each([
  ["Súd vydal rozsudok.", "v y d a l"],
  ["bod abcd", "a b c d"],
  ["A B C D", "ABCD"],
  ["Body  A B C D  platia.", "Body ABCD platia."],
  ["Osoby A B C D oraz   p r á v a   stron", "Osoby A B C D oraz práva stron"],
])("changing gaps in %s to quote %s stays fuzzy", (text, quote) => {
  expect(run(text, quote)).toMatchObject({
    status: "fuzzy",
    verified: false,
    onlyGapsDiffer: true,
  });
});

test("exact quotations preserve every gap between served letters", async () => {
  const spacing = fc.constantFrom(
    "",
    " ",
    "  ",
    "\t",
    "\n",
    "\u00a0",
    "\u2009",
    "\u202f",
  );
  await assertProperty(
    "exact quotations preserve every gap between served letters",
    fc.property(
      fc.array(fc.constantFrom("A", "B", "s", "v", "á", "í", "š"), {
        minLength: 4,
        maxLength: 16,
      }),
      spacing,
      spacing,
      spacing,
      (letters, left, right, edge) => {
        const served = letters.join(left);
        const quote = letters.join(right);
        const text = edge ? `Súd${edge}${served}${edge}dnes` : served;
        const sameGaps = Boolean(left) === Boolean(right);
        const result = run(text, quote);
        expect(result.status).toBe(sameGaps ? "exact" : "fuzzy");
        expect(result.verified).toBe(sameGaps);
        if (!sameGaps) {
          expect(result).toHaveProperty("onlyGapsDiffer", true);
        }
      },
    ),
  );
});

test("signed indices verify across typography at the original offsets", () => {
  for (const index of ["10⁻²", "10^−2", "10^―2", "10^﹣2", "10^－2"]) {
    const prefix = "📄 ";
    const result = run(`${prefix}${index} Bq`, "10^-2");
    expect(result.status).toBe("exact");
    if (result.status === "exact") {
      expect(result.segments.at(0)?.occurrences.at(0)).toMatchObject({
        start: prefix.length,
        end: prefix.length + index.length,
        text: index,
      });
    }
    expect(run(index, "10^2").verified).toBe(false);
    expect(run(index, "10^+2").verified).toBe(false);
    expect(run(index, "10-2").verified).toBe(false);
  }
  expect(run("10^+2", "10⁺²").verified).toBe(true);
});

test("quotes cannot split signed powers", async () => {
  await assertProperty(
    "quotes cannot split signed powers",
    fc.property(
      fc.nat(),
      fc.constantFrom("-", "+"),
      fc.nat(),
      (base, sign, index) => {
        const prefix = `Limit je ${base}`;
        const raised = String(index).replace(/\d/gu, (digit) =>
          "⁰¹²³⁴⁵⁶⁷⁸⁹".charAt(Number(digit)),
        );
        const caret = `^${sign}${index}`;
        for (const exponent of [
          caret,
          `${sign === "-" ? "⁻" : "⁺"}${raised}`,
        ]) {
          const text = `${prefix}${exponent} Bq.`;
          for (const cut of [
            prefix,
            `${prefix}${exponent.slice(0, -1)}`,
            `${exponent.slice(1)} Bq.`,
          ]) {
            expect(run(text, cut).verified).toBe(false);
            expect(locateQuote(text, cut)).toBeNull();
          }
          expect(run(text, prefix + caret).verified).toBe(true);
          expect(locateQuote(text, prefix + caret)).toEqual({
            start: 0,
            end: prefix.length + exponent.length,
          });
        }
      },
    ),
  );
});

test("quote positions follow the served reading of each stored block", () => {
  const printed = "Strany A a B s právom konať.";
  const joined = "Strany AaBs právom konať.";
  for (const plainText of [joined, printed]) {
    const block = { ...paragraph(printed, 1), plainText };
    const text = corpusBlockTextProjection([block])(block);
    expect(text).toBe(plainText);
    expect(run(text, plainText).verified).toBe(true);
    expect(run(text, plainText === joined ? printed : joined).verified).toBe(
      false,
    );
    expect(run(text, "právom konať.")).toMatchObject({
      status: "exact",
      segments: [
        { occurrences: [{ start: text.indexOf("právom"), end: text.length }] },
      ],
    });
  }
});

test.each([
  ["Soud z r u š i l rozsudek.", "z  r  u  š  i  l"],
  ["N á v r h   s e   –   z a m í t á .", "s e -"],
  ["Soud\nv   m e n e   r e p u b l i k y", "Soud v m e n e"],
  ["Text x y z q text", "x y z q"],
])("checks the served spacing of %s against %s", (text, quote) => {
  expect(run(text, quote).status).toBe("exact");
  expect(run(text, `${quote}X`).verified).toBe(false);
});

test("word boundary excerpts survive arbitrary blanks", async () => {
  const blank = fc.constantFrom(
    " ",
    "  ",
    "\t",
    "\n",
    "\u00a0",
    "\u2009",
    "\u202f",
  );
  await assertProperty(
    "word boundary excerpts survive arbitrary blanks",
    fc.property(
      fc.array(fc.constantFrom("a", "b", "s", "e", "x", "text"), {
        minLength: 1,
        maxLength: 15,
      }),
      blank,
      blank,
      (words, left, right) => {
        expect(
          run(`Before ${words.join(left)} after`, words.join(right)).status,
        ).toBe("exact");
      },
    ),
  );
});

test("signed powers keep the three-token quotation budget", () => {
  for (const power of ["10⁻²", "10^-2", "10⁺²", "10^+2"]) {
    const limit = LIMITS.caseLawQuoteMaxTokens;
    const quote =
      (power + " ").repeat(Math.floor(limit / 3)) + "Bq ".repeat(limit % 3);
    expect(quoteInputWithinBudget(quote)).toBe(true);
    expect(quoteInputWithinBudget(`${quote}.`)).toBe(false);
  }
});

test("a power is verified with a space after its sign", () => {
  for (const [stored, quotes] of [
    ["7 × 10^-6 m2/sec", ["10^-6", "10^- 6", "10^–\u00A06", "10^- 6 m2/sec"]],
    ["100 min^-1 below", ["min^-1", "min^–1"]],
    ["(m · s)^-2 and", ["(m · s)^-2"]],
    ["(%speed/90)^3,5;", ["(%speed/90)^3,5;"]],
  ] as const) {
    for (const quote of quotes) {
      const result = run(stored, quote);
      expect({ quote, status: result.status }).toEqual({
        quote,
        status: "exact",
      });
      if (result.status !== "exact") {
        return;
      }
      const at = result.segments.at(0)?.occurrences.at(0);
      expect(normalizeQuote(stored.slice(at?.start, at?.end)).text).toBe(
        normalizeQuote(quote).text,
      );
    }
  }
  for (const quote of ["10-6", "10- 6", "106", "10^6", "7 × 10", "6 m2/sec"]) {
    expect(run("7 × 10^-6 m2/sec", quote).verified).toBe(false);
  }
  // The no-break space keeps the raw text from matching: the fold decides.
  expect(run("NO3^- 6\u00A0mg", "6 mg").verified).toBe(true);
});

test("a power is not verified where the decision prints none", () => {
  for (const [text, quote] of [
    ["výše (1 + r)-1 celkem", "(1 + r)^-1"],
    ["podle přílohy A-1 zákona", "přílohy A^-1 zákona"],
    ["podle písm. a) 3,5 % ceny", "písm. a) ^3,5 % ceny"],
  ] as const) {
    expect(run(text, quote).verified).toBe(false);
  }
});
