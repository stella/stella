import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { plainTextOf, tableCellPieceId } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  ANNOTATION_LOCATE_ISSUE,
  locatePassages,
} from "@/api/handlers/legal-reader/annotations/locate.logic";
import { servedBlockText } from "@/api/lib/case-law/served-paragraph-number";

const paragraph = (anchorId: string, text: string): Block => ({
  anchorId,
  id: `id-${anchorId}`,
  inlines: [{ text, type: "text" }],
  plainText: text.trim(),
  type: "paragraph",
});

describe("locatePassages", () => {
  test("places a quote on the raw axis the reader anchors by", () => {
    // Leading spaces and a non-breaking space: `plainText` would trim and
    // normalize them, so offsets taken from it would land early.
    const raw = "  Soud rozhodl, že žaloba se zamítá.";
    const result = locatePassages(
      [paragraph("p-1", raw)],
      [{ anchor: "p-1", quote: "Soud rozhodl" }],
    );

    expect(result).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "p-1",
          startOffset: 2,
          endOffset: 14,
          quote: "Soud rozhodl",
        },
      ],
    });
  });

  test("stores the words either side, so a re-parse can find the mark again", () => {
    const raw = "  Soud rozhodl, že žaloba se zamítá.";
    const result = locatePassages(
      [paragraph("p-1", raw)],
      [{ anchor: "p-1", quote: "žaloba" }],
    );

    expect(result).toEqual({
      status: "located",
      spans: [
        {
          blockAnchorId: "p-1",
          startOffset: 19,
          endOffset: 25,
          quote: "žaloba",
          quotePrefix: "  Soud rozhodl, že ",
          quoteSuffix: " se zamítá.",
        },
      ],
    });
  });

  test("reports every failed passage at once", () => {
    const result = locatePassages(
      [paragraph("p-1", "a b a b")],
      [
        { anchor: "[p-1]", quote: "a" },
        { anchor: "p-1", quote: "a b" },
        { anchor: "p-1", quote: "missing" },
      ],
    );

    expect(result.status).toBe("rejected");
    expect(
      result.status === "rejected"
        ? result.issues.map(({ code, passageIndex }) => [passageIndex, code])
        : [],
    ).toEqual([
      [0, ANNOTATION_LOCATE_ISSUE.anchorNotFound],
      [1, ANNOTATION_LOCATE_ISSUE.quoteAmbiguous],
      [2, ANNOTATION_LOCATE_ISSUE.quoteNotFound],
    ]);
  });

  test("a quote copied with its served footnote mark marks that note's words", () => {
    // The served text prints a note's mark before it; the reader's text
    // holds the mark as the note's label, not as its words.
    const note: Block = {
      anchorId: "p-3",
      id: "id-p-3",
      inlines: [{ text: "Zob.: pkt 2 wyjaśnień.", type: "text" }],
      note: { type: "footnote", label: "[2]" },
      plainText: "Zob.: pkt 2 wyjaśnień.",
      type: "paragraph",
    };
    const blocks = [
      paragraph("p-1", "Spółka wyjaśniła[2], że Zob.: pkt 2 wyjaśnień."),
      paragraph("p-2", "Zob.: pkt 2 wyjaśnień."),
      note,
    ];
    const served = servedBlockText(note, blocks[1]);
    expect(served).toBe("[2] Zob.: pkt 2 wyjaśnień.");
    const span = {
      blockAnchorId: "p-3",
      startOffset: 0,
      endOffset: "Zob.: pkt 2".length,
      quote: "Zob.: pkt 2",
      quotePrefix: "",
      quoteSuffix: " wyjaśnień.",
    };

    expect(
      locatePassages(blocks, [
        { quote: "[2] Zob.: pkt 2" },
        { anchor: "p-3", quote: "[2] Zob.: pkt 2" },
      ]),
    ).toEqual({ status: "located", spans: [span, span] });
    // The mark names one note, and the words open it.
    expect(
      locatePassages(blocks, [
        { quote: "[1] Zob.: pkt 2" },
        { quote: "[2] pkt 2 wyjaśnień" },
      ]),
    ).toMatchObject({
      status: "rejected",
      issues: [
        { code: ANNOTATION_LOCATE_ISSUE.quoteNotFound, passageIndex: 0 },
        { code: ANNOTATION_LOCATE_ISSUE.quoteNotFound, passageIndex: 1 },
      ],
    });
  });

  test("a quote copied with its served paragraph number marks that paragraph's words", () => {
    // The served text prints a court's number before its paragraph; the
    // reader's text does not hold it, so it names the paragraph instead.
    const numbered: Block = {
      anchorId: "p-2",
      id: "id-p-2",
      inlines: [{ text: "The applicant lodged an appeal.", type: "text" }],
      number: 48,
      plainText: "The applicant lodged an appeal.",
      type: "paragraph",
    };
    const blocks = [
      paragraph("p-1", "As in 48 The applicant lodged an appeal, so here."),
      numbered,
    ];
    const served = servedBlockText(numbered);
    const quote = served.slice(0, served.indexOf(" an appeal"));
    expect(quote).toBe("¶ 48 The applicant lodged");
    const span = {
      blockAnchorId: "p-2",
      startOffset: 0,
      endOffset: "The applicant lodged".length,
      quote: "The applicant lodged",
      quotePrefix: "",
      quoteSuffix: " an appeal.",
    };

    expect(
      locatePassages(blocks, [{ quote }, { anchor: "p-2", quote }]),
    ).toEqual({ status: "located", spans: [span, span] });
    // The number names one paragraph, and the words open it.
    expect(
      locatePassages(blocks, [
        { quote: "¶ 47 The applicant lodged" },
        { quote: "¶ 48 lodged an appeal" },
        { anchor: "p-1", quote },
      ]),
    ).toMatchObject({
      status: "rejected",
      issues: [
        { code: ANNOTATION_LOCATE_ISSUE.quoteNotFound, passageIndex: 0 },
        { code: ANNOTATION_LOCATE_ISSUE.quoteNotFound, passageIndex: 1 },
        { code: ANNOTATION_LOCATE_ISSUE.quoteNotFound, passageIndex: 2 },
      ],
    });
  });

  test("anchors a table quote by the cell the reader renders it in", () => {
    const table: Block = {
      anchorId: "t-1",
      id: "table-block",
      plainText: "",
      rows: [
        [
          { inlines: [{ text: "Účastník", type: "text" }], plainText: "" },
          { inlines: [{ text: "Žalobce", type: "text" }], plainText: "" },
        ],
      ],
      type: "table",
    };

    const result = locatePassages(
      [table],
      [{ anchor: "t-1", quote: "Žalobce" }],
    );

    expect(result).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: tableCellPieceId({
            blockId: "table-block",
            columnIndex: 1,
            rowIndex: 0,
          }),
          startOffset: 0,
          endOffset: 7,
          quote: "Žalobce",
        },
      ],
    });
  });

  test("offsets stay on the UTF-16 axis past a character outside the BMP", () => {
    const raw = "A\u{1D400} target";
    const result = locatePassages(
      [paragraph("p-1", raw)],
      [{ anchor: "p-1", quote: "target" }],
    );

    expect(result).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "p-1",
          startOffset: 4,
          endOffset: 10,
          quote: "target",
        },
      ],
    });
  });

  test("finds a letter-spaced heading by the collapsed form the prompt prints", () => {
    const result = locatePassages(
      [paragraph("h-1", "R O Z S U D E K")],
      [{ anchor: "h-1", quote: "ROZSUDEK" }],
    );

    expect(result).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "h-1",
          startOffset: 0,
          endOffset: 15,
          quote: "R O Z S U D E K",
        },
      ],
    });
  });

  test("without an anchor, searches the document and names the candidates", () => {
    const blocks = [
      paragraph("p-1", "The appeal is dismissed."),
      paragraph("p-2", "Costs follow the event."),
      paragraph("p-3", "The appeal is dismissed with costs."),
    ];

    expect(
      locatePassages(blocks, [{ quote: "Costs follow the event" }]),
    ).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "p-2",
          startOffset: 0,
          endOffset: 22,
          quote: "Costs follow the event",
        },
      ],
    });

    const ambiguous = locatePassages(blocks, [
      { quote: "The appeal is dismissed" },
    ]);
    expect(ambiguous.status).toBe("rejected");
    expect(
      ambiguous.status === "rejected"
        ? ambiguous.issues.at(0)?.message
        : undefined,
    ).toContain('"p-1", "p-3"');
  });

  test("any unique substring round-trips to its raw offsets, however its spaces are typed", async () => {
    const word = fc.stringMatching(/^[a-zčřžáé§0-9]{1,8}$/u);
    const gap = fc.constantFrom(" ", " ", "\n", "  ");
    await assertProperty(
      "any unique substring round-trips to its raw offsets, however its spaces are typed",
      fc.property(
        fc.array(fc.tuple(word, gap), { minLength: 2, maxLength: 12 }),
        fc.nat(),
        fc.nat(),
        (pairs, first, span) => {
          const raw = pairs.map(([w, g]) => `${w}${g}`).join("");
          const start = first % pairs.length;
          const end = Math.min(pairs.length, start + 1 + (span % 3));
          const words = pairs.slice(start, end).map(([w]) => w);
          // What a model re-types: the words joined with plain spaces.
          const quote = words.join(" ");
          const block = paragraph("p-1", raw);
          const text = plainTextOf(
            block.type === "paragraph" ? block.inlines : [],
          );
          const result = locatePassages([block], [{ anchor: "p-1", quote }]);
          if (result.status === "rejected") {
            // Only a repeated or absent needle may be refused.
            return result.issues.every(
              (issue) => issue.code === ANNOTATION_LOCATE_ISSUE.quoteAmbiguous,
            );
          }
          const [located] = result.spans;
          return (
            located !== undefined &&
            text.slice(located.startOffset, located.endOffset) ===
              located.quote &&
            located.quote.replaceAll(/\s/gu, "") ===
              quote.replaceAll(/\s/gu, "")
          );
        },
      ),
      {},
    );
  });
});

