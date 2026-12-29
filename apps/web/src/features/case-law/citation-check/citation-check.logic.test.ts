import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  checkedDocumentOf,
  CITATION_RELATION_READINGS,
} from "@stll/api-contract/citation-check";
import { assertProperty } from "@stll/property-testing";

import {
  CITATION_RELATION_DISPLAY,
  citationCheckKey,
  citationCheckTransition,
  decideAutomaticCitationCheck,
  MAX_CITATION_CHECK_RESULTS,
  shownCitationChecks,
} from "@/features/case-law/citation-check/citation-check.logic";
import type { CitationCheckRuns } from "@/features/case-law/citation-check/citation-check.logic";
import { citingSentenceOf } from "@/features/case-law/citation-check/citing-sentence.logic";
import { decisionReferencesIn } from "@/features/case-law/citation-check/decision-reference.logic";

const findDecisionReference = (text: string) =>
  decisionReferencesIn(text).at(0)?.text ?? null;

const sentenceContaining = (text: string, reference: string) => {
  const start = text.indexOf(reference);
  expect(start).not.toBe(-1);
  return citingSentenceOf({ text }, { start, end: start + reference.length });
};

describe("finding a decision reference in a selected sentence", () => {
  test("finds the reference a Czech sentence prints, prefix and all", () => {
    for (const [sentence, expected] of [
      [
        "Nejvyšší soud v rozsudku sp. zn. 21 Cdo 1234/2020 dovodil opak.",
        "21 Cdo 1234/2020",
      ],
      [
        "Srov. rozsudek NSS č. j. 8 Afs 75/2005-130, podle kterého lhůta běží.",
        "8 Afs 75/2005-130",
      ],
      ["Viz nález sp. zn. Pl. ÚS 27/09.", "Pl. ÚS 27/09"],
      ["(sp. zn. I. ÚS 1234/20)", "I. ÚS 1234/20"],
    ] as const) {
      expect(findDecisionReference(sentence)).toBe(expected);
    }
  });

  test("finds a reference an English sentence cites a Czech decision by", () => {
    expect(
      findDecisionReference(
        "The Supreme Court held in 30 Cdo 3130/2021 that the limitation period runs from discovery.",
      ),
    ).toBe("30 Cdo 3130/2021");
  });

  test("finds an ECLI", () => {
    expect(
      findDecisionReference(
        "See ECLI:CZ:NS:2020:21.CDO.1234.2020.1 for the reasoning.",
      ),
    ).toBe("ECLI:CZ:NS:2020:21.CDO.1234.2020.1");
  });

  test("takes the whole reference, not the docket hiding inside it", () => {
    // `Cdo 1234/2020` is itself a well-formed docket, so a scan that stopped
    // at the first thing the grammar accepts would drop the senate number and
    // resolve a different case.
    expect(findDecisionReference("podle 21 Cdo 1234/2020 platí, že ...")).toBe(
      "21 Cdo 1234/2020",
    );
  });

  test("finds a Union court's case number", () => {
    for (const [sentence, expected] of [
      [
        "The operator is a controller (Case C-131/12, para. 33).",
        "Case C-131/12",
      ],
      ["See T\u2011201/04 on interoperability.", "T\u2011201/04"],
    ] as const) {
      expect(findDecisionReference(sentence)).toBe(expected);
    }
  });

  test("keeps the brackets a neutral citation is written with", () => {
    for (const [sentence, expected] of [
      ["As held in [2015] UKSC 11, consent matters.", "[2015] UKSC 11"],
      ["Consent matters ([2015] UKSC 11).", "[2015] UKSC 11"],
      ["See [2008] EWHC 2290 (Admin).", "[2008] EWHC 2290 (Admin)"],
    ] as const) {
      expect(findDecisionReference(sentence)).toBe(expected);
    }
  });

  test("ends a reference where its sentence ends", () => {
    const first = "Lhůta běží znovu (21 Cdo 1/2020).";
    const text = `${first} V řízení šlo o jinou otázku.`;
    expect(findDecisionReference(text)).toBe("21 Cdo 1/2020");
    expect(sentenceContaining(text, "21 Cdo 1/2020")).toBe(first);
  });

  test("ends a sentence at a bracket closed on an abbreviation", () => {
    const first = "Lhůta běží znovu (srov. 21 Cdo 1/2020, bod 28 a násl.).";
    expect(
      sentenceContaining(`${first} Podmínkou je uznání.`, "21 Cdo 1/2020"),
    ).toBe(first);
  });

  test("reads the full-width digits the grammar folds", () => {
    expect(
      findDecisionReference("podle ２１ Cdo １２３４/２０２０ platí"),
    ).toBe("２１ Cdo １２３４/２０２０");
  });

  test("does not offer the action on a statute number", () => {
    // `č. 89/2012` parses as a docket, and a Czech pleading names statutes on
    // every second line. A one-letter register mark is the structural tell.
    expect(
      findDecisionReference(
        "podle § 2894 zákona č. 89/2012 Sb., občanský zákoník",
      ),
    ).toBeNull();
  });

  test("finds nothing in a sentence that cites nothing", () => {
    expect(
      findDecisionReference("The parties agreed to arbitrate."),
    ).toBeNull();
    expect(findDecisionReference("")).toBeNull();
  });
});

