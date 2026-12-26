import { expect, test } from "bun:test";
import fc from "fast-check";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  preserveHostTopMatter,
  resolveDecisionBodyPayload,
} from "./decision-body-payload";

const fields = absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED);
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
    textFields: fields,
    readFulltext: () => ({ payload: null, unavailable: false }),
  });

test("a reserved host identity withholds only the supplemental body", async () => {
  const ast = astOf(["fulltext:0", "publisher-other"], true);
  const baseline = await read(ast);
  const body = await resolveDecisionBodyPayload({
    ast,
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
    textFields: fields,
    fulltext: null,
  });
  expect(second.ast).toEqual(merged.ast);
  expect(second.bodyBlocks.map(({ id }) => id)).toEqual(["collection-body"]);
});

type PrintedLine = { anchorId: string; text: string };

const withLines = (
  ast: DocumentAst,
  lines: readonly PrintedLine[],
  prefix: string,
): DocumentAst => ({
  ...ast,
  blocks: [
    ...ast.blocks,
    ...lines.map(({ anchorId, text }, index) => ({
      anchorId,
      id: `${prefix}-${String(index)}`,
      inlines: [{ type: "text" as const, text }],
      plainText: text,
      role: "case-number" as const,
      type: "paragraph" as const,
    })),
  ],
});

test("every case number line that differs in words or anchor stays", async () => {
  const text = fc.constantFrom("1 As 2/2026", "10 Af 4/2025", "Ref 7");
  // Anchors a and b are the host's, c and d the collection's own.
  const hostLines = fc.uniqueArray(
    fc.record({ anchorId: fc.constantFrom("a", "b"), text }),
    { maxLength: 2, selector: ({ anchorId }) => anchorId },
  );
  await assertProperty(
    "every case number line that differs in words or anchor stays",
    fc.asyncProperty(
      hostLines,
      fc.uniqueArray(fc.record({ anchorId: fc.constantFrom("c", "d"), text }), {
        maxLength: 2,
        selector: ({ anchorId }) => anchorId,
      }),
      async (host, own) => {
        const merged = preserveHostTopMatter(
          await read(withLines(astOf(["host-note"], true), host, "host")),
          await read(
            withLines(
              astOf(["collection-body"], false),
              [...host, ...own],
              "collection",
            ),
          ),
        );
        expect(merged.projection.supplementDiagnostic).toBeNull();
        const printed = (merged.ast?.blocks ?? []).flatMap((block) =>
          block.type === "paragraph" && block.role === "case-number"
            ? [{ anchorId: block.anchorId, text: block.plainText }]
            : [],
        );
        expect(printed).toEqual([...host, ...own]);
      },
    ),
  );
});
