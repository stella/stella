import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CitationDocument } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  citationPassageIn,
  citationTextFields,
  CitationTextGateError,
  polarityExcerptIn,
} from "@/api/handlers/case-law/decisions/citation-passages";
import { decisionTextCompletionOf } from "@/api/handlers/case-law/decisions/text-completion";
import { LIMITS } from "@/api/lib/limits";

const astOf = (paragraphs: readonly { anchorId: string; text: string }[]) =>
  new CitationDocument({
    version: 1,
    source: { system: "test", documentId: "d1", webUrl: "", printUrl: "" },
    metadata: {
      caseNumber: "29 Cdo 123/2024",
      court: "Nejvyšší soud",
      ecli: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
      decisionDate: "2024-02-01",
      decisionType: "rozsudek",
      keywords: [],
      statutes: [],
    },
    blocks: paragraphs.map(({ anchorId, text }, index) => ({
      id: `b${String(index)}`,
      anchorId,
      type: "paragraph",
      inlines: [{ type: "text", text }],
      plainText: text,
    })),
  });

/**
 * Which block a citation is read from is `findCitationPassage`'s rule and is
 * covered in `@stll/legal-ast`. What this read owns is how much of that block
 * travels with an agent-facing citation.
 */
describe("the excerpt a citation travels with", () => {
  test("is the whole paragraph when it fits, and says it was not cut", () => {
    const citationText = "21 Cdo 500/2019";
    const blockText = `Soud odkázal na ${citationText}.`;
    expect(blockText.length).toBeLessThan(LIMITS.caseLawCitationPassageChars);

    const passage = citationPassageIn({
      ast: astOf([{ anchorId: "p1", text: blockText }]),
      citationText,
    });

    expect(passage).toEqual({
      anchorId: "p1",
      text: blockText,
      truncated: false,
      mention: "sole",
    });
  });

  test("is bounded, keeps the citation inside it, and says it was cut", () => {
    const citationText = "21 Cdo 500/2019";
    const filler = "x".repeat(LIMITS.caseLawCitationPassageChars * 2);
    const passage = citationPassageIn({
      ast: astOf([
        { anchorId: "p4", text: `${filler} ${citationText} ${filler}` },
      ]),
      citationText,
    });

    expect(passage?.text.length).toBe(LIMITS.caseLawCitationPassageChars);
    expect(passage?.text).toContain(citationText);
    // An agent reading this as the whole paragraph would be reading a cut one.
    expect(passage?.truncated).toBe(true);
  });

  test("cuts to a smaller allowance around the citation", () => {
    const citationText = "21 Cdo 500/2019";
    const filler = "x".repeat(LIMITS.caseLawCitationPassageChars);
    const passage = citationPassageIn({
      ast: astOf([
        { anchorId: "p4", text: `${filler} ${citationText} ${filler}` },
      ]),
      citationText,
      maxChars: LIMITS.caseLawCitationCompactPassageChars,
    });

    expect(passage?.text.length).toBe(
      LIMITS.caseLawCitationCompactPassageChars,
    );
    expect(passage?.text).toContain(citationText);
    expect(passage?.truncated).toBe(true);
  });

  test("has no passage when the paragraph does not satisfy the filter", () => {
    const citationText = "21 Cdo 500/2019";
    const ast = astOf([
      { anchorId: "p4", text: `Soud odkázal na ${citationText}.` },
    ]);

    expect(
      citationPassageIn({
        ast,
        citationText,
        paragraphMatches: () => false,
      }),
    ).toBeNull();
    expect(
      citationPassageIn({
        ast,
        citationText,
        paragraphMatches: (paragraph) => paragraph.includes("odkázal"),
      })?.anchorId,
    ).toBe("p4");
  });

  test("keeps a citation at the very end of a long paragraph", () => {
    const citationText = "21 Cdo 500/2019";
    const passage = citationPassageIn({
      ast: astOf([
        {
          anchorId: "p5",
          text: `${"x".repeat(LIMITS.caseLawCitationPassageChars * 2)} ${citationText}`,
        },
      ]),
      citationText,
    });

    expect(passage?.text).toEndWith(citationText);
  });

  test("carries the mention the shared rule reported", () => {
    const passage = citationPassageIn({
      ast: astOf([
        { anchorId: "p1", text: "Přehled: 21 Cdo 500/2019." },
        {
          anchorId: "p9",
          text: "Od závěrů rozsudku 21 Cdo 500/2019 se senát odchyluje.",
        },
      ]),
      citationText: "21 Cdo 500/2019",
    });

    expect(passage?.anchorId).toBe("p9");
    expect(passage?.mention).toBe("latest_of_several");
  });

  test("keeps the review quote verbatim beside the canonical citation excerpt", () => {
    const evidenceQuote = "The earlier decision concerns different facts.";
    const classified = "The court cites 21 Cdo 500/2019.";
    const passage = citationPassageIn({
      ast: astOf([
        { anchorId: "p1", text: classified },
        { anchorId: "p2", text: `21 Cdo 500/2019: ${evidenceQuote}` },
      ]),
      citationText: "21 Cdo 500/2019",
      classifiedBlockIds: ["b0"],
      evidenceQuote,
    });
    expect(passage).toEqual({
      anchorId: "p1",
      text: classified,
      mention: "classified_section",
      truncated: false,
      evidenceQuote,
      evidenceAnchorId: "p2",
    });
  });

  test("anchors a review quote in a paragraph that does not repeat the citation", () => {
    const evidenceQuote = "That ruling concerned a different contract.";
    const citing = "The court cites 21 Cdo 500/2019.";
    const passage = citationPassageIn({
      ast: astOf([
        { anchorId: "p1", text: citing },
        { anchorId: "p2", text: `However, ${evidenceQuote}` },
      ]),
      citationText: "21 Cdo 500/2019",
      evidenceQuote,
    });
    expect(passage).toMatchObject({
      anchorId: "p1",
      evidenceQuote,
      evidenceAnchorId: "p2",
    });
  });

  test("does not publish a quote absent from the decision text", () => {
    const passage = citationPassageIn({
      ast: astOf([{ anchorId: "p1", text: "21 Cdo 500/2019 is cited." }]),
      citationText: "21 Cdo 500/2019",
      evidenceQuote: "Different facts.",
    });
    expect(passage).not.toHaveProperty("evidenceQuote");
  });

  test("is absent when no paragraph carries the citation", () => {
    expect(
      citationPassageIn({
        ast: astOf([{ anchorId: "p1", text: "Nic k věci." }]),
        citationText: "21 Cdo 500/2019",
      }),
    ).toBeNull();
  });
});

