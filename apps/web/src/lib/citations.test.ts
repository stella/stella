import { describe, expect, test } from "bun:test";

import {
  answerSourceIn,
  citationFileFieldId,
  iterateJustificationCitations,
} from "@/lib/citations";
import type { JustificationContent } from "@/lib/types";

describe("the place an answer opens its file at", () => {
  const pages = (fileFieldId: string, pageNumbers: number[]) =>
    ({
      kind: "pdf-bates",
      fileFieldId,
      statements: pageNumbers.map((pageNumber) => ({
        text: "quoted",
        citations: [{ bates: `B-${String(pageNumber)}`, pageNumber }],
      })),
    }) satisfies JustificationContent["blocks"][number];
  const wordQuote = (citationStatus: "verified" | "unverified") =>
    ({
      kind: "docx-folio",
      fileFieldId: "field-1",
      statements: [
        {
          text: "quoted",
          citations: [
            citationStatus === "verified"
              ? { citationStatus, blockId: "b1", text: "clause" }
              : { citationStatus, text: "clause" },
          ],
        },
      ],
    }) satisfies JustificationContent["blocks"][number];
  const sourceOf = (...blocks: JustificationContent["blocks"]) =>
    answerSourceIn({
      content: { version: 1, blocks },
      fileFieldId: "field-1",
    });

  test("the first page it cites in that file", () => {
    expect(
      sourceOf(pages("field-2", [1]), pages("field-1", [7, 3, 5])),
    ).toEqual({ kind: "page", pageNumber: 3 });
  });

  test("the passage of a Word file, which has no fixed pages", () => {
    expect(sourceOf(wordQuote("verified"))).toEqual({ kind: "passage" });
  });

  test("nowhere for a quote not found in the file, or none at all", () => {
    expect(sourceOf(wordQuote("unverified"))).toBeNull();
    expect(sourceOf(pages("field-2", [1]))).toBeNull();
    expect(sourceOf()).toBeNull();
  });
});

describe("iterateJustificationCitations — docx-folio status threading", () => {
  test("a verified citation yields a navigable blockId", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        {
          kind: "docx-folio",
          fileFieldId: "field-1",
          statements: [
            {
              text: "The buyer indemnifies the seller.",
              citations: [
                {
                  citationStatus: "verified",
                  blockId: "AAAA0001",
                  text: "The buyer indemnifies the seller.",
                },
              ],
            },
          ],
        },
      ],
    };

    const citations = [...iterateJustificationCitations(content)];
    expect(citations).toEqual([
      {
        kind: "docx-folio",
        citationStatus: "verified",
        fileFieldId: "field-1",
        blockId: "AAAA0001",
        text: "The buyer indemnifies the seller.",
      },
    ]);
  });

  test("an unverified citation yields no navigable target", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        {
          kind: "docx-folio",
          fileFieldId: "field-1",
          statements: [
            {
              text: "claim",
              citations: [
                {
                  citationStatus: "unverified",
                  text: "The tenant waived all remedies.",
                },
              ],
            },
          ],
        },
      ],
    };

    const citation = [...iterateJustificationCitations(content)].at(0);
    expect(citation?.kind).toBe("docx-folio");
    if (citation?.kind !== "docx-folio") {
      throw new Error("expected a docx-folio citation");
    }
    expect(citation.citationStatus).toBe("unverified");
    // The union has no `blockId` on the unverified branch — the click
    // handlers key navigation off its presence, so an unverified citation
    // is non-navigable by construction.
    expect("blockId" in citation).toBe(false);
  });
});

describe("iterateJustificationCitations — pdf-bates block", () => {
  test("yields one citation per bates reference", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        {
          kind: "pdf-bates",
          fileFieldId: "pdf-field-1",
          statements: [
            {
              text: "Clause 4.1 applies.",
              citations: [
                { bates: "ACME-0001", pageNumber: 1 },
                { bates: "ACME-0002", pageNumber: 2 },
              ],
            },
          ],
        },
      ],
    };

    const citations = [...iterateJustificationCitations(content)];
    expect(citations).toEqual([
      {
        kind: "pdf-bates",
        fileFieldId: "pdf-field-1",
        bates: "ACME-0001",
        pageNumber: 1,
      },
      {
        kind: "pdf-bates",
        fileFieldId: "pdf-field-1",
        bates: "ACME-0002",
        pageNumber: 2,
      },
    ]);
  });
});

