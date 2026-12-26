import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block } from "@stll/legal-ast/document-ast";
import {
  EU_PROVISION_ARTICLE_LABELS,
  EU_PROVISION_PARAGRAPH_LABELS,
  EU_PROVISION_POINT_LABELS,
  locateInstrumentProvisionCitations,
} from "@stll/legal-atlas/eu-provision-citations";
import { assertProperty } from "@stll/property-testing";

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

  test("a sentence stored with one-letter words welded still places", () => {
    const text =
      "Hodnocení důkazů podle § 132 o. s. ř. nelze napadnout. Jsou-li obsahem dovolání námitky k hodnocení důkazů odvolacím soudem a v dovolání poukazovaná judikatura nedopadá, nezakládají přípustnost podle § 237 o. s. ř.";
    const stored = text.replace("soudem a v dovolání", "soudem av dovolání");
    const row = (section: number) => ({
      id: String(section),
      reference: reference(section),
      sentenceText: stored,
      spanStart: stored.indexOf(`§ ${String(section)}`),
      target: "o-s-r",
    });
    const { anchorsByPieceId, failures } = locateProvisionAnchors({
      blocks: [paragraph("b18", text)],
      provisions: [row(132), row(237)],
    });
    expect(failures).toEqual([]);
    expect(
      anchorsByPieceId["b18"]?.map(({ start, end }) => text.slice(start, end)),
    ).toEqual(["§ 132", "§ 237"]);
  });

  test("a sentence printed as stored places beside one that differs by a space", () => {
    const stored = "Soud přitom postupoval podle § 90 zákona.";
    const { anchorsByPieceId, failures } = locateProvisionAnchors({
      blocks: [
        paragraph("b1", "Soud při tom postupoval podle § 90 zákona."),
        paragraph("b2", stored),
      ],
      provisions: [
        {
          id: "a",
          reference: reference(90),
          sentenceText: stored,
          spanStart: stored.indexOf("§ 90"),
          target: "act",
        },
      ],
    });
    expect(failures).toEqual([]);
    expect(Object.keys(anchorsByPieceId)).toEqual(["b2"]);
  });

  test("a stored number never matches digits printed apart", () => {
    const { anchorsByPieceId, failures } = locateProvisionAnchors({
      blocks: [paragraph("b1", "Ve dnech 1 1 rozhodl podle § 90 zákona.")],
      provisions: [
        {
          id: "a",
          reference: reference(90),
          sentenceText: "Ve dnech 11 rozhodl podle § 90 zákona.",
          spanStart: 26,
          target: "act",
        },
      ],
    });
    expect(anchorsByPieceId).toEqual({});
    expect(failures).toEqual([{ id: "a", reason: "sentence-unlocatable" }]);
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
          spanStart: 1000 + (blocks[1]?.plainText.indexOf("§ 7") ?? 0),
          target: null,
        },
        {
          id: "b",
          reference: reference(7, "6"),
          sentenceText: blocks[1]?.plainText ?? "",
          spanStart: 1000 + (blocks[1]?.plainText.lastIndexOf("§ 7") ?? 0),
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
  // A pinned position names the printing.
  expect(
    locateProvisionAnchors({
      blocks: [paragraph("text", sentence)],
      provisions: [
        {
          ...source,
          occurrence: {
            printing: { index: 0, count: 1 },
            sharedOffset: false,
            position: sentence.lastIndexOf("§ 42"),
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
        row(
          String(section),
          sections,
          section === 23 ? "§ 23" : "§ 26",
          reference(section),
        ),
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
        row("elsewhere", sentence, "§ 207", lettered(207, "2", "c")),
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

  test("a reference printed more often than stored takes the printing its exact offset names", () => {
    // The stored offset names one printing or the other, or neither; the
    // row is never placed by offset.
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
    // Each exact offset names its printing.
    for (const [spanStart, expected] of [
      [at("§ 11 odst. 1 písm. d)"), sentence.indexOf("§ 11 odst. 1 písm. d)")],
      [before.length + 1 + second, second],
    ] as const) {
      const run = placeAll(document, rows(spanStart));
      expect(run.failures).toEqual([]);
      expect(
        run.anchorsByPieceId["text"]?.find(({ source }) => source.id === "d")
          ?.start,
      ).toBe(expected);
    }
    // An offset between the printings is no printing: the sentence's start
    // is not pinned, so neither row of it is placed.
    const between = placeAll(
      document,
      rows(
        before.length +
          1 +
          Math.round((sentence.indexOf("§ 11 odst. 1 písm. d)") + second) / 2),
      ),
    );
    expect(between.anchorsByPieceId["text"] ?? []).toEqual([]);
    expect(between.failures.map(({ id }) => id).toSorted()).toEqual(["a", "d"]);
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

  test("a row stored at a list head's offset is not placed by offset", () => {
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
    // § 29 is stored at the list's head, where its words are not printed,
    // and the head's row is not rendered: no list to read it from.
    expect(anchorsByPieceId["list"] ?? []).toEqual([]);
    expect(failures.map(({ id }) => id).toSorted()).toEqual(["d", "s29"]);
  });

  test("a row is placed only where its exact offset puts it", () => {
    const sentence =
      "Podle § 56 odst. 1 zákona A, § 57 zákona A a § 56 odst. 1 zákona B.";
    const first = row("a", sentence, "§ 56", reference(56, "1"));
    const next = row("next", sentence, "§ 57", reference(57));
    const stored = [first, next];
    // Act B's printing is not stored; the row stays on act A's.
    expect(placeAll([paragraph("text", sentence)], stored).rendered).toEqual({
      a: "text:§ 56 odst. 1",
      next: "text:§ 57",
    });
    expect(
      placeAll([paragraph("text", sentence)], stored).anchorsByPieceId[
        "text"
      ]?.find(({ source }) => source.id === "a")?.start,
    ).toBe(sentence.indexOf("§ 56"));
    // An offset that names no printing of the row's words places nothing,
    // and offsets that disagree on the sentence's start place none of it.
    const off = placeAll(
      [paragraph("text", sentence)],
      [first, { ...next, spanStart: 3 }],
    );
    expect(off.rendered).toEqual({});
    expect(off.failures.map(({ id }) => id).toSorted()).toEqual(["a", "next"]);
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

  test.each([
    "Podle § 56 odst. 1 písm. e) zákona a § 56 odst. 1 písm. f zákona.",
    "Podle § 56 odst. 1 (ZZVZ) a § 56 odst. 1 správního řádu.",
  ])(
    "one row and two printings of its words leave its start open: `%s`",
    (sentence) => {
      const { rendered, failures } = placeAll(
        [paragraph("text", sentence)],
        [
          {
            ...row("sub", sentence, "§ 56", reference(56, "1")),
            spanStart: sentence.lastIndexOf("§ 56"),
          },
        ],
      );
      expect(rendered).toEqual({});
      expect(failures).toEqual([{ id: "sub", reason: "ambiguous-placement" }]);
    },
  );

  test("a list item takes its item, not a deeper printing elsewhere", () => {
    const sentence = "Podle § 55 a 56 a § 56 odst. 2 zákona.";
    const list = [
      row("s55", sentence, "§ 55", reference(55)),
      row("s56", sentence, "§ 55", reference(56)),
    ];
    // Alone, the list may start at "§ 56" as far as its first section
    // tells, so it is reported, never put on the deeper printing.
    const alone = placeAll([paragraph("text", sentence)], list);
    expect(alone.rendered).toEqual({});
    expect(alone.failures.map(({ id }) => id).toSorted()).toEqual([
      "s55",
      "s56",
    ]);
    // The deeper printing stored as its own row takes its own words.
    const { rendered, failures } = placeAll(
      [paragraph("text", sentence)],
      [
        ...list,
        {
          ...row("s56-2", sentence, "§ 56", reference(56, "2")),
          spanStart: sentence.lastIndexOf("§ 56"),
        },
      ],
    );
    expect(rendered).toEqual({
      s55: "text:§ 55",
      s56: "text:56",
      "s56-2": "text:§ 56 odst. 2",
    });
    expect(failures).toEqual([]);
  });

  test.each([
    // Act B's § 45 unstored: its "§ 45" prints one of the list's sections,
    // so the list may start there as far as the reader can tell; none is
    // placed.
    [
      "Podle § 44 a 45 zákona A a § 45 zákona B.",
      { s44: "text:§ 44", s45: "text:45" },
      {},
    ],
    [
      "Podle § 45 zákona B a § 44 a 45 zákona A.",
      { s44: "text:§ 44", s45: "text:45" },
      {},
    ],
  ])(
    "a list row never takes another act's printing: `%s`",
    (sentence, expected, unstored) => {
      const head = sentence.lastIndexOf("§ 44");
      const list = [
        { ...row("s44", sentence, "§ 44", reference(44)), spanStart: head },
        { ...row("s45", sentence, "§ 44", reference(45)), spanStart: head },
      ];
      expect(placeAll([paragraph("text", sentence)], list).rendered).toEqual(
        unstored,
      );
      // Two printings of the whole list: the start is open, none is placed.
      const twice = `${sentence.slice(0, -1)} a § 44 a 45 zákona C.`;
      const tie = placeAll(
        [paragraph("text", twice)],
        list.map((source) => ({
          ...source,
          sentenceText: twice,
          spanStart: twice.indexOf("§ 44"),
        })),
      );
      expect(tie.rendered).toEqual({});
      expect(tie.failures.map(({ id }) => id).toSorted()).toEqual([
        "s44",
        "s45",
      ]);
      // Act B's § 45 stored: the start is pinned and each row is its own.
      const actB = {
        ...row("s45b", sentence, "§ 45 zákona B", reference(45)),
      };
      expect(
        placeAll([paragraph("text", sentence)], [...list, actB]).rendered,
      ).toEqual({ ...expected, s45b: "text:§ 45" });
      // The head's own target is unavailable: § 45 has no list to read.
      const contexts = provisionOccurrenceContexts([...list, actB]);
      const alone = placeAll(
        [paragraph("text", sentence)],
        list
          .filter(({ id }) => id === "s45")
          .map((source) => ({
            ...source,
            occurrence: contexts.get(source.id),
          })),
      );
      expect(alone.rendered).toEqual({});
    },
  );

  test("a list read short of its rows never takes another act's list", () => {
    const sentence =
      "Podle § 44, 45 (ve znění pozdějších předpisů) a 46 zákona A a § 44, 45 a 46 zákona B.";
    const head = sentence.indexOf("§ 44");
    const { rendered, failures } = placeAll(
      [paragraph("text", sentence)],
      [44, 45, 46].map((section) => ({
        ...row(`s${String(section)}`, sentence, "§ 44", reference(section)),
        spanStart: head,
      })),
    );
    expect(rendered).toEqual({});
    expect(failures.map(({ id }) => id).toSorted()).toEqual([
      "s44",
      "s45",
      "s46",
    ]);
  });

  test("a section row never takes the section of a deeper printing", () => {
    const sentence = "Podle § 56 odst. 1 a § 56 zákona.";
    const head = sentence.indexOf("§ 56");
    const stored = [
      { ...row("sub", sentence, "§ 56", reference(56, "1")), spanStart: head },
      { ...row("section", sentence, "§ 56", reference(56)), spanStart: head },
    ];
    // Both rows: either "§ 56" may start the list, so its start is open.
    expect(placeAll([paragraph("text", sentence)], stored).rendered).toEqual(
      {},
    );
    // A later row pins the start: the section takes its own item.
    const pinned = `${sentence} Dále § 7.`;
    expect(
      placeAll(
        [paragraph("text", pinned)],
        [
          ...stored.map((source) => ({ ...source, sentenceText: pinned })),
          row("seven", pinned, "§ 7", reference(7)),
        ],
      ).rendered,
    ).toEqual({
      sub: "text:§ 56 odst. 1",
      section: "text:§ 56",
      seven: "text:§ 7",
    });
    // The head's target unavailable: no list to read, never "§ 56" of it.
    const contexts = provisionOccurrenceContexts(stored);
    const alone = placeAll(
      [paragraph("text", sentence)],
      stored
        .filter(({ id }) => id === "section")
        .map((source) => ({ ...source, occurrence: contexts.get(source.id) })),
    );
    expect(alone.rendered).toEqual({});
  });

  test("a list stored at a later sign never moves to an earlier list", () => {
    const sentence = "Podle § 11 odst. 1 a 2 a § 11, jehož odst. 1 a 2 platí.";
    const head = sentence.lastIndexOf("§ 11");
    const { rendered, failures } = placeAll(
      [paragraph("text", sentence)],
      [
        {
          ...row("one", sentence, "§ 11", reference(11, "1")),
          spanStart: head,
        },
        {
          ...row("two", sentence, "§ 11", reference(11, "2")),
          spanStart: head,
        },
      ],
    );
    expect(rendered).toEqual({});
    expect(failures.map(({ id }) => id).toSorted()).toEqual(["one", "two"]);
  });

  test.each([
    // "2. věty" is a sentence of subsection 1, not subsection 2.
    [
      "Podle § 56 odst. 1, 2. věty, odst. 2 zákona, dále § 7.",
      [reference(56, "1"), reference(56, "2")],
      { r0: "text:§ 56 odst. 1" },
    ],
    // "§ 56 (1)" is subsection 1; the row of § 56 is the later "§ 56".
    [
      "Podle § 55 a § 56 (1) a § 56 zákona, dále § 7.",
      [reference(55), reference(56)],
      { r0: "text:§ 55" },
    ],
  ])(
    "a list item is read with what follows it: `%s`",
    (sentence, references, expected) => {
      const head = sentence.indexOf("§");
      // "§ 7", stored at its own offset, pins the sentence's start.
      const { rendered, anchorsByPieceId } = placeAll(
        [paragraph("text", sentence)],
        [
          ...references.map((ref, index) => ({
            ...row(`r${String(index)}`, sentence, "§", ref),
            spanStart: head,
          })),
          row("seven", sentence, "§ 7", reference(7)),
        ],
      );
      expect(rendered).toMatchObject({ ...expected, seven: "text:§ 7" });
      expect(rendered["r1"]).not.toBe("text:2");
      if (sentence.includes("(1)")) {
        expect(
          anchorsByPieceId["text"]?.find(({ source }) => source.id === "r1")
            ?.start ?? sentence.lastIndexOf("§ 56"),
        ).toBe(sentence.lastIndexOf("§ 56"));
      }
    },
  );

  test.each([
    // The list's head prints § 26, so act B's "§ 26 odst. 1" may start it
    // too: the start is open.
    [
      "Podle § 26 odst. 1 zákona B a § 26 a § 27 odst. 1 zákona A.",
      "§ 26 a",
      [reference(26, "1"), reference(27, "1")],
    ],
    // A range with repeated labels: act B's "§ 10" may start the list too.
    [
      "Podle § 10 odst. 2 zákona B a § 10 odst. 1 až odst. 3 zákona A.",
      "§ 10 odst. 1",
      [reference(10, "1"), reference(10, "2"), reference(10, "3")],
    ],
  ])(
    "a list whose head section is printed twice has no start: `%s`",
    (sentence, head, references) => {
      const at = sentence.indexOf(head);
      const { rendered, failures } = placeAll(
        [paragraph("text", sentence)],
        references.map((ref, index) => ({
          ...row(`r${String(index)}`, sentence, head, ref),
          spanStart: at,
        })),
      );
      expect(rendered).toEqual({});
      expect(failures).toHaveLength(references.length);
    },
  );

  test("a bare number with a subsection of its own ends a list", () => {
    const sentence =
      "Podle § 5 odst. 1 a 2 (3) a § 5 odst. 3 zákona, dále § 7 zákona.";
    const head = sentence.indexOf("§ 5");
    const { rendered } = placeAll(
      [paragraph("text", sentence)],
      [
        { ...row("one", sentence, "§ 5", reference(5, "1")), spanStart: head },
        {
          ...row("three", sentence, "§ 5", reference(5, "3")),
          spanStart: head,
        },
        row("seven", sentence, "§ 7", reference(7)),
      ],
    );
    expect(rendered).toEqual({
      one: "text:§ 5 odst. 1",
      seven: "text:§ 7",
    });
  });

  test("a section's start is read with its letter suffix", () => {
    const suffixed = (
      section: number,
      suffix: string,
    ): Source["reference"] => ({
      ...reference(section),
      sectionSuffix: suffix,
    });
    // "§ 50a" prints § 50a, which is no start of § 50, nor "§ 50" of § 50a.
    const sentence = "Podle § 50a zákona A a § 50 zákona B.";
    expect(
      placeAll(
        [paragraph("text", sentence)],
        [row("fifty", sentence, "§ 50 ", reference(50))],
      ).rendered,
    ).toEqual({ fifty: "text:§ 50" });
    const reversed = "Podle § 50 zákona A a § 50a zákona B.";
    expect(
      placeAll(
        [paragraph("text", reversed)],
        [row("fiftyA", reversed, "§ 50a", suffixed(50, "a"))],
      ).rendered,
    ).toEqual({ fiftyA: "text:§ 50a" });
    // A suffix printed apart is the same designation; "§ 50 a 51" is § 50.
    const apart = "Podle § 50 a zákona B a § 50 a 51 zákona A.";
    const at = apart.lastIndexOf("§ 50");
    const fifty = placeAll(
      [paragraph("text", apart)],
      [
        { ...row("s50", apart, "§ 50", reference(50)), spanStart: at },
        { ...row("s51", apart, "§ 50", reference(51)), spanStart: at },
      ],
    );
    expect(fifty.rendered).toEqual({});
  });

  test("an article printed as a Roman numeral may start its row", () => {
    // Act B's "čl. II" may be stored as article 2: the start is open.
    const sentence = "Podle čl. 2 zákona A a čl. II zákona B.";
    const { rendered } = placeAll(
      [paragraph("text", sentence)],
      [
        {
          ...row("two", sentence, "čl. II", {
            ...reference(2),
            unit: "article",
          }),
          spanStart: sentence.indexOf("čl. II"),
        },
      ],
    );
    expect(rendered).toEqual({});
  });

  test("a list letter may print without its parenthesis", () => {
    const sentence = "Podle § 5 odst. 1, odst. 2 písm. a a odst. 2 zákona.";
    const head = sentence.indexOf("§ 5");
    const { rendered, anchorsByPieceId } = placeAll(
      [paragraph("text", sentence)],
      [
        { ...row("one", sentence, "§ 5", reference(5, "1")), spanStart: head },
        { ...row("two", sentence, "§ 5", reference(5, "2")), spanStart: head },
      ],
    );
    expect(rendered).toMatchObject({ one: "text:§ 5 odst. 1" });
    // § 5 odst. 2 is the last item, never "odst. 2" of "odst. 2 písm. a".
    expect(
      anchorsByPieceId["text"]?.find(({ source }) => source.id === "two")
        ?.start ?? sentence.lastIndexOf("odst. 2"),
    ).toBe(sentence.lastIndexOf("odst. 2"));
  });

  test("a row its sentence leaves open is pinned by its paragraph", () => {
    const pinnedSentence = "Podle § 7 zákona.";
    const open = "Podle § 56 odst. 1 a § 56 zákona.";
    const text = `${pinnedSentence} ${open}`;
    const at = pinnedSentence.length + 1;
    const head = at + open.indexOf("§ 56");
    const list = [
      { ...row("sub", open, "§ 56", reference(56, "1")), spanStart: head },
      { ...row("section", open, "§ 56", reference(56)), spanStart: head },
    ];
    const seven = row("seven", pinnedSentence, "§ 7", reference(7));
    // § 7 is placed by its own sentence; the gap from it puts the list at
    // the first "§ 56", and its section row on its own item.
    const paragraphRun = placeAll([paragraph("text", text)], [seven, ...list]);
    expect(paragraphRun.rendered).toEqual({
      seven: "text:§ 7",
      sub: "text:§ 56 odst. 1",
      section: "text:§ 56",
    });
    expect(
      paragraphRun.anchorsByPieceId["text"]?.find(
        ({ source }) => source.id === "sub",
      )?.start,
    ).toBe(head);
    // Off by one character: no start sits there, so nothing is placed.
    const shifted = placeAll(
      [paragraph("text", text)],
      [{ ...seven, spanStart: seven.spanStart + 1 }, ...list],
    );
    expect(shifted.rendered).toEqual({ seven: "text:§ 7" });
    // Two pinned rows that disagree on the gap: refused.
    const third = "Dále § 9.";
    const disagreeing = placeAll(
      [paragraph("text", `${text} ${third}`)],
      [
        seven,
        ...list,
        row("nine", third, "§ 9", reference(9), text.length + 2),
      ],
    );
    expect(disagreeing.rendered).toEqual({
      seven: "text:§ 7",
      nine: "text:§ 9",
    });
    // In another paragraph, § 7 pins nothing here.
    const apart = placeAll(
      [paragraph("first", pinnedSentence), paragraph("second", open)],
      [
        seven,
        ...list.map((source) => ({
          ...source,
          spanStart: source.spanStart - at,
        })),
      ],
    );
    expect(apart.rendered).toEqual({ seven: "first:§ 7" });
  });

  test("a start is never ruled out by what the sentence prints after it", () => {
    // "od § 44 do § 46" holds § 45 unprinted; act A's § 44 may not take it.
    const sentence = "Podle § 44 zákona A (e-mail) a od § 44 do § 46 zákona B.";
    const head = sentence.lastIndexOf("§ 44");
    const { rendered } = placeAll(
      [paragraph("text", sentence)],
      [44, 45, 46].map((section) => ({
        ...row(`s${String(section)}`, sentence, "§ 44", reference(section)),
        spanStart: head,
      })),
    );
    expect(rendered["s44"]).not.toBe("text:§ 44");
    expect(
      Object.values(rendered).every((value) => value !== "text:§ 44") ||
        rendered["s44"] === undefined,
    ).toBe(true);
    expect(rendered).toEqual({});
  });

  test("a lowercase Roman numeral may start an article's row", () => {
    const sentence = "Podle čl. 2 zákona A a čl. ii zákona B.";
    const { rendered } = placeAll(
      [paragraph("text", sentence)],
      [
        {
          ...row("two", sentence, "čl. ii", {
            ...reference(2),
            unit: "article",
          }),
          spanStart: sentence.indexOf("čl. ii"),
        },
      ],
    );
    expect(rendered).toEqual({});
  });

  test.each([
    // An ordinal followed by punctuation is a sentence, not subsection 2.
    [
      "Podle § 56 odst. 1, 2.–3. věty, odst. 2 zákona, dále § 7.",
      [reference(56, "1"), reference(56, "2")],
      "odst. 2",
    ],
    // "písm. a1)" is no letter a.
    [
      "Podle § 5 odst. 1, odst. 2 písm. a1) a odst. 2 písm. a) zákona, dále § 7.",
      [reference(5, "1"), lettered(5, "2", "a")],
      "odst. 2 písm. a)",
    ],
  ])(
    "a list item is never read from a longer value: `%s`",
    (sentence, references, last) => {
      const head = sentence.indexOf("§");
      const { rendered, anchorsByPieceId } = placeAll(
        [paragraph("text", sentence)],
        [
          ...references.map((ref, index) => ({
            ...row(`r${String(index)}`, sentence, "§", ref),
            spanStart: head,
          })),
          row("seven", sentence, "§ 7", reference(7)),
        ],
      );
      expect(rendered["seven"]).toBe("text:§ 7");
      const second = anchorsByPieceId["text"]?.find(
        ({ source }) => source.id === "r1",
      );
      expect(second?.start ?? sentence.lastIndexOf(last)).toBe(
        sentence.lastIndexOf(last),
      );
    },
  );

  test("a row inside a printed range is the range's, not a later item's", () => {
    const sentence = "Podle § 44 až 46 a § 45 zákona B, dále § 7.";
    const head = sentence.indexOf("§ 44");
    const { rendered, merged } = placeAll(
      [paragraph("text", sentence)],
      [
        ...[44, 45, 46].map((section) => ({
          ...row(`s${String(section)}`, sentence, "§ 44", reference(section)),
          spanStart: head,
        })),
        row("seven", sentence, "§ 7", reference(7)),
      ],
    );
    expect(rendered).toEqual({
      s44: "text:§ 44",
      s46: "text:46",
      seven: "text:§ 7",
    });
    expect(merged).toEqual([{ id: "s45", into: "s44" }]);
  });

  test.each([
    // "odst. 1, písm. e)" is subsection 1 letter e: § 56 odst. 1 is the
    // later printing or nothing.
    [
      "Podle § 56 odst. 1, písm. e) a § 56 odst. 1 zákona, dále § 7.",
      [lettered(56, "1", "e"), reference(56, "1")],
      "§ 56 odst. 1 zákona",
    ],
    // "odst. 2, písm. a)" is subsection 2 letter a: § 5 odst. 2 is the last
    // item.
    [
      "Podle § 5 odst. 1, odst. 2, písm. a) a odst. 2 zákona, dále § 7.",
      [reference(5, "1"), lettered(5, "2", "a"), reference(5, "2")],
      "odst. 2 zákona",
    ],
  ])(
    "a comma before a deeper label continues the provision: `%s`",
    (sentence, references, own) => {
      const head = sentence.indexOf("§");
      const { rendered, anchorsByPieceId } = placeAll(
        [paragraph("text", sentence)],
        [
          ...references.map((ref, index) => ({
            ...row(`r${String(index)}`, sentence, "§", ref),
            spanStart: head,
          })),
          row("seven", sentence, "§ 7", reference(7)),
        ],
      );
      expect(rendered["seven"]).toBe("text:§ 7");
      const last = `r${String(references.length - 1)}`;
      const start = anchorsByPieceId["text"]?.find(
        ({ source }) => source.id === last,
      )?.start;
      expect(start ?? sentence.lastIndexOf(own)).toBe(
        sentence.lastIndexOf(own),
      );
    },
  );

  test.each([
    // "a) až ch)" does not order, so it may hold b).
    [
      "Podle § 5 odst. 1 písm. a) až ch) a § 5 odst. 1 písm. b) zákona B, dále § 7.",
      [lettered(5, "1", "a"), lettered(5, "1", "b"), lettered(5, "1", "ch")],
    ],
    // "odst. 1 až 3a" does not order, so it may hold odst. 2.
    [
      "Podle § 5 odst. 1 až 3a a § 5 odst. 2 zákona B, dále § 7.",
      [reference(5, "1"), reference(5, "2"), reference(5, "3a")],
    ],
  ])(
    "a row a range may hold never takes a later item: `%s`",
    (sentence, references) => {
      const head = sentence.indexOf("§ 5");
      const { rendered } = placeAll(
        [paragraph("text", sentence)],
        [
          ...references.map((ref, index) => ({
            ...row(`r${String(index)}`, sentence, "§ 5", ref),
            spanStart: head,
          })),
          row("seven", sentence, "§ 7", reference(7)),
        ],
      );
      expect(rendered["seven"]).toBe("text:§ 7");
      expect(rendered["r1"]).toBeUndefined();
    },
  );

  test("a list ends where another stored citation is anchored", () => {
    const sentence =
      "Podle § 5 odst. 1 písm. a) až ch) a § 5 odst. 1 písm. a) až d) zákona B, dále § 7.";
    const head = sentence.indexOf("§ 5");
    const other = sentence.lastIndexOf("§ 5");
    const { rendered, merged } = placeAll(
      [paragraph("text", sentence)],
      [
        ...(["a", "b", "ch"] as const).map((letter) => ({
          ...row(letter, sentence, "§ 5", lettered(5, "1", letter)),
          spanStart: head,
        })),
        {
          ...row("ab", sentence, "§ 5", lettered(5, "1", "a")),
          spanStart: other,
        },
        {
          ...row("db", sentence, "§ 5", lettered(5, "1", "d")),
          spanStart: other,
        },
        row("seven", sentence, "§ 7", reference(7)),
      ],
    );
    expect(rendered["ab"]).toBe("text:§ 5 odst. 1 písm. a)");
    expect(
      merged.filter(({ into }) => into === "ab").map(({ id }) => id),
    ).toEqual([]);
  });

  test("a list is read only up to where its stored citation ends", () => {
    const citation = "§ 207 odst. 2, odst. 1 a 3 písm. b)";
    const sentence = `Podle ${citation} a § 207 odst. 1 písm. b) zákona B, dále § 7.`;
    const head = sentence.indexOf(citation);
    const stored = [
      reference(207, "2"),
      // Distributed onto the first item by an older extraction.
      lettered(207, "1", "b"),
      lettered(207, "3", "b"),
    ].map((ref, index) => ({
      ...row(`r${String(index)}`, sentence, "§ 207", ref),
      spanStart: head,
      spanEnd: head + citation.length,
    }));
    const { rendered } = placeAll(
      [paragraph("text", sentence)],
      [...stored, row("seven", sentence, "§ 7", reference(7))],
    );
    expect(rendered).toEqual({
      r0: "text:§ 207 odst. 2",
      r2: "text:3 písm. b)",
      seven: "text:§ 7",
    });
    // A citation stored past its sentence's end reads to the sentence's end.
    const cut = "Podle § 152 odst. 1 a 4 zákona č. 500/2004";
    const at = cut.indexOf("§ 152");
    expect(
      placeAll(
        [paragraph("text", cut)],
        [reference(152, "1"), reference(152, "4")].map((ref, index) => ({
          ...row(`c${String(index)}`, cut, "§ 152", ref),
          spanStart: at,
          spanEnd: at + "§ 152 odst. 1 a 4 zákona č. 500/2004 Sb.".length,
        })),
      ).rendered,
    ).toEqual({ c0: "text:§ 152 odst. 1", c1: "text:4" });
  });

  test("a doubled section sign is one start", () => {
    const sentence = "Podle §§ 5 a 6 zákona a § 9 zákona.";
    const { anchorsByPieceId, failures } = placeAll(
      [paragraph("text", sentence)],
      [
        { ...row("s5", sentence, "§§", reference(5)), spanStart: 6 },
        { ...row("s6", sentence, "§§", reference(6)), spanStart: 6 },
        row("s9", sentence, "§ 9", reference(9)),
      ],
    );
    expect(failures).toEqual([]);
    expect(
      anchorsByPieceId["text"]?.find(({ source }) => source.id === "s9")?.start,
    ).toBe(sentence.indexOf("§ 9"));
  });

  test("a list row never takes a deeper printing whose label is inflected", () => {
    const sentence =
      "Podle § 56 odst. 1 písmene e) a § 56 odst. 1 zákona a § 10 zákona.";
    const head = sentence.indexOf("§ 56");
    const { anchorsByPieceId } = placeAll(
      [paragraph("text", sentence)],
      [
        {
          ...row("subE", sentence, "§ 56", lettered(56, "1", "e")),
          spanStart: head,
        },
        {
          ...row("sub", sentence, "§ 56", reference(56, "1")),
          spanStart: head,
        },
        row("s10", sentence, "§ 10", reference(10)),
      ],
    );
    expect(
      anchorsByPieceId["text"]?.find(({ source }) => source.id === "sub")
        ?.start,
    ).not.toBe(head);
  });

  test.each([
    [
      "Podle § 56, jeho odstavce druhého (2) zákona A, a § 56 odst. 2 zákona B.",
      reference(56, "2"),
      "§ 56,",
    ],
    [
      "Podle § 56 a zákona A a § 56a zákona B.",
      { ...reference(56), sectionSuffix: "a" },
      "§ 56 a",
    ],
    [
      "Podle § 56 odst. 1 a 2 zákona A a § 56 odst. 2 zákona B.",
      reference(56, "2"),
      "§ 56 odst. 1",
    ],
  ])(
    "a row read where its reference is not printed whole never takes another act's: `%s`",
    (sentence, ref, storedAt) => {
      const { rendered, failures } = placeAll(
        [paragraph("text", sentence)],
        [
          {
            ...row("row", sentence, storedAt, ref),
            spanStart: sentence.indexOf(storedAt),
          },
        ],
      );
      expect(rendered).toEqual({});
      expect(failures.map(({ id }) => id)).toEqual(["row"]);
    },
  );

  test("a printing that reads on to another subdivision is not a row's", () => {
    const sentence = "Podle § 56 odst. 2 zákona a § 56 odst. 1 zákona.";
    const sub = {
      ...row("sub", sentence, "§ 56", reference(56, "1")),
      spanStart: sentence.lastIndexOf("§ 56"),
    };
    // Either "§ 56" may start the row: the start is open.
    expect(placeAll([paragraph("text", sentence)], [sub]).rendered).toEqual({});
    const bare = "Podle § 56 zákona a § 56 odst. 1 zákona.";
    expect(
      placeAll(
        [paragraph("text", bare)],
        [{ ...sub, sentenceText: bare, spanStart: bare.lastIndexOf("§ 56") }],
      ).rendered,
    ).toEqual({});
    // Also when its words name it later.
    const open = "Podle § 56, jehož odst. 1 platí, a § 56 odst. 1 zákona.";
    const openRun = placeAll(
      [paragraph("text", open)],
      [{ ...sub, sentenceText: open, spanStart: open.lastIndexOf("§ 56") }],
    );
    expect(openRun.rendered).toEqual({});
    expect(openRun.failures).toEqual([
      { id: "sub", reason: "ambiguous-placement" },
    ]);
    // Nor with another letter.
    const letters =
      "Podle § 56 odst. 1 písm. e) a § 56 odst. 1 písm. f) zákona.";
    const letterRun = placeAll(
      [paragraph("text", letters)],
      [
        {
          ...row("f", letters, "§ 56", lettered(56, "1", "f")),
          spanStart: letters.lastIndexOf("§ 56"),
        },
      ],
    );
    expect(letterRun.rendered).toEqual({});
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

  test("with fewer printings than rows, none is taken for another act's row", () => {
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
    // Act B's item stored at its own offset admits no common sentence start,
    // so nothing in the sentence is placed by guessing.
    expect(actsRun.rendered).toEqual({});
    expect(actsRun.failures.map(({ id }) => id).toSorted()).toEqual([
      "act-b",
      "one",
      "two",
    ]);
  });

  test("a printing that goes on to a deeper subdivision is another provision", () => {
    const sentence =
      "Kvalifikace podle § 56 odst. 1 a 2 zákona splňuje dodavatel, který předložil dle § 56 odst. 1 písm. e) zákona vzorek.";
    // The deeper printing is stored as its own row, which pins where the
    // sentence starts.
    const deeper = {
      ...row("e", sentence, "§ 56", lettered(56, "1", "e")),
      spanStart: sentence.lastIndexOf("§ 56"),
    };
    const { rendered, failures } = placeAll(
      [paragraph("text", sentence)],
      [
        row("one", sentence, "§ 56", reference(56, "1")),
        row("two", sentence, "§ 56", reference(56, "2")),
        deeper,
      ],
    );
    expect(failures).toEqual([]);
    expect(rendered).toEqual({
      one: "text:§ 56 odst. 1",
      two: "text:2",
      e: "text:§ 56 odst. 1 písm. e)",
    });
    // Alone, the list's two printings of § 56 leave its start open.
    expect(
      placeAll(
        [paragraph("text", sentence)],
        [row("one", sentence, "§ 56", reference(56, "1"))],
      ).failures,
    ).toEqual([{ id: "one", reason: "ambiguous-placement" }]);
  });

  test("a stored citation end inside a word rules that start out", () => {
    const sentence =
      "Kvalifikace podle § 56 odst. 1 a 2 zákona splňuje dodavatel, který předložil dle § 56 odst. 1 písm. e) zákona vzorek.";
    const citation = "§ 56 odst. 1 a 2 zákona";
    const head = sentence.indexOf(citation);
    const stored = (id: string, ref: Source["reference"]): Source => ({
      ...row(id, sentence, "§ 56", ref),
      spanEnd: head + citation.length,
    });
    // From the second § 56, the stored length would end inside "zákona".
    expect(
      placeAll(
        [paragraph("text", sentence)],
        [stored("one", reference(56, "1")), stored("two", reference(56, "2"))],
      ),
    ).toMatchObject({
      rendered: { one: "text:§ 56 odst. 1", two: "text:2" },
      failures: [],
    });
    // From both printings the stored end falls on a word's edge: the start
    // stays open.
    const twice = "Podle § 56 odst. 1 zákona a § 56 odst. 1 zákona.";
    expect(
      placeAll(
        [paragraph("text", twice)],
        [
          {
            ...row("first", twice, "§ 56", reference(56, "1")),
            spanEnd: twice.indexOf(" a "),
          },
        ],
      ).failures,
    ).toEqual([{ id: "first", reason: "ambiguous-placement" }]);
  });

  test("a whitespace-repaired sentence does not drift paragraph offset inference for unshifted neighbours", () => {
    const sentence =
      "Kvalifikace podle § 56 odst. 1 a 2 zákona splňuje dodavatel, který předložil dle § 56 odst. 1 písm. e) zákona vzorek.";
    const citation = "§ 56 odst. 1 a 2 zákona";
    const head = sentence.indexOf(citation);
    const storedRepaired = "Soud přitom postupoval podle § 7 zákona.";
    const printedRepaired = "Soud při tom postupoval podle § 7 zákona.";
    const printedParagraph = `${sentence} ${printedRepaired}`;
    const repairedOffset = sentence.length + 1;
    const stored = (id: string, ref: Source["reference"]): Source => ({
      ...row(id, sentence, "§ 56", ref),
      spanEnd: head + citation.length,
    });
    expect(
      placeAll(
        [paragraph("text", printedParagraph)],
        [
          stored("one", reference(56, "1")),
          stored("two", reference(56, "2")),
          {
            ...row("seven", storedRepaired, "§ 7", reference(7)),
            spanStart: repairedOffset + storedRepaired.indexOf("§ 7"),
          },
        ],
      ),
    ).toMatchObject({
      rendered: {
        one: "text:§ 56 odst. 1",
        two: "text:2",
        seven: "text:§ 7",
      },
      failures: [],
    });
  });

  test("a repaired sentence between an unrepaired witness and an open row prevents wrong-word placement", () => {
    const s1 = "Soud postupoval podle § 10 zákona.";
    const s2Stored = "Podle odstavce § 7 zákona.";
    const s2Printed = "Podle o d s t a v c e § 7 zákona."; // +7 spaces
    const s3 = "Viz § 56 a § 56 zákona."; // second § 56 is 7 chars after first
    const printedParagraph = `${s1} ${s2Printed} ${s3}`;
    const s2StoredStart = s1.length + 1;
    const s3StoredStart = s2StoredStart + s2Stored.length + 1;
    const s3PrintedStart = s1.length + 1 + s2Printed.length + 1;

    const placed = placeAll(
      [paragraph("text", printedParagraph)],
      [
        row("ten", s1, "§ 10", reference(10)),
        {
          ...row("seven", s2Stored, "§ 7", reference(7)),
          spanStart: s2StoredStart + s2Stored.indexOf("§ 7"),
        },
        {
          ...row("fiftySix", s3, "§ 56", reference(56)),
          spanStart: s3StoredStart + s3.lastIndexOf("§ 56"),
        },
      ],
    );
    expect(placed.failures).toEqual([]);
    const span56 = placed.anchorsByPieceId["text"]?.find(
      ({ source }) => source.id === "fiftySix",
    );
    expect(span56?.start).toBe(s3PrintedStart + s3.lastIndexOf("§ 56"));
    expect(printedParagraph.slice(span56?.start, span56?.end)).toBe("§ 56");
  });

  test("first sentence repaired pins an open neighbour after it with its end gap", () => {
    const s1Stored = "Soud přitom postupoval podle § 7 zákona.";
    const s1Printed = "Soud při tom postupoval podle § 7 zákona.";
    const s2 = "Podle § 56 zákona a § 56 zákona.";
    const printedParagraph = `${s1Printed} ${s2}`;
    const s2StoredStart = s1Stored.length + 1;
    const s2PrintedStart = s1Printed.length + 1;

    const placed = placeAll(
      [paragraph("text", printedParagraph)],
      [
        row("seven", s1Stored, "§ 7", reference(7)),
        {
          ...row("fiftySix", s2, "§ 56", reference(56)),
          spanStart: s2StoredStart + s2.indexOf("§ 56"),
        },
      ],
    );
    expect(placed.failures).toEqual([]);
    const span56 = placed.anchorsByPieceId["text"]?.find(
      ({ source }) => source.id === "fiftySix",
    );
    expect(span56?.start).toBe(s2PrintedStart + s2.indexOf("§ 56"));
  });

  test("last sentence repaired after its citation pins an open neighbour before it with its start gap", () => {
    const s1 = "Podle § 56 zákona a § 56 zákona.";
    const s2Stored = "Soud postupoval podle § 7 přitom.";
    const s2Printed = "Soud postupoval podle § 7 při tom.";
    const printedParagraph = `${s1} ${s2Printed}`;
    const s2StoredStart = s1.length + 1;

    const placed = placeAll(
      [paragraph("text", printedParagraph)],
      [
        {
          ...row("fiftySix", s1, "§ 56", reference(56)),
          spanStart: s1.lastIndexOf("§ 56"),
        },
        {
          ...row("seven", s2Stored, "§ 7", reference(7)),
          spanStart: s2StoredStart + s2Stored.indexOf("§ 7"),
        },
      ],
    );
    expect(placed.failures).toEqual([]);
    const span56 = placed.anchorsByPieceId["text"]?.find(
      ({ source }) => source.id === "fiftySix",
    );
    expect(span56?.start).toBe(s1.lastIndexOf("§ 56"));
  });

  test("two repaired sentences pin an open row between them and another after both", () => {
    const r1Stored = "Soud přitom použil § 7 zákona.";
    const r1Printed = "Soud při tom použil § 7 zákona."; // +1
    const mid = "Podle § 56 zákona a § 56 zákona.";
    const r2Stored = "Dále postupoval přitom podle § 8 zákona.";
    const r2Printed = "Dále po stu poval přitom podle § 8 zákona."; // +2 (total +3)
    const after = "Také § 57 zákona a § 57 zákona.";
    const printedParagraph = `${r1Printed} ${mid} ${r2Printed} ${after}`;

    const midStoredStart = r1Stored.length + 1;
    const r2StoredStart = midStoredStart + mid.length + 1;
    const afterStoredStart = r2StoredStart + r2Stored.length + 1;

    const midPrintedStart = r1Printed.length + 1;
    const r2PrintedStart = midPrintedStart + mid.length + 1;
    const afterPrintedStart = r2PrintedStart + r2Printed.length + 1;

    const placed = placeAll(
      [paragraph("text", printedParagraph)],
      [
        row("seven", r1Stored, "§ 7", reference(7)),
        {
          ...row("mid56", mid, "§ 56", reference(56)),
          spanStart: midStoredStart + mid.lastIndexOf("§ 56"),
        },
        {
          ...row("eight", r2Stored, "§ 8", reference(8)),
          spanStart: r2StoredStart + r2Stored.indexOf("§ 8"),
        },
        {
          ...row("after57", after, "§ 57", reference(57)),
          spanStart: afterStoredStart + after.indexOf("§ 57"),
        },
      ],
    );
    expect(placed.failures).toEqual([]);
    const byId = new Map(
      (placed.anchorsByPieceId["text"] ?? []).map((span) => [
        span.source.id,
        span,
      ]),
    );
    expect(byId.get("mid56")?.start).toBe(
      midPrintedStart + mid.lastIndexOf("§ 56"),
    );
    expect(byId.get("after57")?.start).toBe(
      afterPrintedStart + after.indexOf("§ 57"),
    );
  });

  test("random inside-word spaces never place a link on the wrong occurrence", async () => {
    const insertSpaces = (
      word: string,
      positions: readonly number[],
    ): string => {
      const cuts = [...new Set(positions)]
        .filter((index) => index > 0 && index < word.length)
        .toSorted((left, right) => left - right);
      let out = "";
      let prev = 0;
      for (const cut of cuts) {
        out += `${word.slice(prev, cut)} `;
        prev = cut;
      }
      return out + word.slice(prev);
    };

    const sentenceArb = fc.record({
      kind: fc.constantFrom("pinned", "open"),
      which: fc.constantFrom("first", "second"),
      beforeCuts: fc.array(fc.integer({ min: 1, max: 9 }), { maxLength: 8 }),
      afterCuts: fc.array(fc.integer({ min: 1, max: 9 }), { maxLength: 8 }),
    });

    await assertProperty(
      "random inside-word spaces never place a link on the wrong occurrence",
      fc.property(
        fc.array(sentenceArb, { minLength: 2, maxLength: 5 }),
        (specs) => {
          const expectedById = new Map<
            string,
            { end: number; start: number; text: string }
          >();
          const sources: Source[] = [];
          const printedParts: string[] = [];
          let storedCursor = 0;
          let printedCursor = 0;

          for (const [index, spec] of specs.entries()) {
            const section = 20 + index;
            const label = `§ ${String(section)}`;
            const beforeWord = "odstavcem";
            const afterWord = "rozhodnutí";
            const printedBefore = insertSpaces(beforeWord, spec.beforeCuts);
            const printedAfter = insertSpaces(afterWord, spec.afterCuts);

            let storedText: string;
            let printedText: string;
            let storedLocalStart: number;
            let printedLocalStart: number;
            if (spec.kind === "pinned") {
              storedText = `Podle ${beforeWord} ${label} ${afterWord}.`;
              printedText = `Podle ${printedBefore} ${label} ${printedAfter}.`;
              storedLocalStart = storedText.indexOf(label);
              printedLocalStart = printedText.indexOf(label);
            } else {
              storedText = `Viz ${beforeWord} ${label} a ${label} ${afterWord}.`;
              printedText = `Viz ${printedBefore} ${label} a ${label} ${printedAfter}.`;
              storedLocalStart =
                spec.which === "first"
                  ? storedText.indexOf(label)
                  : storedText.lastIndexOf(label);
              printedLocalStart =
                spec.which === "first"
                  ? printedText.indexOf(label)
                  : printedText.lastIndexOf(label);
            }

            const id = `r${String(index)}`;
            sources.push({
              id,
              reference: reference(section),
              sentenceText: storedText,
              spanStart: storedCursor + storedLocalStart,
              target: null,
            });
            expectedById.set(id, {
              start: printedCursor + printedLocalStart,
              end: printedCursor + printedLocalStart + label.length,
              text: label,
            });
            printedParts.push(printedText);
            storedCursor += storedText.length + 1;
            printedCursor += printedText.length + 1;
          }

          const printedParagraph = printedParts.join(" ");
          const placed = locateProvisionAnchors({
            blocks: [paragraph("text", printedParagraph)],
            provisions: sources,
          });
          for (const span of placed.anchorsByPieceId["text"] ?? []) {
            const expected =
              expectedById.get(span.source.id) ??
              panic(`Unknown reference ${span.source.id}`);
            expect(span.start).toBe(expected.start);
            expect(span.end).toBe(expected.end);
            expect(printedParagraph.slice(span.start, span.end)).toBe(
              expected.text,
            );
          }
        },
      ),
    );
  });
});
