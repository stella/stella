import { Result } from "better-result";
import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";

import { parseRisDecisionXml as uncheckedParseRisDecisionXml } from "@stll/case-law-parsers/at-ris";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { headMatterPrecedesBody } from "@stll/legal-ast/document-ast";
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
    expect(parsed.marginNumberDoubt).toBe(false);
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
    expect(ogh.marginNumberDoubt).toBe(false);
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

  it("refuses margin numbers and flags doubt on gaps or sequences not starting at 1", () => {
    const gapped = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz style="text-indent:-47px;" ct="begruendung">1<tab/>Erster Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">2<tab/>Zweiter Absatz.</absatz>' +
        '<absatz style="text-indent:-47px;" ct="begruendung">4<tab/>Vierter Absatz nach Lücke.</absatz>',
    );
    expect(gapped.marginNumberDoubt).toBe(true);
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
    expect(lateStart.marginNumberDoubt).toBe(true);
    expect(
      lateStart.documentAst.blocks.some(
        (b) => b.type === "paragraph" && b.number !== undefined,
      ),
    ).toBe(false);
  });

  it("does not number margin numbers inside a quoted judgment", () => {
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
      [3, "Dritter eigener Absatz."],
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

  it("flags doubt when an unclosed or mixed-mark quote precedes XML margin numbers", () => {
    const unclosed = parseBody(
      '<absatz ct="text">1<tab/>Der Kläger sagt „unbeendet</absatz>' +
        '<absatz ct="text">2<tab/>Zweiter Absatz.</absatz>' +
        '<absatz ct="text">3<tab/>Dritter Absatz.</absatz>',
    );
    expect(unclosed.marginNumberDoubt).toBe(true);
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
    expect(mixedMark.marginNumberDoubt).toBe(true);
    expect(
      mixedMark.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("flags doubt when a non-sequential XML tab number follows an unclosed quote", () => {
    const parsed = parseBody(
      '<absatz ct="text">1<tab/>Erster Absatz.</absatz>' +
        '<absatz ct="text">2<tab/>Zweiter mit „offenem Zitat</absatz>' +
        '<absatz ct="text">7<tab/>Sprung im offenen Zitat.</absatz>',
    );
    expect(parsed.marginNumberDoubt).toBe(true);
    expect(
      parsed.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("never synthesizes a missing [N] number, ignores trailing [1]/[2] notes, and flags doubt on jumps or restarts", () => {
    const missingFirst = parseBody(
      "<ueberschrift>Rechtliche Beurteilung</ueberschrift>" +
        '<absatz ct="rechtlichebeurteilung">Einleitender Absatz ohne Nummer.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[2] Zweiter Absatz.</absatz>' +
        '<absatz ct="rechtlichebeurteilung">[3] Dritter Absatz.</absatz>',
    );
    expect(missingFirst.marginNumberDoubt).toBe(true);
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
    expect(mixedDot.marginNumberDoubt).toBe(true);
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
    expect(jumped.marginNumberDoubt).toBe(true);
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
    expect(restarted.marginNumberDoubt).toBe(true);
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

  it("does not fall back to [N] bracket numbering after XML margin-number doubt", () => {
    const parsed = parseBody(
      '<absatz ct="begruendung">2<tab/>[1] Erster Absatz.</absatz>' +
        '<absatz ct="begruendung">3<tab/>[2] Zweiter Absatz.</absatz>',
    );
    expect(parsed.marginNumberDoubt).toBe(true);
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

  it("never adopts closed-quote XML numbers that continue the host sequence, and keeps later host numbers", () => {
    const quotedContinuation = parseBody(
      '<absatz ct="begruendung">1<tab/>Eigener erster Absatz.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Eigener zweiter Absatz:</absatz>' +
        '<absatz ct="begruendung">„1<tab/>Zitiert eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zitiert zwei.</absatz>' +
        '<absatz ct="begruendung">3<tab/>Zitiert drei.</absatz>' +
        '<absatz ct="begruendung">4<tab/>Zitiert vier.“</absatz>' +
        '<absatz ct="begruendung">Unnummerierter Schluss.</absatz>',
    );
    expect(quotedContinuation.marginNumberDoubt).toBe(false);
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
    expect(quotedThenHost.marginNumberDoubt).toBe(false);
    expect(
      quotedThenHost.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2, 3]);

    // Closed with ” (U+201D): cleanly closed directed pair
    const closedByTypographic = parseBody(
      '<absatz ct="begruendung">1<tab/>Eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zwei:</absatz>' +
        '<absatz ct="begruendung">„3<tab/>Zitiert drei.</absatz>' +
        '<absatz ct="begruendung">4<tab/>Zitiert vier.”</absatz>' +
        '<absatz ct="begruendung">3<tab/>Eigener dritter Absatz.</absatz>',
    );
    expect(closedByTypographic.marginNumberDoubt).toBe(false);
    expect(
      closedByTypographic.documentAst.blocks.flatMap((b) =>
        b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
      ),
    ).toEqual([1, 2, 3]);

    // Mixed „ closed by straight ": unbalanced, never guessed -> doubt
    const closedByStraight = parseBody(
      '<absatz ct="begruendung">1<tab/>Eins.</absatz>' +
        '<absatz ct="begruendung">2<tab/>Zwei:</absatz>' +
        '<absatz ct="begruendung">„3<tab/>Zitiert drei.</absatz>' +
        '<absatz ct="begruendung">4<tab/>Zitiert vier."</absatz>' +
        '<absatz ct="begruendung">3<tab/>Eigener dritter Absatz.</absatz>',
    );
    expect(closedByStraight.marginNumberDoubt).toBe(true);
    expect(
      closedByStraight.documentAst.blocks.every(
        (b) => b.type !== "paragraph" || b.number === undefined,
      ),
    ).toBe(true);
  });

  it("ignores quoted [N] runs, flags endnotes after 1+ unnumbered paragraphs as doubt, and enforces [N] role/empty/wrap/fallback guards", () => {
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
    expect(endnotesAfterOne.marginNumberDoubt).toBe(true);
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

    // XML doubt prevents fallback to separate [1]/[2] paragraphs
    const xmlDoubtBlocksBracket = parseBody(
      "<ueberschrift>Begründung</ueberschrift>" +
        '<absatz ct="begruendung">2<tab/>XML ohne Eins.</absatz>' +
        '<absatz ct="begruendung">[1] Erster Klammerabsatz.</absatz>' +
        '<absatz ct="begruendung">[2] Zweiter Klammerabsatz.</absatz>',
    );
    expect(xmlDoubtBlocksBracket.marginNumberDoubt).toBe(true);
    expect(
      xmlDoubtBlocksBracket.documentAst.blocks.every(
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
    expect(layoutTab.marginNumberDoubt).toBe(false);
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

  describe("round 4 quotation, label, layout-table, and ruling-table shapes", () => {
    const numbersOf = (body: string) => {
      const parsed = parseBody(body);
      expect(parsed.textFidelity).toBeUndefined();
      return {
        numbers: parsed.documentAst.blocks.flatMap((b) =>
          b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
        ),
        doubt: parsed.marginNumberDoubt,
      };
    };

    const p = (text: string, ct = "begruendung") =>
      `<absatz ct="${ct}">${text}</absatz>`;

    it.each([
      [
        "tab: odd straight-sign quotation sets doubt (never guessed)",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p('"Zitat:') +
          p("3<tab/>Fremd eins.") +
          p('4<tab/>Fremd zwei."') +
          p("Schluss ohne Nummer."),
        [],
        true,
      ],
      [
        "tab: straight-sign unclosed quotation sets doubt",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p('"Zitat:') +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei."),
        [],
        true,
      ],
      [
        "tab: broken „ before straight-sign quote sets doubt",
        p("1<tab/>Eins.") +
          p("2<tab/>Offenes „Wort.") +
          p('"Aus einem Urteil:') +
          p("3<tab/>Fremd.") +
          p('4<tab/>Ende."'),
        [],
        true,
      ],
      [
        "tab: broken straight quote before straight-sign quote sets doubt",
        p("1<tab/>Eins.") +
          p('2<tab/>Offenes "Wort.') +
          p('"Aus einem Urteil:') +
          p("3<tab/>Fremd.") +
          p('4<tab/>Ende."'),
        [],
        true,
      ],
      [
        "tab: unclosed straight outer quote with nested „ opener sets doubt",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p('"Aus einem Urteil:') +
          p("„Begründung:") +
          p("3<tab/>Fremd.") +
          p("4<tab/>Ende."),
        [],
        true,
      ],
      [
        "tab: French guillemets «...» closed quotation skips foreign 3, 4",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("«Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.»"),
        [1, 2],
        false,
      ],
      [
        "tab: German guillemets »...« closed quotation skips foreign 3, 4",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("»Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.«"),
        [1, 2],
        false,
      ],
      [
        "tab: German single quotes ‚...‘ closed quotation skips foreign 3, 4",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("‚Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.‘"),
        [1, 2],
        false,
      ],
      [
        "tab: broken „ in own 1 then inner closed „3 ... 4“ sets doubt",
        p("1<tab/>Offenes „Zitat ohne Schluss.") +
          p("2<tab/>Zweiter eigener Absatz.") +
          p("„Zitat:") +
          p("3<tab/>Fremd eins.") +
          p("4<tab/>Fremd zwei.“"),
        [],
        true,
      ],
      [
        "tab: own last paragraph opening a quote at start of text keeps n3 (point 2)",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("3<tab/>„Die Partei.") +
          p("Sie hat Recht.“"),
        [1, 2, 3],
        false,
      ],
      [
        "tab: own last paragraph opening a quote in its middle keeps n3",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("3<tab/>Es heißt: „Satz A.") +
          p("Satz B.“"),
        [1, 2, 3],
        false,
      ],
      [
        "tab: own middle paragraph opening a quote in its middle keeps n3 and n4",
        p("1<tab/>Eins.") +
          p("2<tab/>Zwei.") +
          p("3<tab/>Es heißt: „Satz A.") +
          p("Satz B.“") +
          p("4<tab/>Vierter eigener Absatz."),
        [1, 2, 3, 4],
        false,
      ],
      [
        "tab: own paragraph that is one whole quotation keeps n3",
        p("1<tab/>Eins.") + p("2<tab/>Zwei.") + p("3<tab/>„Satz.“"),
        [1, 2, 3],
        false,
      ],
      [
        'tab: balanced straight "word" inside own paragraph keeps 1..3',
        p("1<tab/>Eins.") + p("2<tab/>Zwei.") + p('3<tab/>Mit "Wort" im Satz.'),
        [1, 2, 3],
        false,
      ],
      [
        "bracket: odd straight-sign quotation sets doubt",
        p("Begründung:") +
          p("[1] Eins.") +
          p("[2] Zwei.") +
          p('"Zitat:') +
          p("[3] Fremd eins.") +
          p('[4] Fremd zwei."'),
        [],
        true,
      ],
      [
        "bracket: straight-sign unclosed quotation sets doubt",
        p("Begründung:") +
          p("[1] Eins.") +
          p("[2] Zwei.") +
          p('"Zitat:') +
          p("[3] Fremd eins.") +
          p("[4] Fremd zwei."),
        [],
        true,
      ],
      [
        "bracket: own paragraph opening a quote in its middle keeps n3",
        p("Begründung:") +
          p("[1] Eins.") +
          p("[2] Zwei.") +
          p("[3] Es heißt: „Satz A.") +
          p("Satz B.“"),
        [1, 2, 3],
        false,
      ],
      [
        "bracket: closed reasons heading list allows Gründe:, Begründung:, Entscheidungsgründe:",
        p("Gründe:") + p("[1] Eins.") + p("[2] Zwei."),
        [1, 2],
        false,
      ],
      [
        "bracket: Zitat: before [1], [2] is refused with doubt",
        p("Zitat:") + p("[1] Fremd A.") + p("[2] Fremd B."),
        [],
        true,
      ],
      [
        "bracket: Anmerkungen: before [1], [2] is refused with doubt",
        p("Anmerkungen:") + p("[1] Fußnote A.") + p("[2] Fußnote B."),
        [],
        true,
      ],
      [
        "bracket: borderless layout table with [1] EUR, [2] CHF stays text",
        `<table><tr><td>${p("[1] EUR")}</td></tr><tr><td>${p("[2] CHF")}</td></tr></table>`,
        [],
        false,
      ],
      [
        "bracket: empty [1] body with whitespace only is not numbered",
        p("Begründung:") + p("[1]    ") + p("[2] Zweiter Absatz."),
        [],
        true,
      ],
      [
        "tab: heading opening a quotation skips foreign 3, 4",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          "<ueberschrift>„Auszug:</ueberschrift>",
          p("3<tab/>Fremd."),
          p("4<tab/>Ende."),
          p("“"),
        ].join(""),
        [1, 2],
        false,
      ],
      [
        "bracket: heading opening a quotation skips foreign [3], [4]",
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
        false,
      ],
      [
        "tab: nested guillemets «...» with inner »...« sets doubt",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("«Das Urteil lautet:"),
          p("»Begründung:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.«"),
          p("Schluss.»"),
        ].join(""),
        [],
        true,
      ],
      [
        "bracket: nested guillemets «...» with inner »...« sets doubt",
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
        [],
        true,
      ],
      [
        "tab: reversed nested guillemets »...« with inner «...» sets doubt",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("»Das Urteil lautet:"),
          p("«Begründung:"),
          p("3<tab/>Fremd."),
          p("4<tab/>Ende.»"),
          p("Schluss.«"),
        ].join(""),
        [],
        true,
      ],
      [
        "bracket: reversed nested guillemets »...« with inner «...» sets doubt",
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
        [],
        true,
      ],
      [
        "tab: host 3 preceding an opened quotation keeps n3 and skips quoted 1, 2",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("3<tab/>„Auszug:"),
          p("1<tab/>Fremd."),
          p("2<tab/>Ende.“"),
        ].join(""),
        [1, 2, 3],
        false,
      ],
      [
        "bracket: host [3] preceding an opened quotation keeps n3 and skips quoted [1], [2]",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("[3] „Auszug:"),
          p("[1] Fremd."),
          p("[2] Ende.“"),
        ].join(""),
        [1, 2, 3],
        false,
      ],
      [
        "tab: mid-line opener that never closes at EOF sets doubt",
        [
          p("1<tab/>Eins."),
          p("2<tab/>Zwei."),
          p("3<tab/>Die Partei sagt „Hallo."),
        ].join(""),
        [],
        true,
      ],
      [
        "bracket: mid-line opener that never closes at EOF sets doubt",
        [
          p("Begründung:"),
          p("[1] Eins."),
          p("[2] Zwei."),
          p("[3] Die Partei sagt „Hallo."),
        ].join(""),
        [],
        true,
      ],
    ])("%s", (_name, body, expectedNumbers, expectedDoubt) => {
      const actual = numbersOf(body);
      expect(actual.numbers).toEqual(expectedNumbers);
      expect(actual.doubt).toBe(expectedDoubt);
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

    it("property: quoted numbers never become host anchors with doubt=false, and clean directed quotes keep host numbers", () => {
      const ALL_MARKS = ["„", "“", "”", "«", "»", "‚", "‘", "’", '"'] as const;

      const segmentArb = fc.oneof(
        fc.record({
          kind: fc.constant("clean-quote" as const),
          pairKind: fc.constantFrom(
            "german-double-1" as const,
            "german-double-2" as const,
            "guillemet" as const,
            "german-single-1" as const,
            "german-single-2" as const,
          ),
          openerStyle: fc.constantFrom(
            "unnumbered-para" as const,
            "heading" as const,
            "numbered-host-opener" as const,
          ),
          quotedCount: fc.integer({ min: 1, max: 3 }),
          continuesHost: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant("nested-guillemets" as const),
          reversed: fc.boolean(),
          quotedCount: fc.integer({ min: 1, max: 2 }),
        }),
        fc.record({
          kind: fc.constant("broken-quote" as const),
          openMark: fc.constantFrom(...ALL_MARKS),
          closeMark: fc.option(fc.constantFrom(...ALL_MARKS), {
            nil: undefined,
          }),
          quotedCount: fc.integer({ min: 1, max: 3 }),
        }),
      );

      assertProperty(
        "at-ris-quotation-margin-safety",
        fc.property(
          fc.constantFrom("tab" as const, "bracket" as const),
          fc.constantFrom(["«", "»"] as const, ["»", "«"] as const),
          fc.integer({ min: 2, max: 4 }),
          fc.array(segmentArb, { minLength: 1, maxLength: 3 }),
          fc.integer({ min: 0, max: 2 }),
          fc.boolean(),
          (
            mode,
            guillemetPair,
            leadHost,
            segments,
            tailHost,
            midlineUnclosedEof,
          ) => {
            const pairFor = (
              pairKind:
                | "german-double-1"
                | "german-double-2"
                | "guillemet"
                | "german-single-1"
                | "german-single-2",
            ): readonly [string, string] => {
              switch (pairKind) {
                case "german-double-1":
                  return ["„", "“"];
                case "german-double-2":
                  return ["„", "”"];
                case "guillemet":
                  return guillemetPair;
                case "german-single-1":
                  return ["‚", "‘"];
                case "german-single-2":
                  return ["‚", "’"];
              }
            };
            const fmt = (n: number, text: string) =>
              mode === "tab"
                ? p(`${String(n)}<tab/>${text}`)
                : p(`[${String(n)}] ${text}`);
            const parts: string[] =
              mode === "bracket" ? [p("Begründung:")] : [];
            let hostN = 0;
            let hasBroken = false;
            const quotedTags = new Set<string>();

            for (let i = 0; i < leadHost; i += 1) {
              hostN += 1;
              parts.push(fmt(hostN, `HOST_${String(hostN)} Eigener Satz.`));
            }
            for (const [segIdx, seg] of segments.entries()) {
              if (seg.kind === "clean-quote") {
                const [open, close] = pairFor(seg.pairKind);
                if (seg.openerStyle === "heading") {
                  parts.push(`<ueberschrift>${open}Zitat:</ueberschrift>`);
                } else if (seg.openerStyle === "numbered-host-opener") {
                  hostN += 1;
                  parts.push(
                    fmt(hostN, `HOST_${String(hostN)} ${open}Auszug:`),
                  );
                } else {
                  parts.push(p(`${open}Zitat:`));
                }
                for (let q = 1; q <= seg.quotedCount; q += 1) {
                  // A numbered host opener whose inner excerpt starts at 1
                  // keeps the host number; continuing hostN+1 would be ambiguous.
                  const num =
                    seg.continuesHost &&
                    seg.openerStyle !== "numbered-host-opener"
                      ? hostN + q
                      : q;
                  const tag = `QUOTED_${String(segIdx)}_${String(q)}`;
                  quotedTags.add(tag);
                  const suffix = q === seg.quotedCount ? close : "";
                  parts.push(fmt(num, `${tag} Fremd.${suffix}`));
                }
              } else if (seg.kind === "nested-guillemets") {
                hasBroken = true;
                const [outerOpen, innerOpen, innerClose, outerClose] =
                  seg.reversed
                    ? (["»", "«", "»", "«"] as const)
                    : (["«", "»", "«", "»"] as const);
                parts.push(p(`${outerOpen}Urteil:`));
                parts.push(p(`${innerOpen}Begründung:`));
                for (let q = 1; q <= seg.quotedCount; q += 1) {
                  const tag = `QUOTED_${String(segIdx)}_${String(q)}`;
                  quotedTags.add(tag);
                  const suffix = q === seg.quotedCount ? innerClose : "";
                  parts.push(fmt(hostN + q, `${tag} Fremd.${suffix}`));
                }
                parts.push(p(`Schluss.${outerClose}`));
              } else {
                hasBroken = true;
                parts.push(p(`${seg.openMark}Unklar:`));
                for (let q = 1; q <= seg.quotedCount; q += 1) {
                  const tag = `QUOTED_${String(segIdx)}_${String(q)}`;
                  quotedTags.add(tag);
                  const suffix =
                    q === seg.quotedCount && seg.closeMark !== undefined
                      ? seg.closeMark
                      : "";
                  parts.push(fmt(hostN + q, `${tag} Fremd.${suffix}`));
                }
              }
            }
            for (let i = 0; i < tailHost; i += 1) {
              hostN += 1;
              parts.push(fmt(hostN, `HOST_${String(hostN)} Schluss.`));
            }
            if (midlineUnclosedEof) {
              hasBroken = true;
              hostN += 1;
              parts.push(
                fmt(hostN, `HOST_${String(hostN)} Die Partei sagt „Hallo.`),
              );
            }

            const parsed = parseBody(parts.join(""));
            expect(parsed.textFidelity).toBeUndefined();
            const numberedBlocks = parsed.documentAst.blocks.filter(
              (b) => b.type === "paragraph" && b.number !== undefined,
            );
            // Invariant 1: when doubt is false, every anchor is a host block in
            // exact 1..hostN order and no quoted number ever receives an anchor.
            if (!parsed.marginNumberDoubt) {
              expect(
                numberedBlocks.map((b) =>
                  b.type === "paragraph" ? b.number : undefined,
                ),
              ).toEqual(Array.from({ length: hostN }, (_, i) => i + 1));
              for (const block of numberedBlocks) {
                expect(block.plainText).toContain(
                  `HOST_${String(block.type === "paragraph" ? block.number : "")}`,
                );
                for (const tag of quotedTags) {
                  expect(block.plainText).not.toContain(tag);
                }
              }
            }
            // Invariant 2: clean directed quotes never set doubt or lose hosts.
            if (!hasBroken) {
              expect(parsed.marginNumberDoubt).toBe(false);
            }
          },
        ),
        propertyConfig({ numRuns: 100, seed: propertySeed() }),
      );
    });
  });
});
