import { describe, expect, test } from "bun:test";

import type {
  Block,
  DecisionDocumentAst,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";

import { inspectDocumentEuProvisionCitations } from "./eu-document-provision-citations.js";
import { locateEuProvisionCitations } from "./eu-provision-citations.js";

const paragraph = (
  text: string,
  id = "body",
  role: "argumentation" | "quote" | "summary" = "argumentation",
): ParagraphBlock => ({
  type: "paragraph",
  id,
  anchorId: id,
  role,
  inlines: [{ type: "text", text }],
  plainText: text,
});
const document = (
  blocks: Block[],
  documentId = "example",
): DecisionDocumentAst => ({
  version: 1,
  source: { system: "test", documentId, webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: "2026-12-01",
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
});
const inspect = (blocks: Block[]) =>
  inspectDocumentEuProvisionCitations(document(blocks), { revision: "1" });
const resolved = (blocks: Block[]) =>
  inspect(blocks).filter((item) => item.status === "resolved");
const declaration = "Regulation (EU) 2016/679.";
const bare = "Article 6(1)(a) of Regulation 2016/679.";

describe("closed-world EU numbered document evidence", () => {
  test("one earlier explicit numbered declaration, complete path and exact independent evidence", () => {
    const text = `${declaration} ${bare}`;
    const rows = resolved([paragraph(text)]);
    expect(rows).toHaveLength(1);
    const row = rows.at(0);
    if (row?.status !== "resolved") {
      throw new Error("Expected inherited citation");
    }
    expect(row.citation.act.celex).toBe("32016R0679");
    expect(row.citation.source).toBe("same-instrument-in-document");
    expect(row.citation.reference.subsection).toBe("1");
    expect(row.citation.reference.letter).toBe("a");
    expect(row.citation.evidenceText).toBe("Regulation (EU) 2016/679");
    expect(
      text.slice(
        row.citation.evidenceSpan.start,
        row.citation.evidenceSpan.end,
      ),
    ).toBe(row.citation.evidenceText);
    expect(row.citation.evidencePieceId).toBe("body");
    expect(row.citation.appliedVersion).toEqual({ type: "not_stated" });
    expect(locateEuProvisionCitations(text)).toHaveLength(0);
  });

  test("contiguous same-role paragraphs share a field, each proof stays in one piece", () => {
    const rows = resolved([
      paragraph(declaration, "proof"),
      paragraph(bare, "reference"),
    ]);
    expect(rows).toHaveLength(1);
    const row = rows.at(0);
    if (row?.status !== "resolved") {
      throw new Error("Expected inherited citation");
    }
    expect(row.pieceId).toBe("reference");
    expect(row.citation.evidencePieceId).toBe("proof");
    expect(row.citation.evidenceSpan).toEqual({
      start: 0,
      end: declaration.length - 1,
    });
  });

  for (const [positive, reference, celex] of [
    [
      "Council Directive 93/13/EEC.",
      "Article 6 of Directive 93/13.",
      "31993L0013",
    ],
    ["nařízení (EU) 2016/679.", "čl. 6 nařízení 2016/679.", "32016R0679"],
    ["nariadenie (EÚ) 2016/679.", "čl. 6 nariadenia 2016/679.", "32016R0679"],
    [
      "rozporządzenia (UE) 2016/679.",
      "art. 6 rozporządzenia 2016/679.",
      "32016R0679",
    ],
    ["(EU) 2016/679 rendelet.", "a 2016/679 rendelet 6. cikke.", "32016R0679"],
  ] as const) {
    test(`shared language profile: ${positive}`, () => {
      const row = resolved([paragraph(`${positive} ${reference}`)]).at(0);
      expect(row?.status === "resolved" ? row.citation.act.celex : null).toBe(
        celex,
      );
    });
  }

  for (const extra of [
    "nařízení vlády č. 2016/679 Sb.",
    "nařízení obce 2016/679.",
    "rozporządzenia Rady Ministrów nr 2016/679.",
    "rozporządzenia nr 2016/679 Wojewody.",
    "regolamento 2016/679 della Regione.",
    "UnrecognizedAuthority 2016/679.",
    "The number 2016/679.",
    "Unknown 679/2016.",
    "Unknown 2016 ⁄ 679.",
    "Unknown 2016                 /679.",
  ]) {
    test(`any unproven homonym vetoes, even if noun grammar misses it: ${extra}`, () => {
      const rows = inspect([paragraph(`${declaration} ${extra} ${bare}`)]);
      expect(rows.some((item) => item.status === "resolved")).toBe(false);
      expect(
        rows.some(
          (item) =>
            item.status === "unbound" && item.reason === "unproven-homonym",
        ),
      ).toBe(true);
    });
  }

  test("later unproven homonym vetoes earlier candidate; all list items refuse", () => {
    expect(
      resolved([
        paragraph(
          `${declaration} ${bare} National 2016/679. Articles 2, 3 and 4 of Regulation 2016/679.`,
        ),
      ]),
    ).toHaveLength(0);
  });
  for (const tail of [
    "of the municipality",
    "der Gemeinde",
    "Wojewody",
    "della Regione",
    "of an unknown authority",
  ]) {
    test(`a qualified continuation is not a bare mention: ${tail}`, () => {
      expect(
        inspect([
          paragraph(`${declaration} Article 6 of Regulation 2016/679 ${tail}.`),
        ]).at(0),
      ).toMatchObject({
        status: "unbound",
        reason: "unsupported-continuation",
      });
    });
  }
  test("two bare mentions veto each other, no inheritance chain", () => {
    expect(
      resolved([
        paragraph(`${declaration} ${bare} Article 7 of Regulation 2016/679.`),
      ]),
    ).toHaveLength(0);
  });
  test("no backwards declaration", () => {
    expect(inspect([paragraph(`${bare} ${declaration}`)]).at(0)).toMatchObject({
      status: "unbound",
      reason: "backward-antecedent",
    });
  });
  test("no different number/type or alias antecedent", () => {
    for (const positive of [
      "Regulation (EU) 2016/678.",
      "Directive 2016/679/EU.",
      "GDPR.",
    ]) {
      expect(resolved([paragraph(`${positive} ${bare}`)])).toHaveLength(0);
    }
  });
  test("same strict numbering guard, never reverses using legacy proof", () => {
    expect(
      resolved([
        paragraph(
          "Regulation (EC) No 2016/99. Article 2 of Regulation 2016/99.",
        ),
      ]),
    ).toHaveLength(0);
    for (const pair of ["2014/12", "2013/10", "1999/14"]) {
      expect(
        resolved([
          paragraph(
            `Regulation (EU) ${pair}. Article 2 of Regulation ${pair}.`,
          ),
        ]),
      ).toHaveLength(0);
    }
  });
  test("conflicting explicit readings of same printed number veto", () => {
    expect(
      inspect([
        paragraph(
          "Regulation (EC) No 2016/99. Regulation (EU) 2016/99. Article 2 of Regulation 2016/99.",
        ),
      ]).at(0),
    ).toMatchObject({ status: "unbound", reason: "conflicting-identity" });
  });
  test("all earlier unsupported paths remain unbound", () => {
    for (const reference of [
      "letter (a) of Article 6 of Regulation 2016/679.",
      "second subparagraph of Article 6 of Regulation 2016/679.",
    ]) {
      expect(resolved([paragraph(`${declaration} ${reference}`)])).toHaveLength(
        0,
      );
    }
  });
});

describe("actual fields, quotations and complete revision inventory", () => {
  for (const boundary of [
    {
      type: "heading",
      id: "h",
      anchorId: "h",
      level: 2,
      inlines: [{ type: "text", text: "Unknown namespace" }],
      plainText: "Unknown namespace",
    },
    { ...paragraph("note", "note"), note: { type: "footnote", label: "1" } },
    paragraph("abstract", "summary", "summary"),
    {
      type: "table",
      id: "t",
      anchorId: "t",
      rows: [
        [{ inlines: [{ type: "text", text: "cell" }], plainText: "cell" }],
      ],
      plainText: "cell",
    },
    {
      type: "image",
      id: "image",
      anchorId: "image",
      src: "https://example.test/image.png",
      plainText: "caption",
    },
  ] satisfies Block[]) {
    test(`no carry across ${boundary.type}/${boundary.id}`, () => {
      expect(
        resolved([paragraph(declaration, "a"), boundary, paragraph(bare, "b")]),
      ).toHaveLength(0);
    });
  }

  for (const [open, close] of [
    ["“", "”"],
    ["„", "“"],
    ["«", "»"],
    ['"', '"'],
    ["‘", "’"],
  ]) {
    test(`balanced ${open}${close} quoted candidate is not an endpoint`, () => {
      expect(
        resolved([
          paragraph(
            `${declaration} The municipality states: ${open}${bare}${close}`,
          ),
        ]),
      ).toHaveLength(0);
    });
    test(`balanced ${open}${close} quoted declaration is not proof`, () => {
      expect(
        resolved([paragraph(`${open}${declaration}${close} ${bare}`)]),
      ).toHaveLength(0);
    });
  }
  for (const text of [
    `${declaration} “${bare}`,
    `${declaration} ${bare} ”`,
    `${declaration} «“${bare}»`,
  ]) {
    test(`unbalanced/ambiguous quote refuses: ${text}`, () => {
      expect(
        inspect([paragraph(text)]).every(
          (item) =>
            item.status === "unbound" &&
            item.reason === "quotation-scope-unknown",
        ),
      ).toBe(true);
    });
  }
  test("a leading unmatched apostrophe is not an internal word apostrophe", () => {
    expect(
      inspect([paragraph(`'${declaration} ${bare.slice(0, -1)}`)]).at(0),
    ).toMatchObject({ status: "unbound", reason: "quotation-scope-unknown" });
  });
  test("nested balanced quotes excluded; apostrophes inside words do not open quotes", () => {
    expect(
      resolved([paragraph(`${declaration} “The law says «${bare}»”`)]),
    ).toHaveLength(0);
    expect(
      resolved([paragraph(`${declaration} It's the court’s view. ${bare}`)]),
    ).toHaveLength(1);
  });
  test("structural quotation and summary cannot supply proof", () => {
    for (const role of ["quote", "summary"] as const) {
      expect(
        resolved([paragraph(declaration, "a", role), paragraph(bare, "b")]),
      ).toHaveLength(0);
    }
  });
  test("hidden fields still veto, and order of fields cannot turn them into proof", () => {
    const head = {
      type: "heading",
      id: "h",
      anchorId: "h",
      level: 2,
      inlines: [{ type: "text", text: "National 2016/679" }],
      plainText: "National 2016/679",
    } satisfies Block;
    for (const blocks of [
      [head, paragraph(`${declaration} ${bare}`)],
      [paragraph(`${declaration} ${bare}`), head],
    ]) {
      expect(resolved(blocks)).toHaveLength(0);
    }
    const ast = document([paragraph(`${declaration} ${bare}`)]);
    ast.metadata.statutes.push("National 2016/679");
    expect(
      inspectDocumentEuProvisionCitations(ast, { revision: "1" }).some(
        (item) => item.status === "resolved",
      ),
    ).toBe(false);
  });
  test("no state across documents/revisions, invalid identity refuses", () => {
    inspectDocumentEuProvisionCitations(
      document([paragraph(declaration)], "first"),
      {
        revision: "1",
      },
    );
    expect(
      inspectDocumentEuProvisionCitations(
        document([paragraph(bare)], "second"),
        {
          revision: "1",
        },
      ).some((item) => item.status === "resolved"),
    ).toBe(false);
    const ast = document([paragraph(`${declaration} ${bare}`)]);
    expect(
      inspectDocumentEuProvisionCitations(ast, { revision: "" }).at(0),
    ).toMatchObject({
      status: "unbound",
      reason: "invalid-document-identity",
    });
    expect(
      inspect([paragraph(declaration), paragraph(bare)]).every(
        (item) => item.status === "unbound",
      ),
    ).toBe(true);
  });
});
