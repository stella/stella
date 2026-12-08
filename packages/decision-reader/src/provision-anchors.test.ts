import { describe, expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";
import {
  EU_PROVISION_ARTICLE_LABELS,
  EU_PROVISION_PARAGRAPH_LABELS,
  EU_PROVISION_POINT_LABELS,
  locateInstrumentProvisionCitations,
} from "@stll/legal-atlas/eu-provision-citations";

import {
  locateInstrumentProvisionAnchors,
  locateProvisionAnchors,
  provisionOccurrenceContexts,
} from "./provision-anchors";

const instrumentSources = (pieceId: string, pieceText: string) =>
  locateInstrumentProvisionCitations(pieceText).map((citation, index) => ({
    id: `${pieceId}-${String(index)}`,
    citation,
    occurrence: {
      pieceId,
      pieceText,
      ...citation.provisionSpan,
      text: pieceText.slice(
        citation.provisionSpan.start,
        citation.provisionSpan.end,
      ),
    },
  }));

describe("rich instrument provision placement", () => {
  const text =
    "čl. 6 ods. 1 a 3 Dohovoru o ochrane ľudských práv a základných slobôd";
  const sources = instrumentSources("international-piece", text);

  test("keeps all atomic targets on one complete printed list", () => {
    const placed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("international-piece", text)],
      provisions: sources,
    });
    expect(placed.failures).toEqual([]);
    const span = placed.anchorsByPieceId["international-piece"]?.at(0);
    expect(span?.targets).toHaveLength(2);
    expect(span?.targets.map(({ label }) => label)).toEqual([
      "Article 6, paragraph 1",
      "Article 6, paragraph 3",
    ]);
    expect(span?.targets.every(({ precision }) => precision === "work")).toBe(
      true,
    );
    expect(text.slice(span?.start, span?.end)).toBe("čl. 6 ods. 1 a 3");
  });

  test("a complete marked list expands the baseline only at placement", () => {
    const listText = "art. 6 ust. 1 i art. 7 ust. 1 dyrektywy Rady 93/13/EWG";
    const listSources = instrumentSources("eu-list", listText);
    expect(listSources).toHaveLength(3);
    const placed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("eu-list", listText)],
      provisions: listSources,
    });
    expect(placed.failures).toEqual([]);
    expect(
      placed.anchorsByPieceId["eu-list"]
        ?.at(0)
        ?.targets.map(({ label }) => label),
    ).toEqual(["Article 6, paragraph 1", "Article 7, paragraph 1"]);
    for (const incomplete of [
      listSources.slice(0, 2),
      listSources.toReversed(),
    ]) {
      const refused = locateInstrumentProvisionAnchors({
        blocks: [paragraph("eu-list", listText)],
        provisions: incomplete,
      });
      expect(refused.anchorsByPieceId).toEqual({});
      expect(refused.failures.length).toBeGreaterThan(0);
    }
  });

  const markedListFixture = () => {
    const listText = "art. 6 ust. 1 i art. 7 ust. 1 dyrektywy Rady 93/13/EWG";
    const listSources = instrumentSources("marked-list", listText);
    expect(listSources).toHaveLength(3);
    return { listText, listSources };
  };

  test("an expansion suppresses only the indexed occurrence of a repeated target ID", () => {
    const { listText, listSources } = markedListFixture();
    const standalone = "Article 6 GDPR";
    const repeated = instrumentSources("standalone", standalone).map(
      (source) => ({ ...source, id: "marked-list-0" }),
    );
    const placed = locateInstrumentProvisionAnchors({
      blocks: [
        paragraph("marked-list", listText),
        paragraph("standalone", standalone),
      ],
      provisions: [...listSources, ...repeated],
    });
    expect(placed.failures).toEqual([]);
    expect(placed.anchorsByPieceId["marked-list"]?.at(0)?.targets).toHaveLength(
      2,
    );
    expect(
      placed.anchorsByPieceId["standalone"]?.at(0)?.targets.at(0)?.id,
    ).toBe("marked-list-0");
  });

  test("a marked expansion requires the intact indexed baseline prefix", () => {
    const { listText, listSources } = markedListFixture();
    const placed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("marked-list", listText)],
      provisions: listSources.slice(1),
    });
    expect(placed.anchorsByPieceId).toEqual({});
    expect(placed.failures).toHaveLength(2);
  });

  test.each([
    { indices: [] },
    { indices: [0, 0] },
    { indices: [-1] },
    { indices: [3] },
  ])(
    "each member retains the same indexed baseline proof: %j",
    ({ indices }) => {
      const { listText, listSources } = markedListFixture();
      const changed = listSources.map((source, index) =>
        index === 1 && "provenance" in source.citation
          ? {
              ...source,
              citation: {
                ...source.citation,
                provenance: {
                  type: "expanded-list" as const,
                  legacyIndices: [...indices],
                },
              },
            }
          : source,
      );
      const placed = locateInstrumentProvisionAnchors({
        blocks: [paragraph("marked-list", listText)],
        provisions: changed,
      });
      expect(placed.anchorsByPieceId).toEqual({});
      expect(placed.failures.length).toBeGreaterThan(0);
    },
  );

  test("distinct Unicode piece identities never interleave the overlap sweep", () => {
    const full = "Article 6 and Article 7";
    const convention =
      "Convention for the Protection of Human Rights and Fundamental Freedoms";
    const firstPiece = `${full} of the ${convention}`;
    const secondPiece = `See page: Article 8 of the ${convention}`;
    const complete = instrumentSources("é", firstPiece);
    const conflicting = complete.flatMap((source) => {
      if (
        !("identity" in source.citation) ||
        source.citation.reference.designator !== "7"
      ) {
        return [];
      }
      const start = full.indexOf("Article 7");
      const end = full.length;
      return [
        {
          id: "conflicting",
          citation: {
            ...source.citation,
            start,
            provisionSpan: { start, end },
          },
          occurrence: { ...source.occurrence, start, end, text: "Article 7" },
        },
      ];
    });
    const separate = instrumentSources("e\u0301", secondPiece);
    const placed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("é", firstPiece), paragraph("e\u0301", secondPiece)],
      provisions: [...complete, ...conflicting, ...separate],
    });
    expect(placed.anchorsByPieceId["é"]).toBeUndefined();
    expect(
      placed.anchorsByPieceId["e\u0301"]?.at(0)?.targets.at(0)?.label,
    ).toBe("Article 8");
    expect(placed.failures).toHaveLength(3);
  });

  test("equivalent instrument identities can have different property orders", () => {
    const reordered = sources.map((source, index) => {
      const { citation } = source;
      if (
        index !== 1 ||
        !("identity" in citation) ||
        citation.identity.namespace !== "international"
      ) {
        return source;
      }
      const { work, authority, namespace } = citation.identity;
      return {
        ...source,
        citation: { ...citation, identity: { work, authority, namespace } },
      };
    });
    const placed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("international-piece", text)],
      provisions: reordered,
    });
    expect(placed.failures).toEqual([]);
    expect(
      placed.anchorsByPieceId["international-piece"]?.at(0)?.targets,
    ).toHaveLength(2);
  });

  test("a missing list member cannot turn the list into its first target", () => {
    const placed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("international-piece", text)],
      provisions: sources.slice(0, 1),
    });
    expect(placed.anchorsByPieceId).toEqual({});
    expect(placed.failures).toEqual([
      { id: "international-piece-0", reason: "ambiguous-placement" },
    ]);
  });

  test("a changed instrument cannot reuse a path from the previous piece", () => {
    const original = "Article 6 GDPR";
    const provisions = instrumentSources("same-piece", original);
    const originalPlacement = locateInstrumentProvisionAnchors({
      blocks: [paragraph("same-piece", original)],
      provisions,
    });
    expect(
      originalPlacement.anchorsByPieceId["same-piece"]?.at(0)?.targets.at(0)
        ?.href,
    ).toContain("32016R0679");
    const changed = locateInstrumentProvisionAnchors({
      blocks: [paragraph("same-piece", "Article 6 TFEU")],
      provisions,
    });
    expect(changed.anchorsByPieceId).toEqual({});
    expect(changed.failures).toEqual([
      { id: "same-piece-0", reason: "reference-unlocatable" },
    ]);
  });

  test("identical article text cannot move an extracted citation to another instrument", () => {
    const printed = "Article 6 GDPR; Article 6 TFEU";
    const blocks = [paragraph("repeated-path", printed)];
    const provisions = instrumentSources("repeated-path", printed);
    const second = { start: 16, end: 25 };
    expect(provisions.map(({ citation }) => citation.provisionSpan)).toEqual([
      { start: 0, end: 9 },
      second,
    ]);
    const moved = provisions.slice(0, 1).map((source) => ({
      ...source,
      occurrence: { ...source.occurrence, ...second },
    }));
    const rejected = locateInstrumentProvisionAnchors({
      blocks,
      provisions: moved,
    });
    expect(rejected.anchorsByPieceId).toEqual({});
    expect(rejected.failures).toEqual([
      { id: "repeated-path-0", reason: "reference-unlocatable" },
    ]);

    const current = locateInstrumentProvisionAnchors({
      blocks,
      provisions: provisions.slice(1),
    });
    expect(current.failures).toEqual([]);
    expect(current.anchorsByPieceId["repeated-path"]).toMatchObject([
      {
        ...second,
        targets: [
          { id: "repeated-path-1", citation: { act: { kind: "tfeu" } } },
        ],
      },
    ]);
  });

  test("changed printed text and split projection pieces cannot use stale evidence", () => {
    for (const blocks of [
      [paragraph("international-piece", text.replace("ods. 1", "ods. 2"))],
      [paragraph("different-piece", text)],
    ]) {
      const placed = locateInstrumentProvisionAnchors({
        blocks,
        provisions: sources,
      });
      expect(placed.anchorsByPieceId).toEqual({});
      expect(placed.failures).toHaveLength(2);
    }
  });
});

