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
          occurrence: { ordinal: 1, count: 2, competingPatterns: [] },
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