describe("iterateJustificationCitations — mixed blocks", () => {
  test("yields citations from all document blocks and skips playbook-verdict", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        {
          kind: "pdf-bates",
          fileFieldId: "pdf-field-1",
          statements: [
            { text: "first", citations: [{ bates: "REF-001", pageNumber: 5 }] },
          ],
        },
        {
          // playbook-verdict carries no document citations — should be skipped
          kind: "playbook-verdict",
          rationale: "Meets tier 2",
        },
        {
          kind: "docx-folio",
          fileFieldId: "docx-field-1",
          statements: [
            {
              text: "second",
              citations: [
                {
                  citationStatus: "verified",
                  blockId: "BLK-42",
                  text: "second",
                },
              ],
            },
          ],
        },
      ],
    };

    const citations = [...iterateJustificationCitations(content)];
    expect(citations).toHaveLength(2);
    expect(citations[0]).toMatchObject({ kind: "pdf-bates", bates: "REF-001" });
    expect(citations[1]).toMatchObject({
      kind: "docx-folio",
      blockId: "BLK-42",
    });
  });
});

describe("iterateJustificationCitations — empty input", () => {
  test("yields nothing for an empty blocks array", () => {
    const content: JustificationContent = { version: 1, blocks: [] };
    expect([...iterateJustificationCitations(content)]).toEqual([]);
  });

  test("yields nothing for blocks with no statements", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        { kind: "pdf-bates", fileFieldId: "f", statements: [] },
        { kind: "docx-folio", fileFieldId: "f", statements: [] },
      ],
    };
    expect([...iterateJustificationCitations(content)]).toEqual([]);
  });
});

describe("iterateJustificationCitations — decision passages", () => {
  test("a cited passage of a decision is a citation with no file behind it", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        {
          kind: "decision-passage",
          anchorId: "p-12",
          courtParagraphNumber: 8,
          excerpt: "the holding",
        },
      ],
    };

    const citations = [...iterateJustificationCitations(content)];

    expect(citations).toEqual([
      {
        kind: "decision-passage",
        anchorId: "p-12",
        courtParagraphNumber: 8,
        excerpt: "the holding",
      },
    ]);
    expect(citations.map(citationFileFieldId)).toEqual([null]);
  });

  // The corpus is public: a decision passage must never be filtered against,
  // or attributed to, a workspace file the way a page or a block is.
  test("only a document citation names a file field", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        {
          kind: "pdf-bates",
          fileFieldId: "field-1",
          statements: [
            { text: "as filed", citations: [{ bates: "B1", pageNumber: 3 }] },
          ],
        },
        {
          kind: "decision-passage",
          anchorId: "p-1",
          courtParagraphNumber: null,
          excerpt: "as held",
        },
      ],
    };

    expect(
      [...iterateJustificationCitations(content)].map(citationFileFieldId),
    ).toEqual(["field-1", null]);
  });

  test("blocks of every kind are walked in document order", () => {
    const content: JustificationContent = {
      version: 1,
      blocks: [
        { kind: "playbook-verdict", rationale: "graded" },
        {
          kind: "decision-passage",
          anchorId: "p-1",
          courtParagraphNumber: null,
          excerpt: "first",
        },
        {
          kind: "docx-folio",
          fileFieldId: "field-1",
          statements: [
            {
              text: "quoted",
              citations: [
                { citationStatus: "verified", blockId: "b1", text: "clause" },
              ],
            },
          ],
        },
        {
          kind: "decision-passage",
          anchorId: "p-2",
          courtParagraphNumber: null,
          excerpt: "second",
        },
      ],
    };

    expect(
      [...iterateJustificationCitations(content)].map(
        (citation) => citation.kind,
      ),
    ).toEqual(["decision-passage", "docx-folio", "decision-passage"]);
  });
});