const paragraph = (id: string, text: string): Block => ({
  id,
  anchorId: id,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});

const blocks = [
  paragraph(
    "b1",
    "1. Žalobce se domáhal zrušení rozhodnutí podle § 90 odst. 5 zákona č. 500/2004 Sb., správní řád.",
  ),
  paragraph(
    "b2",
    "2. Soud postupoval podle § 7 odst. 6 s. ř. s.; k § 7 odst. 6 srov. dále bod 4.",
  ),
  paragraph("b3", "3. Jiná věc podle § 90 správního řádu."),
];

const reference = (
  section: number,
  subsection: string | null = null,
): {
  letter: null;
  section: number;
  sectionSuffix: null;
  subsection: string | null;
  unit: "section";
} => ({
  letter: null,
  section,
  sectionSuffix: null,
  subsection,
  unit: "section",
});

describe("locateProvisionAnchors", () => {
  test("anchors the reference inside the sentence it was read from", () => {
    const { anchorsByPieceId: located } = locateProvisionAnchors({
      blocks,
      provisions: [
        {
          id: "a",
          reference: reference(90, "5"),
          sentenceText:
            "1.Žalobce se domáhal zrušení rozhodnutí podle § 90 odst. 5 zákona č. 500/2004 Sb., správní řád.",
          spanStart: 40,
          target: "sprav-rad",
        },
      ],
    });

    const span = located["b1"]?.at(0);
    expect(span).toBeDefined();
    expect(blocks[0]?.plainText.slice(span?.start, span?.end)).toBe(
      "§ 90 odst. 5",
    );
    expect(located["b3"]).toBeUndefined();
  });

  test("anchors a subsection the decision spells out", () => {
    // From 4 Tdo 348/2023, which writes "odstavec" where the rest of the
    // judgment writes "odst.". Same reference, so the anchor covers the same
    // words: an abbreviation-only matcher stopped at the section number.
    const spelledOut = paragraph(
      "b4",
      "4. Soud spatřoval naplnění znaků přečinu obecného ohrožení z nedbalosti podle § 273 odstavec 1 tr. zákoníku.",
    );
    const { anchorsByPieceId: located } = locateProvisionAnchors({
      blocks: [spelledOut],
      provisions: [
        {
          id: "a",
          reference: reference(273, "1"),
          sentenceText:
            "4. Soud spatřoval naplnění znaků přečinu obecného ohrožení z nedbalosti podle § 273 odstavec 1 tr. zákoníku.",
          spanStart: 73,
          target: "tr-zakonik",
        },
      ],
    });

    const span = located["b4"]?.at(0);
    expect(span).toBeDefined();
    expect(spelledOut.plainText.slice(span?.start, span?.end)).toBe(
      "§ 273 odstavec 1",
    );
  });

  test("anchors the Slovak spelling of a spelled-out subsection", () => {
    // Slovak writes "odsek" where Czech writes "odstavec"; both abbreviate
    // to a form the matcher already read, so only the long words differ.
    const slovak = paragraph(
      "b5",
      "5. Súd postupoval podľa § 273 odsek 1 Trestného zákona.",
    );
    const { anchorsByPieceId: located } = locateProvisionAnchors({
      blocks: [slovak],
      provisions: [
        {
          id: "a",
          reference: reference(273, "1"),
          sentenceText:
            "5. Súd postupoval podľa § 273 odsek 1 Trestného zákona.",
          spanStart: 22,
          target: "tr-zakon",
        },
      ],
    });

    const span = located["b5"]?.at(0);
    expect(span).toBeDefined();
    expect(slovak.plainText.slice(span?.start, span?.end)).toBe(
      "§ 273 odsek 1",
    );
  });

  test("distinct occurrences of one provision in a sentence each get an anchor", () => {
    const { anchorsByPieceId: located } = locateProvisionAnchors({
      blocks,
      provisions: [
        {
          id: "a",
          reference: reference(7, "6"),
          sentenceText: blocks[1]?.plainText ?? "",
          spanStart: 20,
          target: null,
        },
        {
          id: "b",
          reference: reference(7, "6"),
          sentenceText: blocks[1]?.plainText ?? "",
          spanStart: 70,
          target: null,
        },
      ],
    });

    expect(located["b2"]).toHaveLength(2);
    expect(
      located["b2"]?.map(({ end, start }) =>
        blocks[1]?.plainText.slice(start, end),
      ),
    ).toEqual(["§ 7 odst. 6", "§ 7 odst. 6"]);
  });

  test("an exact local span does not drift to the same section of another act", () => {
    const text =
      "Podle § 60 jiného zákona a podle § 60 odst. 3 s. ř. s. rozhodl soud.";
    const block = paragraph("mixed", text);
    const start = text.indexOf("§ 60 odst. 3");
    const { anchorsByPieceId: located } = locateProvisionAnchors({
      blocks: [block],
      provisions: [
        {
          exactSpan: {
            blockId: block.id,
            end: start + "§ 60 odst. 3".length,
            start,
          },
          id: "srs-60",
          reference: reference(60, "3"),
          sentenceText: text,
          spanStart: start,
          target: "srs",
        },
      ],
    });

    const span = located[block.id]?.at(0);
    expect(text.slice(span?.start, span?.end)).toBe("§ 60 odst. 3");
  });

  test("a sentence the text no longer carries anchors nowhere", () => {
    expect(
      locateProvisionAnchors({
        blocks,
        provisions: [
          {
            id: "a",
            reference: reference(7),
            sentenceText: "Tato věta v textu není.",
            spanStart: 0,
            target: null,
          },
        ],
      }),
    ).toEqual({
      anchorsByPieceId: {},
      failures: [{ id: "a", reason: "sentence-unlocatable" }],
      merged: [],
    });
  });
});

