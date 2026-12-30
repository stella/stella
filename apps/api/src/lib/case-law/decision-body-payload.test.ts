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
import {
  omitDerivablePlainText,
  parseDocumentAst,
  withProjectedPlainText,
} from "@stll/legal-ast/document-ast";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import { assertProperty } from "@stll/property-testing";

import {
  collectionAstBesideHostFields,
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
  for (const legalSentence of [
    fields.legalSentence,
    { type: "present", text: "Host." },
  ] as const) {
    const textFields = { ...fields, legalSentence };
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
    if (legalSentence.type === "present") {
      expect(pieces.map(({ anchorId, kind }) => [anchorId, kind])).toEqual([
        ["supplement-legal-sentence:0", "supplement-legal-sentence"],
        ["shared", "body"],
        ["ruling", "body"],
        ["translated", "body"],
      ]);
    } else {
      expect(pieces.map(({ anchorId, kind }) => [anchorId, kind])).toEqual([
        ["shared", "body"],
        ["ruling", "body"],
        [
          "shared-2",
          { fields: ["supplement-legal-sentence", "supplement-summary"] },
        ],
        ["translated", "body"],
      ]);
    }
  }
});

type Printed = {
  anchorId: string;
  role: "case-number" | "headnotes" | "summary" | "argumentation";
  text: string;
};

