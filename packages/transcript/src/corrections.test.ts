import { describe, expect, test } from "bun:test";

import {
  applyLearnedFixes,
  correctionsBetween,
  editsOf,
  LEARNED_FIX_LIMIT,
  learnedFixChangesOf,
} from "./corrections";
import type { DictatedSpan, DictationEdits, LearnedFix } from "./corrections";
import { correctionCases } from "./corrections-fixtures.test-support";
import { applyLearnedFixChanges } from "./learned-fixes";

/** `fixes` after what the person did to one dictation, as every device learns it. */
const learnFrom = (fixes: readonly LearnedFix[], edits: DictationEdits) =>
  applyLearnedFixChanges(fixes, learnedFixChangesOf(fixes, edits));

/** A field holding `before`, then the dictated `dictated`, then `after`. */
const span = (before: string, dictated: string, after = ""): DictatedSpan => ({
  text: `${before}${dictated}${after}`,
  start: before.length,
  end: before.length + dictated.length,
});

const fix = (
  from: string,
  to: string,
  status: LearnedFix["status"] = "on",
  seen = 2,
): LearnedFix => ({ from, to, seen, status });

describe("the cases shared with the desktop", () => {
  test("what the person fixed", () => {
    expect(correctionCases.edits.length).toBeGreaterThan(0);
    for (const {
      name,
      before,
      dictated,
      after,
      final,
      ...expected
    } of correctionCases.edits) {
      expect([name, editsOf(span(before, dictated, after), final)]).toEqual([
        name,
        expected,
      ]);
    }
  });

  test("the changes a dictation teaches", () => {
    expect(correctionCases.changesOf.length).toBeGreaterThan(0);
    for (const { name, fixes, edits, changes } of correctionCases.changesOf) {
      expect([name, learnedFixChangesOf(fixes, edits)]).toEqual([
        name,
        changes,
      ]);
    }
  });
});

describe("learning a fix", () => {
  const corrected = {
    corrections: [{ from: "stela", to: "stella" }],
    kept: [],
  };

  test("a correction seen twice is applied", () => {
    const once = learnFrom([], corrected);
    expect(once).toEqual([fix("stela", "stella", "learning", 1)]);
    expect(learnFrom(once, corrected)).toEqual([
      fix("stela", "stella", "on", 2),
    ]);
  });

  test("a correction made another way is never applied", () => {
    const once = learnFrom([], corrected);
    const other = learnFrom(once, {
      corrections: [{ from: "stela", to: "Stella" }],
      kept: [],
    });
    expect(learnFrom(other, corrected).at(0)?.status).toBe("contradicted");
  });

  test("words kept as dictated contradict the fix", () => {
    const learned = learnFrom([fix("stela", "stella", "learning", 1)], {
      corrections: [{ from: "Prvakovi", to: "Prvákovi" }],
      kept: [["stela", "poslala"]],
    });
    expect(learned.find(({ from }) => from === "stela")?.status).toBe(
      "contradicted",
    );
  });

  test("a fix turned back is contradicted, one switched off stays off", () => {
    const back = { corrections: [{ from: "stella", to: "stela" }], kept: [] };
    expect(learnFrom([fix("stela", "stella")], back).at(0)?.status).toBe(
      "contradicted",
    );
    expect(learnFrom([fix("stela", "stella", "off")], back).at(0)?.status).toBe(
      "off",
    );
  });

  test("past the limit the oldest unused fix goes first", () => {
    const many = Array.from({ length: LEARNED_FIX_LIMIT }, (_, index) =>
      fix(
        `slovo${String(index)}`,
        `slovoo${String(index)}`,
        index === 1 ? "learning" : "on",
      ),
    );
    const learned = learnFrom(many, corrected);
    expect(learned).toHaveLength(LEARNED_FIX_LIMIT);
    expect(learned.some(({ from }) => from === "slovo1")).toBe(false);
    expect(learned.at(-1)?.from).toBe("stela");
  });
});

describe("the changes another device learns from", () => {
  test("a dictation teaches its corrections, then the fixes kept as dictated", () => {
    const edits = {
      corrections: [
        { from: "Prvakovi", to: "Prvákovi" },
        { from: "Prvakovi", to: "Prvákovi" },
      ],
      kept: [["stela", "poslala", "Prvakovi"]],
    };
    expect(
      learnedFixChangesOf([fix("stela", "stella", "learning", 1)], edits),
    ).toEqual([
      { type: "corrected", from: "Prvakovi", to: "Prvákovi" },
      { type: "kept", from: "stela" },
      { type: "kept", from: "Prvakovi" },
    ]);
  });

  test("nothing kept and nothing corrected teaches nothing", () => {
    expect(
      learnedFixChangesOf([fix("stela", "stella")], {
        corrections: [],
        kept: [],
      }),
    ).toEqual([]);
  });
});

