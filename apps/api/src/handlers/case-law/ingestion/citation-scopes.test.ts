import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  CITATION_SCOPE_METADATA_KEY,
  citationScopeAstHash,
  citationScopeEnvelope,
  validatedCitationScopes,
} from "@stll/case-law-parsers/citation-scopes";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import {
  isDocumentAst,
  persistedDocumentAstSchema,
  plainTextOf,
} from "@stll/legal-ast/document-ast";
import { createSha256 } from "@stll/sha256/node";
import { stableStringify } from "@stll/stable-stringify";

import { mapCourtListenerRecord as uncheckedMapCourtListenerRecord } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/map";
import { recordedClusters } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import { extractDecisionCitations } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { sortDeep } from "@/api/lib/sort-deep";

const mapCourtListenerRecord = guardParser(uncheckedMapCourtListenerRecord);

const text = "See 347 U.S. 483. Id. at 495.";
const ast = (paragraphText = text): DocumentAst => ({
  version: 1,
  source: {
    system: "test",
    documentId: "scoped-decision",
    webUrl: "",
    printUrl: "",
  },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "opinion-1",
      anchorId: "paragraph-1",
      type: "paragraph",
      inlines: [{ type: "text", text: paragraphText }],
      plainText: paragraphText,
    },
  ],
});

const opinions = [
  {
    opinionId: "majority",
    blockIds: ["opinion-1"],
    boundaries: "proven",
  },
] as const;