describe("the sentence a reference stands in", () => {
  test("sends the sentence that cites, not the paragraph around it", () => {
    const paragraph =
      "Žalobce namítá promlčení. Nejvyšší soud v rozsudku sp. zn. 21 Cdo 1234/2020 dovodil opak. Soud proto návrh zamítl.";
    expect(sentenceContaining(paragraph, "21 Cdo 1234/2020")).toBe(
      "Nejvyšší soud v rozsudku sp. zn. 21 Cdo 1234/2020 dovodil opak.",
    );
  });

  test.each([
    ["The period runs anew (21 Cdo 1/2020).", " It lasts ten years."],
    ["Soud řekl: „Lhůta běží podle 21 Cdo 1/2020 znovu.“", " Platí to dál."],
    ["The period runs anew, see 21 Cdo 1/2020 fully.", " (The rest differs.)"],
  ])(
    "ends the sentence at a stop beside a bracket or quote: %s",
    (own, next) => {
      expect(sentenceContaining(own + next, "21 Cdo 1/2020")).toBe(own);
    },
  );

  test("does not split a citation prefix off the reference it introduces", () => {
    // `sp. zn.` is a full stop a capital follows, exactly like a sentence
    // end; splitting there would send `Pl. ÚS 27/09.` as the whole claim and
    // the assertion being checked would never reach the endpoint.
    const paragraph =
      "Soud odkázal na nález sp. zn. Pl. ÚS 27/09. Další věta pokračuje.";
    expect(sentenceContaining(paragraph, "Pl. ÚS 27/09")).toBe(
      "Soud odkázal na nález sp. zn. Pl. ÚS 27/09.",
    );
  });

  test("keeps a case number whole when it ends the sentence", () => {
    const paragraph =
      "Na to navazuje rozsudek sp. zn. 20 Cdo 20/2026. Odvolací soud se s tím ztotožnil.";
    expect(sentenceContaining(paragraph, "20 Cdo 20/2026")).toBe(
      "Na to navazuje rozsudek sp. zn. 20 Cdo 20/2026.",
    );
  });

  test("does not split inside an ECLI", () => {
    const paragraph =
      "Srovnej ECLI:CZ:NS:2020:21.CDO.1234.2020.1 a navazující praxi.";
    expect(
      sentenceContaining(paragraph, "ECLI:CZ:NS:2020:21.CDO.1234.2020.1"),
    ).toBe(paragraph);
  });

  test("sends the whole paragraph when nothing in it ends a sentence", () => {
    const paragraph = "podle 21 Cdo 1234/2020 platí, že lhůta běží od zjištění";
    expect(sentenceContaining(paragraph, "21 Cdo 1234/2020")).toBe(paragraph);
  });

  test.each([
    "The limitation period starts anew. (See 21 Cdo 1/2020.)",
    "The limitation period starts anew. (21 Cdo 1/2020)",
    "The limitation period starts anew. See 21 Cdo 1/2020.",
    "Lhůta běží od uznání znovu. (Srov. rozsudek Nejvyššího soudu sp. zn. 21 Cdo 1/2020.)",
    "The limitation period starts anew. (See I. ÚS 1234/20.) (See 21 Cdo 1/2020.)",
    "Lhůta běží od uznání znovu. (Srov. Nejvyšší soud, rozsudek sp. zn. 21 Cdo 1/2020.)",
  ])("a citation of its own belongs to the sentence before it: %s", (cited) => {
    expect(
      sentenceContaining(`Payment was late. ${cited}`, "21 Cdo 1/2020"),
    ).toBe(cited);
    expect(
      sentenceContaining(`${cited} Interest is due as well.`, "21 Cdo 1/2020"),
    ).toBe(cited);
  });

  test("a bracketed citation says nothing about the sentence after it", () => {
    const paragraph =
      "The period starts anew. (21 Cdo 1/2020) Interest runs under I. ÚS 1234/20 too.";
    expect(sentenceContaining(paragraph, "I. ÚS 1234/20")).toBe(
      "Interest runs under I. ÚS 1234/20 too.",
    );
  });

  test("a bracketed number inside a sentence does not end it", () => {
    const paragraph = "Podle odst. (2) platí závěr 21 Cdo 1/2020 obdobně.";
    expect(sentenceContaining(paragraph, "21 Cdo 1/2020")).toBe(paragraph);
  });

  test("a paragraph of citations alone has no sentence", () => {
    for (const text of [
      "Viz 21 Cdo 1/2020.",
      "21 Cdo 1/2020, 22 Cdo 2/2020, 23 Cdo 3/2020, 25 Cdo 4/2020",
    ]) {
      expect(sentenceContaining(text, "21 Cdo 1/2020")).toBeNull();
    }
  });

  test("every reference is found where it is written", () => {
    const text = "Srov. (21\u00a0Cdo 1/2020), dále I. ÚS 1234/20.";
    expect(
      decisionReferencesIn(text).map(({ end, start, text: written }) => [
        written,
        text.slice(start, end),
      ]),
    ).toEqual([
      ["21 Cdo 1/2020", "21\u00a0Cdo 1/2020"],
      ["I. ÚS 1234/20", "I. ÚS 1234/20"],
    ]);
  });
});

