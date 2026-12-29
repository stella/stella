/**
 * The fix is derived from the delta, never chosen by the model, so the tests
 * are about that derivation: which op each kind of difference produces, and
 * when the engine must refuse to produce one at all.
 */

import { describe, expect, test } from "bun:test";

import type { ReviewDelta } from "@/api/lib/document-review/review-delta";
import { buildGroundedReviewFix } from "@/api/lib/grounded-review-fix";

const BLOCK_TEXT =
  "Claims must be notified within 12 months of Completion, failing which they lapse.";
const CZECH_BLOCK_TEXT =
  "Poskytovatel odpovídá za škodu způsobenou porušením této smlouvy a nahradí ji objednateli.";

const HASH = "a".repeat(32);
const anchors = [{ blockId: "p-1", text: BLOCK_TEXT, blockContentHash: HASH }];
const czechAnchors = [
  { blockId: "p-1", text: CZECH_BLOCK_TEXT, blockContentHash: HASH },
];

const parameterDelta = (
  targetText: string,
  standardText: string,
  blockText = BLOCK_TEXT,
  standardBlockText = "within 6 months of Completion",
): ReviewDelta => ({
  kind: "parameter",
  target: {
    text: targetText,
    value: 12,
    unit: "months",
    citation: { blockId: "p-1", text: blockText },
  },
  standard: {
    text: standardText,
    value: 6,
    unit: "months",
    citation: { blockId: "p-9", text: standardBlockText },
  },
});