describe("annotation literal matching policy", () => {
  test("locates Czech and Slovak statutory subdivisions literally", () => {
    const blocks = [
      paragraph(
        "par_1729-odst_2-pism_a",
        "§ 1729 odst. 2 písm. a) Občianskeho zákonníka",
      ),
      paragraph(
        "cl_4-ods_1-pism_b",
        "Čl. 4 ods. 1 písm. b) zákona o ochrane osobných údajov",
      ),
    ];

    expect(
      locatePassages(blocks, [
        {
          anchor: "par_1729-odst_2-pism_a",
          quote: "§ 1729 odst. 2 písm. a)",
        },
        { anchor: "cl_4-ods_1-pism_b", quote: "Čl. 4 ods. 1 písm. b)" },
      ]),
    ).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "par_1729-odst_2-pism_a",
          startOffset: 0,
          endOffset: 23,
          quote: "§ 1729 odst. 2 písm. a)",
        },
        {
          blockAnchorId: "cl_4-ods_1-pism_b",
          startOffset: 0,
          endOffset: 21,
          quote: "Čl. 4 ods. 1 písm. b)",
        },
      ],
    });
  });

  test("relocates a saved quote after preceding text changes and reports its removal", () => {
    const passage = { anchor: "par_7", quote: "právo na náhradu škody" };
    const newerText = "Nová veta. Podľa § 7 vzniká právo na náhradu škody.";

    expect(
      locatePassages([paragraph("par_7", newerText)], [passage]),
    ).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "par_7",
          startOffset: 28,
          endOffset: 50,
          quote: "právo na náhradu škody",
        },
      ],
    });
    expect(
      locatePassages(
        [paragraph("par_7", "Nová veta. Podľa § 7 nárok zanikol.")],
        [passage],
      ),
    ).toMatchObject({
      status: "rejected",
      issues: [
        { passageIndex: 0, code: ANNOTATION_LOCATE_ISSUE.quoteNotFound },
      ],
    });
  });

  test("keeps overlapping passages as separate ordered spans", () => {
    expect(
      locatePassages(
        [paragraph("p", "abcdef")],
        [
          { anchor: "p", quote: "abcd" },
          { anchor: "p", quote: "cdef" },
        ],
      ),
    ).toMatchObject({
      status: "located",
      spans: [
        {
          blockAnchorId: "p",
          startOffset: 0,
          endOffset: 4,
          quote: "abcd",
        },
        {
          blockAnchorId: "p",
          startOffset: 2,
          endOffset: 6,
          quote: "cdef",
        },
      ],
    });
  });

  test("finds a passage in the final block of a very long document", () => {
    const blocks = Array.from({ length: 10_000 }, (_, index) =>
      paragraph(
        `p-${String(index)}`,
        index === 9999
          ? "Koniec: rozhodnutie je právoplatné."
          : `Odsek ${String(index)}`,
      ),
    );

    expect(
      locatePassages(blocks, [{ quote: "rozhodnutie je právoplatné" }]),
    ).toMatchObject({
      status: "located",
      spans: [{ blockAnchorId: "p-9999", startOffset: 8, endOffset: 34 }],
    });
  });

  test("retains overlapping ambiguity and literal punctuation", () => {
    expect(
      locatePassages([paragraph("p", "aaa")], [{ quote: "aa" }]),
    ).toMatchObject({
      status: "rejected",
      issues: [{ code: ANNOTATION_LOCATE_ISSUE.quoteAmbiguous }],
    });
    expect(
      locatePassages([paragraph("p", "x a.b y axb")], [{ quote: "a.b" }]),
    ).toMatchObject({
      status: "located",
      spans: [{ startOffset: 2, endOffset: 5, quote: "a.b" }],
    });
  });
  test("keeps Czech inflections, case and diacritics exact", () => {
    const blocks = [paragraph("p", "😀 JUDr. Nováková, návrh Novákové.")];
    expect(locatePassages(blocks, [{ quote: "Novákové" }])).toMatchObject({
      status: "located",
      spans: [{ startOffset: 25, endOffset: 33 }],
    });
    for (const quote of ["Novakove", "novákové", "Novákoví", " "]) {
      expect(locatePassages(blocks, [{ quote }])).toMatchObject({
        status: "rejected",
        issues: [{ code: ANNOTATION_LOCATE_ISSUE.quoteNotFound }],
      });
    }
    expect(locatePassages([], [{ quote: "Nováková" }])).toMatchObject({
      status: "rejected",
    });
    expect(locatePassages(blocks, [])).toMatchObject({
      status: "located",
      spans: [],
    });
  });
});

