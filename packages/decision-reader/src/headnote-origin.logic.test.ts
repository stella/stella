import { expect, test } from "bun:test";

import type { ParagraphBlock } from "@stll/legal-ast/document-ast";
import { SUPPLEMENT_PIECE_IDS } from "@stll/legal-ast/reader-text-fields";

import { topMatterOrigin } from "./headnote-origin.logic";
import type { TopMatterSource } from "./reader-text-pieces.logic";
import type { ReaderDecision } from "./reader-types";

type Role = NonNullable<ParagraphBlock["role"]>;

const field = (name: keyof typeof SUPPLEMENT_PIECE_IDS): TopMatterSource => ({
  type: "text",
  pieceId: SUPPLEMENT_PIECE_IDS[name],
  text: "Synthetic.",
  blocks: [],
});
const blocks = (...roles: Role[]): TopMatterSource => ({
  type: "blocks",
  blocks: roles.map((role, index) => ({
    type: "paragraph",
    id: `p${index}`,
    anchorId: `p${index}`,
    role,
    inlines: [],
    plainText: "Synthetic.",
  })),
});

const decisionOf = (
  adapterKey: string | undefined,
  court: string,
): ReaderDecision => ({
  bodySource: { textSource: "host" },
  caseNumber: "1 A 1/2026",
  caseNumberType: "case-number",
  country: "CZE",
  court,
  courtAbbreviation: "SC",
  courtTier: "supreme",
  documentAst: null,
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: false,
  fulltext: null,
  id: "decision",
  judges: [],
  language: "cs",
  ...(adapterKey === undefined ? {} : { source: { adapterKey } }),
  sourceAttributionUrl: "https://www.court.example/decision/1",
  textFields: {
    abstract: { type: "absent", reason: "not_published" },
    headnote: { type: "absent", reason: "not_published" },
    legalSentence: { type: "absent", reason: "not_published" },
    summary: { type: "absent", reason: "not_published" },
  },
});
const { bodySource: _bodySource, ...WITHOUT_BODY_SOURCE } = decisionOf(
  "pl-nsa",
  "Naczelny Sąd Administracyjny",
);
const NOT_STATED = { type: "not-stated", source: "court.example" } as const;

for (const [what, source, decision, standing] of [
  [
    "Czech headnote",
    field("legalSentence"),
    decisionOf("cz-ns", "Nejvyšší soud"),
    "not-stated",
  ],
  [
    "Czech annotation",
    field("abstract"),
    decisionOf("cz-ns", "Nejvyšší soud"),
    "not-stated",
  ],
  [
    "Czech Constitutional Court's legal sentence",
    field("legalSentence"),
    decisionOf("cz-us", "Ústavní soud"),
    "not-part-of-decision",
  ],
  [
    "Czech Constitutional Court's abstract",
    field("abstract"),
    decisionOf("cz-us", "Ústavní soud"),
    "not-part-of-decision",
  ],
  [
    "Polish thesis",
    blocks("headnotes", "headnotes"),
    decisionOf("pl-nsa", "Wojewódzki Sąd Administracyjny w Krakowie"),
    "not-stated",
  ],
] as const) {
  test(`a ${what} its source says the court wrote names the court`, () => {
    expect(topMatterOrigin(source, decision)).toEqual({
      type: "court",
      chip: { abbreviation: "SC", tier: "supreme" },
      court: decision.court,
      standing,
    });
  });
}

for (const [what, source, decision] of [
  [
    "reporter's syllabus",
    blocks("syllabus"),
    decisionOf("us-courtlistener", "Supreme Court of the United States"),
  ],
  [
    "reporter's headnote",
    blocks("headnotes"),
    decisionOf("us-courtlistener", "Supreme Court of the United States"),
  ],
  [
    "lower court's decision in the supreme court's database",
    field("legalSentence"),
    decisionOf("cz-ns", "Vrchní soud v Praze"),
  ],
  [
    "field the source does not explain",
    field("summary"),
    decisionOf("cz-ns", "Nejvyšší soud"),
  ],
  [
    "syllabus beside a thesis",
    blocks("headnotes", "syllabus"),
    decisionOf("pl-nsa", "Naczelny Sąd Administracyjny"),
  ],
  [
    "decision whose court the source does not name",
    blocks("headnotes"),
    decisionOf("pl-nsa", "(sąd nieustalony)"),
  ],
  [
    "read that names no source",
    field("legalSentence"),
    decisionOf(undefined, "Nejvyšší soud"),
  ],
  [
    "read that does not say whose text the body is",
    blocks("headnotes"),
    WITHOUT_BODY_SOURCE,
  ],
] as const) {
  test(`a ${what} names no author, only where it was published`, () => {
    expect(topMatterOrigin(source, decision)).toEqual(NOT_STATED);
  });
}

test("a source address that is missing or broken is left out", () => {
  for (const sourceAttributionUrl of [null, "not a url"]) {
    expect(
      topMatterOrigin(blocks("syllabus"), {
        ...decisionOf("at-courts", "OGH"),
        sourceAttributionUrl,
      }),
    ).toEqual({ type: "not-stated", source: null });
  }
});