test("unplaceable references and invalid exact spans remain accounted for", () => {
  const source = {
    id: "stored",
    reference: reference(7),
    sentenceText: blocks.at(0)?.plainText ?? "",
    spanStart: 0,
    target: null,
  };
  expect(
    locateProvisionAnchors({ blocks, provisions: [source] }).failures,
  ).toEqual([{ id: "stored", reason: "reference-unlocatable" }]);
  for (const exactSpan of [
    { blockId: "missing", start: 0, end: 1 },
    { blockId: "b1", start: -1, end: 1 },
    { blockId: "b1", start: 0, end: 0 },
    { blockId: "b1", start: 0, end: Number.MAX_SAFE_INTEGER },
  ]) {
    expect(
      locateProvisionAnchors({ blocks, provisions: [{ ...source, exactSpan }] })
        .failures,
    ).toEqual([{ id: "stored", reason: "span-out-of-bounds" }]);
  }
  const exactSpan = { blockId: "b1", start: 0, end: 1 };
  const result = locateProvisionAnchors({
    blocks,
    provisions: [
      { ...source, exactSpan },
      { ...source, id: "overlap", exactSpan },
    ],
  });
  expect(Object.values(result.anchorsByPieceId).flat()).toHaveLength(1);
  expect(result.failures).toEqual([{ id: "overlap", reason: "span-overlap" }]);
});

test("complete context distinguishes shared openings and crosses section breaks", () => {
  const opening =
    "Soud po důkladném přezkoumání všech skutečností a vzájemných souvislostí";
  const sentence = `${opening} použil § 42 odst. 4 zákona.`;
  const source = {
    id: "stored",
    reference: reference(42, "4"),
    sentenceText: sentence,
    spanStart: 0,
    target: null,
  };
  const result = locateProvisionAnchors({
    blocks: [
      paragraph("other", `${opening} použil § 42 odst. 3 jiného zákona.`),
      paragraph("start", opening),
      paragraph("end", "použil § 42 odst. 4 zákona."),
    ],
    provisions: [source],
  });
  expect(result.failures).toEqual([]);
  expect(
    result.anchorsByPieceId["end"]?.map(({ start, end }) =>
      "použil § 42 odst. 4 zákona.".slice(start, end),
    ),
  ).toEqual(["§ 42 odst. 4"]);
});

test("missing subdivisions and competing acts cannot select another occurrence", () => {
  const sentence =
    "Podle § 42 prvního zákona a § 42 druhého zákona soud rozhodl.";
  const source = {
    id: "stored",
    reference: reference(42),
    sentenceText: sentence,
    spanStart: 0,
    target: null,
  };
  expect(
    locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [source],
    }).failures,
  ).toEqual([{ id: "stored", reason: "ambiguous-placement" }]);
  expect(
    locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [{ ...source, reference: reference(42, "4") }],
    }).failures,
  ).toEqual([{ id: "stored", reason: "reference-unlocatable" }]);
  expect(
    locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [
        {
          ...source,
          occurrence: {
            ordinal: 1,
            count: 2,
            competingPatterns: [],
            printing: { index: 0, count: 1 },
            sharedOffset: false,
          },
        },
      ],
    }).anchorsByPieceId["text"]?.at(0)?.start,
  ).toBe(sentence.lastIndexOf("§ 42"));
});