const documentOf = (blocks: readonly Printed[]): DocumentAst => ({
  ...astOf([], false),
  blocks: blocks.map(({ anchorId, role, text }) => ({
    anchorId,
    id: anchorId,
    inlines:
      text === OBJECT_SIGN
        ? [IMAGE_PLACEHOLDER]
        : [{ type: "text" as const, text }],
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

const related = {
  type: "table",
  role: "related-proceedings",
  id: "related",
  anchorId: "related",
  rows: [
    [
      {
        inlines: [{ type: "text", text: "Related appeal" }],
        plainText: "Related appeal",
      },
    ],
  ],
  plainText: "Related appeal",
} satisfies Block;

const judgment = "Appeal dismissed.";
const ruling = {
  anchorId: "ruling",
  role: "argumentation",
  text: judgment,
} as const;
const hostField = { type: "present", text: "Host ruling." } as const;

test("the host field keeps its marks and only distinct late commentary stays in the body", async () => {
  const textFields = { ...fields, legalSentence: hostField };
  const resolve = async (ast: DocumentAst) =>
    await resolveDecisionBodyPayload({
      ast,
      textFields,
      readFulltext: () => ({ payload: null, unavailable: false }),
    });
  const host = await resolve(
    documentOf([
      { anchorId: "number", role: "case-number", text: "1 C 1/2026" },
    ]),
  );
  const collection = await resolve(
    documentOf([
      { anchorId: "leading", role: "headnotes", text: "Collection note." },
      ruling,
      { anchorId: "same", role: "headnotes", text: hostField.text },
      { anchorId: "other", role: "headnotes", text: "Commentary." },
    ]),
  );
  const merged = preserveHostTopMatter(host, collection, textFields);
  expect(decisionBodyTextPieces(merged.projection)).toEqual([
    ...decisionBodyTextPieces(host.projection),
    { anchorId: "ruling", kind: "body", text: judgment },
    { anchorId: "other", kind: "body", text: "Commentary." },
  ]);
  expect(merged.ast?.blocks.at(-1)).not.toHaveProperty("role");
});

test("a collection that is the whole body keeps the host field over distinct late headnotes only", () => {
  const textFields = { ...fields, legalSentence: hostField };
  const other = {
    anchorId: "other",
    role: "headnotes",
    text: "Commentary.",
  } as const;
  expect(
    decisionBodyTextPieces(
      decisionBodyContent({
        ast: collectionAstBesideHostFields(
          documentOf([ruling, other]),
          textFields,
        ),
        textFields,
        fulltext: null,
      }),
    ).map(({ text }) => text),
  ).toEqual([hostField.text, judgment, other.text]);
  for (const blocks of [
    // The field's words keep the paragraph, anchor and marks they have.
    [ruling, { ...other, text: hostField.text }],
    [ruling, { ...other, anchorId: "same", text: hostField.text }, other],
    [{ ...other, anchorId: "leading" }, ruling, other],
    [{ ...ruling, anchorId: "supplement-legal-sentence:0" }, other],
  ] as const) {
    const ast = documentOf(blocks);
    expect(collectionAstBesideHostFields(ast, textFields)).toEqual(ast);
  }
  const unfiled = documentOf([ruling, other]);
  expect(collectionAstBesideHostFields(unfiled, fields)).toEqual(unfiled);
});

test("a hidden host table stays ahead of a collection headnote and plaintext judgment", async () => {
  const host = await read({ ...astOf([], false), blocks: [related] });
  const collection = await resolveDecisionBodyPayload({
    ast: astOf(["note"], true),
    textFields: fields,
    readFulltext: () => ({ payload: judgment, unavailable: false }),
  });
  const merged = preserveHostTopMatter(host, collection, fields);
  expect(
    decisionDrawnBlocks(merged.projection).map(({ plainText }) => plainText),
  ).toEqual(["Host.", judgment]);
});

const sectionInput = fc.record({
  field: fc.boolean(),
  host: fc.constantFrom(null, "Host paragraph.", " ", OBJECT_SIGN),
  leading: fc.constantFrom(null, "Collection lead.", " ", OBJECT_SIGN),
  late: fc.constantFrom(
    null,
    "Commentary.",
    hostField.text,
    "Host paragraph.",
    " ",
    OBJECT_SIGN,
  ),
});

const contentsBlocks = (): Block[] => {
  // The contents start in the last position the reader scans for navigation.
  const titles = ["Grounds", "Order"];
  return [
    ...documentOf(
      Array.from({ length: 79 }, (_, index) => ({
        anchorId: `number-${index}`,
        role: "case-number",
        text: "1 C 1/2026",
      })),
    ).blocks,
    ...titles.map((plainText) => ({
      type: "paragraph" as const,
      id: `toc-${plainText}`,
      anchorId: `toc-${plainText}`,
      plainText,
      inlines: [{ type: "text" as const, text: plainText }],
    })),
    ...titles.map((plainText) => ({
      type: "heading" as const,
      level: 2 as const,
      id: plainText,
      anchorId: plainText,
      plainText,
      inlines: [{ type: "text" as const, text: plainText }],
    })),
  ];
};

test("a serialized collection merge preserves host sections, hidden blocks and each judgment paragraph", async () => {
  await assertProperty(
    "a serialized collection merge preserves host sections, hidden blocks and each judgment paragraph",
    fc.property(
      fc.record({
        legalSentence: sectionInput,
        abstract: sectionInput,
        prefix: fc.constantFrom("related", "contents", "none"),
        body: fc.constantFrom(
          "plaintext",
          "structured",
          "edition",
          "plaintext-only",
        ),
      }),
      async (input) => {
        const sections = ["legalSentence", "abstract"] as const;
        const textFields = {
          ...fields,
          legalSentence: input.legalSentence.field
            ? hostField
            : fields.legalSentence,
          abstract: input.abstract.field ? hostField : fields.abstract,
        };
        const paragraphs = (position: "host" | "leading" | "late") =>
          sections.flatMap((section): Printed[] => {
            const text = input[section][position];
            return text === null
              ? []
              : [
                  {
                    anchorId: `${position}-${section}`,
                    text,
                    role: section === "legalSentence" ? "headnotes" : "summary",
                  },
                ];
          });
        const plaintext =
          input.body === "plaintext" || input.body === "plaintext-only";
        const hostAst = documentOf(paragraphs("host"));
        if (input.prefix === "related") {
          hostAst.blocks.unshift(related);
        } else if (input.prefix === "contents" && !plaintext) {
          hostAst.blocks.unshift(...contentsBlocks());
        }
        const collectionAst = documentOf([
          ...paragraphs("leading"),
          ...(plaintext ? [] : [ruling, ...paragraphs("late")]),
        ]);
        if (input.body === "edition") {
          collectionAst.furtherEditions = [
            {
              sourceRowId: "2",
              blocks: documentOf([
                {
                  anchorId: "edition",
                  role: "headnotes",
                  text: "Further opinion.",
                },
              ]).blocks,
            },
          ];
        }
        const resolve = async (
          ast: DocumentAst | null,
          payload: string | null,
        ) =>
          await resolveDecisionBodyPayload({
            ast: ast?.blocks.length ? withProjectedPlainText(ast) : null,
            textFields,
            readFulltext: () => ({ payload, unavailable: false }),
          });
        const host = await resolve(hostAst, null);
        const collection = await resolve(
          input.body === "plaintext-only" ? null : collectionAst,
          plaintext ? judgment : null,
        );
        const merged = preserveHostTopMatter(host, collection, textFields);
        const wire =
          merged.ast === null
            ? null
            : JSON.stringify(omitDerivablePlainText(merged.ast));
        const client = decisionBodyContent({
          ast: parseDocumentAst(wire),
          textFields,
          fulltext: plaintext ? judgment : null,
        });
        const server = merged.projection;
        expect(client.content).toEqual(server.content);
        expect(client.topMatter).toEqual(server.topMatter);
        expect(decisionDrawnBlocks(client)).toEqual(
          decisionDrawnBlocks(server),
        );
        expect(decisionBodyTextPieces(client)).toEqual(
          decisionBodyTextPieces(server),
        );
        const drawn = decisionDrawnBlocks(client);
        expect(
          drawn.filter(({ plainText }) => plainText === judgment),
        ).toHaveLength(1);
        expect(
          drawn.filter(({ plainText }) => plainText === "Further opinion."),
        ).toHaveLength(input.body === "edition" ? 1 : 0);
        const visible = new Set(
          host.projection.visibleBlocks.map(({ id }) => id),
        );
        for (const { id } of hostAst.blocks) {
          if (!visible.has(id)) {
            expect(drawn.some((block) => block.id === id)).toBe(false);
          }
        }
        for (const section of sections) {
          const { field, host: note, leading, late } = input[section];
          const fieldWords = field ? hostField.text : null;
          const hostWords = note === "Host paragraph." ? note : fieldWords;
          const hasLateWords =
            !plaintext && late !== null && late !== " " && late !== OBJECT_SIGN;
          const served = [...client.topMatter.sectionByBlock]
            .filter(([, name]) => name === section)
            .map(([block]) => block.anchorId);
          if (hostWords !== null) {
            expect(client.topMatter[section]).toEqual(
              host.projection.topMatter[section],
            );
            expect(served).toEqual(
              note === hostWords ? [`host-${section}`] : [],
            );
          } else {
            const expected = [];
            if (
              input.body !== "plaintext-only" &&
              leading === "Collection lead."
            ) {
              expected.push(`leading-${section}`);
            }
            if (hasLateWords) {
              expected.push(`late-${section}`);
            }
            expect(served).toEqual(expected);
          }
          if (hasLateWords) {
            expect(
              drawn
                .filter(({ anchorId }) => anchorId === `late-${section}`)
                .map(({ plainText }) => plainText),
            ).toEqual(late === hostWords ? [] : [late]);
          }
        }
      },
    ),
  );
});