describe("stored polarity evidence windows", () => {
  test("slice the original joined sections across Unicode and section boundaries", async () => {
    await assertProperty(
      "slice the original joined sections across Unicode and section boundaries",
      fc.property(
        fc.array(
          fc
            .array(
              fc.constantFrom("ě", "😀", "e\u0301", " ", "\n", "\t", "X"),
              { minLength: 1, maxLength: 40 },
            )
            .map((characters) => characters.join("")),
          { minLength: 1, maxLength: 8 },
        ),
        fc.nat(),
        fc.nat(),
        (texts, first, second) => {
          const text = texts.join("\n");
          const start = first % text.length;
          const end = start + 1 + (second % (text.length - start));
          const sections = texts.map((sectionText, index) => ({
            index,
            text: sectionText,
            type: "unknown" as const,
            title: null,
          }));
          expect(
            polarityExcerptIn({ sections, evidenceWindows: [{ start, end }] }),
          ).toBe(text.slice(start, end));
        },
      ),
    );
  });

  test("evidence windows belong to the same spacing revision as their sections", () => {
    const citation = "12 Cdo 34/2026";
    const original = `AaBs: ${citation}.`;
    const revised = `A a B s: ${citation}.`;
    const excerpt = (text: string, start: number) =>
      polarityExcerptIn({
        sections: [{ index: 0, text, type: "unknown", title: null }],
        evidenceWindows: [{ start, end: start + citation.length }],
      });

    const oldStart = original.indexOf(citation);
    expect(excerpt(original, oldStart)).toBe(citation);
    // The old interval is still in bounds, so a bounds check cannot
    // establish that an excerpt belongs to the new revision.
    expect(excerpt(revised, oldStart)).not.toBe(citation);
    expect(excerpt(revised, revised.indexOf(citation))).toBe(citation);
  });

  test("unknown offsets never substitute a display passage", () => {
    const sections = [
      {
        index: 0,
        text: "Synthetic citation window",
        type: "unknown" as const,
        title: null,
      },
    ];
    expect(polarityExcerptIn({ sections, evidenceWindows: null })).toBeNull();
    expect(
      polarityExcerptIn({
        sections: null,
        evidenceWindows: [{ start: 0, end: 2 }],
      }),
    ).toBeNull();
    expect(
      polarityExcerptIn({ sections, evidenceWindows: [{ start: -1, end: 2 }] }),
    ).toBeNull();
    expect(
      polarityExcerptIn({ sections, evidenceWindows: [{ start: 2, end: 1 }] }),
    ).toBeNull();
  });
});

