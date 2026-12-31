import { Result } from "better-result";
import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";

import {
  findFirstOpenQuoteBlock,
  parseRisDecisionXml as uncheckedParseRisDecisionXml,
} from "@stll/case-law-parsers/at-ris";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { headMatterPrecedesBody } from "@stll/legal-ast/document-ast";
import { resolveDecisionParagraphRange } from "@stll/legal-ast/paragraph-range";
import { withStableBlockAnchors } from "@stll/legal-ast/stable-block-anchors";
import {
  assertProperty,
  propertyConfig,
  propertySeed,
} from "@stll/property-testing";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseRisDecisionXml = guardParser(uncheckedParseRisDecisionXml);

const FIXTURE_URL = new URL("at-ris-jjt-1925.xml", PARSER_FIXTURES_DIR);

describe("Austrian RIS XML parser", () => {
  it("preserves the publisher's sections and operative-part role", async () => {
    const xml = await Bun.file(FIXTURE_URL).text();
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "JJT_19250416_OGH0002_0030OB00270_2500000_000",
      caseNumber: "3Ob270/25",
      ecli: "ECLI:AT:OGH0002:1925:0030OB00270.25.0416.000",
      court: "OGH",
      decisionDate: "1925-04-16",
      decisionType: "beschluss",
      sourceUrl:
        "https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=JJT_19250416_OGH0002_0030OB00270_2500000_000",
      xml,
    }).unwrap();

    expect(parsed.documentAst.source.documentId).toBe(
      "JJT_19250416_OGH0002_0030OB00270_2500000_000",
    );
    expect(parsed.documentAst.blocks.length).toBeGreaterThan(20);
    expect(
      parsed.documentAst.blocks.some(
        (block) => block.type === "heading" && block.plainText === "Spruch",
      ),
    ).toBe(true);
    expect(
      parsed.documentAst.blocks.some(
        (block) =>
          block.type === "paragraph" &&
          block.role === "holding" &&
          block.plainText.startsWith("Einstweilige Verfügung"),
      ),
    ).toBe(true);
    expect(parsed.fulltext).toContain("Rechtliche Beurteilung");
    expect(parsed.fulltext).not.toContain("www.ris.bka.gv.at");
  });

  it("rejects a payload without publisher document content", () => {
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "JJT_20260115_OGH0002_0010OB00001_26A0000_000",
      caseNumber: "1 Ob 1/26a",
      ecli: undefined,
      court: "OGH",
      decisionDate: "2026-01-15",
      decisionType: "beschluss",
      sourceUrl: undefined,
      xml: "<risdok />",
    });

    expect(Result.isError(parsed)).toBe(true);
    if (Result.isError(parsed)) {
      expect(parsed.error.message).toBe("RIS XML has no nutzdaten element");
    }
  });

  it("rejects an empty publisher document instead of storing a hollow AST", () => {
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "JJT_20260115_OGH0002_0010OB00001_26A0000_000",
      caseNumber: "1 Ob 1/26a",
      ecli: undefined,
      court: "OGH",
      decisionDate: "2026-01-15",
      decisionType: "beschluss",
      sourceUrl: undefined,
      xml: "<risdok><nutzdaten><abschnitt /></nutzdaten></risdok>",
    });

    expect(Result.isError(parsed)).toBe(true);
    if (Result.isError(parsed)) {
      expect(parsed.error.message).toBe(
        "RIS XML nutzdaten element has no decision text",
      );
    }
  });

  it("retains text from an unknown publisher element", async () => {
    const fixture = await Bun.file(FIXTURE_URL).text();
    const xml = fixture.replace(
      "</abschnitt></nutzdaten>",
      "<hinweis>Unbekannter strukturierter Inhalt</hinweis></abschnitt></nutzdaten>",
    );
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "JJT_19250416_OGH0002_0030OB00270_2500000_000",
      caseNumber: "3Ob270/25",
      ecli: "ECLI:AT:OGH0002:1925:0030OB00270.25.0416.000",
      court: "OGH",
      decisionDate: "1925-04-16",
      decisionType: undefined,
      sourceUrl: undefined,
      xml,
    }).unwrap();

    expect(parsed.fulltext).toContain("Unbekannter strukturierter Inhalt");
  });
});

it("keeps publisher summaries before the body and publisher notes after it", () => {
  const metadata = [
    ["ecli", "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.000"],
    ["norm", "ABGB §1295"],
    ["leitsatz", "Leitsatz"],
    ["betreff", "Betreff"],
    ["rechtssatz", "Rechtssatz"],
  ] as const;
  const xml = `<risdok><nutzdaten><abschnitt>
    <ueberschrift>Leitsatz</ueberschrift><absatz ct="leitsatz">Vor der Entscheidung</absatz>
    <ueberschrift>Spruch</ueberschrift><absatz ct="spruch">Die Revision wird zurückgewiesen.</absatz>
    ${metadata.map(([kind, text]) => `<ueberschrift>${kind}</ueberschrift><absatz ct="${kind}">${text}</absatz>`).join("")}
    </abschnitt></nutzdaten></risdok>`;
  const { documentAst } = parseRisDecisionXml({
    sourceDocumentId: "JJT_20260115_OGH0002_0010OB00001_26A0000_000",
    caseNumber: "1 Ob 1/26a",
    ecli: undefined,
    court: "OGH",
    decisionDate: "2026-01-15",
    decisionType: "beschluss",
    sourceUrl: undefined,
    xml,
  }).unwrap();
  expect(documentAst.blocks.at(0)).toMatchObject({
    type: "heading",
    role: "publisher-heading",
  });
  const paragraphs = documentAst.blocks.filter(
    (block) => block.type === "paragraph",
  );
  expect(paragraphs.map(({ role }) => role)).toEqual([
    "syllabus",
    "holding",
    ...metadata.map(() => "publisher-note" as const),
  ]);
  expect(headMatterPrecedesBody(documentAst.blocks)).toBe(true);
});

it("a publisher heading looks past a break to the paragraph it titles", () => {
  const xml = `<risdok><nutzdaten><abschnitt>
    <ueberschrift>Leitsatz</ueberschrift><abstand/><absatz ct="leitsatz">Vor der Entscheidung</absatz>
    <ueberschrift>Spruch</ueberschrift><absatz ct="spruch">Die Revision wird zurückgewiesen.</absatz>
    </abschnitt></nutzdaten></risdok>`;
  const { documentAst } = parseRisDecisionXml({
    sourceDocumentId: "JJT_20260115_OGH0002_0010OB00001_26A0000_000",
    caseNumber: "1 Ob 1/26a",
    ecli: undefined,
    court: "OGH",
    decisionDate: "2026-01-15",
    decisionType: "beschluss",
    sourceUrl: undefined,
    xml,
  }).unwrap();
  expect(documentAst.blocks.at(0)).toMatchObject({
    type: "heading",
    role: "publisher-heading",
  });
  expect(
    documentAst.blocks.find((block) => block.type === "paragraph"),
  ).toMatchObject({ role: "syllabus" });
});

const bodyParagraphs = (body: string): string[] =>
  parseRisDecisionXml({
    sourceDocumentId: "doc",
    caseNumber: "1",
    ecli: undefined,
    court: "court",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    xml: `<risdok><nutzdaten><abschnitt>${body}</abschnitt></nutzdaten></risdok>`,
  })
    .unwrap()
    .documentAst.blocks.flatMap((block) =>
      block.type === "paragraph" ? [block.plainText] : [],
    );

it.each([
  [
    "a short line before a lowercase line",
    '<absatz typ="erltext" ct="text">Die Genehmigung erfolgt unter dem Vorbehalt, dass die Projektwerber die Verfügungsbefugnis für die zu nehmenden</absatz><absatz typ="erltext" ct="text">Grundstücksflächen</absatz><absatz typ="erltext" ct="text">erhalten.</absatz>',
  ],
  [
    "an abstand before a lowercase line",
    '<absatz typ="erltext" ct="text">Die Genehmigung erfolgt unter dem Vorbehalt, dass die Projektwerber die Verfügungsbefugnis für die</absatz><abstand ct="text"/><absatz typ="erltext" ct="text">nötigen Grundstücksflächen erhalten.</absatz>',
  ],
  [
    "a short line before a digit-led line",
    '<absatz typ="erltext" ct="text">nach Kinscher/Paliege-Barfuß, Kommentar zur GewO Anmerkung 67 zu</absatz><absatz typ="erltext" ct="text">§ 74 GewO</absatz><absatz typ="erltext" ct="text">1994, mit weiteren Nachweisen.</absatz>',
  ],
  [
    "a wrapped section reference",
    '<absatz typ="erltext" ct="text">Von der Forderung nach Messungen ist abzusehen, wenn die Feststellung nach Nummer</absatz><absatz typ="erltext" ct="text">5.3.3 oder Nummer 5.3.4 erfolgt.</absatz>',
  ],
  [
    "a list item the closing text finishes",
    '<liste><strichliste ebene="1"><listelem ct="text"><symbol stellen="1">-</symbol>Aufgrund eines aktuellen Auszugs des KSV wird die Zahlweise</listelem></strichliste><schluss typ="Abs" ct="text">vom KSV mit 250 bewertet.</schluss></liste>',
  ],
  [
    "wrapped closing lines",
    '<schluss typ="Abs" ct="text">Bei der Vorschreibung von Vorkehrungen ist weiters auf die Erfordernisse einer</schluss><schluss typ="Abs" ct="text">zeitgemäßen Land- und Forstwirtschaft Bedacht zu nehmen.</schluss>',
  ],
])(
  "a sentence wrapped across printed lines stays one paragraph: %s",
  (_, body) => {
    expect(bodyParagraphs(body)).toHaveLength(1);
  },
);