test("more specific stored references reserve their own occurrences before section links", () => {
  for (const sentence of [
    "Podle § 42 zákona A a § 42 odst. 4 zákona B.",
    "Podle § 42 odst. 4 zákona B a § 42 zákona A.",
  ]) {
    const sources = [
      {
        id: "section",
        reference: reference(42),
        sentenceText: sentence,
        spanStart: sentence.indexOf("§ 42 zákona A"),
        target: "act-a",
      },
      {
        id: "subsection",
        reference: reference(42, "4"),
        sentenceText: sentence,
        spanStart: sentence.indexOf("§ 42 odst. 4"),
        target: "act-b",
      },
    ];
    const contexts = provisionOccurrenceContexts(sources);
    // Unresolved targets are filtered only after every stored row contributes.
    for (const selected of [
      sources,
      sources.filter(({ id }) => id === "section"),
    ]) {
      const result = locateProvisionAnchors({
        blocks: [paragraph("text", sentence)],
        provisions: selected.map((source) => ({
          ...source,
          occurrence: contexts.get(source.id),
        })),
      });
      expect(result.failures).toEqual([]);
      expect(
        result.anchorsByPieceId["text"]?.map(({ start, end, source }) => ({
          text: sentence.slice(start, end),
          start,
          target: source.target,
        })),
      ).toEqual(
        selected
          .toSorted((left, right) => left.spanStart - right.spanStart)
          .map((source) => ({
            text: source.id === "section" ? "§ 42" : "§ 42 odst. 4",
            start: source.spanStart,
            target: source.target,
          })),
      );
    }
  }
});

test("Czech and Slovak article words place the complete printed reference", () => {
  for (const articleWord of ["článek", "článok", "článku", "článkom"]) {
    const printed = `${articleWord} 6`;
    const sentence = `Použije se ${printed}.`;
    const result = locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [
        {
          id: "article",
          reference: { ...reference(6), unit: "article" },
          sentenceText: sentence,
          spanStart: sentence.indexOf(printed),
          target: "eu-act",
        },
      ],
    });
    expect(result.failures).toEqual([]);
    expect(
      result.anchorsByPieceId["text"]?.map(({ start, end }) =>
        sentence.slice(start, end),
      ),
    ).toEqual([printed]);
  }
});

test("extracted article capitalization variants retain their placements", () => {
  for (const printed of ["article 6 GDPR", "artikel 6 GDPR", "Článek 6 GDPR"]) {
    const extracted =
      /(?<word>article|artikel|článek)\s+(?<section>\d+)/iu.exec(printed);
    expect(extracted).not.toBeNull();
    const section = Number(extracted?.groups?.["section"]);
    const result = locateProvisionAnchors({
      blocks: [paragraph("text", printed)],
      provisions: [
        {
          id: "article",
          reference: { ...reference(section), unit: "article" },
          sentenceText: printed,
          spanStart: extracted?.index ?? 0,
          target: "gdpr",
        },
      ],
    });
    expect(result.failures).toEqual([]);
    expect(
      result.anchorsByPieceId["text"]?.map(({ start, end }) =>
        printed.slice(start, end),
      ),
    ).toEqual([printed.slice(0, printed.indexOf(" GDPR"))]);
  }
});

test("every extracted EU provision label is accepted by placement", () => {
  const cases = [
    ...EU_PROVISION_ARTICLE_LABELS.map(({ example }) => ({
      printed: `${example} 6`,
      reference: { ...reference(6), unit: "article" as const },
    })),
    ...EU_PROVISION_PARAGRAPH_LABELS.map(({ example }) => ({
      printed: `Article 6 ${example} 2`,
      reference: {
        ...reference(6, "2"),
        unit: "article" as const,
      },
    })),
    ...EU_PROVISION_POINT_LABELS.map(({ example }) => ({
      printed: `Article 6 ${example} a)`,
      reference: {
        ...reference(6),
        letter: "a",
        unit: "article" as const,
      },
    })),
  ];

  for (const { printed, reference: provisionReference } of cases) {
    const result = locateProvisionAnchors({
      blocks: [paragraph("text", printed)],
      provisions: [
        {
          id: "article",
          reference: provisionReference,
          sentenceText: printed,
          spanStart: 0,
          target: "eu-act",
        },
      ],
    });
    expect(result.failures).toEqual([]);
    expect(
      result.anchorsByPieceId["text"]?.map(({ start, end }) =>
        printed.slice(start, end),
      ),
    ).toEqual([printed]);
  }
});

test("article words do not match related adjectives", () => {
  const sentence = "Použije se článkový 6 přehled.";
  expect(
    locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [
        {
          id: "article",
          reference: { ...reference(6), unit: "article" },
          sentenceText: sentence,
          spanStart: sentence.indexOf("článkový 6"),
          target: "eu-act",
        },
      ],
    }).failures,
  ).toEqual([{ id: "article", reason: "reference-unlocatable" }]);
});

test("article words do not match inside longer words", () => {
  const sentence = "See Part 6 of the annex.";
  expect(
    locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [
        {
          id: "article",
          reference: { ...reference(6), unit: "article" },
          sentenceText: sentence,
          spanStart: sentence.indexOf("Part 6"),
          target: "eu-act",
        },
      ],
    }).failures,
  ).toEqual([{ id: "article", reason: "reference-unlocatable" }]);
});