describe("buildGroundedReviewFix", () => {
  test("a parameter delta replaces the term inside its block", () => {
    expect(
      buildGroundedReviewFix({
        delta: parameterDelta("12 months", "6 months"),
        proposedText: null,
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toEqual({
      kind: "replaceInBlock",
      blockId: "p-1",
      find: "12 months",
      replace: "6 months",
    });
  });

  // Two occurrences mean the engine cannot say which one the finding is about.
  // An editor must; guessing would silently rewrite the wrong term.
  test("an ambiguous term yields no fix", () => {
    expect(
      buildGroundedReviewFix({
        delta: parameterDelta(
          "12 months",
          "6 months",
          "Notify within 12 months; indemnity claims within 12 months.",
        ),
        proposedText: null,
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });

  test("a term the cited block does not contain yields no fix", () => {
    expect(
      buildGroundedReviewFix({
        delta: parameterDelta("18 months", "6 months"),
        proposedText: null,
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });

  test("a parameter delta with nothing on the target side yields no fix", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "parameter", target: null, standard: null },
        proposedText: "within 6 months",
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });

  // The term is copied verbatim from the standard, so a standard in another
  // language would splice that language into the document. The term itself is
  // too short to tell; the block it was copied from is not.
  test("a term copied from a standard in another language yields no fix", () => {
    expect(
      buildGroundedReviewFix({
        delta: parameterDelta(
          "12 months",
          "6 měsíců",
          BLOCK_TEXT,
          "Nároky musí být oznámeny do 6 měsíců od dokončení, jinak zanikají.",
        ),
        proposedText: null,
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });

  test("an enumeration delta inserts the missing limbs after the block", () => {
    expect(
      buildGroundedReviewFix({
        delta: {
          kind: "enumeration",
          items: [
            {
              label: "management fees",
              inTarget: false,
              inStandard: true,
              citation: null,
            },
          ],
        },
        proposedText: "(e) any management fees paid to a Seller Group company;",
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toEqual({
      kind: "insertAfterBlock",
      blockId: "p-1",
      text: "(e) any management fees paid to a Seller Group company;",
    });
  });

  test("a presence delta inserts the absent term after the block", () => {
    expect(
      buildGroundedReviewFix({
        delta: {
          kind: "presence",
          term: "Losses",
          inTarget: false,
          inStandard: true,
        },
        proposedText: '"Losses" means all losses, liabilities and costs.',
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toEqual({
      kind: "insertAfterBlock",
      blockId: "p-1",
      text: '"Losses" means all losses, liabilities and costs.',
    });
  });

  test("targets the one changed numbered paragraph regardless of citation order", () => {
    const payment = {
      blockId: "p-2",
      text: "4.2 Payment is due in 60 days.",
      blockContentHash: HASH,
    };
    const invoices = {
      blockId: "p-1",
      text: "4.1 Send invoices by email.",
      blockContentHash: HASH,
    };
    const costs = {
      blockId: "p-3",
      text: "4.3 Each party bears its costs.",
      blockContentHash: HASH,
    };
    const replacement = "4.2 Payment is due in 30 days.";
    for (const targetAnchors of [
      [invoices, payment, costs],
      [costs, invoices, payment, invoices],
      [payment, costs, invoices],
    ]) {
      expect(
        buildGroundedReviewFix({
          delta: { kind: "language" },
          targetAnchors,
          proposedText: [invoices.text, replacement, costs.text].join(
            "\r\n\r\n",
          ),
          supportingEvidenceVerified: true,
          deviatingBlockId: null,
          targetLanguage: "EN-GB",
        }),
      ).toEqual({
        kind: "replaceInBlock",
        blockId: payment.blockId,
        find: payment.text,
        replace: replacement,
      });
    }
  });

  test("pairs every changed clause by label independently of citation order", () => {
    const original = Array.from({ length: 17 }, (_, index) => ({
      blockId: `p-${index}`,
      text: `4.${index + 1} Payment is due in 60 days.`,
      blockContentHash: HASH,
    }));
    for (const length of [3, 5, 17]) {
      const blocks = original.slice(0, length);
      const paragraphs = blocks.map(({ text }, index) =>
        index === 1 ? text : text.replace("60", "30"),
      );
      const replacements = blocks.flatMap(({ blockId, text }, index) =>
        index === 1
          ? []
          : [
              {
                blockId,
                find: text,
                replace: `4.${index + 1} Payment is due in 30 days.`,
              },
            ],
      );
      for (const targetAnchors of [
        blocks,
        blocks.toReversed(),
        [...blocks, ...blocks],
      ]) {
        expect(
          buildGroundedReviewFix({
            delta: { kind: "language" },
            targetAnchors,
            proposedText: paragraphs.join("\r\n"),
            supportingEvidenceVerified: true,
            deviatingBlockId: null,
            targetLanguage: "EN-GB",
          }),
        ).toEqual({ kind: "replaceParagraphs", replacements });
      }
    }
  });

  test("reused local labels only disqualify an edit to that label", () => {
    const first = {
      blockId: "p-1",
      text: "(a) Send invoices by email.",
      blockContentHash: HASH,
    };
    const last = {
      blockId: "p-3",
      text: "(a) Send notices by post.",
      blockContentHash: HASH,
    };
    const term = {
      blockId: "p-2",
      text: "4.2 Payment is due in 60 days.",
      blockContentHash: HASH,
    };
    const replace = "4.2 Payment is due in 30 days.";
    const propose = (proposedText: string) =>
      buildGroundedReviewFix({
        delta: { kind: "language" },
        targetAnchors: [last, first, term],
        proposedText,
        supportingEvidenceVerified: true,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      });
    expect(propose([first.text, replace, last.text].join("\n"))).toEqual({
      kind: "replaceInBlock",
      blockId: term.blockId,
      find: term.text,
      replace,
    });
    expect(
      propose([first.text, replace, "(a) Send notices by email."].join("\n")),
    ).toBeNull();
  });

  test("keeps ambiguous or incomplete wording changes out of the suggestion queue", () => {
    const first = {
      blockId: "p-1",
      text: "4.1 Send invoices by email.",
      blockContentHash: HASH,
    };
    const last = {
      blockId: "p-2",
      text: "4.2 Payment is due in 60 days.",
      blockContentHash: HASH,
    };
    const changed = "4.2 Payment is due in 30 days.";
    for (const [targetAnchors, proposedText] of [
      [[first, last], changed],
      [[first, last], `${first.text}\n${last.text}`],
      [[first], `4.1 Send invoices by post.\n${changed}`],
      [[first, last], `4.2 Send invoices by post.\n${changed}`],
      [
        [first, { ...last, text: "4.1 Other text." }],
        `4.1 Send invoices by post.\n${changed}`,
      ],
      [[first, last], `4.3 Send invoices by post.\n${changed}`],
      [[first, last], `${first.text}\n4.3 Interest accrues daily.`],
      [[first, last], `${first.text}\n${changed}\n4.3 Interest accrues daily.`],
      [[first, last], `${first.text}\n${first.text}`],
      [[first, { ...last, text: first.text }], `${first.text}\n${changed}`],
      [[first, last, { ...first, text: changed }], `${first.text}\n${changed}`],
      [
        [first, { ...last, text: "Payment is due in 60 days." }],
        `${first.text}\nPayment is due in 30 days.`,
      ],
    ] as const) {
      expect(
        buildGroundedReviewFix({
          delta: { kind: "language" },
          targetAnchors,
          proposedText,
          supportingEvidenceVerified: true,
          deviatingBlockId: null,
          targetLanguage: "EN-GB",
        }),
      ).toBeNull();
    }
  });

  describe("one paragraph of wording for a clause cited across several", () => {
    const heading = {
      blockId: "p-1",
      text: "Limitation of liability",
      blockContentHash: "1".repeat(32),
    };
    const exclusion = {
      blockId: "p-2",
      text: "8.1 Neither party is liable for loss of profit.",
      blockContentHash: "2".repeat(32),
    };
    const cap = {
      blockId: "p-3",
      text: "8.2\tLiability is capped at three months of fees.",
      blockContentHash: "3".repeat(32),
    };
    const wording = "Liability is capped at twelve months of fees.";
    const propose = ({
      deviatingBlockId,
      proposedText = wording,
      targetAnchors = [heading, exclusion, cap],
    }: {
      deviatingBlockId: string | null;
      proposedText?: string;
      targetAnchors?: Parameters<
        typeof buildGroundedReviewFix
      >[0]["targetAnchors"];
    }) =>
      buildGroundedReviewFix({
        delta: { kind: "language" },
        targetAnchors,
        proposedText,
        supportingEvidenceVerified: true,
        deviatingBlockId,
        targetLanguage: "EN-GB",
      });

    test("replaces the named paragraph and keeps its typed number", () => {
      const fix = {
        kind: "replaceBlock",
        blockId: cap.blockId,
        text: `8.2\t${wording}`,
        blockContentHash: cap.blockContentHash,
      } as const;
      for (const targetAnchors of [
        [heading, exclusion, cap],
        [cap, exclusion, heading],
        [cap, exclusion, cap],
      ]) {
        expect(
          propose({ deviatingBlockId: cap.blockId, targetAnchors }),
        ).toEqual(fix);
      }
      expect(
        propose({
          deviatingBlockId: cap.blockId,
          proposedText: `8.2 ${wording}`,
        }),
      ).toEqual({ ...fix, text: `8.2 ${wording}` });
      expect(propose({ deviatingBlockId: null, targetAnchors: [cap] })).toEqual(
        fix,
      );
    });

    test("yields no fix unless one cited paragraph is named", () => {
      expect(propose({ deviatingBlockId: null })).toBeNull();
      expect(propose({ deviatingBlockId: "p-9" })).toBeNull();
      expect(
        propose({ deviatingBlockId: cap.blockId, targetAnchors: [heading] }),
      ).toBeNull();
    });

    test("keeps the paragraph's typed number and every word of the wording", () => {
      const openings = [
        wording,
        "(Seller) pays the costs.",
        "12.5 % of the fees is the cap.",
        "1.5 (one and a half) times the annual fees is the cap.",
        "1.5 Millionen EUR beträgt die Haftungsgrenze.",
        "100.000 Kč je maximální náhrada škody.",
        "30. Juni 2026 endet die Frist.",
        "30. června 2026 končí lhůta.",
        "14.1 The cap applies per contract year.",
        "30 days' written notice is required.",
      ];
      const numberings = ["", "8.2 ", "8.2\t", "3. ", "(iv) ", "8.2 (a) "];
      for (const proposedText of openings) {
        const opensWithNumber = /^(?:\d+\.\d+|\d+\.) /u.test(proposedText);
        for (const numbering of numberings) {
          expect(
            propose({
              deviatingBlockId: null,
              proposedText,
              targetAnchors: [{ ...cap, text: `${numbering}Old wording.` }],
            }),
          ).toMatchObject({
            kind: "replaceBlock",
            text: opensWithNumber
              ? proposedText
              : `${numbering}${proposedText}`,
          });
        }
      }
    });

    test("yields no fix when only the typed number tells them apart", () => {
      for (const targetAnchors of [[cap], [exclusion, cap]]) {
        expect(
          propose({
            deviatingBlockId: cap.blockId,
            proposedText: "Liability is capped at three months of fees.",
            targetAnchors,
          }),
        ).toBeNull();
      }
    });

    test("yields no fix when the named paragraph contradicts the wording", () => {
      expect(
        propose({
          deviatingBlockId: exclusion.blockId,
          proposedText: `8.2 ${wording}`,
        }),
      ).toBeNull();
      expect(
        propose({ deviatingBlockId: cap.blockId, proposedText: cap.text }),
      ).toBeNull();
      expect(
        propose({
          deviatingBlockId: cap.blockId,
          proposedText: "1.5 Millionen EUR beträgt die Haftungsgrenze.",
        }),
      ).toBeNull();
      const limbs = ["8.2 (a) Loss of profit.", "8.2 (b) The cap."].map(
        (text, index) => ({ ...cap, blockId: `limb-${index}`, text }),
      );
      expect(
        propose({
          deviatingBlockId: "limb-0",
          proposedText: `8.2  (b) ${wording}`,
          targetAnchors: limbs,
        }),
      ).toBeNull();
    });

    test("yields no fix for several paragraphs of wording or an unhashed block", () => {
      expect(
        propose({
          deviatingBlockId: cap.blockId,
          proposedText: `${wording}\nThe cap applies per contract year.`,
        }),
      ).toBeNull();
      expect(
        propose({
          deviatingBlockId: cap.blockId,
          targetAnchors: [exclusion, { ...cap, blockContentHash: null }],
        }),
      ).toBeNull();
    });
  });

  test("repeated citations of one block still permit a single wording edit", () => {
    const proposedText = "Claims must be notified promptly.";
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        targetAnchors: [...anchors, ...anchors],
        proposedText,
        supportingEvidenceVerified: true,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toEqual({
      kind: "replaceBlock",
      blockId: "p-1",
      text: proposedText,
      blockContentHash: HASH,
    });
  });

  test("a language delta replaces the whole block", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText: "Fairly Disclosed means disclosed in sufficient detail.",
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toEqual({
      kind: "replaceBlock",
      blockId: "p-1",
      text: "Fairly Disclosed means disclosed in sufficient detail.",
      blockContentHash: HASH,
    });
  });

  // Without the hash the editor could not tell that the paragraph has changed
  // since the review read it.
  test("a block without a content hash is never replaced whole", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText: "Fairly Disclosed means disclosed in sufficient detail.",
        supportingEvidenceVerified: true,
        targetAnchors: anchors.map((anchor) => ({
          ...anchor,
          blockContentHash: null,
        })),
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });

  test("wording in another language than the document's is not an edit", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText:
          "The provider is liable for damage caused by a breach of this agreement and shall compensate the customer.",
        supportingEvidenceVerified: true,
        targetAnchors: czechAnchors,
        deviatingBlockId: null,
        targetLanguage: "CS",
      }),
    ).toBeNull();
  });

  // No resolved language means no claim to enforce; the guard stands down
  // rather than reject on a guess.
  test("a document with no resolved language gets no language guard", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText: "The provider is liable for damage caused by a breach.",
        supportingEvidenceVerified: true,
        targetAnchors: czechAnchors,
        deviatingBlockId: null,
        targetLanguage: null,
      }),
    ).toEqual({
      kind: "replaceBlock",
      blockId: "p-1",
      text: "The provider is liable for damage caused by a breach.",
      blockContentHash: HASH,
    });
  });

  test("an ungrounded conclusion never becomes an executable edit", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText: "Some replacement.",
        supportingEvidenceVerified: false,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });

  test("no anchor and no proposed text both yield no fix", () => {
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText: "Some replacement.",
        supportingEvidenceVerified: true,
        targetAnchors: [],
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
    expect(
      buildGroundedReviewFix({
        delta: { kind: "language" },
        proposedText: "   ",
        supportingEvidenceVerified: true,
        targetAnchors: anchors,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      }),
    ).toBeNull();
  });
});