test("widely separated polarity mentions return bounded evidence with an explicit omission", () => {
  const prefix = "Synthetic rejection 😀 ";
  const suffix = " Separate opinion conclusion.";
  const original =
    prefix + "middle ".repeat(LIMITS.caseLawCitationPassageChars) + suffix;
  const excerpt = polarityExcerptIn({
    sections: [
      { index: 0, text: original, type: "argumentation", title: null },
    ],
    evidenceWindows: [{ start: 0, end: original.length }],
  });
  expect(excerpt?.length).toBe(LIMITS.caseLawCitationPassageChars);
  expect(excerpt).toStartWith(prefix);
  expect(excerpt).toEndWith(suffix);
  expect(excerpt).toContain("\n[…]\n");
});

test("every long evidence window stays bounded and preserves both recorded ends", async () => {
  await assertProperty(
    "every long evidence window stays bounded and preserves both recorded ends",
    fc.property(
      fc.integer({
        min: LIMITS.caseLawCitationPassageChars + 1,
        max: LIMITS.caseLawCitationPassageChars * 10,
      }),
      fc.constantFrom("ě", "😀", "e\u0301", "\t", " "),
      (length, character) => {
        const prefix = "Synthetic first mention ";
        const suffix = " Synthetic last mention";
        const text = prefix + character.repeat(length) + suffix;
        const excerpt = polarityExcerptIn({
          sections: [{ index: 0, text, type: "argumentation", title: null }],
          evidenceWindows: [{ start: 0, end: text.length }],
        });
        expect(excerpt?.length).toBeLessThanOrEqual(
          LIMITS.caseLawCitationPassageChars,
        );
        expect(excerpt).toStartWith(prefix);
        expect(excerpt).toEndWith(suffix);
        expect(excerpt).toContain("\n[…]\n");
      },
    ),
  );
});

test("a text-eligibility failure returns no citation text and an incomplete reason", async () => {
  const citationText = "21 Cdo 500/2019";
  const text = {
    type: "gate-failed",
    error: new CitationTextGateError({
      message: "Synthetic read failure",
      reason: "gate_failed",
    }),
  } as const;
  expect(
    citationTextFields({
      text,
      textWithheldReason: null,
      citationText,
      sectionIndex: 0,
      evidenceWindows: [{ start: 0, end: 10 }],
    }),
  ).toEqual({
    citationText: null,
    passage: null,
    evidenceExcerpt: null,
    textIncompleteReason: "gate_failed",
  });
});

test("an absent analysis retains eligible citation text without excerpts", () => {
  expect(
    citationTextFields({
      text: { type: "absent-ast" },
      textWithheldReason: null,
      citationText: "21 Cdo 500/2019",
      sectionIndex: 0,
      evidenceWindows: [{ start: 0, end: 10 }],
    }),
  ).toEqual({
    citationText: "21 Cdo 500/2019",
    passage: null,
    evidenceExcerpt: null,
    textIncompleteReason: "absent_ast",
  });
});

test("eligible citation text preserves doctrine evidence without polarity windows", () => {
  const citationText = "21 Cdo 500/2019";
  const evidenceQuote = "The earlier decision concerns different facts.";
  const fields = citationTextFields({
    text: {
      type: "eligible",
      ast: astOf([
        { anchorId: "citation", text: `See ${citationText}.` },
        { anchorId: "doctrine", text: evidenceQuote },
      ]),
      sections: null,
    },
    citationText,
    sectionIndex: null,
    textWithheldReason: null,
    evidenceWindows: null,
    evidenceQuote,
  });
  expect(fields.evidenceExcerpt).toBeNull();
  expect(fields.passage).toMatchObject({
    anchorId: "citation",
    evidenceQuote,
    evidenceAnchorId: "doctrine",
  });
});

test("a citing decision country change invalidates text even within the admitted surface", async () => {
  const eligibility = {
    redistributable: true,
    textRevisionFingerprint: "same-text-revision",
    descriptor: { allowsDerivedAi: true },
    documentUrl: null,
  };
  const original = decisionTextCompletionOf({ ...eligibility, country: "CZE" });
  const changed = decisionTextCompletionOf({ ...eligibility, country: "SVK" });
  expect(changed.textEligibilityFingerprint).not.toBe(
    original.textEligibilityFingerprint,
  );
});
