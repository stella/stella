import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  euOrInternationalInstrumentIdentitySchema,
  formatInstrumentProvisionReference,
  inspectInstrumentProvisionCitations as inspectRawInstrumentProvisions,
  inspectInstrumentReferences,
  instrumentProvisionCitationDetails,
  instrumentProvisionReferenceSchema,
  instrumentProvisionSource,
  instrumentReferenceFromLegacy,
  instrumentReferenceToLegacy,
  locateEuProvisionCitations as locateLegacyProvisions,
  locateInstrumentProvisionCitations as locateRawInstrumentResults,
  readInstrumentProvisionPaths,
} from "./eu-provision-citations";
import { assertInstrumentAdditivity } from "./instrument-provision-additivity.test-support";
import {
  admitsMeasuredInstrumentClause,
  hasInstrumentPathQualifier,
  hasUnreadInstrumentPathPrefix,
} from "./instrument-provision-path";
import { instrumentSpanIndex } from "./instrument-span-index";

const locateEuProvisionCitations: typeof locateLegacyProvisions = (
  text,
  options,
) => {
  assertInstrumentAdditivity(text, options);
  return locateLegacyProvisions(text, options);
};
const locateInstrumentResults: typeof locateRawInstrumentResults = (
  text,
  options,
) => {
  assertInstrumentAdditivity(text, options);
  return locateRawInstrumentResults(text, options);
};
const inspectInstrumentProvisionCitations: typeof inspectRawInstrumentProvisions =
  (text, options) => {
    assertInstrumentAdditivity(text, options);
    return inspectRawInstrumentProvisions(text, options);
  };
const locateInstrumentProvisionCitations = (text: string) =>
  locateInstrumentResults(text).map(instrumentProvisionCitationDetails);

const CONVENTION =
  "Convention for the Protection of Human Rights and Fundamental Freedoms";
const SLOVAK = "Dohovoru o ochrane ľudských práv a základných slobôd";

test.each([
  "See Chapter 2. Article 6 GDPR.",
  "Chapter III, Article 6 of Regulation (EU) 2016/679",
])(
  "legacy article lookup retains its baseline across rich qualifiers: %s",
  (text) => {
    expect(locateEuProvisionCitations(text)).toHaveLength(1);
  },
);

test("an already refused section qualifier stays refused in both outputs", () => {
  const text = "Section 2, Article 6 of Regulation (EU) 2016/679";
  expect(locateEuProvisionCitations(text)).toEqual([]);
  expect(locateInstrumentResults(text)).toEqual([]);
});

describe("addition ownership and complete path consumption", () => {
  test.each([
    "The court applied Article 6. GDPR did not apply.",
    "The court applied Article 6(1). GDPR did not apply.",
    "The court applied Article 6. Paragraph 1 of GDPR did not apply.",
    "The court applied Article 6 and 7. Paragraph 1 of GDPR did not apply.",
    `Article 6(1). Point a of the ${CONVENTION}`,
    `first and second subparagraph of Article 6 of the ${CONVENTION}`,
    `první a druhý subparagraph of Article 6 of the ${CONVENTION}`,
    `prvý a druhý subparagraph of Article 6 of the ${CONVENTION}`,
    `pierwszy i drugi subparagraph of Article 6 of the ${CONVENTION}`,
    `első és második subparagraph of Article 6 of the ${CONVENTION}`,
    `one and two subparagraph of Article 6 of the ${CONVENTION}`,
    `jeden a dva subparagraph of Article 6 of the ${CONVENTION}`,
    `jeden i dwa subparagraph of Article 6 of the ${CONVENTION}`,
    `egy és kettő subparagraph of Article 6 of the ${CONVENTION}`,
    `Articles 1 to 3 and Article 6 of the ${CONVENTION}`,
    `Article one and Article 6 of the ${CONVENTION}`,
    `Part [opaque] and Article 6 of the ${CONVENTION}`,
    `Part A introductory provisions of Article 6 of the ${CONVENTION}`,
    "Annex I and second of GDPR",
    "Annex I, III and second of GDPR",
    "Article 6 paragraph 1 and paragraph 3 of GDPR",
    "Article 6 paragraph 1, paragraph 3 of GDPR",
    `part [opaque] of Article 6 of the ${CONVENTION}`,
    `part (*) of Article 6 of the ${CONVENTION}`,
  ])(
    "unread boundaries and coordinated levels never add a broader path: %s",
    (text) => {
      const baseline = locateEuProvisionCitations(text);
      expect(locateInstrumentResults(text)).toEqual(baseline);
    },
  );

  test.each(["Second", "Third", "Fourth", "II", "2nd"])(
    "an unparsed protocol qualifier cannot select the first protocol: %s",
    (qualifier) => {
      const text = `${qualifier} Protocol to the ${CONVENTION}`;
      expect(
        inspectInstrumentReferences(text).some(
          (row) => row.status === "resolved",
        ),
      ).toBe(false);
    },
  );

  test("an explicit number cannot hide an unread protocol modifier", () => {
    const text = `Second Protocol No. 1 to the ${CONVENTION}`;
    expect(
      inspectInstrumentReferences(text).some(
        (row) => row.status === "resolved",
      ),
    ).toBe(false);
  });

  test("a trailing protocol number cannot restore a refused title modifier", () => {
    const text = `Second Protocol to the ${CONVENTION} (Protocol No. 1)`;
    expect(
      inspectInstrumentReferences(text).some(
        (row) => row.status === "resolved",
      ),
    ).toBe(false);
  });

  test("the legacy adapter returns only schema-valid rich paths", () => {
    const legacy = locateEuProvisionCitations("Article 6 GDPR");
    expect(legacy).toHaveLength(1);
    const reference = legacy.at(0)?.reference;
    if (reference === undefined) {
      return;
    }
    for (const length of [1, 64, 65, 128]) {
      const path = instrumentReferenceFromLegacy({
        ...reference,
        subsection: "1".repeat(length),
      });
      if (path !== null) {
        expect(
          v.safeParse(instrumentProvisionReferenceSchema, path).success,
        ).toBe(true);
      }
    }
  });
});