describe("what makes a check the same check", () => {
  test("re-wrapping a line is not a new claim", () => {
    const claim = "Nejvyšší soud v rozsudku 21 Cdo 1234/2020 dovodil opak.";
    expect(
      citationCheckKey({
        citation: "21 Cdo 1234/2020",
        claim: `${claim.replace(" v rozsudku", "\n  v rozsudku")}  `,
      }),
    ).toBe(citationCheckKey({ citation: "21 Cdo 1234/2020", claim }));
  });

  test("the same sentence about another decision is another check", () => {
    const claim = "Soud dovodil opak.";
    expect(citationCheckKey({ citation: "21 Cdo 1234/2020", claim })).not.toBe(
      citationCheckKey({ citation: "30 Cdo 3130/2021", claim }),
    );
  });

  test("a rewritten sentence about the same decision is another check", () => {
    expect(
      citationCheckKey({
        citation: "21 Cdo 1234/2020",
        claim: "Soud dovodil opak.",
      }),
    ).not.toBe(
      citationCheckKey({
        citation: "21 Cdo 1234/2020",
        claim: "Soud dovodil totéž.",
      }),
    );
  });
});

describe("what a settled paragraph asks", () => {
  const CITING_PARAGRAPH =
    "Žalobce namítá promlčení. Nejvyšší soud v rozsudku sp. zn. 21 Cdo 1234/2020 dovodil opak.";

  test("asks about the sentence the reference stands in", () => {
    expect(
      decideAutomaticCitationCheck({
        checked: new Set(),
        paragraphText: CITING_PARAGRAPH,
      }),
    ).toEqual({
      type: "run",
      citation: "21 Cdo 1234/2020",
      claim: "Nejvyšší soud v rozsudku sp. zn. 21 Cdo 1234/2020 dovodil opak.",
      key: citationCheckKey({
        citation: "21 Cdo 1234/2020",
        claim:
          "Nejvyšší soud v rozsudku sp. zn. 21 Cdo 1234/2020 dovodil opak.",
      }),
    });
  });

  test("asks nothing about a paragraph that cites no decision", () => {
    expect(
      decideAutomaticCitationCheck({
        checked: new Set(),
        paragraphText: "Strany se dohodly na rozhodčím řízení.",
      }),
    ).toEqual({ type: "skip", reason: "no_reference" });
  });

  test("a bracketed citation is asked about again when the sentence it supports changes", () => {
    const ask = (paragraphText: string, checked = new Set<string>()) =>
      decideAutomaticCitationCheck({ checked, paragraphText });
    const first = ask("The period starts anew. (See 21 Cdo 1/2020.)");
    expect(first).toMatchObject({
      type: "run",
      claim: "The period starts anew. (See 21 Cdo 1/2020.)",
    });
    const checked = new Set(first.type === "run" ? [first.key] : []);
    expect(
      ask("The period never starts anew. (See 21 Cdo 1/2020.)", checked),
    ).toMatchObject({ type: "run" });
    expect(
      ask(
        "Payment was made late. The period starts anew. (See 21 Cdo 1/2020.)",
        checked,
      ),
    ).toEqual({ type: "skip", reason: "already_checked" });
  });

  test("asks nothing where a citation supports no sentence", () => {
    expect(
      decideAutomaticCitationCheck({
        checked: new Set(),
        paragraphText: "Viz 21 Cdo 1/2020.",
      }),
    ).toEqual({ type: "skip", reason: "no_sentence" });
  });

  test("asks nothing twice about the same sentence", () => {
    const first = decideAutomaticCitationCheck({
      checked: new Set(),
      paragraphText: CITING_PARAGRAPH,
    });
    if (first.type !== "run") {
      throw new Error("the fixture must produce a check to repeat");
    }
    expect(
      decideAutomaticCitationCheck({
        checked: new Set([first.key]),
        paragraphText: CITING_PARAGRAPH,
      }),
    ).toEqual({ type: "skip", reason: "already_checked" });
  });

  test("an edit to another sentence of the paragraph asks nothing again", () => {
    const first = decideAutomaticCitationCheck({
      checked: new Set(),
      paragraphText: CITING_PARAGRAPH,
    });
    if (first.type !== "run") {
      throw new Error("the fixture must produce a check to repeat");
    }
    const edited = CITING_PARAGRAPH.replace(
      "Žalobce namítá promlčení.",
      "Žalobce v odvolání namítá promlčení nároku.",
    );
    expect(edited).not.toBe(CITING_PARAGRAPH);
    expect(
      decideAutomaticCitationCheck({
        checked: new Set([first.key]),
        paragraphText: edited,
      }),
    ).toEqual({ type: "skip", reason: "already_checked" });
  });

  test("an edit to the citing sentence asks again", () => {
    const first = decideAutomaticCitationCheck({
      checked: new Set(),
      paragraphText: CITING_PARAGRAPH,
    });
    if (first.type !== "run") {
      throw new Error("the fixture must produce a check to repeat");
    }
    const edited = CITING_PARAGRAPH.replace("dovodil opak", "dovodil totéž");
    const second = decideAutomaticCitationCheck({
      checked: new Set([first.key]),
      paragraphText: edited,
    });
    expect(second.type).toBe("run");
    expect(second).not.toEqual(first);
  });
});

