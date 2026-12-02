import { expect, test } from "bun:test";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  decisionBodyContent,
  escapedPublisherIdentity,
} from "@stll/decision-reader/reader-text-pieces.logic";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  decisionBodyReadProjection,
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

test("an escape collision has a typed refusal and performs no supplemental text read", async () => {
  let reads = 0;
  const body = await resolveDecisionBodyPayload({
    ast: astOf(["fulltext:0", escapedPublisherIdentity("fulltext:0")], true),
    caseNumberType,
    textFields: fields,
    readFulltext: () => {
      reads += 1;
      return { payload: "Judgment.", unavailable: false };
    },
  });
  expect(reads).toBe(0);
  expect(body.supplementRefusal).toEqual({
    type: "refused",
    reason: "identityCollision",
  });
  expect(body.unavailable).toBe(true);
  expect(body.fulltext).toBeNull();
  expect(body.ast?.blocks).toEqual([]);
});

test("a merged collection retains canonical identities across the serialized boundary", async () => {
  const host = await read(astOf(["collection-body"], true));
  const collection = await read(astOf(["collection-body"], false));
  const merged = preserveHostTopMatter(host, collection);
  expect(merged.supplementRefusal).toBeNull();
  expect(merged.ast?.blocks.map(({ anchorId }) => anchorId)).toEqual([
    escapedPublisherIdentity("collection-body"),
    "collection-body",
  ]);
  const second = decisionBodyContent({
    ast: parseDocumentAst(JSON.stringify(merged.ast)),
    caseNumberType,
    textFields: fields,
    fulltext: merged.fulltext,
  });
  expect(second.ast).toEqual(merged.ast);
  expect(second.bodyBlocks.map(({ anchorId }) => anchorId)).toEqual([
    "collection-body",
  ]);
});

test("a collection escape conflict refuses the addition while retaining its host baseline", async () => {
  const host = await read(
    astOf(
      ["collection-body", escapedPublisherIdentity("collection-body")],
      true,
    ),
  );
  const collection = await read(astOf(["collection-body"], false));
  const merged = preserveHostTopMatter(host, collection);
  expect(merged.supplementRefusal).toEqual({
    type: "refused",
    reason: "identityCollision",
  });
  expect(merged.ast).toEqual(host.ast);
  expect(merged.projection.bodyBlocks).toEqual([]);
  expect(merged.unavailable).toBe(true);
});

test("the public AST boundary preserves its marker and fences its changed digest", async () => {
  const raw = astOf(["fulltext:0"], true);
  const body = await read(raw);
  const projected = await decisionBodyReadProjection({
    body,
    documentAst: raw,
    fulltext: null,
    projectionDigest: "previous",
    astProjection: "wire",
    redacted: false,
  });
  expect(projected.projectionDigest).not.toBe("previous");
  expect(projected.projectionDigest).toHaveLength(64);
  const parsed = parseDocumentAst(projected.documentAst);
  expect(parsed).toEqual(body.ast);
  const second = await read(parsed ?? raw);
  expect(second.ast).toEqual(body.ast);
  const refused = await read(
    astOf(["fulltext:0", escapedPublisherIdentity("fulltext:0")], true),
  );
  const withheld = await decisionBodyReadProjection({
    body: refused,
    documentAst: raw,
    fulltext: "An unsafe supplemental payload",
    projectionDigest: "previous",
    astProjection: "wire",
    redacted: false,
  });
  expect(withheld.projectionDigest).toBeNull();
  expect(withheld.fulltext).toBeNull();
  expect(
    parseDocumentAst(withheld.documentAst)?.readerIdentityProjection,
  ).toEqual({ type: "refused", reason: "identityCollision" });
});