const extract = (documentAst: DocumentAst) => {
  const result = extractDecisionCitations({
    country: "USA",
    sourceKey: "us-courtlistener",
    sections: [],
    documentAst,
    citationScopes: opinions,
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

describe("persisted citation scopes", () => {
  test("recorded ASTs hash identical JSON bytes with undefined optional fields", () => {
    let compared = 0;
    for (const record of recordedClusters()) {
      const mapped = mapCourtListenerRecord(record);
      if (Result.isError(mapped)) {
        continue;
      }
      const documentAst = mapped.value.documentAst;
      if (!isDocumentAst(documentAst)) {
        throw new TypeError(
          "A mapped recorded cluster contains a document AST",
        );
      }
      for (const block of documentAst.blocks) {
        if (block.type === "paragraph") {
          block.number = undefined;
        }
      }
      expect(
        documentAst.blocks.some(
          (block) =>
            block.type === "paragraph" && Object.hasOwn(block, "number"),
        ),
      ).toBe(true);
      const persistedJson = JSON.stringify(documentAst);
      const persisted: unknown = JSON.parse(persistedJson);
      if (!isDocumentAst(persisted)) {
        throw new TypeError("A recorded AST retains its shape through JSON");
      }
      const previousBytes = stableStringify(persisted);
      expect(JSON.stringify(sortDeep(documentAst))).toBe(previousBytes);
      expect(citationScopeAstHash(documentAst)).toBe(
        createSha256().update(previousBytes).digest("hex"),
      );
      compared += 1;
    }
    expect(compared).toBeGreaterThan(0);
  });

  test("survive JSON storage with the final annotated AST and reparse to a fixed point", () => {
    const first = extract(ast());
    const annotated = first.documentAst ?? expect.unreachable();
    const envelope = citationScopeEnvelope(annotated, opinions);
    const storedJson = JSON.stringify({
      documentAst: annotated,
      metadata: { [CITATION_SCOPE_METADATA_KEY]: envelope },
    });
    const stored: {
      documentAst: typeof annotated;
      metadata: Record<string, unknown>;
    } = JSON.parse(storedJson);
    const checked = validatedCitationScopes(
      stored.metadata,
      stored.documentAst,
    );

    if (Result.isError(checked)) {
      throw checked.error;
    }
    expect(checked.value).toEqual(opinions);
    expect(envelope.astHash).toBe(citationScopeAstHash(stored.documentAst));
    expect(extract(stored.documentAst).documentAst).toEqual(stored.documentAst);
    expect(extract(stored.documentAst).occurrences).toEqual(first.occurrences);
  });

  test("round-trips the writer's stored AST with undeclared fields", () => {
    const documentAst = {
      ...ast(),
      parserContext: { revision: 1 },
    };
    expect(isDocumentAst(documentAst)).toBe(true);
    const parsed = v.parse(persistedDocumentAstSchema, documentAst);
    expect(parsed).not.toEqual(documentAst);
    const envelope = citationScopeEnvelope(documentAst, opinions);
    expect(envelope.astHash).not.toBe(citationScopeAstHash(parsed));

    const stored: unknown = structuredClone(documentAst);
    const checked = validatedCitationScopes(
      { [CITATION_SCOPE_METADATA_KEY]: envelope },
      stored,
    );
    expect(checked.unwrap()).toEqual(opinions);
  });

  test("round-trips stored scopes when head matter follows the body", () => {
    const documentAst = {
      ...ast(),
      blocks: [
        ...ast().blocks,
        {
          id: "late-head-matter",
          anchorId: "late-head-matter",
          type: "paragraph",
          role: "apparatus",
          inlines: [{ type: "text", text: "Publisher head matter" }],
          plainText: "Publisher head matter",
        },
      ],
    } satisfies DocumentAst;
    expect(isDocumentAst(documentAst)).toBe(false);
    expect(v.safeParse(persistedDocumentAstSchema, documentAst).success).toBe(
      true,
    );
    const envelope = citationScopeEnvelope(documentAst, opinions);
    const stored: unknown = structuredClone(documentAst);
    const checked = validatedCitationScopes(
      { [CITATION_SCOPE_METADATA_KEY]: envelope },
      stored,
    );
    expect(checked.unwrap()).toEqual(opinions);
  });

  test("refuses scopes over repeated block identities, which no writer stores", () => {
    const paragraph = (id: string, anchorId: string) => ({
      id,
      anchorId,
      type: "paragraph" as const,
      inlines: [{ type: "text" as const, text: anchorId }],
      plainText: anchorId,
    });
    // The reader re-keys a repeated "p", so scopes naming it could point at a
    // different block than the writer meant.
    const documentAst = {
      ...ast(),
      blocks: [
        paragraph("p", "paragraph-1"),
        paragraph("p", "paragraph-2"),
        paragraph("q", "paragraph-3"),
      ],
    } satisfies DocumentAst;
    expect(isDocumentAst(documentAst)).toBe(false);
    const scopes = [
      { opinionId: "majority", blockIds: ["p", "q"], boundaries: "proven" },
    ] as const;
    const checked = validatedCitationScopes(
      {
        [CITATION_SCOPE_METADATA_KEY]: citationScopeEnvelope(
          documentAst,
          scopes,
        ),
      },
      structuredClone(documentAst),
    );
    if (!Result.isError(checked)) {
      expect.unreachable("Repeated identities carry no scopes");
    }
    expect(checked.error.defect).toBe("invalid-envelope");
  });

  test("refuses scopes over a legacy-shaped AST the writer contract no longer describes", () => {
    const { source: _source, ...legacy } = ast();
    expect(v.safeParse(persistedDocumentAstSchema, legacy).success).toBe(true);
    expect(isDocumentAst(legacy)).toBe(false);
    const envelope = {
      version: citationScopeEnvelope(ast(), opinions).version,
      astHash: citationScopeAstHash(legacy),
      opinions,
    };
    const checked = validatedCitationScopes(
      { [CITATION_SCOPE_METADATA_KEY]: envelope },
      structuredClone(legacy),
    );
    if (!Result.isError(checked)) {
      expect.unreachable("A legacy-shaped AST carries no scopes");
    }
    expect(checked.error.defect).toBe("invalid-envelope");
  });

  test("rejects a stale hash even when the old scope names still exist", () => {
    const first = extract(ast());
    const annotated = first.documentAst ?? expect.unreachable();
    const metadata = {
      [CITATION_SCOPE_METADATA_KEY]: citationScopeEnvelope(annotated, opinions),
    };
    const changed = {
      ...annotated,
      blocks: annotated.blocks.map((block) => ({
        ...block,
        plainText: "Changed",
      })),
    };

    expect(citationScopeAstHash(changed)).not.toBe(
      citationScopeAstHash(annotated),
    );
    const checked = validatedCitationScopes(metadata, changed);
    expect(Result.isError(checked)).toBe(true);
    if (!Result.isError(checked)) {
      throw new TypeError("A changed AST must reject its old scope envelope");
    }
    expect(checked.error.defect).toBe("ast-hash-mismatch");
  });

  test("rejects a hash-valid envelope whose scope names a missing block", () => {
    const documentAst = ast();
    const metadata = {
      [CITATION_SCOPE_METADATA_KEY]: citationScopeEnvelope(documentAst, [
        {
          opinionId: "majority",
          blockIds: ["missing-block"],
          boundaries: "proven",
        },
      ]),
    };
    const checked = validatedCitationScopes(metadata, documentAst);
    expect(Result.isError(checked)).toBe(true);
    if (!Result.isError(checked)) {
      throw new TypeError("A missing block must reject its scope envelope");
    }
    expect(checked.error.defect).toBe("unknown-block");
  });

  test("reads offsets from sanitized inline text", () => {
    const rawText = "\u200BSee\u00a0347 U.S. 483. Id. at 495.";
    const input: IngestionResult = plainTextIngestionResult({
      caseNumber: "scope-offset-1",
      sourceDocumentId: "scope-offset-1",
      court: "Supreme Court of the United States",
      country: "USA",
      language: "en",
      fulltext: rawText,
      metadata: {},
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      rawHash: "raw-scope-offset-1",
      documentAst: ast(rawText),
      citationScopes: opinions,
    });
    const sanitized = sanitizeResult(input).unwrap();
    const documentAst = sanitized.documentAst;
    if (!isDocumentAst(documentAst)) {
      throw new Error("Sanitized fixture must retain its AST");
    }
    const paragraph = documentAst.blocks.at(0);
    if (paragraph?.type !== "paragraph") {
      throw new Error("Sanitized fixture must retain its paragraph");
    }
    const sanitizedText = plainTextOf(paragraph.inlines);
    expect(sanitizedText).toBe("See 347 U.S. 483. Id. at 495.");
    expect(rawText.indexOf("347 U.S. 483")).not.toBe(
      sanitizedText.indexOf("347 U.S. 483"),
    );

    const extracted = extract(documentAst);
    expect(
      extracted.occurrences.map(({ start, end }) =>
        sanitizedText.slice(start, end),
      ),
    ).toEqual(["347 U.S. 483", "Id. at 495"]);
    const annotated = extracted.documentAst ?? expect.unreachable();
    const storedParagraph = annotated.blocks.at(0);
    expect(
      storedParagraph?.type === "paragraph"
        ? plainTextOf(storedParagraph.inlines)
        : null,
    ).toBe(sanitizedText);
    expect(extract(annotated).documentAst).toEqual(annotated);
  });
});
