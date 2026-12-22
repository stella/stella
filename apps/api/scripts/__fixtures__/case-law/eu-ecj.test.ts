/**
 * Guard on the recorded eu-ecj seed fixture.
 *
 * ECJ decisions used to be stored with `document_ast: {}` and a single
 * catch-all section, which the reader renders as an unstructured wall
 * of text. The fixture is what a developer sees after
 * `bun run db:seed-case-law`, so it is also the cheapest place to make
 * that state fail rather than pass quietly.
 *
 * Regenerate with `bun apps/api/scripts/record-eu-ecj-fixtures.ts`;
 * the fixture is adapter output and must never be hand-edited.
 */

import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { hasUsableAst } from "@stll/legal-ast/document-ast";

import { readGzipJson } from "@/api/lib/gzip-json";
import { persistedDecisionSectionsSchema } from "@stll/legal-ast/document-types";

const fixture = v.parse(
  v.object({
    decisions: v.array(
      v.object({
        case_number: v.string(),
        language: v.string(),
        fulltext: v.nullable(v.string()),
        sections: persistedDecisionSectionsSchema,
        document_ast: v.unknown(),
        metadata: v.nullable(v.record(v.string(), v.unknown())),
      }),
    ),
  }),
  await readGzipJson(new URL("eu-ecj.json.gz", import.meta.url)),
);

describe("eu-ecj seed fixture", () => {
  test("is not empty", () => {
    expect(fixture.decisions.length).toBeGreaterThan(0);
  });

  describe.each(
    fixture.decisions.map(
      (decision) =>
        [`${decision.case_number} ${decision.language}`, decision] as const,
    ),
  )("%s", (_label, decision) => {
    test("carries a parsed AST and navigable sections", () => {
      expect(hasUsableAst(decision.document_ast)).toBe(true);
      expect(decision.sections?.length ?? 0).toBeGreaterThan(1);
      expect(decision.fulltext?.length ?? 0).toBeGreaterThan(1000);
    });

    test("keeps the metadata the SPARQL query already resolved", () => {
      expect(decision.metadata).toMatchObject({
        celex: expect.any(String),
        keywords: expect.any(Array),
      });
    });
  });

  test("covers more than one language", () => {
    expect(
      new Set(fixture.decisions.map((decision) => decision.language)).size,
    ).toBeGreaterThan(1);
  });
});