describe("instrument provision paths", () => {
  test.each([
    ["Article 6 paragraph 1 point a", "Article 6, paragraph 1, point a"],
    ["second subparagraph of Article 6", "Article 6, subparagraph 2"],
    ["letter (a) of Article 6", "Article 6, point a"],
    ["Buchstabe a des Artikels 6", "Article 6, point a"],
    [
      "Article 6 paragraph 1 subparagraph 2 indent III",
      "Article 6, paragraph 1, subparagraph 2, indent 3",
    ],
    ["Recital 12 sentence 2", "Recital 12, sentence 2"],
    ["Annex IV point 1.2 paragraph 3", "Annex IV, point 1.2, paragraph 3"],
    [
      "Annex A chapter II article 3 paragraph 1",
      "Annex A, chapter II, article 3, paragraph 1",
    ],
    [
      "Article 6 paragraph 1 point a subpoint i",
      "Article 6, paragraph 1, point a, point i",
    ],
    [
      "Annex I part A title II chapter I section 1 appendix B point 1.2",
      "Annex I, part A, title II, chapter I, section 1, appendix B, point 1.2",
    ],
    ["point 1.2 of Annex B", "Annex B, point 1.2"],
    ["6. cikk (1) bekezdés a) pont", "Article 6, paragraph 1, point a"],
  ])("reads the complete hierarchy: %s", (printed, canonical) => {
    const reading = readInstrumentProvisionPaths(printed);
    expect(reading.status).toBe("resolved");
    if (reading.status !== "resolved") {
      return;
    }
    expect(reading.references.map(formatInstrumentProvisionReference)).toEqual([
      canonical,
    ]);
    expect(readInstrumentProvisionPaths(canonical)).toEqual(reading);
  });

  test.each([
    ["čl. 6 ods. 1 a 3", ["Article 6, paragraph 1", "Article 6, paragraph 3"]],
    [
      "čl. 5 ods. 1, 3 a 4",
      [
        "Article 5, paragraph 1",
        "Article 5, paragraph 3",
        "Article 5, paragraph 4",
      ],
    ],
    [
      "čl. 5 ods. 3 a 4 a čl. 6 ods. 1",
      [
        "Article 5, paragraph 3",
        "Article 5, paragraph 4",
        "Article 6, paragraph 1",
      ],
    ],
    ["čl. 6 ods. 1 a čl. 13", ["Article 6, paragraph 1", "Article 13"]],
  ])("keeps every explicitly coordinated target: %s", (printed, expected) => {
    const reading = readInstrumentProvisionPaths(printed);
    expect(reading.status).toBe("resolved");
    if (reading.status === "resolved") {
      expect(
        reading.references.map(formatInstrumentProvisionReference),
      ).toEqual(expected);
    }
  });

  test.each([
    "Article 6 paragraph 1 unknown subunit 2",
    "Article 6(1). Point a",
    "Article 6(1)(a)",
    "Article 14(1)(a)",
    "Article 6 subpoint i",
    "Article 6 subparagraph",
    "Annex I-III",
    "Articles 5 to 9",
    "Article 6 et seq.",
    "Article 6 paragraph 01",
    "Article 6 paragraph 1 and 2 point a",
    "second subparagraph of Article 6 paragraph 1",
    "Article 6\nparagraph 1",
    "Article 6 section 2",
    "point 1",
    "second Annex",
    "Annex second",
    "Annex I point 1.2.3.4.5.6.7",
  ])("refuses an incomplete or unsupported path: %s", (printed) => {
    expect(readInstrumentProvisionPaths(printed)).toEqual({
      status: "unbound",
      reason: "path-unsupported",
    });
  });

  test("annex Roman and letter labels remain literal and distinct", () => {
    const roman = readInstrumentProvisionPaths("Annex I");
    const numeric = readInstrumentProvisionPaths("Annex 1");
    expect(roman).not.toEqual(numeric);
    expect(roman).toMatchObject({
      references: [{ unit: "annex", designator: "I" }],
    });
    expect(
      v.safeParse(instrumentProvisionReferenceSchema, {
        unit: "annex",
        designator: "I",
        parts: [],
        unknown: true,
      }).success,
    ).toBe(false);
  });

  test("the flat adapter refuses richer levels and preserves fully representable paths", () => {
    for (const printed of [
      "Annex I",
      "Recital 1",
      "Article 6 subparagraph 2",
      "Article 6 indent 1",
    ]) {
      const read = readInstrumentProvisionPaths(printed);
      expect(read.status).toBe("resolved");
      if (read.status === "resolved") {
        for (const path of read.references) {
          expect(instrumentReferenceToLegacy(path)).toBeNull();
        }
      }
    }
    const legacy = locateEuProvisionCitations(
      "Article 6(1)(a) of Regulation (EU) 2016/679",
    );
    expect(legacy).toHaveLength(1);
    for (const citation of legacy) {
      const path = instrumentReferenceFromLegacy(citation.reference);
      expect(path).not.toBeNull();
      if (path !== null) {
        expect(instrumentReferenceToLegacy(path)).toEqual(citation.reference);
      }
    }
  });

  test("secondary identity fields agree and namespaces cannot be mixed", () => {
    const identity =
      locateInstrumentProvisionCitations("Article 6 GDPR").at(0)?.identity;
    expect(
      v.safeParse(euOrInternationalInstrumentIdentitySchema, identity).success,
    ).toBe(true);
    expect(
      v.safeParse(euOrInternationalInstrumentIdentitySchema, {
        ...identity,
        celex: "32016R0001",
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(euOrInternationalInstrumentIdentitySchema, {
        namespace: "eu",
        authority: "coe",
        work: "ets-005",
      }).success,
    ).toBe(false);
  });
});

test("indexed mention scans stay bounded on a repeated direct sentence", () => {
  const count = 2000;
  const text = `Article 6 of ${CONVENTION}; `.repeat(count);
  const mentions = inspectInstrumentReferences(text);
  const index = instrumentSpanIndex(mentions);
  for (const mention of mentions) {
    index.precedingEnd(mention.start);
    index.nextStart(mention.end, text.length);
    expect(index.overlapping(mention)).toHaveLength(1);
  }
  expect(index.steps).toBeLessThan(count * 50);
  expect(locateInstrumentResults(text)).toHaveLength(count);
});

describe("direct instrument identity and path evidence", () => {
  test.each([
    "part A of Article 6 GDPR",
    "chapter II of Article 6 GDPR",
    "part [opaque-designator] Article 6 GDPR",
    "part * Article 6 GDPR",
  ])(
    "containers cannot add a truncated path while legacy rows stay intact: %s",
    (text) => {
      const baseline = locateEuProvisionCitations(text);
      expect(locateInstrumentResults(text).slice(0, baseline.length)).toEqual(
        baseline,
      );
      expect(
        locateInstrumentResults(text).filter((row) => "provenance" in row),
      ).toEqual([]);
      expect(
        locateInstrumentResults(
          text.replace("GDPR", () => `of the ${CONVENTION}`),
        ),
      ).toEqual([]);
      expect(baseline).toHaveLength(1);
    },
  );
  test.each([
    `čl. 6 ods. 1 ${SLOVAK}`,
    "čl. 6 odst. 1 Úmluvy o ochraně lidských práv a základních svobod",
    "art. 6 ust. 1 Konwencji o ochronie praw człowieka i podstawowych wolności",
    `Article 6 paragraph 1 of ${CONVENTION}`,
    "Artikel 6 Abs. 1 der Konvention zum Schutze der Menschenrechte und Grundfreiheiten",
    "Article 6 paragraphe 1 de la Convention de sauvegarde des droits de l’homme et des libertés fondamentales",
    "art. 6 comma 1 della Convenzione per la salvaguardia dei diritti dell’uomo e delle libertà fondamentali",
  ])("uses the complete direct international title: %s", (text) => {
    const rows = locateInstrumentProvisionCitations(text);
    expect(rows).toHaveLength(1);
    expect(rows.at(0)).toMatchObject({
      source: "full-title",
      identity: {
        namespace: "international",
        authority: "coe",
        work: "ets-005",
      },
      reference: {
        unit: "article",
        designator: "6",
        parts: [{ unit: "paragraph", designator: "1" }],
      },
      appliedVersion: { type: "not_stated" },
    });
    const row = rows.at(0);
    if (row === undefined) {
      return;
    }
    expect(
      text.slice(row.evidenceSpan.start, row.evidenceSpan.end).length,
    ).toBeGreaterThan(32);
    expect(row.instrumentSpan).toEqual(row.evidenceSpan);
  });

  test.each([
    `čl. 1 Dodatkového protokolu k ${SLOVAK}`,
    `Article 1 of Protocol No 1 to the ${CONVENTION}`,
    `Article 1 of Protocol to the ${CONVENTION}`,
  ])("the Protocol owns the parent title: %s", (text) => {
    const rows = locateInstrumentProvisionCitations(text);
    expect(rows).toHaveLength(1);
    expect(rows.at(0)?.identity).toEqual({
      namespace: "international",
      authority: "coe",
      work: "ets-009",
    });
  });

  test.each([
    ["2", "ets-044"],
    ["3", "ets-045"],
    ["4", "ets-046"],
    ["5", "ets-055"],
    ["6", "ets-114"],
    ["7", "ets-117"],
    ["8", "ets-118"],
    ["9", "ets-140"],
    ["10", "ets-146"],
    ["11", "ets-155"],
    ["12", "ets-177"],
    ["13", "ets-187"],
    ["14", "cets-194"],
    ["14bis", "cets-204"],
    ["15", "cets-213"],
    ["16", "cets-214"],
  ] as const)(
    "protocol number %s has its own registry work",
    (number, work) => {
      const rows = locateInstrumentProvisionCitations(
        `Article 1 of Protocol No ${number} to the ${CONVENTION}`,
      );
      expect(rows).toHaveLength(1);
      expect(rows.at(0)?.identity).toEqual({
        namespace: "international",
        authority: "coe",
        work,
      });
    },
  );

  test.each([
    "čl. 6 Dohovoru",
    "Article 6 of Convention",
    "Article 6 of the Convention",
    "Article 6 of ECHR",
    `čl. 8 bodu 2. Úmluvy o ochraně lidských práv a základních svobod`,
    `čl. 1 Protokolu č. 99 k ${SLOVAK}`,
    `Article 1 of Protocol No 99 to the ${CONVENTION}`,
    `Article 1 of First Protocol No 7 to the ${CONVENTION}`,
    "Article 5 of Charter of Fundamental Rights and Basic Freedoms",
    "čl. 6 Listiny základných práv a slobôd",
    "Article 6 of Convention on the Rights of the Child",
    `Article 6 of ${CONVENTION} Act`,
    "Article 6 of the European Convention on Human Rights and Biomedicine",
    "Article 6 of the European Convention on Human Rights",
    "Article 87 of Treaty establishing the European Community Ratification Act",
    "čl. 2 nařízení č. 12/2019",
    "art. 5 rozporządzenia nr 6/2002 z dnia 1 stycznia",
    "Article 2 of Regulation 12/2010 of the Council of York",
    "Article 2 of Regulation (EU) 2014/12",
    "Article 2 of Regulation (EU) 2013/10",
    "Article 2 of Regulation (EU) 1999/14",
    "Article 5 national rule, amending Regulation (EU) 2016/679",
    "Article 6, Regulation (EU) 2016/679",
    "clause * of Article 6 GDPR",
    "number (2) of Article 6 GDPR",
    "(EU) 2016/679 rendelet 6. cikk 95/46/EK irányelv",
    "GDPR 6. cikk TFEU",
  ])("does not manufacture instrument evidence: %s", (text) => {
    expect(locateInstrumentProvisionCitations(text)).toEqual([]);
  });

  test("an apparent definition does not enable a later short name", () => {
    const text = `${CONVENTION} (hereafter Convention). Article 6 of Convention`;
    expect(locateInstrumentProvisionCitations(text)).toEqual([]);
    expect(inspectInstrumentReferences(text).at(-1)).toMatchObject({
      status: "unbound",
      reason: "definition-binding-unsupported",
    });
  });

  test.each([
    "Protocol No. 2 to the Treaty on European Union (2016) Article 6",
    "Protocol No. 2 to\nthe Treaty on European Union (2016) Article 6",
    "Treaty of Lisbon amending the Treaty on European Union (2016) Article 6",
    "Directive (EU) 2019/1937 amending Regulation (EU) 2016/679 Article 6",
    `Act implementing the ${CONVENTION} Article 6`,
  ])(
    "ownership refusals affect only additions and preserve baseline rows: %s",
    (text) => {
      const legacy = locateEuProvisionCitations(text);
      expect(locateInstrumentResults(text).slice(0, legacy.length)).toEqual(
        legacy,
      );
      expect(
        locateInstrumentResults(text).filter((row) => "provenance" in row),
      ).toEqual([]);
      expect(
        inspectInstrumentProvisionCitations(text).some(
          (item) =>
            item.status === "unbound" &&
            item.reason === "unsupported-instrument",
        ),
      ).toBe(legacy.length === 0);
    },
  );

  test("a number-first international path awaits its own admission shape", () => {
    const text =
      "az emberi jogok és az alapvető szabadságok védelméről szóló egyezmény 6. cikke (1) bekezdése";
    expect(locateInstrumentResults(text)).toEqual(
      locateEuProvisionCitations(text),
    );
    expect(
      inspectInstrumentReferences(text).some(
        (row) => row.status === "resolved",
      ),
    ).toBe(true);
  });

  test.each([
    "GDPR Article 6",
    "under the GDPR Article 6",
    "1. az (EU) 2016/679 rendelet 6. cikke",
    `Protocol No. 7 to the ${CONVENTION} Article 6`,
  ])(
    "instrument-first frames retain only the unchanged baseline: %s",
    (text) => {
      expect(locateInstrumentResults(text)).toEqual(
        locateEuProvisionCitations(text),
      );
    },
  );

  test.each([
    ["6", "concerning the abolition of the death penalty", "ets-114"],
    [
      "13",
      "concerning the abolition of the death penalty in all circumstances",
      "ets-187",
    ],
  ])(
    "protocol %s has one identity in both full-title orders",
    (number, title, work) => {
      for (const space of [" ", "  ", "\u00a0", "\t"]) {
        const subject = title.replaceAll(" ", () => space);
        const forms = [
          `Article 1 of Protocol No. ${number} to the ${CONVENTION}`,
          `Article 1 of Protocol to the ${CONVENTION} ${subject} (Protocol${space}No.${space}${number})`,
          `Article 1 of Protocol to the ${CONVENTION}, ${subject} (Protocol${space}No.${space}${number})`,
        ];
        for (const text of forms) {
          expect(
            locateInstrumentProvisionCitations(text).at(0)?.identity,
          ).toMatchObject({ namespace: "international", work });
        }
      }
    },
  );

  test.each([
    [`Article 6 of the ${CONVENTION} No. 117`, "contradicted-number"],
    [`Article 6 of the ${CONVENTION} (ETS No. 117)`, "contradicted-number"],
    [
      `Article 1 of Protocol to the ${CONVENTION} concerning the abolition of the death penalty (Protocol No. 117)`,
      "contradicted-number",
    ],
    [
      `Article 1 of Protocol No. 99 to the ${CONVENTION} concerning the abolition of the death penalty (Protocol No. 6)`,
      "contradicted-number",
    ],
    [
      `Article 1 of First Protocol No. 7 to the ${CONVENTION} (Protocol No. 7)`,
      "contradicted-number",
    ],
    [
      `Article 1 of Protocol No. 1 to the ${CONVENTION} concerning the abolition of the death penalty (Protocol No. 6)`,
      "contradicted-number",
    ],
    [
      `Article 1 of Protocol No. 6 to the ${CONVENTION} concerning the abolition of the death penalty in all circumstances (Protocol No. 13)`,
      "contradicted-number",
    ],
    [
      `Article 1 of Protocol to the ${CONVENTION} concerning another instrument`,
      "instrument-continuation",
    ],
    [
      "Protocol No. 2 to the Treaty establishing the European Community",
      "instrument-continuation",
    ],
    [
      "Protocol No. 2 to\nthe Treaty establishing the European Community",
      "instrument-continuation",
    ],
  ])(
    "an instrument phrase cannot be truncated at its parent title: %s",
    (text, reason) => {
      expect(
        locateInstrumentResults(text).filter((row) => "provenance" in row),
      ).toEqual([]);
      expect(
        inspectInstrumentReferences(text).some(
          (row) => row.status === "unbound" && row.reason === reason,
        ),
      ).toBe(true);
    },
  );

  test("a consistent printed treaty-series number stays with its full title", () => {
    const text = `Article 6 of the ${CONVENTION} (ETS No. 005)`;
    expect(
      locateInstrumentProvisionCitations(text).at(0)?.identity,
    ).toMatchObject({ namespace: "international", work: "ets-005" });
  });

  test.each([
    [", resp. č.l. 10 odst. 2 Listiny základních práv a svobod", 1],
    [", resp. čl. 10 odst. 2 Listiny základních práv a svobod", 1],
    [", publikované pod č. 209/1992 Sb., dále jen Úmluva", 1],
    [", vyhlášené pod č. 209/1992 Sb.", 1],
    [" (č. 209/1992 Sb.)", 1],
    [", jakož i práv vyplývajících z čl. 39 Listiny", 1],
  ])(
    "a completed title retains its publication or clause boundary: %s",
    (tail, count) => {
      const title = "Úmluvy o ochraně lidských práv a základních svobod";
      const rows = locateInstrumentProvisionCitations(`čl. 8 ${title}${tail}`);
      expect(rows).toHaveLength(count);
      expect(rows.at(0)?.identity).toMatchObject({ work: "ets-005" });
      expect(rows.at(0)?.instrumentSpan).toEqual({
        start: 6,
        end: 6 + title.length,
      });
      expect(rows.at(0)?.appliedVersion).toEqual({ type: "not_stated" });
    },
  );

  test.each([
    ["a princíp právnej istoty a z neho vyplývajúca možnosť", 2],
    [
      "a práva pokojne užívať svoj majetok podľa čl. 1 Dodatkového protokolu k Dohovoru",
      2,
    ],
  ])(
    "a completed title retains a coordinated rights clause: %s",
    (tail, count) => {
      const rows = locateInstrumentProvisionCitations(
        `čl. 6 ods. 1 a 3 ${SLOVAK} ${tail}`,
      );
      expect(rows).toHaveLength(count);
      expect(
        rows.map(({ reference }) => reference.parts.at(0)?.designator),
      ).toEqual(["1", "3"]);
      expect(
        rows.every(
          ({ identity }) =>
            identity.namespace === "international" &&
            identity.work === "ets-005",
        ),
      ).toBe(true);
    },
  );

  test.each([
    ["6", "concerning the abolition of the death penalty", "ets-114"],
    [
      "13",
      "concerning the abolition of the death penalty in all circumstances",
      "ets-187",
    ],
  ])(
    "publication is transparent before the protocol %s title",
    (number, title, work) => {
      const text = `Article 1 of Protocol to the ${CONVENTION} (č. 209/1992 Sb.) ${title} (Protocol No. ${number})`;
      expect(
        locateInstrumentProvisionCitations(text).at(0)?.identity,
      ).toMatchObject({
        namespace: "international",
        work,
      });
    },
  );

  test.each([
    ", publikované pod č. 209/1992 Sb., Protokolu č. 1 k této Úmluvě",
    ", jakož i Protokolu č. 1 k této Úmluvě",
    ", jakož i Smlouvy o fungování Evropské unie",
  ])(
    "a coordinator cannot silently choose between instrument heads: %s",
    (tail) => {
      const text = `čl. 1 Úmluvy o ochraně lidských práv a základních svobod${tail}`;
      expect(locateInstrumentProvisionCitations(text)).toEqual([]);
      expect(
        inspectInstrumentReferences(text).some(
          (row) =>
            row.status === "unbound" &&
            row.reason === "instrument-continuation",
        ),
      ).toBe(true);
    },
  );

  test.each([
    [
      "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod, publikované pod č. 209/1992 Sb., Protokolu č. 1",
      "instrument-continuation",
    ],
    [
      "Čl. 6 Úmluvy o ochraně lidských práv a základních svobod (č. 209/1992 Sb.) No. 117",
      "contradicted-number",
    ],
  ])("publication retains the continuation check in %s", (text, reason) => {
    expect(locateInstrumentProvisionCitations(text)).toEqual([]);
    expect(
      inspectInstrumentReferences(text).some(
        (row) => row.status === "unbound" && row.reason === reason,
      ),
    ).toBe(true);
  });

  test("publication cannot hide a contradictory protocol number", () => {
    const text = `Article 1 of Protocol to the ${CONVENTION} (č. 209/1992 Sb.) concerning the abolition of the death penalty (Protocol No. 117)`;
    expect(locateInstrumentProvisionCitations(text)).toEqual([]);
    expect(
      inspectInstrumentReferences(text).some(
        (row) =>
          row.status === "unbound" && row.reason === "contradicted-number",
      ),
    ).toBe(true);
  });

  test.each([
    "uzneseniami Okresného súdu",
    "rozhodnutiami všeobecných súdov",
    ", základného práva na súdnu ochranu",
    "a základného práva na rovnaké zaobchádzanie",
    "označeným uznesením najvyššieho správneho súdu",
    ", práva na súdnu a inú právnu ochranu",
  ])(
    "a read definition can precede a closed court or rights clause: %s",
    (tail) => {
      const text = `čl. 6 ods. 1 ${SLOVAK} (ďalej len „dohovor“) ${tail}`;
      const rows = locateInstrumentProvisionCitations(text);
      expect(rows).toHaveLength(1);
      expect(rows.at(0)?.identity).toMatchObject({ work: "ets-005" });
      expect(rows.at(0)?.reference).toEqual({
        unit: "article",
        designator: "6",
        parts: [{ unit: "paragraph", designator: "1" }],
      });
    },
  );

  test.each([
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod (č. 209/1992 Sb.) (Prot. č. 1)",
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod (č. 209/1992 Sb.) (Dodatkový protokol č. 1)",
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod (Prot. č. 1)",
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod (dále jen „Úmluva“) (Prot. č. 1)",
    `Article 6 of the ${CONVENTION} (signed on 4 November 1950) (Prot. No. 1)`,
    `Article 6 of the ${CONVENTION} (hereinafter "Convention") (Additional protocol No. 1)`,
    `Article 6 of the ${CONVENTION} (hereinafter "Convention", Protocol No. 1)`,
    `Article 6 of the ${CONVENTION} (unread words)`,
  ])("unknown parentheticals cannot truncate the instrument: %s", (text) => {
    expect(locateInstrumentProvisionCitations(text)).toEqual([]);
    expect(
      inspectInstrumentReferences(text).some(
        (row) =>
          row.status === "unbound" && row.reason === "instrument-continuation",
      ),
    ).toBe(true);
  });

  test.each([
    '(hereinafter "Convention")',
    '(hereinafter referred to as "Convention")',
    "(dále jen „Úmluva“ )",
    "(ďalej len ,,dohovor“)",
    "(a továbbiakban: „Egyezmény“)",
    "(signed on 4 November 1950)",
    "(adopted on 1950-11-04)",
    "(podepsané dne 4. 11. 1950)",
  ])("a fully read parenthetical is transparent: %s", (qualifier) => {
    const text = `Article 6 of the ${CONVENTION} ${qualifier}`;
    const row = locateInstrumentProvisionCitations(text).at(0);
    expect(row?.identity).toMatchObject({ work: "ets-005" });
    expect(row?.appliedVersion).toEqual({ type: "not_stated" });
  });

  test.each([
    `Article 6 of the ${CONVENTION} Declaration`,
    `Article 1 of Protocol to the ${CONVENTION} relating to another protocol`,
    "Article 87 of Treaty establishing the European Community Declaration",
  ])("an unknown lexical title continuation stays unbound: %s", (text) => {
    expect(
      locateInstrumentResults(text).filter((row) => "provenance" in row),
    ).toEqual([]);
    expect(
      inspectInstrumentReferences(text).some(
        (row) =>
          row.status === "unbound" && row.reason === "instrument-continuation",
      ),
    ).toBe(true);
  });

  test.each([
    `Article 6 of the ${CONVENTION} paragraph 1`,
    "Article 87 of Treaty establishing the European Community paragraph 1",
  ])(
    "a subunit across an instrument name cannot become a bare article: %s",
    (text) => {
      expect(locateInstrumentResults(text)).toEqual([]);
      expect(
        inspectInstrumentProvisionCitations(text).some(
          (row) =>
            row.status === "unbound" && row.reason === "path-unsupported",
        ),
      ).toBe(true);
    },
  );

  test("a trailing new refusal cannot veto its preserved legacy owner", () => {
    const text = "Article 6 GDPR paragraph 1";
    const baseline = locateEuProvisionCitations(text);
    expect(baseline).toHaveLength(1);
    expect(locateInstrumentResults(text)).toEqual(baseline);
    assertInstrumentAdditivity(text);
  });

  test.each(["Protokół", "Protokołu"])(
    "Polish protocol name %s owns the full parent mention",
    (head) => {
      const text = `${head} nr 7 do Konwencji o ochronie praw człowieka i podstawowych wolności art. 1`;
      const row = inspectInstrumentReferences(text).find(
        (item) => item.status === "resolved",
      );
      expect(row?.identity).toMatchObject({
        namespace: "international",
        work: "ets-117",
      });
      expect(locateInstrumentResults(text)).toEqual(
        locateEuProvisionCitations(text),
      );
      expect(text.slice(row?.start, row?.end)).toStartWith(head);
    },
  );

  test("all direct named list members retain their printed occurrence", () => {
    const text = `čl. 5 ods. 3 a 4 a čl. 6 ods. 1 ${SLOVAK}`;
    const rows = locateInstrumentProvisionCitations(text);
    expect(rows).toHaveLength(3);
    expect(
      new Set(rows.map(({ provisionSpan }) => JSON.stringify(provisionSpan)))
        .size,
    ).toBe(1);
    expect(
      rows.map(({ reference }) =>
        formatInstrumentProvisionReference(reference),
      ),
    ).toEqual([
      "Article 5, paragraph 3",
      "Article 5, paragraph 4",
      "Article 6, paragraph 1",
    ]);
  });

  test("an earlier national path does not hide an adjacent direct Convention path", () => {
    const text = `čl. 46 ods. 1 Ústavy Slovenskej republiky a práva podľa čl. 6 ods. 1 ${SLOVAK}`;
    const rows = locateInstrumentProvisionCitations(text);
    expect(rows).toHaveLength(1);
    expect(rows.at(0)?.reference).toEqual({
      unit: "article",
      designator: "6",
      parts: [{ unit: "paragraph", designator: "1" }],
    });
  });

  const measuredClause =
    "v časti, v ktorej sa domáhali porušenia základného práva na súdnu ochranu podľa čl. 46 ods. 1 Ústavy Slovenskej republiky (ďalej len ,,ústava“) a práva na spravodlivé súdne konanie podľa ";

  test("the measured valueless clause has its own later citation introducer", () => {
    expect(hasInstrumentPathQualifier(measuredClause)).toBe(false);
    expect(hasUnreadInstrumentPathPrefix(measuredClause)).toBe(false);
    const rows = locateInstrumentProvisionCitations(
      `Súd konal ${measuredClause}čl. 6 ods. 1 ${SLOVAK}`,
    );
    expect(rows).toHaveLength(1);
    expect(rows.at(0)?.reference).toEqual({
      unit: "article",
      designator: "6",
      parts: [{ unit: "paragraph", designator: "1" }],
    });
  });

  const exceptionRefusals = [
    // Delayed values, intervening adjectives/abbreviations and oblique ordinals.
    ...[
      "II",
      "II.",
      "2",
      "a",
      "a)",
      "(a)",
      "[a]",
      "druhej",
      "tretej",
      "druhé",
      "třetí",
      "prv.",
      "označenej II",
      "označené II",
      "I",
      "i",
      "V",
      "v",
    ].map((value) =>
      measuredClause.replace("porušenia", () => `${value} porušenia`),
    ),
    // A designation carried past the earlier independent reference still vetoes.
    ...["II", "2", "a)", "druhej", "třetí", "prv."].map((value) =>
      measuredClause.replace("a práva", () => `a ${value} práva`),
    ),
    // An ownership construction or an absent fresh introducer never releases it.
    measuredClause.replace(/podľa $/u, ""),
    measuredClause.replace(/podľa $/u, "z "),
    measuredClause.replace(/podľa $/u, "of "),
    "v časti, v ktorej je označená II, z ",
    "v části, ve které je označena II, z ",
    // Only the measured lowercase preposition and level form are admitted.
    ...["I", "i", "V"].map((value) =>
      measuredClause.replace(/^v/u, () => value),
    ),
    ...["časť", "část", "části", "Časti", "ČASŤ"].map((value) =>
      measuredClause.replace("časti", () => value),
    ),
    // Unmeasured languages and prose openers retain the veto by default.
    "the part, which is designated II, of ",
    "the part, in which the court discusses the claim under ",
    "la partie, dans laquelle le tribunal statue selon ",
    "v časti, v ktorej a podľa ",
    // Unknown values in earlier independent-looking frames are not consumed.
    measuredClause.replace("čl. 46", "čl. II"),
    measuredClause.replace("ods. 1", "ods. druhého"),
    measuredClause.replace("čl. 46", "čl. opaque"),
  ];

  test.each(exceptionRefusals)(
    "the clause exception itself vetoes an unclassified or valued frame: %s",
    (leading) => {
      // Prove the adjacent-qualifier guard does not short-circuit these cases.
      // Invoke the unread-prefix check directly: every input reaches its own
      // missing-value unit decision, independently of discovery or identity.
      const unit =
        /(?<!\p{L})(?:časti|časť|části|část|partie|part)(?!\p{L})/iu.exec(
          leading,
        );
      expect(unit).not.toBeNull();
      if (unit === null) {
        throw new Error("Missing clause level in fixture");
      }
      expect(
        admitsMeasuredInstrumentClause(
          leading.slice(unit.index + unit[0].length),
          leading.slice(0, unit.index),
          leading.slice(unit.index),
        ),
      ).toBe(false);
      expect(hasInstrumentPathQualifier(leading)).toBe(false);
      expect(hasUnreadInstrumentPathPrefix(leading)).toBe(true);
      const text = `${leading}čl. 6 ods. 1 ${SLOVAK}`;
      expect(locateInstrumentResults(text)).toEqual(
        locateEuProvisionCitations(text),
      );
    },
  );

  test.each([
    "part",
    "part,",
    "part *",
    "part : in which the court discusses",
    "part, opaque caption of",
    "part, in which (*) of",
    "part A of",
    "part A, additional caption of",
    "part [opaque] of",
    "2 part, in which the court discusses",
    "2. part, in which the court discusses",
    "first part, in which the court discusses",
    "tenth part, in which the court discusses",
    "one part, in which the court discusses",
    "ABCD part, in which the court discusses",
    "unclassified-label part, in which the court discusses",
    "II part, in which the court discusses",
    "V part, in which the court discusses",
    "VIII. part, in which the court discusses",
    "first. part, in which the court discusses",
    "a) part, in which the court discusses",
    "(a) part, in which the court discusses",
    "[a] part, in which the court discusses",
    "/1/ part, in which the court discusses",
    "part A paragraph, in which the court discusses",
  ])(
    "a missing or printed level value never gains a prose exception: %s",
    (prefix) => {
      const text = `${prefix} Article 6 of the ${CONVENTION}`;
      expect(locateInstrumentResults(text)).toEqual(
        locateEuProvisionCitations(text),
      );
    },
  );

  test("a later amending instrument cannot claim an earlier instrument's path", () => {
    const text =
      "art. 11 ust. 1 lit. a) rozporządzenia Rady (EWG) nr 574/72 z dnia 21 marca 1972 r. w sprawie wykonywania rozporządzenia (EWG) nr 1408/71";
    const rows = locateInstrumentProvisionCitations(text);
    expect(rows).toHaveLength(1);
    expect(rows.at(0)?.identity).toMatchObject({
      namespace: "eu",
      celex: "31972R0574",
    });
  });

  test("historical treaty article designators are never renumbered", () => {
    const old = locateInstrumentProvisionCitations(
      "Article 87 of Treaty establishing the European Community",
    ).at(0);
    const current =
      locateInstrumentProvisionCitations("Article 107 TFEU").at(0);
    expect(old).toMatchObject({
      identity: {
        namespace: "eu",
        kind: "primary",
        work: "tec",
        edition: null,
      },
      reference: { designator: "87" },
    });
    expect(current).toMatchObject({
      identity: {
        namespace: "eu",
        kind: "primary",
        work: "tfeu",
        edition: null,
      },
      reference: { designator: "107" },
    });
  });

  test("a verified printed edition has its own proof and never changes the article", () => {
    const text =
      "Article 87 of Treaty establishing the European Community (2006)";
    const row = locateInstrumentProvisionCitations(text).at(0);
    expect(row).toMatchObject({
      identity: { kind: "primary", work: "tec", edition: "2006" },
      reference: { designator: "87" },
      appliedVersion: {
        type: "stated_version",
        amendmentWorkIdentifier: "12006E/TXT",
      },
    });
    if (row === undefined) {
      return;
    }
    expect(text.slice(row.evidenceSpan.start, row.evidenceSpan.end)).toBe(
      "Treaty establishing the European Community",
    );
    expect(row.appliedVersion.type).toBe("stated_version");
    if (row.appliedVersion.type === "stated_version") {
      expect(
        text.slice(
          row.appliedVersion.evidence.start,
          row.appliedVersion.evidence.end,
        ),
      ).toBe(" (2006)");
    }
    expect(
      locateInstrumentProvisionCitations(text.replace("2006", "2001")),
    ).toEqual([]);
    expect(
      inspectInstrumentReferences(text.replace("2006", "2001")).at(0),
    ).toMatchObject({ status: "unbound", reason: "unsupported-edition" });
  });

  test.each([
    "Annex IV point 1.2",
    "Recital 12",
    "second subparagraph of Article 6",
    "letter (a) of Article 6",
  ])(
    "unadmitted shapes remain representable but do not add citations: %s",
    (path) => {
      expect(readInstrumentProvisionPaths(path).status).toBe("resolved");
      const text = `${path} of Regulation (EU) 2016/679`;
      expect(locateInstrumentResults(text)).toEqual(
        locateEuProvisionCitations(text),
      );
      expect(
        locateInstrumentProvisionCitations(`${path} of Regulation 2016/679`),
      ).toEqual([]);
    },
  );

  test("unparsed sub-units never return a broader article", () => {
    const rows = inspectInstrumentProvisionCitations(
      `Article 6 paragraph 1 subparagraph ${CONVENTION}`,
    );
    expect(rows.some(({ status }) => status === "resolved")).toBe(false);
    expect(rows.at(0)).toMatchObject({
      status: "unbound",
      reason: "path-unsupported",
    });
  });

  test("the source explicitly distinguishes a work landing page from an article", () => {
    const row = locateInstrumentProvisionCitations(
      `Article 6 of ${CONVENTION}`,
    ).at(0);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    expect(instrumentProvisionSource(row.identity, row.reference)).toEqual({
      href: "https://www.coe.int/en/web/conventions/full-list?module=treaty-detail&treatynum=005",
      precision: "work",
    });
    const annex = locateInstrumentProvisionCitations(
      "Annex I of Regulation (EU) 2016/679",
    ).at(0);
    expect(annex).toBeDefined();
    if (annex !== undefined) {
      expect(
        instrumentProvisionSource(annex.identity, annex.reference).href,
      ).not.toContain("#");
    }
    const primary = locateInstrumentProvisionCitations(
      "Article 87 of Treaty establishing the European Community",
    ).at(0);
    expect(primary).toBeDefined();
    if (primary !== undefined) {
      expect(
        instrumentProvisionSource(primary.identity, primary.reference),
      ).toEqual({ href: null, precision: "unavailable" });
    }
  });
});