describe("how an answer reads", () => {
  test("every relation the endpoint can answer with has a reading", () => {
    expect(Object.keys(CITATION_RELATION_DISPLAY).toSorted()).toEqual(
      [...CITATION_RELATION_READINGS].toSorted(),
    );
  });

  test("supporting is green and contradicting is red", () => {
    expect(CITATION_RELATION_DISPLAY.supports.tone).toBe("success");
    expect(CITATION_RELATION_DISPLAY.contradicts.tone).toBe("destructive");
  });
});

test("a finding names an opinion as an opinion and an open kind as a document", () => {
  expect(checkedDocumentOf("judgment")).toBe("decision");
  expect(checkedDocumentOf("opinion")).toBe("opinion");
  expect(checkedDocumentOf("other")).toBe("document");
  expect(checkedDocumentOf(null)).toBe("document");
});

describe("holding what the checks answered", () => {
  type Result = { runId: number; key: string; outcome: "answer" | "failure" };
  type Started = {
    runId: number;
    key: string;
    origin: "manual" | "automatic";
    /** `quiet` is an automatic check that failed: nothing to show. */
    outcome: "running" | "quiet" | Result["outcome"];
  };
  const key = fc.constantFrom("a", "b", "c", "d", "e", "f", "g");
  const step = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        type: fc.constant("start"),
        key,
        origin: fc.constantFrom("manual", "automatic"),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        type: fc.constantFrom("answer", "failure"),
        pick: fc.nat(),
      }),
    },
    // A sentence too long to send is refused as it is asked about.
    { weight: 1, arbitrary: fc.record({ type: fc.constant("refuse"), key }) },
    { weight: 1, arbitrary: fc.record({ type: fc.constant("dismiss") }) },
  );

  test("citation checks are held in the order they started, whatever order they end in", async () => {
    await assertProperty(
      "citation checks are held in the order they started, whatever order they end in",
      fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
        let runs: CitationCheckRuns<Result> = {
          results: [],
          running: [],
          dismissedThrough: 0,
        };
        const started: Started[] = [];
        let dismissedThrough = 0;
        for (const taken of steps) {
          switch (taken.type) {
            case "start": {
              const run = { runId: started.length + 1, key: taken.key };
              started.push({
                ...run,
                origin: taken.origin,
                outcome: "running",
              });
              runs = citationCheckTransition(runs, {
                type: "started",
                run: { ...run, citation: taken.key },
              });
              break;
            }
            case "answer":
            case "failure": {
              const open = started.filter(
                ({ outcome }) => outcome === "running",
              );
              const run = open.at(taken.pick % Math.max(open.length, 1));
              if (run === undefined) {
                break;
              }
              if (taken.type === "failure" && run.origin === "automatic") {
                run.outcome = "quiet";
                runs = citationCheckTransition(runs, {
                  type: "stopped",
                  runId: run.runId,
                });
                break;
              }
              run.outcome = taken.type;
              runs = citationCheckTransition(runs, {
                type: "answered",
                result: {
                  runId: run.runId,
                  key: run.key,
                  outcome: taken.type,
                },
              });
              break;
            }
            case "refuse": {
              const run = {
                runId: started.length + 1,
                key: taken.key,
                outcome: "failure",
              } as const;
              started.push({ ...run, origin: "manual" });
              runs = citationCheckTransition(runs, {
                type: "answered",
                result: run,
              });
              break;
            }
            case "dismiss":
              dismissedThrough = started.length;
              runs = citationCheckTransition(runs, {
                type: "dismissed",
                through: dismissedThrough,
              });
              break;
            default:
              taken satisfies never;
          }

          const current = started
            .slice(dismissedThrough)
            .toReversed()
            .filter(({ outcome }) => outcome !== "quiet");
          const answered = current.flatMap(({ key: asked, outcome, runId }) =>
            outcome === "running" || outcome === "quiet"
              ? []
              : [{ runId, key: asked, outcome }],
          );
          const superseded = (run: Pick<Started, "key" | "runId">) =>
            answered.some(
              (newer) => newer.key === run.key && newer.runId > run.runId,
            );
          expect(runs.results.at(0)?.runId ?? null).toBe(
            answered.at(0)?.runId ?? null,
          );
          expect(runs.results).toEqual(
            answered
              .filter((run) => !superseded(run))
              .slice(0, MAX_CITATION_CHECK_RESULTS),
          );
          expect(runs.running.map(({ runId }) => runId)).toEqual(
            current
              .filter((run) => run.outcome === "running" && !superseded(run))
              .map(({ runId }) => runId),
          );

          const shown = shownCitationChecks(runs);
          const runningKeys = new Set(runs.running.map((run) => run.key));
          expect(shown.results).toEqual(
            runs.results.filter((held) => !runningKeys.has(held.key)),
          );
          expect(shown.pending?.runId ?? null).toBe(
            runs.running.at(0)?.runId ?? null,
          );
        }
      }),
    );
  });

  test("an answer is not offered while its check runs again, whatever starts after", () => {
    const answer = { runId: 1, key: "a", outcome: "failure" } as const;
    const run = (runId: number, asked: string) => ({
      runId,
      key: asked,
      citation: asked,
    });
    const shown = shownCitationChecks<Result>({
      results: [answer],
      running: [run(3, "b"), run(2, "a")],
      dismissedThrough: 0,
    });

    expect(shown).toEqual({ results: [], pending: run(3, "b") });
  });
});