it("an abstand before a capitalised line still ends the paragraph", () => {
  expect(
    bodyParagraphs(
      '<absatz typ="erltext" ct="text">Die Genehmigung erfolgt unter dem Vorbehalt der zivilrechtlichen Verfügungsbefugnis</absatz><abstand ct="text"/><absatz typ="erltext" ct="text">Die Auflage wird abgeändert.</absatz>',
    ),
  ).toHaveLength(2);
});

it("a numbered point and a capitalised closing text still open their own paragraphs", () => {
  expect(
    bodyParagraphs(
      '<absatz typ="erltext" ct="text">Die Behörde hat folgende Auflagen vorgeschrieben, die einzuhalten sind:</absatz><absatz typ="erltext" ct="text">5. Die Anlage ist jährlich zu prüfen.</absatz>',
    ),
  ).toHaveLength(2);
  expect(
    bodyParagraphs(
      '<liste><strichliste ebene="1"><listelem ct="text"><symbol stellen="1">-</symbol>Aufgrund eines aktuellen Auszugs des KSV wird die Zahlweise</listelem></strichliste><schluss typ="Abs" ct="text">Die Zahlungen erfolgen fristgerecht.</schluss></liste>',
    ),
  ).toHaveLength(2);
});

describe("Austrian RIS margin numbers (D1)", () => {
  const parseBody = (body: string) =>
    parseRisDecisionXml({
      sourceDocumentId: "doc",
      caseNumber: "1",
      ecli: undefined,
      court: "VwGH",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      xml: `<risdok><nutzdaten><abschnitt>${body}</abschnitt></nutzdaten></risdok>`,
    }).unwrap();

  it("extracts XML N<tab/> margin numbers on real at-ris-vwgh-randnummern.xml and anchors them as n1..n10", async () => {
    const xml = await Bun.file(
      new URL("at-ris-vwgh-randnummern.xml", PARSER_FIXTURES_DIR),
    ).text();
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "JWT_2023070182_20240201L00",
      caseNumber: "Ra 2023/07/0182",
      ecli: "ECLI:AT:VWGH:2024:RA2023070182.L00",
      court: "VwGH",
      decisionDate: "2024-02-01",
      decisionType: "beschluss",
      sourceUrl: undefined,
      xml,
    }).unwrap();

    expect(parsed.textFidelity).toBeUndefined();
    const numbered = parsed.documentAst.blocks.filter(
      (b) => b.type === "paragraph" && b.number !== undefined,
    );
    expect(
      numbered.map((b) => (b.type === "paragraph" ? b.number : undefined)),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(numbered[0]?.plainText).toStartWith(
      "Mit dem nunmehr angefochtenen Erkenntnis",
    );

    const stable = withStableBlockAnchors(parsed.documentAst);
    const stableNumbered = stable.blocks.filter(
      (b) => b.type === "paragraph" && b.number !== undefined,
    );
    expect(stableNumbered.map((b) => b.anchorId)).toEqual([
      "n1",
      "n2",
      "n3",
      "n4",
      "n5",
      "n6",
      "n7",
      "n8",
      "n9",
      "n10",
    ]);
  });

  it("extracts OGH [N] bracketed margin numbers only (ignoring dot-numbered lists)", () => {
    const ogh = parseBody(
      '<ueberschrift>Spruch</ueberschrift><absatz ct="spruch">Die Revision wird zurückgewiesen.</absatz>' +
        "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung"> [1] <tab/><b>Zu den Freisprüchen</b></absatz>' +
        '<absatz ct="rechtlichebeurteilung"><gs sperrweite="18"> [2] </gs><tab/>Zweiter Absatz der Beurteilung.</absatz>' +
        '<absatz ct="rechtlichebeurteilung"> [3] <tab/>Dritter Absatz der Beurteilung.</absatz>',
    );
    expect(ogh.textFidelity).toBeUndefined();
    const stable = withStableBlockAnchors(ogh.documentAst);
    const numbered = stable.blocks.filter(
      (b) => b.type === "paragraph" && b.number !== undefined,
    );
    expect(
      numbered.map((b) => [
        b.type === "paragraph" ? b.number : undefined,
        b.anchorId,
        b.plainText,
      ]),
    ).toEqual([
      [1, "n1", "Zu den Freisprüchen"],
      [2, "n2", "Zweiter Absatz der Beurteilung."],
      [3, "n3", "Dritter Absatz der Beurteilung."],
    ]);

    const dotted = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">1.<tab/>Erster Punkt.</absatz>' +
        '<absatz ct="begruendung">2.<tab/>Zweiter Punkt.</absatz>',
    );
    expect(
      dotted.documentAst.blocks.some(
        (b) => b.type === "paragraph" && b.number !== undefined,
      ),
    ).toBe(false);
  });

  it("refuses margin numbers on gaps or sequences not starting at 1", () => {
    const gapped = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz style="text-indent:-47px;" ct="begruendung">1<tab/>Erster Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">2<tab/>Zweiter Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">4<tab/>Vierter Absatz nach Lücke.</absatz>',
    );
    expect(
      gapped.documentAst.blocks.some(
        (b) => b.type === "paragraph" && b.number !== undefined,
      ),
    ).toBe(false);

    const lateStart = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz style="text-indent:-47px;" ct="begruendung">7<tab/>Siebenter Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">8<tab/>Achter Absatz.</absatz>',
    );
    expect(
      lateStart.documentAst.blocks.some(
        (b) => b.type === "paragraph" && b.number !== undefined,
      ),
    ).toBe(false);
  });

  it("keeps names before a multi-paragraph quotation and gives none from the open mark on", () => {
    const unnumberedWithQuote = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">Das Vorerkenntnis lautet wie folgt:</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">1<tab/>„Erster zitierter Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">2<tab/>Zweiter zitierter Absatz.“</absatz>',
    );
    expect(
      unnumberedWithQuote.documentAst.blocks.some(
        (b) => b.type === "paragraph" && b.number !== undefined,
      ),
    ).toBe(false);

    const numberedWithQuote = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz style="text-indent:-47px;" ct="begruendung">1<tab/>Erster eigener Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">2<tab/>Im Vorerkenntnis heißt es:</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">1<tab/>„Zitierter erster Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">2<tab/>Zitierter zweiter Absatz.“</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">3<tab/>Dritter eigener Absatz.</absatz>',
    );
    const numbered = numberedWithQuote.documentAst.blocks.filter(
      (b) => b.type === "paragraph" && b.number !== undefined,
    );
    expect(
      numbered.map((b) => [
        b.type === "paragraph" ? b.number : undefined,
        b.plainText,
      ]),
    ).toEqual([
      [1, "Erster eigener Absatz."],
      [2, "Im Vorerkenntnis heißt es:"],
    ]);
  });
});

describe("Austrian RIS marked lists (D2)", () => {
  it("preserves listDepth on real at-ris-verg-liste.xml while keeping printed symbols in text", async () => {
    const xml = await Bun.file(
      new URL("at-ris-verg-liste.xml", PARSER_FIXTURES_DIR),
    ).text();
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "VKS_2164_10",
      caseNumber: "VKS-2164/10",
      ecli: undefined,
      court: "VKS Wien",
      decisionDate: "2010-02-18",
      decisionType: "bescheid",
      sourceUrl: undefined,
      xml,
    }).unwrap();

    expect(parsed.textFidelity).toBeUndefined();
    const listBlocks = parsed.documentAst.blocks.filter(
      (b) => b.type === "paragraph" && b.listDepth !== undefined,
    );
    expect(
      listBlocks.map((b) => [
        b.type === "paragraph" ? b.listDepth : undefined,
        b.plainText.slice(0, 20),
      ]),
    ).toEqual([
      [1, "1. Zur Prüfung der v"],
      [1, "2. Folgende einstwei"],
    ]);
  });

  it("tracks nested ebene=1..2 lists and keeps listDepth when a listelem absorbs a lowercase schluss", () => {
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "doc",
      caseNumber: "1",
      ecli: undefined,
      court: "LVwG",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      xml:
        `<risdok><nutzdaten><abschnitt>` +
        `<liste><ziffernliste ebene="1">` +
        `<listelem ct="text"><symbol stellen="2">1.</symbol>von einem Gericht verurteilt worden sind</listelem>` +
        `<literaliste ebene="2">` +
        `<listelem ct="text"><symbol stellen="2">a)</symbol>wegen einer Finanzstraftat</listelem>` +
        `<listelem ct="text"><symbol stellen="2">b)</symbol>wegen einer sonstigen Handlung</listelem>` +
        `</literaliste>` +
        `<listelem ct="text"><symbol stellen="2">2.</symbol>die Verurteilung nicht getilgt</listelem>` +
        `</ziffernliste><schluss typ="Ziff" ct="text">ist.</schluss></liste>` +
        `</abschnitt></nutzdaten></risdok>`,
    }).unwrap();

    expect(parsed.textFidelity).toBeUndefined();
    expect(
      parsed.documentAst.blocks.map((b) => [
        b.type === "paragraph" ? b.listDepth : undefined,
        b.plainText,
      ]),
    ).toEqual([
      [1, "1. von einem Gericht verurteilt worden sind"],
      [2, "a) wegen einer Finanzstraftat"],
      [2, "b) wegen einer sonstigen Handlung"],
      [1, "2. die Verurteilung nicht getilgt ist."],
    ]);
  });

  const depthOfLevel = (
    level: string,
    nested: boolean,
  ): (number | undefined)[] => {
    const list =
      `<literaliste ebene="${level}">` +
      '<listelem ct="text"><symbol stellen="1">a)</symbol>Punkt</listelem>' +
      "</literaliste>";
    const parsed = parseRisDecisionXml({
      sourceDocumentId: "doc",
      caseNumber: "1",
      ecli: undefined,
      court: "LVwG",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      xml: `<risdok><nutzdaten><abschnitt><liste>${
        nested ? `<ziffernliste ebene="1">${list}</ziffernliste>` : list
      }</liste></abschnitt></nutzdaten></risdok>`,
    }).unwrap();
    return parsed.documentAst.blocks.map((b) =>
      b.type === "paragraph" ? b.listDepth : undefined,
    );
  };

  it.each([
    ["1", 1, 1],
    ["2", 2, 2],
    ["5", 4, 4],
    // No level: one deeper than the list around it.
    ["0", 1, 2],
    ["02", 1, 2],
    ["001", 1, 2],
    ["-1", 1, 2],
    [" 2", 1, 2],
    // Too large for a safe integer: as deep as a list goes.
    ["9007199254740993", 4, 4],
    ["9".repeat(360), 4, 4],
  ])("reads the printed list level %j", (level, atRoot, inList) => {
    expect(depthOfLevel(level, false)).toEqual([atRoot]);
    expect(depthOfLevel(level, true)).toEqual([inList]);
  });
});