test("annotation quotes use scalar matching after isolated-surrogate replacement", () => {
  expect(
    locatePassages([paragraph("p", "😀")], [{ quote: "\ud83d" }]),
  ).toMatchObject({
    status: "rejected",
    issues: [{ code: ANNOTATION_LOCATE_ISSUE.quoteNotFound }],
  });
  expect(
    locatePassages([paragraph("p", "x\ud801y")], [{ quote: "\ud800" }]),
  ).toMatchObject({
    status: "located",
    spans: [{ blockAnchorId: "p", startOffset: 1, endOffset: 2, quote: "�" }],
  });
});

describe("a quote of a raised number", () => {
  const raised = (base: string, power: string, rest: string): Block => ({
    anchorId: "p-1",
    id: "id-p-1",
    plainText: base + power + rest,
    type: "paragraph",
    inlines: [
      { type: "text", text: base },
      { type: "superscript", children: [{ type: "text", text: power }] },
      { type: "text", text: rest },
    ],
  });

  test("is placed on the letters when it holds the whole number", () => {
    for (const [base, power, rest, quote, letters] of [
      ["Under 10", "25", " Bq", "10^25 Bq", "1025 Bq"],
      ["Under 10", "– 15", " Bq", "10^-15", "10– 15"],
      ["BW", "0,75", " kg", "BW^0,75", "BW0,75"],
      ["From 10", "2", "–105 Bq", "10^2", "102"],
    ] as const) {
      expect(
        locatePassages([raised(base, power, rest)], [{ quote }], "law"),
      ).toMatchObject({ status: "located", spans: [{ quote: letters }] });
    }
  });

  test("is refused when it holds only a part of it, or joins two", () => {
    for (const [base, power, rest, quote] of [
      ["Under 10", "25", " Bq", "10^2"],
      ["Under 10", "25", " Bq", "10^"],
      ["Under 10", "-15", " Bq", "10^-1"],
      ["Under 10", "-15", " Bq", "10^-"],
      ["Under 10", "2", " 5 Bq", "10^25"],
      ["BW", "0,75", " kg", "BW^0"],
      ["100 s", "-15", " Bq", "s^-"],
    ] as const) {
      expect(
        locatePassages([raised(base, power, rest)], [{ quote }], "law"),
      ).toMatchObject({ status: "rejected" });
    }
  });
});
