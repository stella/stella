import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  decisionBodyContent,
  decisionBodyTextPieces,
  decisionDrawnBlocks,
  decisionReaderTextPieces,
} from "@stll/decision-reader/reader-text-pieces.logic";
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

test("a collection block that shares a host identity gets its own", async () => {
  const host = await read(astOf(["shared"], true));
  const merged = preserveHostTopMatter(
    host,
    await read(astOf(["shared"], false)),
    fields,
  );
  expect(merged.projection.supplementDiagnostic).toBeNull();
  expect(merged.ast?.blocks[0]).toEqual(host.ast?.blocks[0]);
  expect(
    merged.ast?.blocks.map(({ anchorId, plainText }) => [anchorId, plainText]),
  ).toEqual([
    ["shared", "Host."],
    ["shared-2", "Collection body."],
  ]);
});

test("disjoint collection identities survive the serialized boundary unchanged", async () => {
  const host = await read(astOf(["host-note"], true));
  const collection = await read(astOf(["collection-body"], false));
  const merged = preserveHostTopMatter(host, collection, fields);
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

test("merged late headnotes serve the field under their final identity only in the primary edition", async () => {
  const textFields = {
    ...fields,
    legalSentence: { type: "present", text: "Host." },
  } as const;
  const resolve = async (ast: DocumentAst) =>
    await resolveDecisionBodyPayload({
      ast,
      textFields,
      readFulltext: () => ({ payload: null, unavailable: false }),
    });
  const host = documentOf([
    { anchorId: "shared", role: "case-number", text: "21 Co 4/2018" },
  ]);
  const collection = {
    ...astOf([], false),
    blocks: [
      ...astOf(["ruling"], false).blocks,
      ...astOf(["shared"], true).blocks,
    ],
    furtherEditions: [
      { sourceRowId: "2", blocks: astOf(["translated"], true).blocks },
    ],
  };
  const merged = preserveHostTopMatter(
    await resolve(host),
    await resolve(collection),
    textFields,
  );
  const pieces = decisionBodyTextPieces(merged.projection);
  expect(pieces).toEqual(
    decisionReaderTextPieces({
      documentAst: merged.ast,
      fulltext: null,
      textFields,
    }),
  );
  expect(pieces.map(({ anchorId, kind }) => [anchorId, kind])).toEqual([
    ["shared", "body"],
    ["ruling", "body"],
    [
      "shared-2",
      { fields: ["supplement-legal-sentence", "supplement-summary"] },
    ],
    ["translated", "body"],
  ]);
});

type Printed = {
  anchorId: string;
  role: "case-number" | "headnotes" | "argumentation";
  text: string;
};

const documentOf = (blocks: readonly Printed[]): DocumentAst => ({
  ...astOf([], false),
  blocks: blocks.map(({ anchorId, role, text }) => ({
    anchorId,
    id: anchorId,
    inlines: [{ type: "text" as const, text }],
    plainText: text,
    role,
    type: "paragraph" as const,
  })),
});

const NUMBERS = ["1 As 2/2026", "10 Af 4/2025", "Ref 7"] as const;

/** Few anchors and few words, so both documents often share one or the other. */
const printed = (role: Printed["role"], words: readonly string[]) =>
  fc.record({
    anchorId: fc.constantFrom("a", "a-2", "b", "c", "d"),
    role: fc.constant(role),
    text: fc.constantFrom(...words),
  });

const blocksOf = (...kinds: fc.Arbitrary<Printed>[]) =>
  fc.uniqueArray(fc.oneof(...kinds), {
    maxLength: 4,
    selector: ({ anchorId }) => anchorId,
  });

test("the chosen body is shown once, whatever identities it shares with the host", async () => {
  await assertProperty(
    "the chosen body is shown once, whatever identities it shares with the host",
    fc.property(
      blocksOf(
        printed("case-number", NUMBERS),
        printed("headnotes", ["Sentence."]),
      ),
      blocksOf(
        printed("case-number", NUMBERS),
        printed("argumentation", ["Reasons.", "More reasons.", ...NUMBERS]),
      ).filter((blocks) => blocks.some(({ role }) => role !== "case-number")),
      async (hostPrinted, collectionPrinted) => {
        const merged = preserveHostTopMatter(
          await read(documentOf(hostPrinted)),
          await read(documentOf(collectionPrinted)),
          fields,
        );
        expect(merged.projection.supplementDiagnostic).toBeNull();
        const shown = merged.ast?.blocks ?? [];
        // The host first and untouched, then the collection's paragraphs in
        // their order, but for a number the host prints under that anchor.
        expect(shown.slice(0, hostPrinted.length)).toEqual(
          documentOf(hostPrinted).blocks,
        );
        expect(
          shown.slice(hostPrinted.length).map(({ plainText }) => plainText),
        ).toEqual(
          collectionPrinted
            .filter(
              (block) =>
                block.role !== "case-number" ||
                !hostPrinted.some(
                  (line) =>
                    line.role === "case-number" &&
                    line.anchorId === block.anchorId &&
                    line.text === block.text,
                ),
            )
            .map(({ text }) => text),
        );
        expect(new Set(shown.map(({ anchorId }) => anchorId)).size).toBe(
          shown.length,
        );
        // Here, and again in the reader that is sent the document.
        const sent = decisionBodyContent({
          ast: parseDocumentAst(JSON.stringify(merged.ast)),
          fulltext: null,
          textFields: fields,
        });
        for (const projection of [merged.projection, sent]) {
          expect(
            decisionDrawnBlocks(projection)
              .map(({ id }) => id)
              .toSorted(),
          ).toEqual(shown.map(({ id }) => id).toSorted());
        }
      },
    ),
  );
});
