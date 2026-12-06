import { expect, test } from "bun:test";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  preserveHostTopMatter,
  resolveDecisionBodyPayload,
} from "./body-payload";

const fields = absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED);
const caseNumberType = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
const astOf = (
  identities: readonly string[],
  headnote: boolean,
): DocumentAst => ({
  version: 1,
  source: {
    system: "fixture",
    documentId: "fixture",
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
  blocks: identities.map((id) => ({
    id,
    anchorId: id,
    type: "paragraph",
    ...(headnote ? { role: "headnotes" as const } : {}),
    plainText: headnote ? "Host." : "Collection body.",
    inlines: [{ type: "text", text: headnote ? "Host." : "Collection body." }],
  })),
});
const read = async (ast: DocumentAst) =>
  await resolveDecisionBodyPayload({
    ast,
    caseNumberType,
    textFields: fields,
    readFulltext: () => ({ payload: null, unavailable: false }),
  });

test("a reserved host identity withholds only the supplemental body", async () => {
  const ast = astOf(["fulltext:0", "publisher-other"], true);
  const baseline = await read(ast);
  const body = await resolveDecisionBodyPayload({
    ast,
    caseNumberType,
    textFields: fields,
    readFulltext: () => ({ payload: "Judgment.", unavailable: false }),
  });
  expect(body.ast).toBe(ast);
  expect(body.fulltext).toBeNull();
  expect(body.unavailable).toBe(false);
  expect(body.projection.supplementDiagnostic).toEqual({
    type: "withheld",
    reason: "reservedHostIdentity",
  });
  const { supplementDiagnostic: _actualDiagnostic, ...actual } =
    body.projection;
  const { supplementDiagnostic: _baselineDiagnostic, ...expected } =
    baseline.projection;
  expect(actual).toEqual(expected);
});

test("a collection identity collision returns the untouched host baseline", async () => {
  const host = await read(astOf(["collection-body"], true));
  const collection = await read(astOf(["collection-body"], false));
  const merged = preserveHostTopMatter(host, collection);
  expect(merged.ast).toBe(host.ast);
  expect(merged.fulltext).toBe(host.fulltext);
  expect(merged.unavailable).toBe(host.unavailable);
  const { supplementDiagnostic: _actualDiagnostic, ...actual } =
    merged.projection;
  const { supplementDiagnostic: _baselineDiagnostic, ...expected } =
    host.projection;
  expect(actual).toEqual(expected);
  expect(merged.projection.supplementDiagnostic).toEqual({
    type: "withheld",
    reason: "identityCollision",
  });
});

test("disjoint collection identities survive the serialized boundary unchanged", async () => {
  const host = await read(astOf(["host-note"], true));
  const collection = await read(astOf(["collection-body"], false));
  const merged = preserveHostTopMatter(host, collection);
  expect(merged.projection.supplementDiagnostic).toBeNull();
  expect(merged.ast?.blocks.map(({ anchorId }) => anchorId)).toEqual([
    "host-note",
    "collection-body",
  ]);
  const second = decisionBodyContent({
    ast: parseDocumentAst(JSON.stringify(merged.ast)),
    caseNumberType,
    textFields: fields,
    fulltext: null,
  });
  expect(second.ast).toEqual(merged.ast);
  expect(second.bodyBlocks.map(({ id }) => id)).toEqual(["collection-body"]);
});