describe("learning a fix of case or of a repeated word", () => {
  test("a fix of the case inside a word is learned, not taken for a reversal", () => {
    const corrected = {
      corrections: [{ from: "Devops", to: "DevOps" }],
      kept: [],
    };
    const twice = learnFrom(learnFrom([], corrected), corrected);
    expect(twice.at(0)?.status).toBe("on");
  });

  test("the right spelling kept elsewhere does not contradict a case fix", () => {
    const learned = learnFrom([fix("Devops", "DevOps", "learning", 1)], {
      corrections: [{ from: "Prvakovi", to: "Prvákovi" }],
      kept: [["pan", "DevOps", "volal"]],
    });
    expect(learned.at(0)?.status).toBe("learning");
  });

  test("one dictation corrected twice the same way is one sighting", () => {
    const edits = editsOf(
      span("", "Stela volala a stela psala dlouho večer."),
      "Stella volala a stella psala dlouho večer.",
    );
    expect(edits.corrections).toHaveLength(2);
    expect(learnFrom([], edits).at(0)?.status).toBe("learning");
  });

  test("words put in between dictated words part their kept run", () => {
    const edits = editsOf(
      span("", "Dev Ops volal dnes ráno Prvakovi."),
      "Dev Sec Ops volal dnes ráno Prvákovi.",
    );
    expect(edits.kept).toEqual([["Dev"], ["Ops", "volal", "dnes", "ráno"]]);
  });
});

describe("applying what was learned", () => {
  test("a fix that is on spells its words, cased as they stood", () => {
    expect(
      applyLearnedFixes("Stela volala. Pak stela psala.", [
        fix("stela", "stella"),
      ]),
    ).toBe("Stella volala. Pak stella psala.");
  });

  test("a phrase matches word for word, whole words only", () => {
    expect(
      applyLearnedFixes("Volal Agile Dev Ops a Stelaže.", [
        fix("Agile Dev Ops", "Agile DevOps"),
        fix("stela", "stella"),
      ]),
    ).toBe("Volal Agile DevOps a Stelaže.");
  });

  test("a fix whose dictated words hold punctuation never matches their words alone", () => {
    expect(applyLearnedFixes("Use C and C++.", [fix("C++", "Rust")])).toBe(
      "Use C and C++.",
    );
  });

  test("fixes still learning, off or contradicted change nothing", () => {
    const text = "stela volala";
    for (const status of ["learning", "off", "contradicted"] as const) {
      expect(applyLearnedFixes(text, [fix("stela", "stella", status)])).toBe(
        text,
      );
    }
  });
});

describe("corrections in a text edited as a whole", () => {
  const BASE = "# Call\n\nI call Mr Novak back.\n\nNovak has the lease.";

  test("one fix made twice is offered once", () => {
    expect(correctionsBetween(BASE, BASE.replaceAll("Novak", "Novák"))).toEqual(
      [{ from: "Novak", to: "Novák" }],
    );
  });

  test("the fix is offered with its capital, wherever it was made first", () => {
    const turned = "Novak has the lease.\n\nI call Mr Novak back.";
    expect(
      correctionsBetween(turned, turned.replaceAll("Novak", "Novák")),
    ).toEqual([{ from: "Novak", to: "Novák" }]);
  });

  test("a text of one line offers it once as well", () => {
    for (const line of [
      "Novak has the lease. I call Mr Novak back.",
      "I call Mr Novak back. Novak has the lease.",
    ]) {
      expect(
        correctionsBetween(line, line.replaceAll("Novak", "Novák")),
      ).toEqual([{ from: "Novak", to: "Novák" }]);
    }
  });

  test("an untouched text, and a line only moved, hold no correction", () => {
    expect(correctionsBetween(BASE, BASE)).toEqual([]);
    expect(
      correctionsBetween(
        "First point\nSecond point",
        "Second point\nFirst point",
      ),
    ).toEqual([]);
  });

  test("a line added elsewhere does not hide a fix", () => {
    expect(
      correctionsBetween(
        BASE,
        `${BASE.replace("Mr Novak", "Mr Novák")}\n\nOne more.`,
      ),
    ).toEqual([{ from: "Novak", to: "Novák" }]);
  });
});