describe("Austrian RIS tables and emphasis (D3)", () => {
  const parseBody = (body: string) =>
    parseRisDecisionXml({
      sourceDocumentId: "doc",
      caseNumber: "1",
      ecli: undefined,
      court: "BVwG",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      xml: `<risdok><nutzdaten><abschnitt>${body}</abschnitt></nutzdaten></risdok>`,
    }).unwrap();

  it("emits a TableBlock for bordered data tables, maps <em> to italic, and reports no unknown elements", () => {
    const parsed = parseBody(
      '<absatz ct="text">Vor der <em>Tabelle</em>.</absatz>' +
        '<table id="Tabelle1" style="border-collapse:collapse;">' +
        '<tr><td style="border:solid windowtext 0.5pt;"><absatz typ="tabtext" ct="text">Distanz</absatz></td>' +
        '<td style="border:solid windowtext 0.5pt;"><absatz typ="tabtext" ct="text">Preis</absatz></td></tr>' +
        '<tr><td colspan="2" style="border:solid windowtext 0.5pt;"><absatz typ="tabtext" ct="text">10 km – <em>20 EUR</em></absatz></td></tr>' +
        "</table>",
    );

    expect(parsed.unknownElements).toEqual([]);
    expect(parsed.textFidelity).toBeUndefined();
    expect(parsed.layoutTables).toBe(0);
    const first = parsed.documentAst.blocks[0];
    expect(first?.type).toBe("paragraph");
    if (first?.type === "paragraph") {
      expect(first.inlines).toContainEqual({
        type: "italic",
        children: [{ type: "text", text: "Tabelle" }],
      });
    }
    const table = parsed.documentAst.blocks.find((b) => b.type === "table");
    expect(table).toBeDefined();
    if (table?.type === "table") {
      expect(table.rows).toHaveLength(2);
      expect(table.rows[0]?.map((c) => c.plainText)).toEqual([
        "Distanz",
        "Preis",
      ]);
      expect(table.rows[1]?.[0]).toMatchObject({
        colSpan: 2,
        plainText: "10 km – 20 EUR",
      });
    }
  });

  it("keeps borderless layout tables as paragraphs and counts them in layoutTables", () => {
    const parsed = parseBody(
      '<table id="Tabelle1" style="border-collapse:collapse;">' +
        '<tr><td style="padding:0pt;"><absatz typ="tabtext" ct="text">Zahl: LVwG-1/2020</absatz></td>' +
        '<td style="padding:0pt;"><absatz typ="tabtext" ct="text">Bregenz, am 19.02.2020</absatz></td></tr>' +
        "</table>",
    );

    expect(parsed.unknownElements).toEqual([]);
    expect(parsed.textFidelity).toBeUndefined();
    expect(parsed.layoutTables).toBe(1);
    expect(parsed.documentAst.blocks.some((b) => b.type === "table")).toBe(
      false,
    );
    expect(parsed.documentAst.blocks.map((b) => b.plainText)).toEqual([
      "Zahl: LVwG-1/2020",
      "Bregenz, am 19.02.2020",
    ]);
  });

  it("gives no names when an unclosed or mixed-mark quote precedes XML margin numbers", () => {
    const unclosed = parseBody(
      '<absatz ct="text">1<tab/>Der Kläger sagt „unbeendet</absatz>' +
        '<absatz ct="text">2<tab/>Zweiter Absatz.</absatz>' +
        '<absatz ct="text">3<tab/>Dritter Absatz.</absatz>',
    );
    expect(
      unclosed.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const mixedMark = parseBody(
      '<absatz ct="text">1<tab/>Zitat „eröffnet" geschlossen.</absatz>' +
        '<absatz ct="text">2<tab/>Weiter im Text.</absatz>' +
        '<absatz ct="text">3<tab/>„Wörtliches Zitat“ am Beginn.</absatz>',
    );
    expect(
      mixedMark.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("gives no names when a non-sequential XML tab number follows an unclosed quote", () => {
    const parsed = parseBody(
      '<absatz ct="text">1<tab/>Erster Absatz.</absatz>' +
        '<absatz ct="text">2<tab/>Zweiter mit „offenem Zitat</absatz>' +
        '<absatz ct="text">7<tab/>Sprung im offenen Zitat.</absatz>',
    );
    expect(
      parsed.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("never synthesizes a missing [N] number, ignores trailing [1]/[2] notes, and gives no names on jumps or restarts", () => {
    const missingFirst = parseBody(
      "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung">Einleitender Absatz ohne Nummer.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] Zweiter Absatz.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[3] Dritter Absatz.</absatz>',
    );
    expect(
      missingFirst.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const mixedDot = parseBody(
      "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung">[1] Erster Absatz.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] Zweiter Absatz.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">3. Kein Klammerabsatz.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[4] Vierter Absatz.</absatz>',
    );
    expect(
      mixedDot.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const trailingNotes = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">Erster unnummerierter Absatz der Begründung.</absatz>' +
        '<absatz ct="begruendung">Zweiter unnummerierter Absatz der Begründung.</absatz>' +
        '<absatz ct="begruendung">Dritter unnummerierter Absatz der Begründung.</absatz>' +
        '<absatz ct="begruendung">[1] Erste Endnote zur Literatur.</absatz>' +
        '<absatz ct="begruendung">[2] Zweite Endnote zur Literatur.</absatz>',
    );
    expect(
      trailingNotes.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const jumped = parseBody(
      "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung">[1] Eins.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] Zwei.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[3] Drei.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[9] Neun.</absatz>',
    );
    expect(
      jumped.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const restarted = parseBody(
      "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung">[1] Eins.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] Zwei.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[1] Neustart eins.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] Neustart zwei.</absatz>',
    );
    expect(
      restarted.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("never joins a wrapped line into a [N] paragraph or an XML tab-numbered paragraph", () => {
    const bracketWrap = parseBody(
      '<absatz ct="rechtlichebeurteilung">[1] Kurzer Satz ohne Punkt</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] nächster Absatz klein</absatz>',
    );
    expect(bracketWrap.documentAst.blocks).toHaveLength(2);
    expect(
      bracketWrap.documentAst.blocks.map((b) =>
        b.type === "paragraph" ? b.number : undefined,
      ),
    ).toEqual([1, 2]);

    const xmlWrap = parseBody(
      '<absatz ct="begruendung">1<tab/>Kurzer Satz ohne Punkt</absatz>' +
        '<absatz ct="begruendung">2<tab/>nächster Absatz klein</absatz>',
    );
    expect(xmlWrap.documentAst.blocks).toHaveLength(2);
    expect(
      xmlWrap.documentAst.blocks.map((b) =>
        b.type === "paragraph" ? b.number : undefined,
      ),
    ).toEqual([1, 2]);
  });

  it("reads XML tab margin numbers in body sections only and requires words after the tab", () => {
    const headMatter = parseBody(
      '<absatz ct="organ">1<tab/>Oberster Gerichtshof</absatz>' +
        '<absatz ct="organ">2<tab/>Senat</absatz>' +
        '<absatz ct="text">Begründung ohne Nummern.</absatz>',
    );
    expect(
      headMatter.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const emptyAfterTab = parseBody(
      '<absatz ct="begruendung">1<tab/></absatz>' +
        '<absatz ct="begruendung">2<tab/>Zweiter Absatz.</absatz>',
    );
    expect(
      emptyAfterTab.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("does not fall back to [N] bracket numbering after refused XML margin numbers", () => {
    const parsed = parseBody(
      '<absatz ct="begruendung">2<tab/>[1] Erster Absatz.</absatz>' +
        '<absatz ct="begruendung">3<tab/>[2] Zweiter Absatz.</absatz>',
    );
    expect(
      parsed.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("enforces table border, th, 2x2 minimum, thead/tbody, rowspan, header, cell line-break, letter-spacing, and section text", () => {
    const borderless2x2 = parseBody(
      '<table style="border-collapse:collapse;">' +
        '<tr><td><absatz ct="text">A1</absatz></td><td><absatz ct="text">B1</absatz></td></tr>' +
        '<tr><td><absatz ct="text">A2</absatz></td><td><absatz ct="text">B2</absatz></td></tr>' +
        "</table>",
    );
    expect(
      borderless2x2.documentAst.blocks.some((b) => b.type === "table"),
    ).toBe(false);
    expect(borderless2x2.layoutTables).toBe(1);

    const oneRow = parseBody(
      '<table style="border: solid 1px black">' +
        '<tr><td><absatz ct="text">A1</absatz></td><td><absatz ct="text">B1</absatz></td></tr>' +
        "</table>",
    );
    expect(oneRow.documentAst.blocks.some((b) => b.type === "table")).toBe(
      false,
    );

    const oneCol = parseBody(
      '<table style="border: solid 1px black">' +
        '<tr><td><absatz ct="text">A1</absatz></td></tr>' +
        '<tr><td><absatz ct="text">A2</absatz></td></tr>' +
        "</table>",
    );
    expect(oneCol.documentAst.blocks.some((b) => b.type === "table")).toBe(
      false,
    );

    const richTable = parseBody(
      "<table>" +
        '<thead><tr><th><absatz ct="text"><gs sperrweite="18">S p a l t e</gs></absatz></th><th><absatz ct="text">Wert</absatz></th></tr></thead>' +
        '<tbody><tr><td rowspan="2"><absatz ct="text">Zeile 1</absatz><absatz ct="text">Zeile 2</absatz></td><td><absatz ct="text">10</absatz></td></tr>' +
        '<tr><td><absatz ct="text">20</absatz></td></tr></tbody>' +
        "</table>",
    );
    const table = richTable.documentAst.blocks.find((b) => b.type === "table");
    expect(table?.type).toBe("table");
    if (table?.type === "table") {
      expect(table.rows).toHaveLength(3);
      expect(table.rows[0]?.[0]?.header).toBe(true);
      expect(table.rows[0]?.[0]?.plainText).toBe("Spalte");
      expect(table.rows[1]?.[0]?.rowSpan).toBe(2);
      expect(
        table.rows[1]?.[0]?.inlines.some((i) => i.type === "line-break"),
      ).toBe(true);
      expect(richTable.sections["text"]).toContain("Spalte");
    }
  });

  it("derives listDepth from explicit ebene and from nesting without ebene", () => {
    const withEbene = parseBody(
      '<ziffernliste ebene="2"><listelem ct="text">Eintrag mit Ebene</listelem></ziffernliste>',
    );
    const withoutEbene = parseBody(
      '<aufzaehlung><aufzaehlung><listelem ct="text">Verschachtelt</listelem></aufzaehlung></aufzaehlung>',
    );
    const deepNested = parseBody(
      "<aufzaehlung><aufzaehlung><aufzaehlung><aufzaehlung><aufzaehlung>" +
        '<listelem ct="text">Tiefe 5 gekappt auf 4</listelem>' +
        "</aufzaehlung></aufzaehlung></aufzaehlung></aufzaehlung></aufzaehlung>",
    );
    const first = withEbene.documentAst.blocks[0];
    const second = withoutEbene.documentAst.blocks[0];
    const fifth = deepNested.documentAst.blocks[0];
    expect(first?.type === "paragraph" ? first.listDepth : undefined).toBe(2);
    expect(second?.type === "paragraph" ? second.listDepth : undefined).toBe(2);
    expect(fifth?.type === "paragraph" ? fifth.listDepth : undefined).toBe(4);
  });

  it("keeps names before an open cross-block quotation and gives none to later XML numbers", () => {
    const quotedContinuation = parseBody(
      '<absatz ct="begruendung">1<tab/>Eigener erster Absatz.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Eigener zweiter Absatz:</absatz>' +
        '<absatz ct="begruendung">„1<tab/>Zitiert eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zitiert zwei.</absatz>' +
        '<absatz ct="begruendung">3<tab/>Zitiert drei.</absatz>' +
        '<absatz ct="begruendung">4<tab/>Zitiert vier.“</absatz>' +
        '<absatz ct="begruendung">Unnummerierter Schluss.</absatz>',
    );
    expect(
      quotedContinuation.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2]);

    const quotedThenHost = parseBody(
      '<absatz ct="begruendung">1<tab/>Eigener erster Absatz.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Eigener zweiter Absatz:</absatz>' +
        '<absatz ct="begruendung">„1<tab/>Zitiert eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zitiert zwei.</absatz>' +
        '<absatz ct="begruendung">3<tab/>Zitiert drei.“</absatz>' +
        '<absatz ct="begruendung">3<tab/>Eigener dritter Absatz.</absatz>',
    );
    expect(
      quotedThenHost.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2]);

    const closedByTypographic = parseBody(
      '<absatz ct="begruendung">1<tab/>Eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zwei:</absatz>' +
        '<absatz ct="begruendung">„3<tab/>Zitiert drei.</absatz>' +
        '<absatz ct="begruendung">4<tab/>Zitiert vier.”</absatz>' +
        '<absatz ct="begruendung">3<tab/>Eigener dritter Absatz.</absatz>',
    );
    expect(
      closedByTypographic.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2]);

    const closedByStraight = parseBody(
      '<absatz ct="begruendung">1<tab/>Eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zwei:</absatz>' +
        '<absatz ct="begruendung">„3<tab/>Zitiert drei.</absatz>' +
        '<absatz ct="begruendung">4<tab/>Zitiert vier."</absatz>' +
        '<absatz ct="begruendung">3<tab/>Eigener dritter Absatz.</absatz>',
    );
    expect(
      closedByStraight.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2]);
  });

  it("ignores quoted [N] runs, refuses endnotes after 1+ unnumbered paragraphs, and enforces [N] role/empty/wrap/fallback guards", () => {
    const quotedBrackets = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">Das Gericht führte aus: „Zitat:</absatz>' +
        '<absatz ct="begruendung">[1] Erster zitierter Absatz.</absatz>' +
        '<absatz ct="begruendung">[2] Zweiter zitierter Absatz.“</absatz>',
    );
    expect(
      quotedBrackets.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const endnotesAfterOne = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">Ein einzelner unnummerierter Begründungsabsatz.</absatz>' +
        '<absatz ct="begruendung">[1] Erste Fußnote.</absatz>' +
        '<absatz ct="begruendung">[2] Zweite Fußnote.</absatz>',
    );
    expect(
      endnotesAfterOne.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const inClosing = parseBody(
      '<absatz ct="text">Rechtsmittelbelehrung:</absatz>' +
        '<absatz ct="text">[1] Gegen dieses Erkenntnis steht Beschwerde offen.</absatz>' +
        '<absatz ct="text">[2] Die Frist beträgt sechs Wochen.</absatz>',
    );
    expect(
      inClosing.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const emptyBracket = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">[1] </absatz>' +
        '<absatz ct="begruendung">[2] Text nach leerer Klammer.</absatz>',
    );
    expect(
      emptyBracket.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    // Realistic long line (> 50 chars) before [2] lowercase must NOT merge
    const longWrapBracket = parseBody(
      "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung">[1] Der Oberste Gerichtshof hat in ständiger Rechtsprechung festgehalten dass</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] dieser Grundsatz auch hier gilt.</absatz>',
    );
    expect(
      longWrapBracket.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2]);

    // Refused XML numbers prevent fallback to separate [1]/[2] paragraphs
    const refusedXmlBlocksBracket = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">2<tab/>XML ohne Eins.</absatz>' +
        '<absatz ct="begruendung">[1] Erster Klammerabsatz.</absatz>' +
        '<absatz ct="begruendung">[2] Zweiter Klammerabsatz.</absatz>',
    );
    expect(
      refusedXmlBlocksBracket.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("ignores layout-table tab numbers, requires visible body words after tab, reads 10-19 spans, tfoot, and falls back on loose tr/tbody/late caption", () => {
    const layoutTab = parseBody(
      '<absatz ct="begruendung">1<tab/>Eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zwei.</absatz>' +
        '<table><tr><td><absatz ct="begruendung">3<tab/>EUR 100</absatz></td></tr></table>',
    );
    expect(
      layoutTab.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2]);

    const emptyAfterTab = parseBody(
      '<absatz ct="begruendung">1<tab/><b></b><br/></absatz>' +
        '<absatz ct="begruendung">2<tab/>Zweiter Absatz.</absatz>',
    );
    expect(emptyAfterTab.textFidelity).toBeUndefined();
    expect(
      emptyAfterTab.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);

    const span12AndTfoot = parseBody(
      "<table>" +
        '<tbody><tr><th colspan="12"><absatz ct="text">Breite Zelle</absatz></th><th><absatz ct="text">B</absatz></th></tr></tbody>' +
        '<tfoot><tr><td><absatz ct="text">Fuß 1</absatz></td><td><absatz ct="text">Fuß 2</absatz></td></tr></tfoot>' +
        "</table>",
    );
    const tbl = span12AndTfoot.documentAst.blocks.find(
      (b) => b.type === "table",
    );
    expect(tbl?.type).toBe("table");
    if (tbl?.type === "table") {
      expect(tbl.rows).toHaveLength(2);
      expect(tbl.rows[0]?.[0]?.colSpan).toBe(12);
    }

    for (const looseXml of [
      '<table style="border: solid 1px black"><tbody><tr><td>A</td><td>B</td></tr>Loser Text<tr><td>C</td><td>D</td></tr></tbody></table>',
      '<table style="border: solid 1px black"><tr><td>A</td>Loser Text<td>B</td></tr><tr><td>C</td><td>D</td></tr></table>',
      '<table style="border: solid 1px black"><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr><caption>Späte Überschrift</caption></table>',
      '<table style="border: solid 1px black"><tr></tr><tr><td>A</td><td>B</td></tr></table>',
    ]) {
      const parsed = parseBody(looseXml);
      expect(parsed.textFidelity).toBeUndefined();
      expect(parsed.documentAst.blocks.some((b) => b.type === "table")).toBe(
        false,
      );
    }
  });

  describe("quotation, label, layout-table, and ruling-table margin shapes", () => {
    const numbersOf = (body: string) => {
      const parsed = parseBody(body);
      expect(parsed.textFidelity).toBeUndefined();
      return parsed.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      );
    };

    const p = (text: string, ct = "begruendung") =>
      `<absatz ct="${ct}">${text}</absatz>`;

    const borderedTable = (cellA: string, cellB = "Wert") =>
      '<table style="border: solid 1px black">' +
      `<tr><td><absatz ct="text">${cellA}</absatz></td><td><absatz ct="text">${cellB}</absatz></td></tr>` +
      '<tr><td><absatz ct="text">Zelle C</absatz></td><td><absatz ct="text">Zelle D</absatz></td></tr>' +
      "</table>";

    it.each([
      [
        "tab: odd straight-sign quotation keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p('"Zitat:') +
          p("3<tab/>Fremd eins.") +
          p('4<tab/>Fremd zwei."') +
          p("Schluss ohne Nummer."),
        [1, 2],
      ],
      [
        "tab: straight-sign unclosed quotation keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p('"Zitat:') +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei."),
        [1, 2],
      ],
      [
        "tab: open „ in block 2 drops from 2 on (single prefix stays unnumbered)",
        p("1<tab/>Eins.") +
          p("2<tab/>Offenes „Wort.") +
          p('"Aus einem Urteil:') +
          p("3<tab/>Fremd.") +
          p('4<tab/>Ende."'),
        [],
      ],
      [
        "tab: open straight quote in block 2 drops from 2 on",
        p("1<tab/>Eins.") +
          p('2<tab/>Offenes "Wort.') +
          p('"Aus einem Urteil:') +
          p("3<tab/>Fremd.") +
          p('4<tab/>Ende."'),
        [],
      ],
      [
        "tab: unclosed straight outer quote with nested „ opener keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p('"Aus einem Urteil:') +
          p("„Begründung:") +
          p("3<tab/>Fremd.") +
          p("4<tab/>Ende."),
        [1, 2],
      ],
      [
        "tab: French guillemets «...» across blocks keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("«Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.»"),
        [1, 2],
      ],
      [
        "tab: German guillemets »...« across blocks keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("»Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.«"),
        [1, 2],
      ],
      [
        "tab: German single quotes ‚...‘ across blocks keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("‚Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.‘"),
        [1, 2],
      ],
      [
        "tab: broken „ in own 1 then inner „3 ... 4“ gives no names",
        p("1<tab/>Offenes „Zitat ohne Schluss.") +
          p("2<tab/>Zweiter eigener Absatz.") +
          p("„Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.“"),
        [],
      ],
      [
        "tab: host 3 opening a cross-block quote at text start keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("3<tab/>„Die Partei.") +
          p("Sie hat Recht.“"),
        [1, 2],
      ],
      [
        "tab: host 3 opening a cross-block quote in its middle keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("3<tab/>Es heißt: „Satz A.") +
          p("Satz B.“"),
        [1, 2],
      ],
      [
        "tab: host 3 opening a cross-block quote before host 4 keeps prior names",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("3<tab/>Es heißt: „Satz A.") +
          p("Satz B.“") +
          p("4<tab/>Vierter eigener Absatz."),
        [1, 2],
      ],
      [
        "tab: own paragraph that is one whole same-block quotation keeps 1..3",
        p("1<tab/>Eins.") + p("2<tab/>Zwei.") + p("3<tab/>„Satz.“"),
        [1, 2, 3],
      ],
      [
        'tab: balanced straight "word" inside own paragraph keeps 1..3',
        p("1<tab/>Eins.") + p("2<tab/>Zwei.") + p('3<tab/>Mit "Wort" im Satz.'),
        [1, 2, 3],
      ],
      [
        "bracket: odd straight-sign quotation keeps prior names",
        p("Begründung:") +
          p("[1] Eins.") +
          p("[2] Zwei.") +
          p('"Zitat:') +
          p("[3] Fremd eins.") +
          p('[4] Fremd zwei."'),
        [1, 2],
      ],
      [
        "bracket: straight-sign unclosed quotation keeps prior names",
        p("Begründung:") +
          p("[1] Eins.") +
          p("[2] Zwei.") +
          p('"Zitat:') +
          p("[3] Fremd eins.") +
          p("[4] Fremd zwei."),
        [1, 2],
      ],
      [
        "bracket: host [3] opening a cross-block quote keeps prior names",
        p("Begründung:") +
          p("[1] Eins.") +
          p("[2] Zwei.") +
          p("[3] Es heißt: „Satz A.") +
          p("Satz B.“"),
        [1, 2],
      ],
      [
        "bracket: closed reasons heading list allows Gründe:, Begründung:, Entscheidungsgründe:",
        p("Gründe:") + p("[1] Eins.") + p("[2] Zwei."),
        [1, 2],
      ],
      [
        "bracket: Zitat: before [1], [2] is refused",
        p("Zitat:") + p("[1] Fremd A.") + p("[2] Fremd B."),
        [],
      ],
      [
        "bracket: Anmerkungen: before [1], [2] is refused",
        p("Anmerkungen:") + p("[1] Fußnote A.") + p("[2] Fußnote B."),
        [],
      ],
      [
        "bracket: borderless layout table with [1] EUR, [2] CHF stays text",
        `<table><tr><td>${p("[1] EUR")}</td></tr><tr><td>${p("[2] CHF")}</td></tr></table>`,
        [],
      ],
      [
        "bracket: empty [1] body with whitespace only is not numbered",
        p("Begründung:") + p("[1]    ") + p("[2] Zweiter Absatz."),
        [],
      ],
      [
        "tab: heading opening a quotation keeps prior names",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          "<ueberschrift>„Auszug:</ueberschrift>",
          p("3<tab/>Fremd."),
          p("4<tab/>Ende."),
          p("“"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: heading opening a quotation keeps prior names",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          "<ueberschrift>„Auszug:</ueberschrift>",
          p("[3] Fremd."),
          p("[4] Ende."),
          p("“"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: nested guillemets «...» with inner »...« keeps prior names",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("«Das Urteil lautet:"),
          p("»Begründung:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: nested guillemets «...» with inner »...« keeps prior names",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("«Das Urteil lautet:"),
          p("»Begründung:"),
          p("[3] Fremd."),
          p("[4] Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: reversed nested guillemets »...« with inner «...» keeps prior names",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("»Das Urteil lautet:"),
          p("«Begründung:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.»"),
          p("Schluss.«"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: reversed nested guillemets »...« with inner «...» keeps prior names",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("»Das Urteil lautet:"),
          p("«Begründung:"),
          p("[3] Fremd."),
          p("[4] Ende.»"),
          p("Schluss.«"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: host 3 opening an excerpt before quoted 1, 2 keeps prior names",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("3<tab/>„Auszug:"),
          p("1<tab/>Fremd."),
          p("2<tab/>Ende.“"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: host [3] opening an excerpt before quoted [1], [2] keeps prior names",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("[3] „Auszug:"),
          p("[1] Fremd."),
          p("[2] Ende.“"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: mid-line opener that never closes at EOF keeps prior names",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("3<tab/>Die Partei sagt „Hallo."),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: mid-line opener that never closes at EOF keeps prior names",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("[3] Die Partei sagt „Hallo."),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: nested guillemets with section sign after inner opener",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("«Das Urteil lautet:"),
          p("»§ 5 lautet:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: nested guillemets with section sign after inner opener",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("«Das Urteil lautet:"),
          p("»§ 5 lautet:"),
          p("[3] Fremd."),
          p("[4] Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: reversed nested guillemets with heading inner opener »§ 5.",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("«Das Urteil lautet:"),
          "<ueberschrift>»§ 5.</ueberschrift>",
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: reversed nested guillemets with heading inner opener »§ 5.",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("«Das Urteil lautet:"),
          "<ueberschrift>»§ 5.</ueberschrift>",
          p("[3] Fremd."),
          p("[4] Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: nested guillemets with digit, bracket, ellipsis, quote, or space after inner opener",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("»Urteil: («§ 5) «12 «... «„A“ « 5"),
          p("3<tab/>Fremd."),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: nested guillemets with digit, bracket, ellipsis, quote, or space after inner opener",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("»Urteil: («§ 5) «12 «... «„A“ « 5"),
          p("[3] Fremd."),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: apostrophe in later paragraph does not close open ‚",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("‚Auszug:"),
          p("Hans’ Auto."),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.’"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: apostrophe in later paragraph does not close open ‚",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("‚Auszug:"),
          p("Hans’ Auto."),
          p("[3] Fremd."),
          p("[4] Ende.’"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: apostrophe in later paragraph with trailing single closer paragraph",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("‚Auszug:"),
          p("Hans’ Auto."),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende."),
          p("‘"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: apostrophe in later paragraph with trailing single closer paragraph",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("‚Auszug:"),
          p("Hans’ Auto."),
          p("[3] Fremd."),
          p("[4] Ende."),
          p("‘"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: valid apostrophes between letters and after s/x/z keep all names",
        [
          p("1<tab/>Eins mit geht’s und it's."),
          p(
            "2<tab/>Hans’ Auto, Max' Haus, Fritz’ Hund, ‚Werk‘ und „Hans’ Werk“.",
          ),
          p("3<tab/>Drei mit „wie geht’s“."),
        ].join(""),
        [1, 2, 3],
      ],
      [
        "bracket: valid apostrophes between letters and after s/x/z keep all names",
        [
          p("Begründung:"),
          p("[1] Eins mit geht’s und it's."),
          p("[2] Hans’ Auto, Max' Haus, Fritz’ Hund, ‚Werk‘ und „Hans’ Werk“."),
          p("[3] Drei mit „wie geht’s“."),
        ].join(""),
        [1, 2, 3],
      ],
      [
        "tab: bordered table cell opening „ quotation stops later numbering",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          borderedTable("„Auszug:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende."),
          p("“"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: bordered table cell opening „ quotation stops later numbering",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          borderedTable("„Auszug:"),
          p("[3] Fremd."),
          p("[4] Ende."),
          p("“"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: bordered table cell with unclosed straight quote stops later numbering",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          borderedTable('"Auszug:'),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende."),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: bordered table cell with unclosed straight quote stops later numbering",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          borderedTable('"Auszug:'),
          p("[3] Fremd."),
          p("[4] Ende."),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: quotation split across two cells of one bordered table counts as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          borderedTable("„Auszug:", "Ende.“"),
          p("3<tab/>Drei."),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: quotation split across two cells of one bordered table counts as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          borderedTable("„Auszug:", "Ende.“"),
          p("[3] Drei."),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: two straight openers in one paragraph count as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p('"Aus dem Urteil "X:'),
          p("3<tab/>Fremd."),
          p('4<tab/>Ende.""'),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: two straight openers in one paragraph count as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p('"Aus dem Urteil "X:'),
          p("[3] Fremd."),
          p('[4] Ende.""'),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: single straight quotes across blocks count as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("'Auszug:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.'"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: single straight quotes across blocks count as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("'Auszug:"),
          p("[3] Fremd."),
          p("[4] Ende.'"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: single guillemets ‹...› across blocks count as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("‹Auszug:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.›"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: single guillemets ‹...› across blocks count as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("‹Auszug:"),
          p("[3] Fremd."),
          p("[4] Ende.›"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: reversed single guillemets ›...‹ across blocks count as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("›Auszug:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.‹"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: reversed single guillemets ›...‹ across blocks count as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("›Auszug:"),
          p("[3] Fremd."),
          p("[4] Ende.‹"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: right single quotes ’...’ across blocks count as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("’Auszug:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.’"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: right single quotes ’...’ across blocks count as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("’Auszug:"),
          p("[3] Fremd."),
          p("[4] Ende.’"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: typed double quotes ,,...'' across blocks count as open",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p(",,Auszug:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.''"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: typed double quotes ,,...'' across blocks count as open",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p(",,Auszug:"),
          p("[3] Fremd."),
          p("[4] Ende.''"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: host 3 opening „Auszug: before continuing 4, 5 keeps 1..2",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("3<tab/>„Auszug:"),
          p("4<tab/>Fremd."),
          p("5<tab/>Ende.“"),
        ].join(""),
        [1, 2],
      ],
      [
        "bracket: host [3] opening „Auszug: before continuing [4], [5] keeps 1..2",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("[3] „Auszug:"),
          p("[4] Fremd."),
          p("[5] Ende.“"),
        ].join(""),
        [1, 2],
      ],
      [
        "tab: closed same-block pairs of every listed style keep all names",
        [
          p('1<tab/>„A“ „B” “C” "D" ("E") «F» »G« ‹H› ›I‹.'),
          p("2<tab/>‚J‘ ,,N'' und „O ‚P‘ Q“ – \"R\"."),
          borderedTable("„Zelle“", "«Zelle»"),
          p("3<tab/>Drei."),
        ].join(""),
        [1, 2, 3],
      ],
      [
        "bracket: closed same-block pairs of every listed style keep all names",
        [
          p("Begründung:"),
          p('[1] „A“ „B” “C” "D" ("E") «F» »G« ‹H› ›I‹.'),
          p("[2] ‚J‘ ,,N'' und „O ‚P‘ Q“ – \"R\"."),
          borderedTable("„Zelle“", "«Zelle»"),
          p("[3] Drei."),
        ].join(""),
        [1, 2, 3],
      ],
    ])("%s", (_name, body, expectedNumbers) => {
      expect(numbersOf(body)).toEqual(expectedNumbers);
    });

    // The true closing mark stands after the numbers, so every number below is
    // quoted; the sign inside the opening block only looks like that mark.
    const LOOKALIKE_CLOSERS = [
      ["‚Das ist Hans’ Wagen:", "‘"],
      ["‚Auszug: Hans’ Auto wurde verkauft.", "‘"],
      ["'Auszug: Hans' Auto wurde verkauft.", "'"],
      ["‘Auszug: Hans’ Auto wurde verkauft.", "’"],
      ["'The parties' rights include:", "'"],
      ["‚Es war der Müllers’ Haus.", "‘"],
      ["‘Ich hab’ gesagt:", "’"],
      ["‚Ich hab’ es gesehen:", "‘"],
      ["‚O’Neil erklärt:", "‘"],
      ["‚Der Ort liegt auf 48° 12’ Nord:", "‘"],
      ["'Die Frist von 5' gilt:", "'"],
      ['"Der 15" Bildschirm zeigt:', '"'],
      ['"Das Rohr misst 5" im Durchmesser:', '"'],
      ['"Der Winkel von 48°" gilt:', '"'],
      ["„Das Rohr misst 5” im Durchmesser:", "“"],
      ["“Das Rohr misst 5” im Durchmesser:", "”"],
      [",,Die Pause dauerte 30'' lang:", "''"],
      ['"Kosten 5€" laut Liste:', '"'],
      ['"Kosten 5%" laut Liste:', '"'],
      ['"Auszug –"Begriff: der Kläger', '"'],
      ['"Auszug."Begriff: der Kläger', '"'],
      ["„Auszug –“[...] Begriff: der Kläger", "“"],
      ["„Auszug (“[...] Begriff: der Kläger", "“"],
      ["»Auszug: « Begriff: der Kläger", "«"],
      ["„Auszug.“Begriff: der Kläger", "“"],
    ] as const;

    it.each(LOOKALIKE_CLOSERS)(
      "names no quoted number after the look-alike closer in %s",
      (opening, closer) => {
        for (const number of [
          (n: number) => `${String(n)}<tab/>`,
          (n: number) => `[${String(n)}] `,
        ]) {
          for (const open of [
            p(opening),
            `<ueberschrift>${opening}</ueberschrift>`,
            borderedTable(opening),
          ]) {
            const numbers = numbersOf(
              [
                "<ueberschrift>Begründung</ueberschrift>",
                p(`${number(1)}Eins.`),
                p(`${number(2)}Zwei.`),
                open,
                p(`${number(3)}Fremd.`),
                p(`${number(4)}Ende.`),
                p(`Schluss.${closer}`),
              ].join(""),
            );
            expect(numbers).toEqual([1, 2]);
          }
        }
      },
    );

    it.each([
      ["paragraphs", '„Erster</absatz><absatz ct="text">Zweiter.“'],
      ["lines", "„Erster<br/>Zweiter.“"],
    ])("pairs no marks across two %s of a table cell", (_name, cell) => {
      const numbers = numbersOf(
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          borderedTable(cell),
          p("3<tab/>Fremd."),
        ].join(""),
      );
      expect(numbers).toEqual([1, 2]);
    });

    it.each([0, 1, 2, 3])("reads table cell %i for an open mark", (open) => {
      const cells = ["A", "B", "C", "D"].map((text, index) =>
        index === open ? `„${text}` : text,
      );
      const row = (from: number) =>
        `<tr>${cells
          .slice(from, from + 2)
          .map((text) => `<td><absatz ct="text">${text}</absatz></td>`)
          .join("")}</tr>`;
      const numbers = numbersOf(
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          `<table style="border: solid 1px black">${row(0)}${row(2)}</table>`,
          p("3<tab/>Drei."),
        ].join(""),
      );
      expect(numbers).toEqual([1, 2]);
    });

    it.each([
      ["a pair that crosses another", "„A ‚B“ C‘ D"],
      ["an apostrophe inside single marks", "mit ‚wie geht’s‘ und mehr"],
      ["an inner opener that never closes", "„A «B“ C“ D"],
      ["two stray closers after words", 'Rohr" und Wort" weiter'],
    ])("treats %s as open", (_name, text) => {
      expect(
        numbersOf(
          p("1<tab/>Eins.") + p("2<tab/>Zwei.") + p(text) + p("3<tab/>Drei."),
        ),
      ).toEqual([1, 2]);
    });

    it.each([
      ["tab", (n: number) => `${String(n)}<tab/>`],
      ["bracket", (n: number) => `[${String(n)}] `],
    ])(
      "resolves a citation of paragraph 30 after an open quotation to no paragraph (%s)",
      (_name, number) => {
        const paragraphs = Array.from({ length: 40 }, (_, index) =>
          p(`${number(index + 1)}Absatz ${String(index + 1)}.`),
        );
        const ast = withStableBlockAnchors(
          parseBody(
            [
              "<ueberschrift>Begründung</ueberschrift>",
              ...paragraphs.slice(0, 24),
              p("„Begriffsbestimmungen"),
              ...paragraphs.slice(24),
              p("Schluss.“"),
            ].join(""),
          ).documentAst,
        );
        expect(
          resolveDecisionParagraphRange(ast, { from: 30, to: 30 }),
        ).toEqual({ type: "not-found", missing: [30] });
        expect(
          resolveDecisionParagraphRange(ast, { from: 24, to: 24 }),
        ).toEqual({ type: "found", anchorIds: ["n24"], firstAnchorId: "n24" });
      },
    );

    it("reads the text of an image block for an open mark", () => {
      expect(
        findFirstOpenQuoteBlock([
          {
            id: "b1",
            anchorId: "i-1",
            type: "image",
            src: "a.png",
            plainText: "„Bild",
          },
        ]),
      ).toBe(0);
    });

    it.each([
      ["1", undefined],
      ["2", 2],
      ["02", 2],
      ["0", undefined],
      ["9007199254740993", undefined],
      ["9".repeat(360), undefined],
    ])("reads the printed cell span %j", (span, expected) => {
      const parsed = parseBody(
        '<table style="border: solid 1px black">' +
          `<tr><td colspan="${span}" rowspan="${span}"><absatz ct="text">A</absatz></td><td><absatz ct="text">B</absatz></td></tr>` +
          '<tr><td><absatz ct="text">C</absatz></td><td><absatz ct="text">D</absatz></td></tr>' +
          "</table>",
      );
      const table = parsed.documentAst.blocks.find((b) => b.type === "table");
      const cell = table?.type === "table" ? table.rows[0]?.[0] : undefined;
      expect(cell?.plainText).toBe("A");
      expect(cell?.colSpan).toBe(expected);
      expect(cell?.rowSpan).toBe(expected);
    });

    it("reads a printed number of at most four digits as a margin number", () => {
      expect(parseBody(p("9999<tab/>Satz.")).unnamedMarginNumbers).toEqual({
        reason: "sequence",
        paragraphs: 1,
      });
      expect(
        parseBody(p("10000<tab/>Satz.")).unnamedMarginNumbers,
      ).toBeUndefined();
    });

    it("keeps picture count at 1 on layout-table fallback after reading cell", () => {
      const parsed = parseBody(
        '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="text">Bild: <binary><src>a.png</src></binary></absatz></td></tr>' +
          '<tr><td><absatz ct="text">Nur eine Spalte.</absatz></td></tr>' +
          "</table>",
      );
      expect(parsed.layoutTables).toBe(1);
      expect(parsed.embeddedFiles).toEqual([{ src: "a.png" }]);
    });

    it("handles standalone ct=spruch grid, letterhead under Spruch, bodyStarted on holding table, and LVwG table-only ruling", () => {
      // Standalone 2x2 bordered grid with ct="spruch" and no heading -> ruling
      const standaloneSpruch = parseBody(
        '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="spruch">Spalte 1</absatz></td><td><absatz ct="spruch">Spalte 2</absatz></td></tr>' +
          '<tr><td><absatz ct="spruch">Wert 1</absatz></td><td><absatz ct="spruch">Wert 2</absatz></td></tr>' +
          "</table>" +
          '<absatz ct="norm">§ 1 AVG</absatz>',
      );
      const spruchTable = standaloneSpruch.documentAst.blocks.find(
        (b) => b.type === "table",
      );
      expect(spruchTable?.type === "table" ? spruchTable.role : undefined).toBe(
        "holding",
      );
      // Holding table sets bodyStarted, so subsequent apparatus becomes publisher-note
      const afterSpruch = standaloneSpruch.documentAst.blocks.find(
        (b) => b.type === "paragraph" && b.plainText.includes("§ 1 AVG"),
      );
      expect(
        afterSpruch?.type === "paragraph" ? afterSpruch.role : undefined,
      ).toBe("publisher-note");

      // Letterhead table (ct="kopf") directly under Spruch heading never gets role="holding"
      const kopfUnderSpruch = parseBody(
        "<ueberschrift>Spruch</ueberschrift>" +
          '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="kopf">Gericht</absatz></td><td><absatz ct="kopf">Datum</absatz></td></tr>' +
          '<tr><td><absatz ct="kopf">LVwG</absatz></td><td><absatz ct="kopf">01.01.2025</absatz></td></tr>' +
          "</table>",
      );
      const kopfTable = kopfUnderSpruch.documentAst.blocks.find(
        (b) => b.type === "table",
      );
      expect(
        kopfTable?.type === "table" ? kopfTable.role : undefined,
      ).toBeUndefined();

      // Letterhead table before head does NOT set bodyStarted (apparatus stays apparatus)
      const kopfBeforeApparatus = parseBody(
        '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="kopf">Gericht</absatz></td><td><absatz ct="kopf">Datum</absatz></td></tr>' +
          '<tr><td><absatz ct="kopf">LVwG</absatz></td><td><absatz ct="kopf">01.01.2025</absatz></td></tr>' +
          "</table>" +
          '<absatz ct="norm">§ 1 AVG</absatz>',
      );
      const appBeforeBody = kopfBeforeApparatus.documentAst.blocks.find(
        (b) => b.type === "paragraph" && b.plainText.includes("§ 1 AVG"),
      );
      expect(
        appBeforeBody?.type === "paragraph" ? appBeforeBody.role : undefined,
      ).toBe("apparatus");

      // Table-only ruling after an LVwG bench recital followed by Begründung
      const lvwgTableRuling = parseBody(
        '<absatz ct="text">Das Landesverwaltungsgericht Oberösterreich hat durch seinen Richter Dr. Muster zu Recht erkannt:</absatz>' +
          '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="text">Punkt</absatz></td><td><absatz ct="text">Betrag</absatz></td></tr>' +
          '<tr><td><absatz ct="text">I.</absatz></td><td><absatz ct="text">EUR 100</absatz></td></tr>' +
          "</table>" +
          "<ueberschrift>Begründung</ueberschrift>" +
          '<absatz ct="text">Die Beschwerde ist begründet.</absatz>',
      );
      const lvwgTable = lvwgTableRuling.documentAst.blocks.find(
        (b) => b.type === "table",
      );
      expect(lvwgTable?.type === "table" ? lvwgTable.role : undefined).toBe(
        "holding",
      );

      // Spruch heading directly above a ct="text" bordered table with no following paragraph
      const spruchHeadingTextTable = parseBody(
        "<ueberschrift>Spruch</ueberschrift>" +
          '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="text">Spalte 1</absatz></td><td><absatz ct="text">Spalte 2</absatz></td></tr>' +
          '<tr><td><absatz ct="text">Wert 1</absatz></td><td><absatz ct="text">Wert 2</absatz></td></tr>' +
          "</table>",
      );
      const spruchHeadingTable = spruchHeadingTextTable.documentAst.blocks.find(
        (b) => b.type === "table",
      );
      expect(
        spruchHeadingTable?.type === "table"
          ? spruchHeadingTable.role
          : undefined,
      ).toBe("holding");
    });

    it("property: a number inside or after an open quotation never has a name", async () => {
      const CLOSED_MARKS = [
        "„",
        "“",
        "”",
        '"',
        "«",
        "»",
        "‹",
        "›",
        "‚",
        "‘",
        "’",
        "'",
        ",,",
        "''",
      ] as const;

      const CLEAN_INLINE_SNIPPETS = [
        "ohne Zeichen",
        "mit „Wort“",
        "mit „Wort”",
        "mit “Wort”",
        'mit "Wort"',
        'mit ("Wort")',
        "mit «Wort»",
        "mit »Wort«",
        "mit ‹Wort›",
        "mit ›Wort‹",
        "mit ‚Wort‘",
        'mit – "Wort."',
        "mit ,,Wort''",
        "mit „A ‚B‘ C“",
        "mit geht’s und it's",
        "mit Hans’ Auto und Max' Haus und Fritz’ Hund",
        "mit „Hans’ Auto“ und ‚Wort‘",
      ] as const;

      const CLOSING_PARTNER: Partial<
        Record<(typeof CLOSED_MARKS)[number], string>
      > = {
        "„": "“",
        "“": "”",
        '"': '"',
        "«": "»",
        "»": "«",
        "‹": "›",
        "›": "‹",
        "‚": "‘",
        "‘": "’",
        "'": "'",
        ",,": "''",
      };

      // Signs that are no closing mark, inside a quotation still open. The
      // generator puts the true closing mark after the numbers.
      const LOOKALIKE_SNIPPETS = [
        "Hans’ Auto",
        "Hans' Auto",
        "der Müllers’ Haus",
        "ich hab’ es",
        "ich hab' es",
        "O’Neil und it's",
        '5" Rohr',
        "5” Rohr",
        "5'' Rohr",
        "12’ Nord",
        "12' Nord",
        '5€" laut Liste',
        "5€” laut Liste",
        "5€'' laut Liste",
        '48°" Nord',
        '–"Begriff',
        "–“[...] Begriff",
        '."Begriff',
        ".“Begriff",
        "„Wort“ und «Wort»",
      ] as const;

      const BLOCK_KINDS = [
        "paragraph",
        "heading",
        "bordered-table-cell",
        "two-paragraph-cell",
        "layout-table-cell",
        "list-item",
        "note",
      ] as const;

      type BlockKind = (typeof BLOCK_KINDS)[number];

      const BLOCK_RENDERERS = {
        paragraph: (text: string) => p(text),
        heading: (text: string) => `<ueberschrift>${text}</ueberschrift>`,
        "bordered-table-cell": (text: string) =>
          '<table style="border: solid 1px black">' +
          '<tr><td><absatz ct="text">Wert</absatz></td><td><absatz ct="text">Wert</absatz></td></tr>' +
          `<tr><td><absatz ct="text">Wert</absatz></td><td><absatz ct="text">${text}</absatz></td></tr>` +
          "</table>",
        "two-paragraph-cell": (text: string) =>
          borderedTable(`Wert</absatz><absatz ct="text">${text}`),
        "layout-table-cell": (text: string) =>
          `<table><tr><td><absatz ct="text">${text}</absatz></td></tr></table>`,
        "list-item": (text: string) =>
          `<liste><strichliste ebene="1"><listelem ct="begruendung"><symbol stellen="1">-</symbol>${text}</listelem></strichliste></liste>`,
        note: (text: string) => p(text, "norm"),
      } as const satisfies Record<BlockKind, (text: string) => string>;

      const renderBlock = (kind: BlockKind, text: string): string =>
        BLOCK_RENDERERS[kind](text);

      const OPENING_MARKS = CLOSED_MARKS.filter(
        (mark) => CLOSING_PARTNER[mark] !== undefined,
      );

      const openPayloadArb = fc.oneof(
        {
          weight: 5,
          arbitrary: fc.record({
            kind: fc.constant("single-mark" as const),
            mark: fc.constantFrom(...CLOSED_MARKS),
            closeInLaterBlock: fc.boolean(),
          }),
        },
        {
          weight: 8,
          arbitrary: fc.record({
            kind: fc.constant("lookalike-closers" as const),
            mark: fc.constantFrom(...OPENING_MARKS),
            lookalikes: fc.array(fc.constantFrom(...LOOKALIKE_SNIPPETS), {
              minLength: 1,
              maxLength: 3,
            }),
            closeInLaterBlock: fc.boolean(),
          }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant("split-in-cell" as const),
            mark: fc.constantFrom(...OPENING_MARKS),
          }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant("two-straight-openers" as const),
            straight: fc.constantFrom('"' as const, "'" as const),
            closeInLaterBlock: fc.boolean(),
          }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant("closer-then-opener" as const),
            text: fc.constantFrom(
              'Ende." Und "Auszug:',
              "Ende.' Und 'Auszug:",
              "Ende.» Und «Auszug:",
            ),
          }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant("bad-nesting-or-mix" as const),
            text: fc.constantFrom(
              "„A ‚B“ C‘",
              "„A «B“ C“",
              '„A"',
              "‚A“",
              "«A ›B» C‹",
              'Rohr" und Wort" weiter',
            ),
          }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant("non-apostrophe" as const),
            text: fc.constantFrom("Auto’.", "’s geht.", "‚Hans’ Auto‘"),
          }),
        },
      );

      await assertProperty(
        "at-ris-quotation-margin-safety",
        fc.property(
          fc.record({
            mode: fc.constantFrom("tab" as const, "bracket" as const),
            leadHost: fc.integer({ min: 2, max: 3 }),
            cleanSnippets: fc.array(fc.constantFrom(...CLEAN_INLINE_SNIPPETS), {
              minLength: 2,
              maxLength: 3,
            }),
            blockKind: fc.constantFrom(...BLOCK_KINDS),
            scenario: fc.oneof(
              { weight: 6, arbitrary: fc.constant("open" as const) },
              { weight: 3, arbitrary: fc.constant("clean" as const) },
              { weight: 1, arbitrary: fc.constant("gap" as const) },
            ),
            placement: fc.constantFrom(
              "same-block" as const,
              "later-block" as const,
            ),
            openPayload: openPayloadArb,
            extraAfter: fc.integer({ min: 0, max: 2 }),
            continuesHost: fc.boolean(),
          }),
          ({
            mode,
            leadHost,
            cleanSnippets,
            blockKind,
            scenario,
            placement,
            openPayload,
            extraAfter,
            continuesHost,
          }) => {
            const fmt = (n: number, text: string) =>
              mode === "tab"
                ? p(`${String(n)}<tab/>${text}`)
                : p(`[${String(n)}] ${text}`);
            const parts: string[] = [
              "<ueberschrift>Spruch</ueberschrift>",
              p("Der Antrag wird abgewiesen.", "spruch"),
              "<ueberschrift>Begründung</ueberschrift>",
            ];

            let printedCount = 0;
            for (let i = 1; i <= leadHost; i += 1) {
              const snippet =
                cleanSnippets[(i - 1) % cleanSnippets.length] ?? "ohne Zeichen";
              parts.push(fmt(i, `HOST_${String(i)} Satz ${snippet}.`));
              printedCount += 1;
            }
            parts.push(
              renderBlock(
                blockKind,
                `Vortext ${cleanSnippets[0] ?? "ohne Zeichen"}.`,
              ),
            );

            if (scenario === "clean") {
              const tailCount = Math.max(1, extraAfter);
              for (let j = 1; j <= tailCount; j += 1) {
                const n = leadHost + j;
                const snippet =
                  cleanSnippets[j % cleanSnippets.length] ?? "ohne Zeichen";
                parts.push(fmt(n, `HOST_${String(n)} Schluss ${snippet}.`));
                printedCount += 1;
              }
              const parsed = parseBody(parts.join(""));
              expect(parsed.textFidelity).toBeUndefined();
              const plainBefore = parsed.documentAst.blocks.map(
                (b) => b.plainText,
              );
              expect(
                findFirstOpenQuoteBlock(parsed.documentAst.blocks),
              ).toBeUndefined();
              expect(parsed.documentAst.blocks.map((b) => b.plainText)).toEqual(
                plainBefore,
              );
              const numbered = parsed.documentAst.blocks.filter(
                (b) => b.type === "paragraph" && b.number !== undefined,
              );
              expect(
                numbered.map((b) =>
                  b.type === "paragraph" ? b.number : undefined,
                ),
              ).toEqual(Array.from({ length: printedCount }, (_, k) => k + 1));
              expect(parsed.unnamedMarginNumbers).toBeUndefined();
              return;
            }

            if (scenario === "gap") {
              parts.push(fmt(leadHost + 2, "GAP_SKIPPED Satz."));
              printedCount += 1;
              const parsed = parseBody(parts.join(""));
              expect(parsed.textFidelity).toBeUndefined();
              expect(
                findFirstOpenQuoteBlock(parsed.documentAst.blocks),
              ).toBeUndefined();
              const numbered = parsed.documentAst.blocks.filter(
                (b) => b.type === "paragraph" && b.number !== undefined,
              );
              expect(numbered).toEqual([]);
              expect(parsed.unnamedMarginNumbers).toEqual({
                reason: "sequence",
                paragraphs: printedCount,
              });
              return;
            }

            let openText: string;
            let laterCloser: string | undefined;
            if (openPayload.kind === "single-mark") {
              openText = `${openPayload.mark}Auszug:`;
              if (openPayload.closeInLaterBlock) {
                laterCloser = CLOSING_PARTNER[openPayload.mark];
              }
            } else if (openPayload.kind === "lookalike-closers") {
              openText = `${openPayload.mark}Auszug ${openPayload.lookalikes.join(" und ")}:`;
              if (openPayload.closeInLaterBlock) {
                laterCloser = CLOSING_PARTNER[openPayload.mark];
              }
            } else if (openPayload.kind === "split-in-cell") {
              openText = `${openPayload.mark}Erster`;
              if (blockKind === "two-paragraph-cell") {
                openText += `</absatz><absatz ct="text">Zweiter.${CLOSING_PARTNER[openPayload.mark] ?? ""}`;
              }
            } else if (openPayload.kind === "two-straight-openers") {
              openText = `${openPayload.straight}Aus dem Urteil ${openPayload.straight}X:`;
              if (openPayload.closeInLaterBlock) {
                laterCloser = `${openPayload.straight}${openPayload.straight}`;
              }
            } else {
              openText = openPayload.text;
            }

            const forbiddenTags = new Set<string>();
            if (placement === "same-block") {
              const sameNum = leadHost + 1;
              const tag = "OPEN_SAME";
              forbiddenTags.add(tag);
              if (blockKind === "paragraph") {
                parts.push(fmt(sameNum, `${tag} ${openText}`));
                printedCount += 1;
              } else {
                parts.push(
                  renderBlock(
                    blockKind,
                    mode === "tab"
                      ? `${String(sameNum)}<tab/>${tag} ${openText}`
                      : `[${String(sameNum)}] ${tag} ${openText}`,
                  ),
                );
              }
              for (let q = 1; q <= extraAfter; q += 1) {
                const qTag = `OPEN_AFTER_${String(q)}`;
                forbiddenTags.add(qTag);
                const num = continuesHost ? sameNum + q : q;
                const suffix =
                  q === extraAfter && laterCloser !== undefined
                    ? laterCloser
                    : "";
                parts.push(fmt(num, `${qTag} Fremd.${suffix}`));
                printedCount += 1;
              }
              if (extraAfter === 0 && laterCloser !== undefined) {
                parts.push(p(`Ende.${laterCloser}`));
              }
            } else {
              parts.push(renderBlock(blockKind, openText));
              const laterCount = Math.max(1, extraAfter);
              for (let q = 1; q <= laterCount; q += 1) {
                const qTag = `OPEN_AFTER_${String(q)}`;
                forbiddenTags.add(qTag);
                const num = continuesHost ? leadHost + q : q;
                const suffix =
                  q === laterCount && laterCloser !== undefined
                    ? laterCloser
                    : "";
                parts.push(fmt(num, `${qTag} Fremd.${suffix}`));
                printedCount += 1;
              }
            }

            const parsed = parseBody(parts.join(""));
            expect(parsed.textFidelity).toBeUndefined();
            const expectedOpenBlockIndex = 4 + leadHost;
            const plainBefore = parsed.documentAst.blocks.map(
              (b) => b.plainText,
            );
            expect(findFirstOpenQuoteBlock(parsed.documentAst.blocks)).toBe(
              expectedOpenBlockIndex,
            );
            expect(parsed.documentAst.blocks.map((b) => b.plainText)).toEqual(
              plainBefore,
            );
            const numbered = parsed.documentAst.blocks.filter(
              (b) => b.type === "paragraph" && b.number !== undefined,
            );
            // Invariant 1 (Rules 1-5): no number at or after the open mark gets a name.
            for (const block of numbered) {
              for (const tag of forbiddenTags) {
                expect(block.plainText).not.toContain(tag);
              }
            }
            // Invariant 2 (Rule 5): clean host names before the open mark stay.
            expect(
              numbered.map((b) =>
                b.type === "paragraph" ? b.number : undefined,
              ),
            ).toEqual(Array.from({ length: leadHost }, (_, k) => k + 1));
            // Invariant 3 (Rule 6): every printed number left in text is counted.
            expect(parsed.unnamedMarginNumbers).toEqual(
              printedCount === leadHost
                ? undefined
                : {
                    reason: "open-quotation",
                    paragraphs: printedCount - leadHost,
                  },
            );
          },
        ),
        propertyConfig({ numRuns: 1000, seed: propertySeed() }),
      );
    });
  });
});
