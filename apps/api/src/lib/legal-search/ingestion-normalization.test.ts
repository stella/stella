import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DECISION_LANGUAGE_IDENTITY } from "@stll/case-law-ingestion-core/adapter-manifest";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { isDocumentAst, parseDocumentAst } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { CITATION_STORAGE_WIDTHS } from "@/api/lib/case-law/citation-storage-bounds";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES,
  fitsSearchCandidateRow,
} from "@/api/lib/case-law/search-candidate-row-bound-sql";
import {
  StoredCorpusValidationError,
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import { decisionLanguageGroupKey } from "@/api/lib/legal-search/decision-language-identity";
import { fitsDecisionSearchCandidateRow } from "@/api/lib/legal-search/decision-storage-fields";
import {
  normalizeDecisionType,
  sanitizeResult,
} from "@/api/lib/legal-search/ingestion-normalization";

const DOCKET = DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET;

const decision = plainTextIngestionResult({
  caseNumber: "reference",
  court: "court",
  country: "XAA",
  language: "en",
  sourceDocumentId: "document-1",
  metadata: {},
  rawHash: "hash",
  textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  documentAst: {},
});

const fields = [
  {
    field: "caseNumber",
    errorField: UNPERSISTABLE_DECISION_FIELDS.CASE_NUMBER_LENGTH,
  },
  { field: "court", errorField: UNPERSISTABLE_DECISION_FIELDS.COURT_LENGTH },
] as const;

describe("decision type at the write boundary", () => {
  test("a publisher list folded into one field names each type once", () => {
    expect(normalizeDecisionType("uznesenie,uznesenie")).toBe("uznesenie");
    expect(normalizeDecisionType("Nález, uznesenie")).toBe("nález, uznesenie");
  });

  test("an address or a docket is no type", () => {
    expect(
      normalizeDecisionType(
        "https://uohs.gov.cz/cs/ciselniky/typy-rozhodnuti/36.html",
      ),
    ).toBeUndefined();
    expect(normalizeDecisionType("63 Az 17/2026 - 28")).toBeUndefined();
  });

  test("keeps the existing casing and formula rules", () => {
    expect(normalizeDecisionType("Rozsudok")).toBe("rozsudok");
    expect(normalizeDecisionType("ROZSUDEK JMÉNEM REPUBLIKY")).toBe("rozsudek");
    expect(normalizeDecisionType("  ")).toBeUndefined();
  });
});

describe("decision storage normalization", () => {
  for (const { field, errorField } of fields) {
    test(`${field} retains exact Unicode text through its storage boundary`, () => {
      const width = CITATION_STORAGE_WIDTHS[field];
      for (const token of ["x", "é", "😀", "\u0301"]) {
        for (const length of [width - 1, width, width + 1]) {
          const value = token.repeat(length);
          const result = Result.try({
            try: () => sanitizeResult({ ...decision, [field]: value }).unwrap(),
            catch: (error: unknown) => error,
          });
          if (length <= width) {
            expect(value).toBe(result.unwrap()[field]);
          } else {
            expect(result.isErr()).toBe(true);
            if (result.isOk()) {
              throw new Error("Expected storage refusal");
            }
            expect(result.error).toBeInstanceOf(
              UnpersistableDecisionFieldError,
            );
            expect(result.error).toMatchObject({
              field: errorField,
            });
          }
        }
      }
    });

    test(`${field} checks the sanitized stored value without trimming an identity`, () => {
      const value = "x".repeat(CITATION_STORAGE_WIDTHS[field]);
      const normalized = sanitizeResult({
        ...decision,
        [field]: `\0${value}\0`,
      }).unwrap();
      expect(value).toBe(normalized[field]);
      expect(normalized.sourceDocumentId).toBe(decision.sourceDocumentId);
      expect(value).toBe(
        sanitizeResult({ ...decision, [field]: normalized[field] }).unwrap()[
          field
        ],
      );
    });
  }

  test("a 512 character emoji court is normalized intact and fails the aggregate byte check", () => {
    const court = "😀".repeat(512);
    expect(Array.from(court).length).toBe(CITATION_STORAGE_WIDTHS.court);
    const normalized = sanitizeResult({ ...decision, court }).unwrap();
    expect(court).toBe(normalized.court);
    expect(fitsDecisionSearchCandidateRow(normalized, DOCKET)).toBe(false);
  });

  test("the combined UTF8 budget uses the stored docket and normalized decision type", () => {
    const court = "😀".repeat(480);
    const sourceId = "019a08bf-0600-7000-8000-000000000001";
    const languageGroupKey = decisionLanguageGroupKey({
      caseNumber: decision.caseNumber,
      ecli: decision.ecli,
      languageIdentity: DOCKET,
      sourceDocumentId: decision.sourceDocumentId,
      sourceId,
    });
    const typeBytes =
      CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES -
      Buffer.byteLength(court) -
      Buffer.byteLength(languageGroupKey);
    expect(typeBytes).toBeGreaterThan(0);
    const input = {
      ...decision,
      court: `\0${court}`,
      decisionType: ` JMÉNEM REPUBLIKY ${"X".repeat(typeBytes)}\0 `,
    };
    const normalized = sanitizeResult(input).unwrap();
    expect(normalized.court === court).toBe(true);
    expect(normalized.decisionType === "x".repeat(typeBytes)).toBe(true);
    expect(
      sanitizeResult({
        ...decision,
        court: normalized.court,
        decisionType: normalized.decisionType,
      }).unwrap(),
    ).toEqual(normalized);
    expect(fitsDecisionSearchCandidateRow(normalized, DOCKET)).toBe(true);
    const overBudget = sanitizeResult({
      ...input,
      decisionType: ` JMÉNEM REPUBLIKY ${"X".repeat(typeBytes + 1)}\0 `,
    }).unwrap();
    expect(fitsDecisionSearchCandidateRow(overBudget, DOCKET)).toBe(false);
  });

  test("adapter byte reservation agrees with real generated keys for every identity policy", () => {
    const sourceId = "019a08bf-0600-7000-8000-000000000001";
    for (const { languageIdentity, ...identity } of [
      {
        languageIdentity: DOCKET,
        ecli: undefined,
        caseNumber: "é😀".repeat(100),
      },
      {
        languageIdentity: DOCKET,
        ecli: "ECLI:EU:C:2026:1",
        caseNumber: "C-1/26",
      },
      {
        languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
        ecli: "ignored",
        sourceDocumentId: "é😀".repeat(100),
      },
    ]) {
      const input = { ...decision, ...identity, court: "" };
      const languageGroupKey = decisionLanguageGroupKey({
        caseNumber: input.caseNumber,
        ecli: input.ecli,
        languageIdentity,
        sourceDocumentId: input.sourceDocumentId,
        sourceId,
      });
      const remaining =
        CASE_LAW_SEARCH_CANDIDATE_ROW_MAX_BYTES -
        Buffer.byteLength(languageGroupKey);
      for (const delta of [-1, 0, 1]) {
        const candidate = { ...input, court: "x".repeat(remaining + delta) };
        expect(
          fitsDecisionSearchCandidateRow(candidate, languageIdentity),
        ).toBe(delta <= 0);
        expect(
          fitsDecisionSearchCandidateRow(candidate, languageIdentity),
        ).toBe(
          fitsSearchCandidateRow({
            court: candidate.court,
            decisionType: candidate.decisionType,
            languageGroupKey,
          }),
        );
      }
    }
  });
});

describe("document AST block identities at the write boundary", () => {
  /** A decision title set over two lines, each read as the title heading. */
  const titleLine = (id: string, text: string): Block => ({
    id,
    anchorId: "h-title",
    type: "heading",
    level: 1,
    role: "decision-title",
    inlines: [{ type: "text", text }],
    plainText: text,
  });
  const splitTitle = {
    version: 1,
    source: { system: "test", documentId: "1", webUrl: "", printUrl: "" },
    metadata: {
      caseNumber: "reference",
      ecli: null,
      court: "court",
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      titleLine("b1", "ROZSUDOK V MENE"),
      titleLine("b2", "SLOVENSKEJ REPUBLIKY"),
    ],
  } satisfies DocumentAst;

  test("a parsed document repeating an identity is stored re-keyed, not dropped", () => {
    const stored = sanitizeResult({
      ...decision,
      documentAst: splitTitle,
    }).unwrap();
    expect(isDocumentAst(stored.documentAst)).toBe(true);
    expect(
      "blocks" in stored.documentAst
        ? stored.documentAst.blocks.map(({ anchorId, plainText }) => [
            anchorId,
            plainText,
          ])
        : null,
    ).toEqual([
      ["h-title", "ROZSUDOK V MENE"],
      ["h-title-2", "SLOVENSKEJ REPUBLIKY"],
    ]);
  });

  test("a document that marks missing text is refused whole, wherever the mark stands", () => {
    const words: Block = {
      id: "b3",
      anchorId: "p-1",
      type: "paragraph",
      inlines: [{ type: "text", text: "Podľa vzorca." }],
      plainText: "Podľa vzorca.",
    };
    const withBlocks = (blocks: Block[], more: Partial<DocumentAst> = {}) =>
      sanitizeResult({
        ...decision,
        documentAst: { ...splitTitle, ...more, blocks },
      });
    const marked: Block = {
      ...words,
      inlines: [
        ...words.inlines,
        {
          type: "italic",
          children: [textGapInline({ kind: "formula" })],
        },
      ],
      plainText: `${words.plainText}${OBJECT_SIGN}`,
    };
    expect(Result.isOk(withBlocks([...splitTitle.blocks, words]))).toBe(true);
    for (const refused of [
      withBlocks([...splitTitle.blocks, marked]),
      withBlocks([words], {
        furtherEditions: [{ sourceRowId: "second", blocks: [marked] }],
      }),
    ]) {
      expect(Result.isError(refused) ? refused.error : null).toBeInstanceOf(
        StoredCorpusValidationError,
      );
    }
  });

  test("a row stored before reads as the write now stores it", () => {
    const written = sanitizeResult({
      ...decision,
      documentAst: splitTitle,
    }).unwrap();
    expect(parseDocumentAst(splitTitle)).toEqual(
      parseDocumentAst(written.documentAst),
    );
  });
});

test("NALUS text-only fallback retains the published reading", () => {
  const result = sanitizeResult({
    ...decision,
    spacingReading: "cz-us-v53",
    fulltext: "Text x y z q text",
  }).unwrap();
  expect(result.fulltext).toBe("Text xyzq text");
});