describe("every stored provision is accounted for exactly once", () => {
  type Source = Parameters<
    typeof locateProvisionAnchors<null>
  >[0]["provisions"][number];
  const numbered = (id: string, number: number, text: string): Block => ({
    id,
    anchorId: id,
    type: "paragraph",
    inlines: [{ type: "text", text }],
    plainText: text,
    number,
  });
  const lettered = (
    section: number,
    subsection: string | null,
    letter: string,
  ): Source["reference"] => ({ ...reference(section, subsection), letter });
  const row = (
    id: string,
    sentenceText: string,
    printed: string,
    ref: Source["reference"],
    printingStart = 0,
  ): Source => ({
    id,
    reference: ref,
    sentenceText,
    spanStart: printingStart + sentenceText.indexOf(printed),
    target: null,
  });
  /**
   * Each row owns one rendered anchor, is merged into the anchor of a row
   * stored at the same printed span, or is a reported failure; never two of
   * these and never none.
   */
  const placeAll = (
    document: readonly Block[],
    provisions: readonly Source[],
  ) => {
    const result = locateProvisionAnchors({ blocks: document, provisions });
    const anchored = Object.values(result.anchorsByPieceId)
      .flat()
      .map(({ source }) => source.id);
    expect(new Set(anchored).size).toBe(anchored.length);
    expect(
      [
        ...anchored,
        ...result.merged.map(({ id }) => id),
        ...result.failures.map(({ id }) => id),
      ].toSorted(),
    ).toEqual(provisions.map(({ id }) => id).toSorted());
    for (const { into } of result.merged) {
      expect(anchored).toContain(into);
    }
    const textOf = new Map(
      document.map((block) => [block.id, block.plainText]),
    );
    const rendered = Object.fromEntries(
      Object.entries(result.anchorsByPieceId).flatMap(([pieceId, spans]) =>
        spans.map(({ source, start, end }) => [
          source.id,
          `${pieceId}:${textOf.get(pieceId)?.slice(start, end) ?? ""}`,
        ]),
      ),
    );
    return { ...result, rendered };
  };

  test("a paragraph number kept as structure still places its sentence", () => {
    // The extracted text prints "14." at the line start; the document keeps
    // the number on the paragraph and renders the line without it.
    const heading = "K výroku II. příkazu – uložení pokuty";
    const body =
      "Úřad považuje ve smyslu ustanovení § 150 odst. 1 správního řádu v návaznosti na § 90 přestupkového zákona skutková zjištění za dostatečná.";
    const stored = `${heading}\n14. ${body.replace(" přestupkového", "\npřestupkového")}`;
    const { rendered, failures } = placeAll(
      [paragraph("heading", heading), numbered("p14", 14, body)],
      [
        row("procedure", stored, "§ 150", reference(150, "1")),
        row("offences", stored, "§ 90", reference(90)),
      ],
    );
    expect(failures).toEqual([]);
    expect(rendered).toEqual({
      offences: "p14:§ 90",
      procedure: "p14:§ 150 odst. 1",
    });
    // A one-line sentence after another block opens its own paragraph.
    const own = "Podle § 269 odst. 2 zákona se zadavatel dopustí přestupku.";
    expect(
      placeAll(
        [paragraph("before", "5. Předchozí bod."), numbered("p6", 6, own)],
        [row("offence", `6. ${own}`, "§ 269", reference(269, "2"))],
      ).rendered,
    ).toEqual({ offence: "p6:§ 269 odst. 2" });
  });

  test("a printed paragraph number selects its own paragraph", () => {
    const text = "Dle § 60 odst. 1 zákona musí být dodavatel vyloučen.";
    for (const document of [
      [paragraph("first", `87. ${text}`), paragraph("second", `117. ${text}`)],
      [numbered("first", 87, text), numbered("second", 117, text)],
    ]) {
      const { rendered, failures } = placeAll(document, [
        row("later", `117. ${text}`, "§ 60", reference(60, "1"), 400),
        row("earlier", `87. ${text}`, "§ 60", reference(60, "1")),
      ]);
      expect(failures).toEqual([]);
      expect(rendered).toEqual({
        earlier: "first:§ 60 odst. 1",
        later: "second:§ 60 odst. 1",
      });
    }
    // Without its own paragraph the row places nowhere, never on another:
    // not on a neighbour of the numbered paragraph, nor mid-paragraph.
    for (const blocks117 of [
      [paragraph("second", `117. ${text}`)],
      [numbered("second", 117, text)],
      [paragraph("plain", text)],
      [numbered("intro", 87, "Úvod."), numbered("second", 117, text)],
      [numbered("first", 87, `Viz bod 117. ${text}`)],
    ]) {
      const { rendered, failures } = placeAll(blocks117, [
        row("earlier", `87. ${text}`, "§ 60", reference(60, "1")),
      ]);
      expect(rendered).toEqual({});
      expect(failures).toEqual([
        { id: "earlier", reason: "sentence-unlocatable" },
      ]);
    }
    // A stored line's number belongs to the paragraph that line opens.
    const spanning = placeAll(
      [numbered("intro", 87, "Úvod."), numbered("second", 117, text)],
      [row("earlier", `Úvod.\n87. ${text}`, "§ 60", reference(60, "1"))],
    );
    expect(spanning.rendered).toEqual({});
    expect(
      placeAll(
        [numbered("intro", 86, "Úvod."), numbered("first", 87, ` ${text}`)],
        [row("earlier", `Úvod.\n87. ${text}`, "§ 60", reference(60, "1"))],
      ).rendered,
    ).toEqual({ earlier: "first:§ 60 odst. 1" });
  });

  test("a sentence printed twice pairs its rows in document order", () => {
    const sentence =
      "Podle § 66 odst. 1 písm. g) správního řádu správní orgán řízení zastaví.";
    const between = "Mezitím se řízení vedlo dál. ".repeat(10);
    const { rendered, failures } = placeAll(
      [
        paragraph("first", sentence),
        paragraph("between", between),
        paragraph("second", sentence),
      ],
      [
        row("second", sentence, "§ 66", lettered(66, "1", "g"), 400),
        row("first", sentence, "§ 66", lettered(66, "1", "g")),
      ],
    );
    expect(failures).toEqual([]);
    expect(rendered).toEqual({
      first: "first:§ 66 odst. 1 písm. g)",
      second: "second:§ 66 odst. 1 písm. g)",
    });
    // One rendered printing of a sentence stored twice could be either.
    const single = placeAll(
      [paragraph("only", sentence)],
      [
        row("second", sentence, "§ 66", lettered(66, "1", "g"), 400),
        row("first", sentence, "§ 66", lettered(66, "1", "g")),
      ],
    );
    expect(single.rendered).toEqual({});
    expect(single.failures.map(({ reason }) => reason)).toEqual([
      "ambiguous-placement",
      "ambiguous-placement",
    ]);
  });

  test("a printed range anchors its ends and merges what lies inside", () => {
    const sentence =
      "Úřad ověřil, že žádná z výjimek dle § 219 odst. 1 písm. a) až e) zákona není naplněna.";
    const letters = ["a", "b", "c", "d", "e"];
    const { rendered, merged, failures } = placeAll(
      [paragraph("text", sentence)],
      letters.map((letter) =>
        row(letter, sentence, "§ 219", lettered(219, "1", letter)),
      ),
    );
    expect(failures).toEqual([]);
    expect(rendered).toEqual({
      a: "text:§ 219 odst. 1 písm. a)",
      e: "text:e)",
    });
    expect(merged).toEqual(["b", "c", "d"].map((id) => ({ id, into: "a" })));
    // Sections and subsections range the same way.
    const sections =
      "Výkon prechádza vo veciach podľa § 23 a § 26 až 29 Civilného sporového poriadku.";
    const sectionRange = placeAll(
      [paragraph("text", sections)],
      [23, 26, 27, 28, 29].map((section) =>
        row(String(section), sections, "§ 23", reference(section)),
      ),
    );
    expect(sectionRange.failures).toEqual([]);
    expect(sectionRange.rendered).toEqual({
      "23": "text:§ 23",
      "26": "text:§ 26",
      "29": "text:29",
    });
    expect(sectionRange.merged).toEqual([
      { id: "27", into: "26" },
      { id: "28", into: "26" },
    ]);
    const subsections =
      "Postupoval podľa § 29 ods. 1, 2, 4 až 6 zákona o konkurze.";
    const subsectionRange = placeAll(
      [paragraph("text", subsections)],
      ["1", "2", "4", "5", "6"].map((subsection) =>
        row(subsection, subsections, "§ 29", reference(29, subsection)),
      ),
    );
    expect(subsectionRange.failures).toEqual([]);
    expect(subsectionRange.rendered).toEqual({
      "1": "text:§ 29 ods. 1",
      "2": "text:2",
      "4": "text:4",
      "6": "text:6",
    });
    expect(subsectionRange.merged).toEqual([{ id: "5", into: "4" }]);
  });

  test("a list item printed without its sign anchors on its own words", () => {
    for (const [sentence, head, item, ref] of [
      ["Podle § 45 a 46 zákona.", reference(45), "46", reference(46)],
      [
        "Porušil § 49 odst. 4 a 5 zákona.",
        reference(49, "4"),
        "5",
        reference(49, "5"),
      ],
      [
        "Odměna podle § 11 odst. 1 písm. g) a k) a. t.",
        lettered(11, "1", "g"),
        "k)",
        lettered(11, "1", "k"),
      ],
      [
        "Porušil § 64b a 68 odst. 2 zákona.",
        { ...reference(64), sectionSuffix: "b" },
        "68 odst. 2",
        reference(68, "2"),
      ],
      [
        "Podle § 207 ods. 1, ods. 3 písm. b) Trestného zákona.",
        reference(207, "1"),
        "ods. 3 písm. b)",
        lettered(207, "3", "b"),
      ],
    ] as const) {
      const { rendered, failures } = placeAll(
        [paragraph("text", sentence)],
        [row("head", sentence, "§", head), row("item", sentence, "§", ref)],
      );
      expect(failures).toEqual([]);
      expect(rendered["item"]).toBe(`text:${item}`);
    }
  });

  test("a label closed by its period may touch what follows", () => {
    const sentence = "Úřad uložil pokutu podle§120 odst.1 písm.a) zákona.";
    const { rendered, failures } = placeAll(
      [paragraph("text", sentence)],
      [row("fine", sentence, "§120", lettered(120, "1", "a"))],
    );
    expect(failures).toEqual([]);
    expect(rendered).toEqual({ fine: "text:§120 odst.1 písm.a)" });
    // The letter itself must still end where the word does.
    for (const text of [
      "Podle § 120 odst. 1 písm.avšak zákona.",
      "Podle § 120 odst. 1 písm. avšak zákona.",
    ]) {
      expect(
        placeAll(
          [paragraph("text", text)],
          [row("fine", text, "§ 120", lettered(120, "1", "a"))],
        ).failures,
      ).toEqual([{ id: "fine", reason: "reference-unlocatable" }]);
    }
  });

  test("a row the list does not print stays a failure, never merged", () => {
    const sentence =
      "Obviněný spáchal přečin podle § 207 ods. 1, ods. 3 písm. b) Trestného zákona.";
    const { rendered, merged, failures } = placeAll(
      [paragraph("text", sentence)],
      [
        row("first", sentence, "§ 207", reference(207, "1")),
        row("listed", sentence, "§ 207", lettered(207, "3", "b")),
        // The letter of the last item read onto the first.
        row("distributed", sentence, "§ 207", lettered(207, "1", "b")),
        row("elsewhere", sentence, "Trestného", lettered(207, "2", "c")),
        row("other-section", sentence, "§ 207", lettered(999, "4", "z")),
      ],
    );
    expect(rendered).toEqual({
      first: "text:§ 207 ods. 1",
      listed: "text:ods. 3 písm. b)",
    });
    expect(merged).toEqual([]);
    expect(
      failures.toSorted((left, right) => left.id.localeCompare(right.id)),
    ).toEqual([
      { id: "distributed", reason: "reference-unlocatable" },
      { id: "elsewhere", reason: "reference-unlocatable" },
      { id: "other-section", reason: "reference-unlocatable" },
    ]);
    // "§ 142 odst. 1 a 145 o. s. ř." names § 145; a row reading it as
    // subsection 145 of § 142 neither links nor merges.
    const costs = "O nákladech rozhodl soud podle § 142 odst. 1 a 145 o. s. ř.";
    const misread = placeAll(
      [paragraph("text", costs)],
      [
        row("head", costs, "§ 142", reference(142, "1")),
        row("misread", costs, "§ 142", reference(142, "145")),
      ],
    );
    expect(misread.rendered).toEqual({ head: "text:§ 142 odst. 1" });
    expect(misread.merged).toEqual([]);
    expect(misread.failures).toEqual([
      { id: "misread", reason: "reference-unlocatable" },
    ]);
  });

  test("a reference printed more often than stored takes the printing its offset names", () => {
    // Rows before and after place first; the stored offset of the middle
    // row then names one of its two printings.
    const before = "Podle § 1 zákona.";
    const sentence =
      "Úkon dle § 11 odst. 1 písm. a) a. t., žaloba dle § 11 odst. 1 písm. d) a. t. a dále vyjádření k námitkám žalovaných k věci samé i k nákladům podle § 11 odst. 1 písm. d) a. t.";
    const after = "Dále § 2 zákona.";
    const document = [
      paragraph("before", before),
      paragraph("text", sentence),
      paragraph("after", after),
    ];
    const at = (text: string) => before.length + 1 + sentence.indexOf(text);
    const second = sentence.lastIndexOf("§ 11 odst. 1 písm. d)");
    const rows = (spanStart: number) => [
      row("one", before, "§ 1", reference(1)),
      {
        ...row("d", sentence, "§ 11", lettered(11, "1", "d")),
        spanStart,
      },
      {
        ...row("a", sentence, "§ 11", lettered(11, "1", "a")),
        spanStart: at("§ 11 odst. 1 písm. a)"),
      },
      {
        ...row("two", after, "§ 2", reference(2)),
        spanStart: before.length + sentence.length + 2 + after.indexOf("§ 2"),
      },
    ];
    const first = placeAll(document, rows(at("§ 11 odst. 1 písm. d)")));
    expect(first.failures).toEqual([]);
    expect(
      first.anchorsByPieceId["text"]?.find(({ source }) => source.id === "d")
        ?.start,
    ).toBe(sentence.indexOf("§ 11 odst. 1 písm. d)"));
    const last = placeAll(document, rows(before.length + 1 + second));
    expect(
      last.anchorsByPieceId["text"]?.find(({ source }) => source.id === "d")
        ?.start,
    ).toBe(second);
    // An offset between the printings names neither.
    const between = placeAll(
      document,
      rows(
        before.length +
          1 +
          Math.round((sentence.indexOf("§ 11 odst. 1 písm. d)") + second) / 2),
      ),
    );
    expect(between.failures).toEqual([
      { id: "d", reason: "ambiguous-placement" },
    ]);
  });

  test("a stored paragraph number does not match the end of a longer one", () => {
    const stored = "14. Dle § 60 odst. 1 zákona musí být dodavatel vyloučen.";
    const { rendered, failures } = placeAll(
      [paragraph("p214", `2${stored}`)],
      [row("r14", stored, "§ 60", reference(60, "1"))],
    );
    expect(rendered).toEqual({});
    expect(failures).toEqual([{ id: "r14", reason: "sentence-unlocatable" }]);
  });

  test("a row stored at a list head's offset does not calibrate offsets", () => {
    const sections = Array.from({ length: 19 }, (_, index) => index + 10);
    const list = `Podle ${sections.map((section) => `§ ${String(section)}`).join(", ")} a § 29 zákona.`;
    const repeated =
      "Úkon dle § 11 odst. 1 písm. d) a. t., dále vyjádření žalobce k námitkám žalovaných k věci samé, k nákladům a k důkazům podle § 11 odst. 1 písm. d) a. t.";
    const head = list.indexOf("§ 10");
    const stored = [
      ...[...sections, 29].map((section) => ({
        ...row(`s${String(section)}`, list, "§ 10", reference(section)),
        spanStart: head,
      })),
      {
        ...row("d", repeated, "§ 11", lettered(11, "1", "d")),
        spanStart: list.length + 1 + repeated.indexOf("§ 11"),
      },
    ];
    // Only § 29 and the repeated row have available targets.
    const contexts = provisionOccurrenceContexts(stored);
    const { anchorsByPieceId, failures } = placeAll(
      [paragraph("list", list), paragraph("repeated", repeated)],
      stored
        .filter(({ id }) => id === "s29" || id === "d")
        .map((source) => ({ ...source, occurrence: contexts.get(source.id) })),
    );
    expect(
      anchorsByPieceId["repeated"]?.map(({ start }) => start) ?? [],
    ).not.toContain(repeated.lastIndexOf("§ 11"));
    expect(failures).toEqual([{ id: "d", reason: "ambiguous-placement" }]);
  });

  test("offset recovery never takes a printing of a deeper provision", () => {
    const before = "Podle § 1 zákona.";
    const filler = " a dále".repeat(20);
    const sentence = `Podle § 56 odst. 1 zákona${filler}, rovněž § 56 odst. 1 zákona${filler}, a konečně § 56 odst. 1 písm. e) zákona.`;
    const after = "Dále § 2 zákona.";
    const deeper = sentence.lastIndexOf("§ 56");
    const sentenceStart = before.length + 1;
    const { anchorsByPieceId, failures } = placeAll(
      [
        paragraph("before", before),
        paragraph("text", sentence),
        paragraph("after", after),
      ],
      [
        row("one", before, "§ 1", reference(1)),
        // Stored at the deeper printing's offset, as if read from it.
        {
          ...row("sub", sentence, "§ 56", reference(56, "1")),
          spanStart: sentenceStart + deeper,
        },
        {
          ...row("two", after, "§ 2", reference(2)),
          spanStart: sentenceStart + sentence.length + 1 + after.indexOf("§ 2"),
        },
      ],
    );
    expect(
      anchorsByPieceId["text"]?.map(({ start }) => start) ?? [],
    ).not.toContain(deeper);
    expect(failures).toEqual([{ id: "sub", reason: "ambiguous-placement" }]);
  });

  test("a row stored at a deeper printing never snaps to a plain one beside it", () => {
    const before = "Podle § 1 zákona.";
    const sentence = `Podle § 56 odst. 1 a § 56 odst. 1 písm. e) zákona${" a dále".repeat(20)} a § 56 odst. 1 zákona.`;
    const after = "Dále § 2 zákona.";
    const sentenceStart = before.length + 1;
    const deeper = sentence.indexOf("§ 56", 10);
    const { anchorsByPieceId, failures } = placeAll(
      [
        paragraph("before", before),
        paragraph("text", sentence),
        paragraph("after", after),
      ],
      [
        row("one", before, "§ 1", reference(1)),
        {
          ...row("sub", sentence, "§ 56", reference(56, "1")),
          spanStart: sentenceStart + deeper,
        },
        {
          ...row("two", after, "§ 2", reference(2)),
          spanStart: sentenceStart + sentence.length + 1 + after.indexOf("§ 2"),
        },
      ],
    );
    expect(anchorsByPieceId["text"] ?? []).toEqual([]);
    expect(failures).toEqual([{ id: "sub", reason: "ambiguous-placement" }]);
  });

  test("a deeper printing another row owns still competes for the offset", () => {
    const before = "Podle § 1 zákona.";
    const sentence = `Podle § 56 odst. 1 a § 56 odst. 1 písm. e) zákona${" a dále".repeat(20)} a § 56 odst. 1 zákona a § 56 odst. 1 písm. e) zákona.`;
    const after = "Dále § 2 zákona.";
    const sentenceStart = before.length + 1;
    const firstDeeper = sentence.indexOf("§ 56", 10);
    const { anchorsByPieceId } = placeAll(
      [
        paragraph("before", before),
        paragraph("text", sentence),
        paragraph("after", after),
      ],
      [
        row("one", before, "§ 1", reference(1)),
        {
          ...row("sub", sentence, "§ 56", reference(56, "1")),
          spanStart: sentenceStart + firstDeeper,
        },
        {
          ...row("subE", sentence, "§ 56", lettered(56, "1", "e")),
          spanStart: sentenceStart + sentence.lastIndexOf("§ 56"),
        },
        {
          ...row("two", after, "§ 2", reference(2)),
          spanStart: sentenceStart + sentence.length + 1 + after.indexOf("§ 2"),
        },
      ],
    );
    expect(
      anchorsByPieceId["text"]?.find(({ source }) => source.id === "sub"),
    ).toBeUndefined();
  });

  test("list labels match in any case and ch) is a list item", () => {
    const upper = "Porušil § 5 odst. 1, ODST. 2 zákona.";
    const upperRun = placeAll(
      [paragraph("text", upper)],
      [
        row("one", upper, "§ 5", reference(5, "1")),
        row("two", upper, "§ 5", reference(5, "2")),
      ],
    );
    expect(upperRun.rendered["two"]).toBe("text:ODST. 2");
    const ch = "Podle § 10 písm. h) a ch) zákona.";
    const chRun = placeAll(
      [paragraph("text", ch)],
      [
        row("h", ch, "§ 10", lettered(10, null, "h")),
        row("ch", ch, "§ 10", lettered(10, null, "ch")),
      ],
    );
    expect(chRun.rendered["ch"]).toBe("text:ch)");
    expect(chRun.failures).toEqual([]);
  });

  test("a letter that is not a single letter is never inside a range", () => {
    const sentence =
      "Úřad ověřil, že žádná z výjimek dle § 219 odst. 1 písm. a) až e) zákona není naplněna.";
    const { merged, failures } = placeAll(
      [paragraph("text", sentence)],
      ["a", "e", "ch"].map((letter) =>
        row(letter, sentence, "§ 219", lettered(219, "1", letter)),
      ),
    );
    expect(merged).toEqual([]);
    expect(failures).toEqual([{ id: "ch", reason: "reference-unlocatable" }]);
  });

  test("a word that starts like a label is not a deeper subdivision", () => {
    for (const word of [
      "Podle § 56 odstoupil žalobce od smlouvy, jak uvádí § 56 jiného zákona.",
      "Podle § 56 odstavil 2 vozidla, jak uvádí § 56 jiného zákona.",
      "Viz § 56 písma), dále § 56 jiného zákona.",
    ]) {
      const wordRun = placeAll(
        [paragraph("text", word)],
        [row("one", word, "§ 56", reference(56))],
      );
      expect(
        wordRun.anchorsByPieceId["text"]?.map(({ start }) => start) ?? [],
      ).not.toContain(word.lastIndexOf("§ 56"));
    }
  });

  test("a range that opens at a letter and closes at a subsection merges nothing", () => {
    const mixed = "Podle § 1 odst. 1 písm. a) – odst. 4 zákona.";
    const mixedRun = placeAll(
      [paragraph("text", mixed)],
      [
        row("letter", mixed, "§ 1", lettered(1, "1", "a")),
        row("two", mixed, "§ 1", reference(1, "2")),
      ],
    );
    expect(mixedRun.merged).toEqual([]);
    expect(mixedRun.rendered["two"]).toBeUndefined();
  });

  test("a section sign in a list of articles names another unit", () => {
    const articles = "Podle čl. 6 a § 7 zákona.";
    const article = (section: number): Source["reference"] => ({
      ...reference(section),
      unit: "article",
    });
    const articleRun = placeAll(
      [paragraph("text", articles)],
      [
        row("six", articles, "čl. 6", article(6)),
        row("seven", articles, "čl. 6", article(7)),
      ],
    );
    expect(articleRun.rendered["seven"]).toBeUndefined();
  });

  test("with fewer printings than rows, offset takes none for another act's row", () => {
    const acts = "Podle § 1 zákona, § 45 zákona A a 45 zákona B, a § 2 zákona.";
    const stored = [
      row("one", acts, "§ 1", reference(1)),
      row("act-a", acts, "§ 45", reference(45)),
      row("act-b", acts, "45 zákona B", reference(45)),
      row("two", acts, "§ 2", reference(2)),
    ];
    // Act A's target is unavailable: it counts, but is not rendered.
    const contexts = provisionOccurrenceContexts(stored);
    const actsRun = placeAll(
      [paragraph("text", acts)],
      stored
        .filter(({ id }) => id !== "act-a")
        .map((source) => ({ ...source, occurrence: contexts.get(source.id) })),
    );
    expect(actsRun.rendered["act-b"]).toBeUndefined();
    expect(actsRun.failures).toEqual([
      { id: "act-b", reason: "ambiguous-placement" },
    ]);
  });

  test("a printing that goes on to a deeper subdivision is another provision", () => {
    const sentence =
      "Kvalifikace podle § 56 odst. 1 a 2 zákona splňuje dodavatel, který předložil dle § 56 odst. 1 písm. e) zákona vzorek.";
    const { rendered, failures } = placeAll(
      [paragraph("text", sentence)],
      [
        row("one", sentence, "§ 56", reference(56, "1")),
        row("two", sentence, "§ 56", reference(56, "2")),
      ],
    );
    expect(failures).toEqual([]);
    expect(rendered).toEqual({ one: "text:§ 56 odst. 1", two: "text:2" });
    expect(
      Object.values(
        placeAll(
          [paragraph("text", sentence)],
          [row("one", sentence, "§ 56", reference(56, "1"))],
        ).anchorsByPieceId,
      )
        .flat()
        .map(({ start }) => start),
    ).toEqual([sentence.indexOf("§ 56")]);
  });
});
