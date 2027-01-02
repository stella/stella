import { panic } from "better-result";
import { beforeEach, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  PROVISION_CITATION_TYPE,
  provisionCitationSchema,
  provisionCitationText,
} from "@stll/api-contract/provision-citation";
import { PUBLIC_COUNTRY_CAPABILITIES } from "@stll/api-contract/public-country-capability";
import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
  isAdapterActive,
  readAdapterActivation,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  type IngestionResult,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { toPlainText } from "@stll/case-law-ingestion-core/plain-text";
import {
  italianProvisionCitations,
  parseItalianDecisions,
  parseItalianMassime,
} from "@stll/case-law-parsers/it-constitutional";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { withProvisionQuotations } from "@/api/handlers/case-law/decisions/provision-quotations";
import { italianArchiveModifiedAt } from "@/api/handlers/case-law/ingestion/italian-delivery";
import { italianPeriodZip } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { itConstitutionalRetention } from "../retention/sources/it-constitutional";
import { loadAdapterByKey } from "./adapter-registry-lazy";
import {
  buildItalianDecision as uncheckedBuildItalianDecision,
  italianDecisionCensus,
  itConstitutionalAdapter,
  openItalianArchive,
  resetItalianArchiveForTests,
} from "./it-constitutional";

const buildItalianDecision = guardParser(uncheckedBuildItalianDecision);

// The adapter keeps an archive it has read, so each test starts without one.
beforeEach(resetItalianArchiveForTests);

// Condensed CC BY-SA 3.0 fixtures, Corte costituzionale, CC_OpenPronunce and
// CC_OpenMassime, https://dati.cortecostituzionale.it/Scarica_i_dati/Scarica_i_dati.
// The 2001 order has a 2000 decision date. Names removed and prose abbreviated.
const head = `<pronuncia_testata><anno_pronuncia>2001</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><ecli>ECLI:IT:COST:2001:1</ecli><tipologia_pronuncia>O</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>15/12/2000</data_decisione><data_deposito/></pronuncia_testata>`;
const entry = (body: string) =>
  `<pronuncia>${head}<pronuncia_testo><collegio><titolo>LA CORTE COSTITUZIONALE</titolo></collegio><epigrafe><titolo>ORDINANZA</titolo></epigrafe>${body}<dispositivo>PER QUESTI MOTIVI</dispositivo></pronuncia_testo></pronuncia>`;
const wrap = (xml: string) => `<elenco_pronunce>${xml}</elenco_pronunce>`;
const note = `<massima><numero>1</numero><titolo><![CDATA[GIUDIZIO DI LEGITTIMITÀ COSTITUZIONALE]]></titolo><testo><![CDATA[Intervento & natura]]></testo><parametri><parametro><codice>1</codice><descrizione>Costituzione</descrizione><articolo>21</articolo></parametro></parametri><norme><norma><descrizione>legge n. 12/1999</descrizione><comma>2</comma></norma></norme></massima>`;
const massime = `<corte_costituzionale_archiviomassime><pronuncia><pronuncia_testata><anno_pronuncia>2001</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><tipologia_pronuncia>O</tipologia_pronuncia><data_decisione>15/12/2000</data_decisione><data_deposito/><tipologia_giudizio/></pronuncia_testata><massime>${note}</massime></pronuncia></corte_costituzionale_archiviomassime>`;

const archive = async (collection: string, xml: string, through = 2001) => {
  const outer = new ZipArchive();
  for (let year = 2001; year <= through; year++) {
    const name = `Cc_Opendata_${collection}_${year}`;
    const annual = new ZipArchive();
    annual.set(
      `${name}.xml`,
      xml.replaceAll("2001", () => String(year)),
    );
    outer.set(`${name}.zip`, await annual.generate());
  }
  return outer.generate();
};

test("live Italian archives reject a shared missing tail and accept new years beyond the census", async () => {
  let documents = await archive("Pronunce", wrap(entry("<testo/>")), 2025);
  let notes = await archive("Massime", massime, 2025);
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return await Promise.resolve(
        new Response(url.pathname.includes("Pronunce") ? documents : notes, {
          headers: {
            "Content-Type": "application/zip",
            "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT",
          },
        }),
      );
    }),
    async () => {
      const truncated = await itConstitutionalAdapter.fetchPage("2025:0", {});
      expect(truncated).toMatchObject({
        status: "error",
        error: {
          cause: { _tag: "ItalianArchiveTruncation", missingYear: 2026 },
        },
      });
      documents = await archive("Pronunce", wrap(entry("<testo/>")), 2027);
      notes = await archive("Massime", massime, 2027);
      const historic = (
        await itConstitutionalAdapter.fetchPage("2001:0", {})
      ).unwrap();
      expect(historic.decisions.at(0)?.sourceDocumentId).toBe("2001:1:O");
      const cursor2026 = `2026:0::${sha256Hex(documents)}:${sha256Hex(notes)}`;
      const prior = (
        await itConstitutionalAdapter.fetchPage(cursor2026, {})
      ).unwrap();
      expect(prior.nextCursor).toBe(
        `2027:0::${sha256Hex(documents)}:${sha256Hex(notes)}`,
      );
      const newest = (
        await itConstitutionalAdapter.fetchPage(prior.nextCursor, {})
      ).unwrap();
      expect(newest.nextCursor).toBeNull();
      expect(newest.decisions.at(0)).toMatchObject({
        sourceDocumentId: "2027:1:O",
        metadata: {
          italianArchive: {
            source: {
              censusAsOf: "2026-12-19",
              pronunceCensusMatch: "changed",
            },
          },
        },
      });
      expect(
        (
          await itConstitutionalAdapter.fetchPage(
            `2028:0::${sha256Hex(documents)}:${sha256Hex(notes)}`,
            {},
          )
        ).isErr(),
      ).toBe(true);
    },
  );
});

test("numbered reasons after a joined heading retain the preceding fact verbatim", () => {
  for (const heading of [
    "Considerato, in diritto:",
    "Motivi della decisione",
  ]) {
    const decision = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      decisionXml: wrapRound3Decision({
        tipo: "S",
        epigrafe:
          "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
        testo: `<fatto>Ritenuto in fatto\n1.- La parte ha concluso.${heading}\n1.- La questione è fondata.\n2.- Si provvede di conseguenza.\n</fatto>`,
        dispositivo:
          "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara illegittimo l'articolo.",
      }),
      massimeXml: "",
    }).unwrap();
    const blocks = decision.documentAst.blocks;
    expect(
      requireParagraphBlock(blocks, `1.- La parte ha concluso.${heading}`).role,
    ).toBe("history");
    expect(requireParagraphBlock(blocks, "1.- La questione").anchorId).toBe(
      "diritto-punto-1",
    );
    expect(requireParagraphBlock(blocks, "2.- Si provvede").anchorId).toBe(
      "diritto-punto-2",
    );
  }
});

test("plain point between dashes and subsequent high numbers survive damaged inline quotation marks", () => {
  const blocks = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\n1.- La parte premette.\n1. Gli articoli indicati.\n2. Il principio indicato.\n2.- La difesa conclude.\n</fatto><diritto>Considerato in diritto\n1.- Si osserva che la norma dispone quanto sopra.\n2. La questione è infondata.\n3.- Si discute di ««contenuto analogo» a quello esercitato.\n19.- In conclusione:\n20.- La disposizione ha tale contenuto».\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.",
    }),
    massimeXml: "",
  }).unwrap().documentAst.blocks;
  expect(
    requireParagraphBlock(blocks, "2. Il principio").anchorId,
  ).not.toContain("punto");
  expect(requireParagraphBlock(blocks, "2. La questione").anchorId).toBe(
    "diritto-punto-2",
  );
  expect(requireParagraphBlock(blocks, "19.- In conclusione").anchorId).toBe(
    "diritto-punto-19",
  );
});

test("operative verbs own their results and mixed declarations keep each object", () => {
  const result = (holding: string): string | undefined => {
    const outcome = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      massimeXml: "",
      decisionXml: wrapRound3Decision({
        tipo: "O",
        epigrafe:
          "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.",
        testo: "<fatto>Fatto.</fatto><diritto>Diritto.</diritto>",
        dispositivo: `per questi motivi\nLA CORTE COSTITUZIONALE\n${holding}`,
      }),
    }).unwrap().metadata["outcome"];
    if (outcome !== undefined && typeof outcome !== "string") {
      panic("Expected a text outcome");
    }
    return outcome;
  };
  expect(
    result(
      "dichiara manifestamente non fondata la questione già dichiarata non fondata con sentenza n. 2 del 1990.",
    ),
  ).toBe("manifestamente infondata");
  expect(
    result(
      "dichiara la manifesta inammissibilità della prima questione; dichiara inammissibile la seconda.",
    ),
  ).toBe("manifestamente inammissibile; inammissibile");
  expect(
    result(
      "dichiara rilevante e non manifestamente infondata la questione di illegittimità costituzionale.",
    ),
  ).toBeUndefined();
  expect(
    result(
      "respinge l'eccezione di inammissibilità; dichiara non fondata la questione di illegittimità costituzionale della legge (Estinzione dei debiti).",
    ),
  ).toBe("non fondata");
  expect(
    result(
      "dispone il rinvio della richiesta di correzione di errore materiale.",
    ),
  ).toBeUndefined();
  expect(
    result(
      "dichiara: a) improponibile la prima questione; b) non fondata la seconda; c) l’illegittimità costituzionale della norma.",
    ),
  ).toBe("improponibile; non fondata; illegittimità costituzionale");
});

test("Italian delivery clocks require the publisher's UTC HTTP date", () => {
  expect(italianArchiveModifiedAt(null)).toBeUndefined();
  expect(italianArchiveModifiedAt("not a date")).toBeUndefined();
  expect(italianArchiveModifiedAt("Wed, 30 Dec 2026 04:11:48 GMT")).toBe(
    Date.UTC(2026, 11, 30, 4, 11, 48),
  );
  expect(italianArchiveModifiedAt("Wed, 30 Dec 2026 04:11:48")).toBeUndefined();
});

const printedPoints = (lines: string[]) =>
  buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.",
      testo: `<diritto>Considerato in diritto\n${lines.join("\n")}</diritto>`,
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.",
    }),
    massimeXml: "",
  })
    .unwrap()
    .documentAst.blocks.filter((b) => b.anchorId?.startsWith("diritto-punto-"))
    .map((b) => b.anchorId);

test("reasons can start above five or at a printed subpoint after the opening", () => {
  for (const first of [8, 11, 15]) {
    expect(
      printedPoints([
        `${first}. - La questione è stata sollevata con ordinanza.`,
        `${first + 1}. - La difesa ha chiesto il rigetto della questione.`,
      ]),
    ).toEqual([`diritto-punto-${first}`, `diritto-punto-${first + 1}`]);
  }
  expect(
    printedPoints([
      "7.1. - Con il primo motivo è denunciata la violazione.",
      "7.2. - Il secondo motivo riguarda il medesimo principio.",
    ]),
  ).toEqual(["diritto-punto-7.1", "diritto-punto-7.2"]);
  expect(printedPoints(["67.59.31. Ettari nel territorio comunale."])).toEqual(
    [],
  );
});

test("a numbered sequence continues across a full stop and lower-case lines, including a comma", () => {
  expect(
    printedPoints([
      "1. - La Corte osserva quanto segue.",
      "2. - nel giudizio introdotto con ordinanza,",
      "3. - il Tribunale fa riferimento alla sentenza.",
      "4. - In conclusione:",
      "5. - La questione non è fondata.",
    ]),
  ).toEqual([1, 2, 3, 4, 5].map((n) => `diritto-punto-${n}`));
  for (const intro of ["nelle parti in cui:", "in quanto:"]) {
    expect(
      printedPoints([
        intro,
        "1. - nega rilevanza ai motivi del ricorso;",
        "2. - non riconosce al locatore il diritto.",
      ]),
    ).toEqual([]);
  }
  expect(
    printedPoints([
      "Considerato che:",
      "1. - i giudizi devono essere riuniti;",
      "2. - i giudici richiamano la stessa norma.",
    ]),
  ).toHaveLength(2);
});

test("a printed docket may introduce a point without a second dash", () => {
  expect(
    printedPoints([
      "7. (R. ric. n. 9/1986) La Regione impugna la disposizione.",
      "8. - Il ricorso è stato depositato.",
    ]),
  ).toEqual(["diritto-punto-7", "diritto-punto-8"]);
});

test("quoted numbered provisions do not become reasons, even across intervening paragraphs", () => {
  expect(
    printedPoints([
      "L'articolo così dispone:",
      "«(Imposta regionale)",
      "1. A decorrere dal 2006 è istituita la tassa regionale.",
      "2. Presupposto dell'imposta sono:",
      "a) gli atti relativi alla prima operazione.",
      "3. Soggetto passivo dell'imposta è la persona fisica.",
      "Le operazioni sono effettuate nel territorio regionale».",
    ]),
  ).toEqual([]);
});

test("annual nested ZIPs replay distinct records with provenance and a dated decision-only total", async () => {
  const input = {
    period: "2001_oggi",
    asOf: "2001-12-31",
    pronunce: await archive("Pronunce", wrap(entry("<testo/>"))),
    massime: await archive("Massime", massime),
  } as const;
  const opened = openItalianArchive(input).unwrap();
  const result = (await opened.read(2001)).unwrap();
  expect((await opened.read(2001)).unwrap()).toEqual(result);
  expect(result.publisherCount).toBe(1);
  expect(italianDecisionCensus(result, { status: "unknown" })).toEqual({
    status: "unknown",
    year: 2001,
    asOf: input.asOf,
    publisherCount: 1,
  });
  expect(
    italianDecisionCensus(result, {
      status: "read",
      decisionIds: ["2001:1:S", "2001:1:S"],
    }),
  ).toMatchObject({
    storedCount: 1,
    duplicateRows: 1,
    missing: ["2001:1:O"],
    unexpected: ["2001:1:S"],
  });
  expect(result.decisions[0]).toMatchObject({
    decisionId: "2001:1:O",
    ecli: { status: "verified", value: "ECLI:IT:COST:2001:1" },
    redattore_pronuncia: { status: "empty" },
    data_decisione: { text: "15/12/2000" },
    source: {
      country: "ITA",
      attribution: "Corte costituzionale",
      licence: "CC BY-SA 3.0",
      sourceUri:
        "https://dati.cortecostituzionale.it/opendata/distribuzione/CC_OpenPronunce_2001_oggi.zip",
    },
    fullText: "LA CORTE COSTITUZIONALE\nORDINANZA\n\nPER QUESTI MOTIVI",
  });
  expect(result.massime[0]).toMatchObject({
    link: "verified",
    massimaId: "1",
    testo: { text: "Intervento & natura" },
    parametri: {
      entries: [
        {
          status: "gap:unverified",
          articolo: { text: "21" },
          codice: { text: "1" },
        },
      ],
    },
    norme: {
      entries: [
        { descrizione: { text: "legge n. 12/1999" }, comma: { text: "2" } },
      ],
    },
  });
  expect(
    openItalianArchive({
      ...input,
      massime: await archive("Massime", massime, 2002),
    }).isErr(),
  ).toBe(true);
  expect(
    openItalianArchive({ ...input, pronunce: new Uint8Array() }).isErr(),
  ).toBe(true);
  expect((await opened.read(2002)).isErr()).toBe(true);
});

test("ita-constitutional-mixed-text", async () => {
  const segment = fc
    .array(fc.constantFrom("è", "a", " ", "\n", "&", "<", "§", "名"), {
      maxLength: 30,
    })
    .map((chars) => chars.join(""));
  await assertProperty(
    "ita-constitutional-mixed-text",
    fc.property(fc.array(segment, { minLength: 1, maxLength: 12 }), (parts) => {
      const xml = parts
        .map((part, index) => {
          const data = `<![CDATA[${part}]]>`;
          if (index % 3 === 0) {
            return data;
          }
          return index % 3 === 1
            ? `<em>${data}</em>`
            : `<strong>${data}</strong>`;
        })
        .join("");
      const parsed = parseItalianDecisions(
        wrap(entry(`<testo>Inizio${xml}\nOpinione</testo>`)),
      ).unwrap();
      expect(parsed[0]?.fullText).toBe(
        `LA CORTE COSTITUZIONALE\nORDINANZA\nInizio${parts.join("")}\nOpinione\nPER QUESTI MOTIVI`,
      );
    }),
    { numRuns: 100 },
  );
});

const storedInput = (row: IngestionResult) => ({
  raw: new TextEncoder().encode(row.sourceRaw),
  contentType: row.sourceRawContentType ?? null,
  sourceDocumentId: row.sourceDocumentId ?? null,
  caseNumber: row.caseNumber,
  language: row.language,
  court: row.court,
  ecli: row.ecli ?? null,
  decisionDate: row.decisionDate ?? null,
  decisionType: row.decisionType ?? null,
  sourceUrl: row.sourceUrl ?? null,
  documentUrl: row.documentUrl ?? null,
  metadata: row.metadata,
});

test("ita-constitutional-ast-replay", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const part = fc
    .array(fc.constantFrom("è", " & ", "<", "😀", "名", "testo", " "), {
      maxLength: 10,
    })
    .map((chars) => chars.join(""));
  await assertProperty(
    "ita-constitutional-ast-replay",
    fc.property(
      fc.array(part, { minLength: 2, maxLength: 8 }),
      part,
      async (parts, tail) => {
        const paragraphs = parts
          .map((value) => `<p>Prima <em><![CDATA[${value}]]></em> dopo</p>`)
          .join("");
        const body = `Premessa<![CDATA[ diretta]]><testo>${paragraphs}</testo><dispositivo>Fine</dispositivo>Dissenso <![CDATA[${tail}]]>`;
        const decisionXml = wrap(
          `<pronuncia>${head}<pronuncia_testo>${body}</pronuncia_testo></pronuncia>`,
        );
        const expected = [
          "Premessa diretta",
          ...parts.map((value) => `Prima ${value} dopo`),
          "Fine",
          `Dissenso ${tail}`,
        ];
        const row = buildItalianDecision({
          period: "2001_oggi",
          asOf: "2026-12-19",
          decisionXml,
          massimeXml: "",
        }).unwrap();
        expect(row.fulltext).toBe(expected.join("\n"));
        if (!("blocks" in row.documentAst)) {
          panic("Missing Italian text blocks");
        }
        expect(row.documentAst.blocks.map((block) => block.plainText)).toEqual(
          expected,
        );
        if (itConstitutionalRetention.type !== "checked") {
          panic("Missing independent Italian retention check");
        }
        expect(
          await itConstitutionalRetention.project(
            row.sourceRaw ?? panic("Missing raw decision"),
            {
              sourceRawObjects: {},
            },
          ),
        ).toEqual({
          type: "source",
          source: { type: "paragraphs", paragraphs: expected },
        });
        const replay = await reparse(storedInput(row));
        expect(replay).toMatchObject({
          type: "parsed",
          result: { fulltext: row.fulltext, documentAst: row.documentAst },
        });
      },
    ),
    { numRuns: 60 },
  );
});

test("Italian ECLI cannot identify two decision types in an annual archive", () => {
  const row = entry("<testo/>");
  const other = row.replace(">O<", ">S<");
  for (const pair of [row + other, other + row]) {
    expect(parseItalianDecisions(wrap(pair)).isErr()).toBe(true);
  }
});

test.each(["", "\n  "])(
  "Italian structural tags separate paragraphs independently of indentation %j",
  async (separator) => {
    const sections = [
      "<fatto>A</fatto>",
      "<diritto>B</diritto>",
      "<diritto>C<em>D</em></diritto>",
    ].join(separator);
    const decisionXml = wrap(entry(`<testo>${sections}</testo>`));
    const row = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-19",
      decisionXml,
      massimeXml: "",
    }).unwrap();
    const expected = [
      "LA CORTE COSTITUZIONALE",
      "ORDINANZA",
      "A",
      "B",
      "CD",
      "PER QUESTI MOTIVI",
    ];
    expect(row.fulltext).toBe(expected.join("\n"));
    expect(row.documentAst.blocks.map((block) => block.plainText)).toEqual(
      expected,
    );
    if (itConstitutionalRetention.type !== "checked") {
      panic("Missing independent Italian retention check");
    }
    expect(
      await itConstitutionalRetention.project(
        row.sourceRaw ?? panic("Missing raw decision"),
        { sourceRawObjects: {} },
      ),
    ).toEqual({
      type: "source",
      source: { type: "paragraphs", paragraphs: expected },
    });
  },
);

const readQuotation = (
  citation: v.InferOutput<typeof provisionCitationSchema>,
  text: string,
) => {
  const result = provisionCitationText(citation, text);
  return result.status === "quoted"
    ? result.quotation
    : panic("Expected an available quotation");
};

const spanSchema = v.pipe(
  provisionCitationSchema,
  v.check((citation) => citation.type === PROVISION_CITATION_TYPE.UNVERIFIED),
);
const citationFields = {
  provisionCitationStatus: v.literal("gap:unverified"),
  provisionCitations: v.array(spanSchema),
};
const archiveWithChildren = (result: IngestionResult) => ({
  ...v.parse(v.looseObject({}), result.metadata["italianArchive"]),
  massime: result.linkedMassime,
});
const projectedCitationSchema = v.object({
  decision: v.object(citationFields),
  massime: v.array(
    v.object({
      testo: v.object({ text: v.string() }),
      originalTextBase64: v.string(),
      ...citationFields,
    }),
  ),
});

test.each([";", ";;", "\n\n", "\r\n \r\n"])(
  "Italian offsets only stop at a clause boundary %j",
  (boundary) => {
    const first = "art. 2, lett. a), e ss. del d.lgs. n. 12/1999";
    const second = "art. 3, primo comma, secondo periodo";
    const third = "art. 4 Cost.";
    const fourth = "art. 5, co. 2, lett. b)";
    const source = `😀 ${first}. Altra frase! ${second}${boundary} ${third} invece ${fourth}? Fine.`;
    const { provisionCitations } = italianProvisionCitations(source);
    expect(
      provisionCitations.map(({ leadStart, clauseEnd }) =>
        source.slice(leadStart, clauseEnd),
      ),
    ).toEqual([
      `${first}. Altra frase! ${second}`,
      second,
      `${third} invece ${fourth}? Fine.`,
      `${fourth}? Fine.`,
    ]);
  },
);

test.each([
  "artt. 2 e 3 del cod. pen.",
  "art. 3 della legge prov. n. 12 del 1999",
  "art. 3 della legge prov. Trento n. 12/1999",
  "art. 3 della legge della Reg. auton. Sardegna n. 12/1999",
  "art. 2 all’art. 5 della Costituzione",
  "artt. 2 e 3 e dell’art. 5 della Costituzione",
  "art. 2 e art. 3 della Costituzione",
  "art. 2,art. 3 nonché art. 4 della Costituzione",
  "artt. 2, primo comma, e 3 della Costituzione",
  "artt. 2, comma 1, e 3, comma 2, della legge n. 12/1999",
  "artt. 2 e 3, commi 1 e 2, della legge n. 12/1999",
  "artt. da 2 a 5 e da 7 a 9 Cost.",
  "artt. 2-bis e 3-quinquies Cost.",
  "artt. da 2 a 5 Cost.",
  "artt. 2, 3, e 4 Cost.",
  "artt. 2-4 della legge n. 12/1999",
  "artt. 2–4 della legge n. 12/1999",
])("Italian provision span keeps %s together", (original) => {
  const prefix = "😀 ";
  const source = `${prefix}${original}; fine.`;
  const span =
    italianProvisionCitations(source).provisionCitations.at(0) ??
    panic("Missing Italian citation");
  expect(source.slice(span.leadStart, span.clauseEnd)).toBe(original);
});

test("ita-constitutional-provision-lists", async () => {
  const number = fc.integer({ min: 1, max: 999 }).map(String);
  const suffix = fc.constantFrom(
    "bis",
    "ter",
    "quater",
    "quinquies",
    "sexies",
    "septies",
    "octies",
    "novies",
    "decies",
    "undecies",
    "duodecies",
    "quaterdecies",
    "vicies",
  );
  const article = fc.oneof(
    number,
    fc
      .tuple(number, fc.constantFrom("-", " ", "", "‑"), suffix)
      .map((parts) => parts.join("")),
  );
  const item = fc.oneof(
    article,
    fc.tuple(article, article).map(([first, last]) => `da ${first} a ${last}`),
    fc
      .tuple(article, fc.constantFrom("-", "–", " \u2014 "), article)
      .map((parts) => parts.join("")),
  );
  const clause = fc.oneof(
    fc.constantFrom(
      ", primo comma",
      ", terzo comma",
      ", ultimo comma",
      ", penultimo comma",
      ", lett. a)",
      ", secondo periodo",
      ", comm. 2-bis",
      ", e ss.",
      ", punto 1.2",
      ", parte non codificata",
    ),
    article.map((value) => `, comma ${value}`),
    fc.tuple(item, item).map(([first, last]) => `, commi ${first} e ${last}`),
  );
  const qualified = fc
    .tuple(item, fc.array(clause, { minLength: 0, maxLength: 2 }))
    .map(([value, clauses]) => value + clauses.join(""));
  const coordinator = fc.constantFrom(
    ", ",
    " e ",
    ", e ",
    " ed ",
    " o ",
    " nonché ",
  );
  const continuation = fc.tuple(
    coordinator,
    fc.constantFrom("", "art. ", "articolo "),
    qualified,
  );
  const contraction = fc.constantFrom(
    "dall'",
    "all'",
    "dell'",
    "dall’",
    "all’",
    "dell’",
  );
  const repeated = fc.tuple(
    fc.constantFrom(" ", " e ", ", "),
    contraction,
    fc.constantFrom("art.", "artt.", "articolo", "articoli"),
    qualified,
  );
  const abbreviation = fc.stringMatching(/^z[a-z]{2,8}$/u);
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  await assertProperty(
    "ita-constitutional-provision-lists",
    fc.property(
      fc.record({
        lead: fc.constantFrom("artt.", "articoli", "Artt."),
        first: qualified,
        rest: fc.array(continuation, { minLength: 0, maxLength: 5 }),
        repeated,
        boundary: fc.constantFrom(";", ";;", ".", "!", "?", "\n\n", "\r\n\r\n"),
        long: fc.stringMatching(/^[a-z]{5,15}$/u),
        prefix: contraction,
        short: fc.constantFrom("cod.", "PROV.", "prov.", "Cost.", "c.", "e."),
        qualifier: fc.constantFrom("Trento", "Bolzano", "Costituzione", "È"),
        initials: fc.constantFrom("c. e.", "C. e.", "c. E.", "C. E."),
        abbreviation,
        punctuation: fc.constantFrom("", ","),
        instrument: fc.constantFrom(
          "Cost.",
          "della Costituzione",
          "della legge n. 12/1999",
          "della legge 11 marzo 1953, n. 87",
          "del d.lgs. n. 12/1999",
        ),
      }),
      async ({
        lead,
        first,
        rest,
        repeated: [join, contracted, nextLead, last],
        boundary,
        long,
        prefix,
        short,
        qualifier,
        initials,
        abbreviation: unlisted,
        punctuation,
        instrument,
      }) => {
        let citation = `${lead} ${first}`;
        const offsets = [0];
        for (const [separator, label, value] of rest) {
          citation += separator;
          if (label) {
            offsets.push(citation.length);
          }
          citation += label + value;
        }
        citation += join + contracted;
        offsets.push(citation.length);
        citation += `${nextLead} ${last}, ${unlisted}. comma ${unlisted}. 2, ${initials} ${short} ${qualifier} ${long}. Sardegna${punctuation} ${instrument}`;
        const source = `Testo precedente${boundary} È richiamato ${prefix}${citation}`;
        const trailing = " come modificati";
        const xml = wrap(
          entry(`<testo>😀 ${source}${trailing}; fine.</testo>`),
        );
        const row = buildItalianDecision({
          period: "2001_oggi",
          asOf: "2026-12-19",
          decisionXml: xml,
          massimeXml: massime.replace("Intervento & natura", () => source),
        }).unwrap();
        const replay = await reparse(storedInput(row));
        if (replay.type !== "parsed") {
          panic("Missing replay of qualified Italian provisions");
        }
        for (const result of [row, replay.result]) {
          const projected = v.parse(
            projectedCitationSchema,
            archiveWithChildren(result),
          );
          const linked =
            projected.massime.at(0) ?? panic("Missing linked massima");
          for (const [text, spans, tail] of [
            [
              result.fulltext ?? panic("Missing decision text"),
              projected.decision.provisionCitations,
              trailing,
            ],
            [linked.testo.text, linked.provisionCitations, ""],
          ] as const) {
            expect(
              spans.map((mention) => readQuotation(mention, text)),
            ).toEqual(offsets.map((offset) => citation.slice(offset) + tail));
            const start = text.indexOf(citation);
            expect(spans).toEqual(
              offsets.map((offset) =>
                v.parse(spanSchema, {
                  type: PROVISION_CITATION_TYPE.UNVERIFIED,
                  leadStart: start + offset,
                  clauseEnd: start + citation.length + tail.length,
                }),
              ),
            );
          }
        }
      },
    ),
    { numRuns: 150 },
  );
});

test("ita-constitutional-linear-citation-metadata", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const checkSize = async (count: number) => {
    const lead = "art. 1, ";
    const source = `${lead.repeat(count)}della Reg. auton. Sardegna n. 12/1999`;
    const row = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-19",
      decisionXml: wrap(entry(`<testo>${source};</testo>`)),
      massimeXml: massime.replace("Intervento & natura", () => source),
    }).unwrap();
    const replay = await reparse(storedInput(row));
    if (replay.type !== "parsed") {
      panic("Missing replay of repeated Italian leads");
    }
    for (const result of [row, replay.result]) {
      // Fixed provenance and XML fields, two offset pairs per lead, and
      // the headnote in plain and reversible form.
      const bytes = Buffer.byteLength(
        JSON.stringify(archiveWithChildren(result)),
      );
      expect(bytes).toBeLessThan(8192 + 2 * 64 * count + 3 * source.length);
      const projected = v.parse(
        projectedCitationSchema,
        archiveWithChildren(result),
      );
      const linked = projected.massime.at(0) ?? panic("Missing linked massima");
      for (const [text, spans] of [
        [
          result.fulltext ?? panic("Missing decision text"),
          projected.decision.provisionCitations,
        ],
        [linked.testo.text, linked.provisionCitations],
      ] as const) {
        expect(spans).toHaveLength(count);
        const first = text.indexOf(source);
        expect(first).toBeGreaterThanOrEqual(0);
        expect(
          spans.every(
            (citation, index) =>
              citation.type === PROVISION_CITATION_TYPE.UNVERIFIED &&
              citation.leadStart === first + index * lead.length &&
              citation.clauseEnd === first + source.length,
          ),
        ).toBe(true);
        // Read a single quotation without materializing every suffix.
        const last = spans.at(-1) ?? panic("Missing final Italian lead");
        expect(readQuotation(last, text)).toBe(
          source.slice((count - 1) * lead.length),
        );
      }
    }
  };
  await checkSize(10_000);
  await assertProperty(
    "ita-constitutional-linear-citation-metadata",
    fc.property(fc.integer({ min: 1, max: 512 }), checkSize),
    { numRuns: 25 },
  );
});

test("ita-constitutional-exposed-citation-spans", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const space = fc.constantFrom(
    " ",
    "  ",
    "\u00a0",
    " \u00a0  ",
    "\t",
    " \n  ",
  );
  const whitespace = fc.record({
    leading: space,
    inside: space,
    beforeLaw: space,
    between: space,
    comma: fc.constantFrom("", ","),
  });
  await assertProperty(
    "ita-constitutional-exposed-citation-spans",
    fc.property(
      whitespace,
      async ({ leading, inside, beforeLaw, between, comma }) => {
        const citation = `artt.${inside}2 e 3, commi 1 e 2${comma}${beforeLaw}della legge n. 12/1999`;
        const second = `art.${inside}3 Cost.`;
        const source = `${leading}${citation}; 😀${between}${second};${leading}`;
        const row = buildItalianDecision({
          period: "2001_oggi",
          asOf: "2026-12-19",
          decisionXml: wrap(entry(`<testo><![CDATA[${source}]]></testo>`)),
          massimeXml: massime.replace("Intervento & natura", () => source),
        }).unwrap();
        const replay = await reparse(storedInput(row));
        if (replay.type !== "parsed") {
          panic("Missing replay of Italian citation spans");
        }
        for (const result of [row, replay.result]) {
          const fulltext = result.fulltext ?? panic("Missing decision text");
          const projected = v.parse(
            projectedCitationSchema,
            archiveWithChildren(result),
          );
          const linked =
            projected.massime.at(0) ?? panic("Missing linked massima");
          expect(fulltext).toContain(source);
          expect(
            Buffer.from(linked.originalTextBase64, "base64").toString("utf-8"),
          ).toBe(source);
          expect(linked.testo.text).toBe(toPlainText(source).unwrap());
          for (const [text, spans, expected] of [
            [
              fulltext,
              projected.decision.provisionCitations,
              [citation, second],
            ],
            [
              linked.testo.text,
              linked.provisionCitations,
              [toPlainText(citation).unwrap(), toPlainText(second).unwrap()],
            ],
          ] as const) {
            expect(
              spans.map((mention) => readQuotation(mention, text)),
            ).toEqual([...expected]);
          }
        }
      },
    ),
    { numRuns: 100 },
  );
});

test("Italian references retain individual list and range spans and reversible XML", () => {
  const citations = [
    "artt. 2, 3 e 21 della Costituzione",
    "articoli 24–26 Cost.",
    "legge n. 12/1999",
  ];
  const xml = wrap(entry(`<testo>😀 ${citations.join("; ")};</testo>`));
  const text =
    parseItalianDecisions(xml).unwrap()[0]?.fullText ?? panic("Missing text");
  const row = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-19",
    decisionXml: xml,
    massimeXml: massime,
  }).unwrap();
  const originalXml =
    "<parametro><codice>1</codice><descrizione>Costituzione</descrizione><articolo>21</articolo></parametro>";
  expect({ italianArchive: archiveWithChildren(row) }).toMatchObject({
    italianArchive: {
      decision: {
        provisionCitationStatus: "gap:unverified",
        provisionCitations: citations.map((original) => ({
          type: PROVISION_CITATION_TYPE.UNVERIFIED,
          leadStart: text.indexOf(original),
          clauseEnd: text.indexOf(original) + original.length,
        })),
      },
      massime: [
        {
          parametri: {
            entries: [
              {
                status: "gap:unverified",
                originalXmlBase64: Buffer.from(originalXml).toBase64(),
              },
            ],
          },
        },
      ],
    },
  });
});

test("ita-constitutional-key", async () => {
  await assertProperty(
    "ita-constitutional-key",
    fc.property(
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 1956, max: 2026 }),
      (number, year) => {
        const row = entry("<testo/>")
          .replace(">2001<", () => `>${year}<`)
          .replace(">1<", () => `>${number}<`);
        const changed = row
          .replace(">O<", ">S<")
          .replace(/<ecli>.*?<\/ecli>/u, "");
        const result = parseItalianDecisions(wrap(row + changed)).unwrap();
        expect(result.map((item) => item.decisionId)).toEqual([
          `${year}:${number}:O`,
          `${year}:${number}:S`,
        ]);
        expect(parseItalianDecisions(wrap(row + row)).isErr()).toBe(true);
      },
    ),
    { numRuns: 60 },
  );
});

test("conflicting identifiers stay unjoined and malformed archives fail closed", () => {
  const row = entry("<testo/>").replace("COST:2001", "COST:2000");
  expect(parseItalianDecisions(wrap(row)).unwrap()[0]?.ecli).toEqual({
    status: "conflict",
    text: "ECLI:IT:COST:2000:1",
  });
  expect(
    parseItalianDecisions(
      wrap(row.replace(/<ecli>.*?<\/ecli>/u, "")),
    ).unwrap()[0]?.ecli.status,
  ).toBe("absent");
  for (const xml of [
    "<",
    wrap(""),
    `<!DOCTYPE elenco_pronunce>${wrap(row)}`,
    wrap(row.replace(">1<", "><")),
  ]) {
    expect(parseItalianDecisions(xml).isErr()).toBe(true);
  }
  expect(
    parseItalianMassime(massime.replace(note, () => note + note)).isErr(),
  ).toBe(true);
});

test("the pending Italian source builds and replays one persistable decision without downloading an archive", async () => {
  const key = ADAPTER_KEYS.IT_CONSTITUTIONAL;
  expect(isAdapterActive(key, readAdapterActivation({}))).toBe(false);
  expect(ADAPTER_MANIFESTS[key].schedule).toBe(ADAPTER_SCHEDULE.ON_REQUEST);
  expect(PUBLIC_COUNTRY_CAPABILITIES.ITA.caseLaw).toBe("pending_public");
  const adapter = await loadAdapterByKey(key);
  if (!adapter?.reparseStoredRaw) {
    panic("Missing Italian adapter or replay");
  }
  const built = await adapter.reconciliation.buildDecision({
    period: "2001_oggi",
    asOf: "2026-12-19",
    decisionXml: wrap(entry("<testo>Testo della decisione.</testo>")),
    massimeXml: massime,
  });
  if (built.type !== "built") {
    panic("Missing annual decision");
  }
  const row = built.decision;
  expect(row).toMatchObject({
    country: "ITA",
    sourceDocumentId: "2001:1:O",
    linkedMassime: [{ massimaId: "1" }],
    decisionType: "ordinanza",
    decisionDate: "2000-12-15",
    metadata: {
      sourceAttribution: {
        publisher: "Corte costituzionale",
        licence: "CC-BY-SA-3.0",
        adaptation: { type: "adapted" },
      },
      italianArchive: {
        source: { licence: "CC BY-SA 3.0" },
      },
    },
  });
  expect(row.fulltext).toContain("Testo della decisione.");
  expect(row.fulltext).not.toContain("Intervento");
  const replay = await adapter.reparseStoredRaw(storedInput(row));
  expect(replay).toMatchObject({
    type: "parsed",
    result: {
      rawHash: row.rawHash,
      sourceDocumentId: row.sourceDocumentId,
      fulltext: row.fulltext,
    },
  });
});

test("Italian retrieval evidence verifies the census digest without changing document identity", () => {
  const payload = {
    period: "1956_1980",
    asOf: "2026-12-19",
    decisionXml: wrap(entry("<testo/>")).replaceAll("2001", "1956"),
    massimeXml: "",
    retrieval: {
      retrievedAt: "2026-12-20T00:00:00Z",
      pronunceSha256:
        "d9a40f7d2935e33306700ca7003c1633171e2e1a2e10ef1673c21cca8c9726cc",
      massimeSha256: "0".repeat(64),
    },
  } as const;
  const later = {
    ...payload,
    retrieval: { ...payload.retrieval, retrievedAt: "2026-12-21T00:00:00Z" },
  };
  const first = buildItalianDecision(payload).unwrap();
  expect(first.metadata).toMatchObject({
    italianArchive: {
      source: {
        censusAsOf: payload.asOf,
        pronunceCensusMatch: "matched",
        retrieval: payload.retrieval,
      },
    },
  });
  expect(buildItalianDecision(later).unwrap().rawHash).toBe(first.rawHash);
  const { revisionOf } = itConstitutionalAdapter.reconciliation;
  expect(revisionOf(payload)).toEqual(revisionOf(later));
});

test("the archive cursor resumes the same publication year then advances without another download", async () => {
  const rows = Array.from({ length: 21 }, (_, index) =>
    entry("<testo/>")
      .replace(">1<", () => `>${index + 1}<`)
      .replace("COST:2001:1", () => `COST:2001:${index + 1}`),
  ).join("");
  const documents = await italianPeriodZip(
    "Pronunce",
    wrap(rows).replaceAll("2001", "1956"),
  );
  const notes = await italianPeriodZip(
    "Massime",
    massime.replaceAll("2001", "1956"),
  );
  let requests = 0;
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      requests++;
      const url = new URL(input instanceof Request ? input.url : String(input));
      return await Promise.resolve(
        new Response(url.pathname.includes("Pronunce") ? documents : notes, {
          headers: {
            "Content-Type": "application/zip",
            "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT",
          },
        }),
      );
    }),
    async () => {
      const first = (
        await itConstitutionalAdapter.fetchPage(null, {})
      ).unwrap();
      expect(first.publisherRequest).toBe(PUBLISHER_REQUEST.ANSWERED);
      expect(first.decisions.length).toBe(20);
      const downloaded =
        first.decisions.at(0) ?? panic("Missing archive decision");
      expect(downloaded.metadata).toMatchObject({
        italianArchive: {
          source: {
            censusAsOf: "2026-12-19",
            pronunceCensusMatch: "changed",
            retrieval: {
              retrievedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/u),
              pronunceSha256: sha256Hex(documents),
              massimeSha256: sha256Hex(notes),
              modifiedAt: {
                pronunce: Date.UTC(2026, 11, 30, 4, 11, 48),
                massime: Date.UTC(2026, 11, 30, 4, 11, 48),
              },
            },
          },
        },
      });
      const replay =
        itConstitutionalAdapter.reparseStoredRaw ??
        panic("Missing Italian replay");
      expect(await replay(storedInput(downloaded))).toMatchObject({
        type: "parsed",
        result: { metadata: downloaded.metadata, rawHash: downloaded.rawHash },
      });
      const tail = (
        await itConstitutionalAdapter.fetchPage(first.nextCursor, {})
      ).unwrap();
      expect(tail.decisions.map((row) => row.sourceDocumentId)).toEqual([
        "1956:21:O",
      ]);
      expect(tail.publisherRequest).toBe(PUBLISHER_REQUEST.NONE);
      expect(tail.nextCursor).toBe(
        `1957:0::${sha256Hex(documents)}:${sha256Hex(notes)}`,
      );
      const wrongRevision = `1956:1:${"0".repeat(64)}:${sha256Hex(documents)}:${sha256Hex(notes)}`;
      const restarted = (
        await itConstitutionalAdapter.fetchPage(wrongRevision, {})
      ).unwrap();
      expect(restarted.decisions.at(0)?.sourceDocumentId).toBe("1956:1:O");
      const next = (
        await itConstitutionalAdapter.fetchPage(tail.nextCursor, {})
      ).unwrap();
      expect(next.decisions.at(0)?.sourceDocumentId).toBe("1957:1:O");
      expect(requests).toBe(2);
    },
  );
});

test("Italian line breaks and dal ranges reach the reader through replay", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const markup = "art. 3<br/>della Costituzione; articoli dal 3 al 5 Cost.";
  const row = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-19",
    decisionXml: wrap(entry(`<testo>${markup};</testo>`)),
    massimeXml: massime.replace(
      "<![CDATA[Intervento & natura]]>",
      () => markup,
    ),
  }).unwrap();
  const replay = await reparse(storedInput(row));
  if (replay.type !== "parsed") {
    panic("Missing Italian break replay");
  }
  for (const result of [row, replay.result]) {
    const preview = await withProvisionQuotations({
      metadata: result.metadata,
      readMassime: async () =>
        await Promise.resolve(
          result.linkedMassime ?? panic("Missing children"),
        ),
      readFulltext: async () =>
        await Promise.resolve({
          type: "text",
          text: result.fulltext ?? panic("Missing fulltext"),
        } as const),
    });
    const items = [
      "art. 3\ndella Costituzione",
      "articoli dal 3 al 5 Cost.",
    ].map((quotation) => ({
      target: "decision" as const,
      quotation,
    }));
    expect(preview.provisionQuotations).toEqual({
      items: [
        ...items,
        ...items.map(({ quotation }) => ({
          quotation,
          target: { massimaNumber: "1" },
        })),
      ],
      quoted: 4,
      omitted: 0,
      unavailable: 0,
    });
  }
});

test("ita-constitutional-linear-massima-headers", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const marker = "H".repeat(40 * 1024);
  const evidence = { period: "2001_oggi", asOf: "2001-12-31" } as const;
  const checkSize = async (count: number) => {
    const number = String(Math.min(count, 9999));
    const withNumber = (xml: string) =>
      xml.replace("<numero_pronuncia>1<", () => `<numero_pronuncia>${number}<`);
    const decisionXml = withNumber(wrap(entry("<testo>Testo</testo>")));
    const pronunce = await archive("Pronunce", decisionXml);
    const children = Array.from(
      { length: count },
      (_, i) =>
        `<massima><numero>${i + 1}</numero><testo>Nota</testo></massima>`,
    ).join("");
    const xml = withNumber(massime)
      .replace(
        "<tipologia_giudizio/>",
        () => `<tipologia_giudizio>${marker}</tipologia_giudizio>`,
      )
      .replace(note, () => children);
    const opened = openItalianArchive({
      ...evidence,
      pronunce,
      massime: await archive("Massime", xml),
    }).unwrap();
    const snapshot = (await opened.read(2001)).unwrap();
    const massimeXml =
      snapshot.decisions.at(0)?.massimeXml ?? panic("Missing grouped massime");
    const payload = { ...evidence, decisionXml, massimeXml };
    const row = buildItalianDecision(payload).unwrap();
    const replay = await reparse(storedInput(row));
    if (replay.type !== "parsed") {
      panic("Missing Italian group replay");
    }
    expect(replay.result.rawHash).toBe(row.rawHash);
    for (const value of [
      massimeXml,
      JSON.stringify(
        itConstitutionalAdapter.reconciliation.revisionOf(payload),
      ),
      row.sourceRaw ?? panic("Missing XML envelope"),
      JSON.stringify(archiveWithChildren(row)),
      JSON.stringify(archiveWithChildren(replay.result)),
    ]) {
      expect(value.split(marker).length).toBe(2);
      expect(Buffer.byteLength(value)).toBeLessThan(
        8192 + marker.length + count * 768,
      );
    }
    const projected = v.parse(
      v.object({
        massimaHeaders: v.array(
          v.object({ tipologia_giudizio: v.object({ text: v.string() }) }),
        ),
        massime: v.array(v.looseObject({ headerIndex: v.number() })),
      }),
      archiveWithChildren(replay.result),
    );
    expect(
      projected.massimaHeaders.map((header) => header.tipologia_giudizio.text),
    ).toEqual([marker]);
    expect(projected.massime).toHaveLength(count);
    expect(JSON.stringify(row.metadata)).not.toContain("Nota");
    expect(
      projected.massime.every(
        (item) =>
          item.headerIndex === 0 &&
          !Object.hasOwn(item, "decisionId") &&
          !Object.hasOwn(item, "tipologia_giudizio") &&
          /^\d{1,5}$/u.test(String(item["massimaId"])),
      ),
    ).toBe(true);
  };
  await checkSize(10_000);
  await assertProperty(
    "ita-constitutional-linear-massima-headers",
    fc.property(fc.integer({ min: 1, max: 128 }), checkSize),
    { numRuns: 10 },
  );
});

test("ita-constitutional-identity-bounds", async () => {
  await assertProperty(
    "ita-constitutional-identity-bounds",
    fc.property(
      fc.integer({ min: 5, max: 40_960 }),
      fc.constantFrom("1", "9"),
      (length, digit) => {
        for (const [field, value] of [
          ["anno_pronuncia", digit.repeat(length)],
          ["numero_pronuncia", digit.repeat(length)],
          ["tipologia_pronuncia", "X".repeat(length)],
          ["tipologia_pronuncia", "Z"],
        ] as const) {
          const change = (xml: string) =>
            xml.replace(
              new RegExp(`<${field}>[^<]+<`, "u"),
              () => `<${field}>${value}<`,
            );
          for (const result of [
            parseItalianDecisions(change(wrap(entry("<testo/>")))),
            parseItalianMassime(change(massime)),
          ]) {
            expect(result.isErr() && result.error._tag).toBe(
              "InvalidItalianIdentity",
            );
          }
        }
      },
    ),
    { numRuns: 12 },
  );
});

test("massima paragraphs delimit clauses while inline breaks keep the instrument through replay", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing replay");
  const row = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-19",
    decisionXml: wrap(entry("<testo>Testo</testo>")),
    massimeXml: massime.replace(
      "<![CDATA[Intervento & natura]]>",
      "<p>Premessa</p><p>art. 3<br/>della Costituzione</p><p>articoli dal 3 al 5 Cost.</p>",
    ),
  }).unwrap();
  const replay = await reparse(storedInput(row));
  if (replay.type !== "parsed") {
    panic("Missing structured massima replay");
  }
  for (const result of [row, replay.result]) {
    const expected =
      "Premessa\n\nart. 3\ndella Costituzione\n\narticoli dal 3 al 5 Cost.";
    const projection = v.parse(
      projectedCitationSchema,
      archiveWithChildren(result),
    );
    const child = projection.massime.at(0) ?? panic("Missing massima");
    expect(child.testo.text).toBe(expected);
    expect(
      Buffer.from(child.originalTextBase64, "base64").toString("utf-8"),
    ).toBe(expected);
    expect(
      child.provisionCitations.map((c) => readQuotation(c, child.testo.text)),
    ).toEqual(["art. 3\ndella Costituzione", "articoli dal 3 al 5 Cost."]);
    expect(JSON.stringify(result.metadata)).not.toContain("Premessa");
  }
});

test("empty headnote group is accepted as publisher-states-none, counted, and updated when headnotes later arrive", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const emptyMassime = massime.replace(
    `<massime>${note}</massime>`,
    "<massime/>",
  );
  const parsedEmpty = parseItalianMassime(emptyMassime).unwrap();
  expect(parsedEmpty.records).toEqual([]);
  expect(parsedEmpty.emptyGroupCount).toBe(1);
  expect(parsedEmpty.headers).toHaveLength(1);
  expect(parsedEmpty.headers[0]?.fields.headnotesState).toBe(
    "publisher-states-none",
  );

  // Broken groups are still refused.
  expect(
    parseItalianMassime(
      massime.replace(`<massime>${note}</massime>`, ""),
    ).isErr(),
  ).toBe(true);
  expect(
    parseItalianMassime(
      massime.replace(
        `<massime>${note}</massime>`,
        "<massime><nota/></massime>",
      ),
    ).isErr(),
  ).toBe(true);
  expect(
    parseItalianMassime(massime.replace("<numero>1</numero>", "")).isErr(),
  ).toBe(true);

  const pronunce = await archive(
    "Pronunce",
    wrap(entry("<testo>Testo</testo>")),
  );
  const openedEmpty = openItalianArchive({
    period: "2001_oggi",
    asOf: "2001-12-31",
    pronunce,
    massime: await archive("Massime", emptyMassime),
  }).unwrap();
  const emptySnap = (await openedEmpty.read(2001)).unwrap();
  expect(emptySnap.emptyMassimeGroupCount).toBe(1);
  expect(emptySnap.massime).toEqual([]);

  const firstRun = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2001-12-31",
    decisionXml: wrap(entry("<testo>Testo</testo>")),
    massimeXml: emptySnap.decisions[0]?.massimeXml ?? panic("Missing xml"),
  }).unwrap();
  expect(firstRun.linkedMassime).toEqual([]);
  expect(firstRun.metadata).toMatchObject({
    italianArchive: {
      headnotesAvailability: {
        status: "publisher-states-none",
        count: 0,
        emptyGroups: 1,
      },
      massimaCitationCount: 0,
    },
  });
  const firstReplay = await reparse(storedInput(firstRun));
  expect(firstReplay).toMatchObject({
    type: "parsed",
    result: { rawHash: firstRun.rawHash, metadata: firstRun.metadata },
  });

  // Next run: publisher adds a headnote for the same decision.
  const openedPopulated = openItalianArchive({
    period: "2001_oggi",
    asOf: "2001-12-31",
    pronunce,
    massime: await archive("Massime", massime),
  }).unwrap();
  const populatedSnap = (await openedPopulated.read(2001)).unwrap();
  expect(populatedSnap.emptyMassimeGroupCount).toBe(0);
  expect(populatedSnap.massime).toHaveLength(1);

  const secondRun = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2001-12-31",
    decisionXml: wrap(entry("<testo>Testo</testo>")),
    massimeXml: populatedSnap.decisions[0]?.massimeXml ?? panic("Missing xml"),
  }).unwrap();
  expect(secondRun.sourceDocumentId).toBe(firstRun.sourceDocumentId);
  expect(secondRun.rawHash).not.toBe(firstRun.rawHash);
  expect(secondRun.linkedMassime).toHaveLength(1);
  expect(secondRun.metadata).toMatchObject({
    italianArchive: {
      headnotesAvailability: {
        status: "present",
        count: 1,
        emptyGroups: 0,
      },
    },
  });
  const secondReplay = await reparse(storedInput(secondRun));
  expect(secondReplay).toMatchObject({
    type: "parsed",
    result: {
      rawHash: secondRun.rawHash,
      linkedMassime: secondRun.linkedMassime,
    },
  });
});

test("real walk handles cross-year records: only in 1980, in both equal, in both different, re-reading 1980 after 1982, and reconciliation", async () => {
  const reparse =
    itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing Italian replay");
  const makeEntry = (yr: string, num: string, bodyText: string) =>
    `<pronuncia><pronuncia_testata><anno_pronuncia>${yr}</anno_pronuncia><numero_pronuncia>${num}</numero_pronuncia><ecli>ECLI:IT:COST:${yr}:${num}</ecli><tipologia_pronuncia>S</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>10/03/${yr}</data_decisione><data_deposito>20/03/${yr}</data_deposito></pronuncia_testata><pronuncia_testo><collegio><titolo>LA CORTE COSTITUZIONALE</titolo></collegio><epigrafe><titolo>SENTENZA</titolo></epigrafe><testo>${bodyText}</testo><dispositivo>PER QUESTI MOTIVI</dispositivo></pronuncia_testo></pronuncia>`;
  const makeMassima = (yr: string, num: string, notaText: string) =>
    `<pronuncia><pronuncia_testata><anno_pronuncia>${yr}</anno_pronuncia><numero_pronuncia>${num}</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia><data_decisione>10/03/${yr}</data_decisione><data_deposito>20/03/${yr}</data_deposito><tipologia_giudizio/></pronuncia_testata><massime><massima><numero>1</numero><titolo>TITOLO</titolo><testo>${notaText}</testo></massima></massime></pronuncia>`;

  const buildPeriod = async (
    first: number,
    last: number,
    overrideYear: number,
    pXml: string,
    mXml: string,
  ) => {
    const pOuter = new ZipArchive();
    const mOuter = new ZipArchive();
    for (let y = first; y <= last; y++) {
      const pInner = new ZipArchive();
      const mInner = new ZipArchive();
      pInner.set(
        `Cc_Opendata_Pronunce_${y}.xml`,
        y === overrideYear
          ? pXml
          : `<elenco_pronunce>${makeEntry(String(y), "1", `Testo ${y}`)}</elenco_pronunce>`,
      );
      mInner.set(
        `Cc_Opendata_Massime_${y}.xml`,
        y === overrideYear
          ? mXml
          : `<corte_costituzionale_archiviomassime>${makeMassima(String(y), "1", `Nota ${y}`)}</corte_costituzionale_archiviomassime>`,
      );
      pOuter.set(`Cc_Opendata_Pronunce_${y}.zip`, await pInner.generate());
      mOuter.set(`Cc_Opendata_Massime_${y}.zip`, await mInner.generate());
    }
    return {
      pronunce: await pOuter.generate(),
      massime: await mOuter.generate(),
    };
  };

  const entry1980 = makeEntry("1980", "1", "Testo del 1980");
  const entry1982Own = makeEntry("1982", "1", "Testo 1 del 1982");
  const misfiled1982 = makeEntry("1982", "69", "Testo del 1982 in file 1980");
  const differing1982 = makeEntry("1982", "69", "Testo del 1982 nel file 1982");
  const pronunce1980 = `<elenco_pronunce>${entry1980}${misfiled1982}</elenco_pronunce>`;
  const massime1980 = `<corte_costituzionale_archiviomassime>${makeMassima("1980", "1", "Nota 1980")}${makeMassima("1982", "69", "Nota 1982")}</corte_costituzionale_archiviomassime>`;
  const p1956 = await buildPeriod(1956, 1980, 1980, pronunce1980, massime1980);

  const runWalk = async (
    p1981: { pronunce: Uint8Array; massime: Uint8Array },
    fn: (
      events: {
        level: "info" | "warn";
        message: string;
        attrs?: Record<string, unknown> | undefined;
      }[],
      requestedUrls: string[],
    ) => Promise<void>,
  ) => {
    const events: {
      level: "info" | "warn";
      message: string;
      attrs?: Record<string, unknown> | undefined;
    }[] = [];
    const requestedUrls: string[] = [];
    const sink = getIngestionDiagnosticsSink();
    const origInfo = sink.info;
    const origWarn = sink.warn;
    // Reset archiveReader state via cursor=null on a clean fetch mock.
    sink.info = (message, attrs) => {
      events.push({ level: "info", message, attrs });
      origInfo(message, attrs);
    };
    sink.warn = (message, attrs) => {
      events.push({ level: "warn", message, attrs });
      origWarn(message, attrs);
    };
    try {
      await withTestFetch(
        asFetchMock(async (input: string | URL | Request) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          requestedUrls.push(url.pathname);
          const sourcePeriod = url.pathname.includes("1956_1980")
            ? p1956
            : p1981;
          const bytes = url.pathname.includes("Pronunce")
            ? sourcePeriod.pronunce
            : sourcePeriod.massime;
          return await Promise.resolve(
            new Response(bytes, {
              headers: {
                "Content-Type": "application/zip",
                "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT",
              },
            }),
          );
        }),
        async () => {
          // Reset module-level archiveReader by starting a fresh walk.
          (await itConstitutionalAdapter.fetchPage(null, {})).unwrap();
          events.length = 0;
          requestedUrls.length = 0;
          await fn(events, requestedUrls);
        },
      );
    } finally {
      sink.info = origInfo;
      sink.warn = origWarn;
    }
  };

  // Case 1: 1982:69:S exists ONLY in 1980 (not in 1982).
  const p1981Without = await buildPeriod(
    1981,
    2000,
    1982,
    `<elenco_pronunce>${entry1982Own}</elenco_pronunce>`,
    `<corte_costituzionale_archiviomassime>${makeMassima("1982", "1", "Nota 1 1982")}</corte_costituzionale_archiviomassime>`,
  );
  await runWalk(p1981Without, async (events, urls) => {
    const cursor1980 = `1980:0::${sha256Hex(p1956.pronunce)}:${sha256Hex(p1956.massime)}`;
    const page1980 = (
      await itConstitutionalAdapter.fetchPage(cursor1980, {})
    ).unwrap();
    expect(page1980.decisions.map((d) => d.sourceDocumentId)).toEqual([
      "1980:1:S",
      "1982:69:S",
    ]);
    const misfiled =
      page1980.decisions.find((d) => d.sourceDocumentId === "1982:69:S") ??
      panic("Missing 1982:69:S");
    expect(String(misfiled.caseNumber)).toBe("S 69/1982");
    expect(misfiled.metadata).toMatchObject({
      italianArchive: {
        decision: { year: "1982", archiveYear: 1980, filedOutOfYear: true },
      },
    });
    expect(await reparse(storedInput(misfiled))).toMatchObject({
      type: "parsed",
      result: { sourceDocumentId: "1982:69:S", rawHash: misfiled.rawHash },
    });
    expect(
      events.find(
        (e) => e.message === "case_law.ingestion.annual_archive_summary",
      )?.attrs,
    ).toMatchObject({
      source: "it-constitutional",
      year: 1980,
      fileEntries: 2,
      takenHere: 2,
      leftToOwnYear: 0,
      emptyHeadnoteGroups: 0,
    });
    expect(events.filter((e) => e.level === "warn")).toEqual([]);
    // Reconciliation agrees with the walk in both years.
    const rec1980 = await itConstitutionalAdapter.reconciliation.listSlicePage({
      slice: "1980",
      page: 0,
    });
    expect(rec1980.publisherCount).toBe(2);
    expect(
      rec1980.items.map((i) =>
        i.identity.type === "document"
          ? i.identity.sourceDocumentId
          : panic("Expected document identity"),
      ),
    ).toEqual(["1980:1:S", "1982:69:S"]);
    const rec1982 = await itConstitutionalAdapter.reconciliation.listSlicePage({
      slice: "1982",
      page: 0,
    });
    expect(rec1982.publisherCount).toBe(1);
    expect(
      rec1982.items.map((i) =>
        i.identity.type === "document"
          ? i.identity.sourceDocumentId
          : panic("Expected document identity"),
      ),
    ).toEqual(["1982:1:S"]);
    // 1981_2000 was fetched once for the cross-year lookup and reused for 1982.
    expect(urls.filter((u) => u.includes("1981_2000"))).toHaveLength(2);
  });

  // Case 2: 1982:69:S stands in BOTH 1980 and 1982, and both copies are equal.
  const p1981Equal = await buildPeriod(
    1981,
    2000,
    1982,
    `<elenco_pronunce>${entry1982Own}${misfiled1982}</elenco_pronunce>`,
    `<corte_costituzionale_archiviomassime>${makeMassima("1982", "1", "Nota 1 1982")}${makeMassima("1982", "69", "Nota 1982")}</corte_costituzionale_archiviomassime>`,
  );
  await runWalk(p1981Equal, async (events) => {
    const cursor1980 = `1980:0::${sha256Hex(p1956.pronunce)}:${sha256Hex(p1956.massime)}`;
    const cursor1982 = `1982:0::${sha256Hex(p1981Equal.pronunce)}:${sha256Hex(p1981Equal.massime)}`;
    const page1980 = (
      await itConstitutionalAdapter.fetchPage(cursor1980, {})
    ).unwrap();
    expect(page1980.decisions.map((d) => d.sourceDocumentId)).toEqual([
      "1980:1:S",
    ]);
    expect(
      events.find(
        (e) => e.message === "case_law.ingestion.annual_archive_summary",
      )?.attrs,
    ).toMatchObject({
      year: 1980,
      fileEntries: 2,
      takenHere: 1,
      leftToOwnYear: 1,
      emptyHeadnoteGroups: 0,
    });
    expect(events.filter((e) => e.level === "warn")).toEqual([]);

    const page1982 = (
      await itConstitutionalAdapter.fetchPage(cursor1982, {})
    ).unwrap();
    expect(page1982.decisions.map((d) => d.sourceDocumentId)).toEqual([
      "1982:1:S",
      "1982:69:S",
    ]);
    const ownCopy =
      page1982.decisions.find((d) => d.sourceDocumentId === "1982:69:S") ??
      panic("Missing own-year 1982:69:S");
    expect(ownCopy.metadata).toMatchObject({
      italianArchive: {
        decision: { year: "1982", archiveYear: 1982, filedOutOfYear: false },
      },
    });
    // Reconciliation agrees in both years: neither calls 1982:69:S missing or surplus.
    const rec1980 = await itConstitutionalAdapter.reconciliation.listSlicePage({
      slice: "1980",
      page: 0,
    });
    expect(rec1980.publisherCount).toBe(1);
    expect(
      rec1980.items.map((i) =>
        i.identity.type === "document"
          ? i.identity.sourceDocumentId
          : panic("Expected document identity"),
      ),
    ).toEqual(["1980:1:S"]);
    const rec1982 = await itConstitutionalAdapter.reconciliation.listSlicePage({
      slice: "1982",
      page: 0,
    });
    expect(rec1982.publisherCount).toBe(2);
    expect(
      rec1982.items.map((i) =>
        i.identity.type === "document"
          ? i.identity.sourceDocumentId
          : panic("Expected document identity"),
      ),
    ).toEqual(["1982:1:S", "1982:69:S"]);
  });

  // Case 3 & 4: In BOTH 1980 and 1982, and DIFFERENT; re-reading 1980 after 1982 changes nothing.
  const p1981Diff = await buildPeriod(
    1981,
    2000,
    1982,
    `<elenco_pronunce>${entry1982Own}${differing1982}</elenco_pronunce>`,
    `<corte_costituzionale_archiviomassime>${makeMassima("1982", "1", "Nota 1 1982")}${makeMassima("1982", "69", "Nota 1982")}</corte_costituzionale_archiviomassime>`,
  );
  await runWalk(p1981Diff, async (events) => {
    const cursor1980 = `1980:0::${sha256Hex(p1956.pronunce)}:${sha256Hex(p1956.massime)}`;
    const cursor1982 = `1982:0::${sha256Hex(p1981Diff.pronunce)}:${sha256Hex(p1981Diff.massime)}`;
    const page1980 = (
      await itConstitutionalAdapter.fetchPage(cursor1980, {})
    ).unwrap();
    expect(page1980.decisions.map((d) => d.sourceDocumentId)).toEqual([
      "1980:1:S",
    ]);
    expect(
      events.find(
        (e) =>
          e.level === "warn" &&
          e.message === "case_law.ingestion.cross_year_duplicate_differs",
      )?.attrs,
    ).toMatchObject({
      source: "it-constitutional",
      decisionId: "1982:69:S",
      archiveYear: 1980,
      ownYear: 1982,
      decisionXmlDiffers: true,
      massimeXmlDiffers: false,
    });

    const page1982 = (
      await itConstitutionalAdapter.fetchPage(cursor1982, {})
    ).unwrap();
    const ownCopy =
      page1982.decisions.find((d) => d.sourceDocumentId === "1982:69:S") ??
      panic("Missing own-year 1982:69:S");
    expect(ownCopy.fulltext).toContain("Testo del 1982 nel file 1982");

    // Re-reading 1980 after 1982 emits only 1980:1:S and never overwrites 1982:69:S.
    const reread1980 = (
      await itConstitutionalAdapter.fetchPage(cursor1980, {})
    ).unwrap();
    expect(reread1980.decisions.map((d) => d.sourceDocumentId)).toEqual([
      "1980:1:S",
    ]);
  });
});

test("1956-2000 fixed-width line wraps are joined safely while 2001+ stays byte-for-byte unchanged", async () => {
  const makeFixedWidthXml = (yr: string, bodyInner: string) =>
    `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>${yr}</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><ecli>ECLI:IT:COST:${yr}:1</ecli><tipologia_pronuncia>S</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>10/03/${yr}</data_decisione><data_deposito>20/03/${yr}</data_deposito></pronuncia_testata><pronuncia_testo>${bodyInner}</pronuncia_testo></pronuncia></elenco_pronunce>`;

  const wrappedProse = [
    "Nel giudizio di legittimità costituzionale dell'art. 1 della legge",
    "promosso con ordinanza emessa dal Tribunale di prova in data 10 gennaio.",
    "",
    "1. - La questione è stata sollevata con riferimento al principio",
    "di eguaglianza e alla tutela della libertà personale nel procedimento.",
    "Presidente: prof. Nome Uno;",
    "Giudici: avv. Nome Due, dott. Nome Tre, prof. Nome Quattro, avv. Nome",
    "Cinque.",
    "«Il testo citato resta su riga separata»",
    "La parola spezzata dal trattino costi-",
    "tuzionale non viene mai riunita.",
    "                    Firma Uno - Firma Due",
    "                    Firma Tre - Cancelliere",
    "COSTITUZIONALEcomposta resta senza spazio inventato dentro la riga.",
  ].join("\r\n");

  const body1985 = `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori</collegio><epigrafe><titolo>SENTENZA</titolo></epigrafe><testo>${wrappedProse}</testo><dispositivo>PER QUESTI MOTIVI</dispositivo>`;
  const parsed1985 = parseItalianDecisions(
    makeFixedWidthXml("1985", body1985),
  ).unwrap();
  const rec1985 = parsed1985[0] ?? panic("Missing 1985 decision");

  // 1. Non-whitespace characters are identical before and after.
  const rawJoined = `LA CORTE COSTITUZIONALEcomposta dai signoriSENTENZA${wrappedProse}PER QUESTI MOTIVI`;
  expect(rec1985.fullText.replace(/\s+/gu, "")).toBe(
    rawJoined.replace(/\s+/gu, ""),
  );
  // 2. Adjacent XML elements (<titolo> + text) keep their boundary; internal missing space stays untouched.
  expect(rec1985.paragraphs[0]).toBe("LA CORTE COSTITUZIONALE");
  expect(rec1985.paragraphs[1]).toBe("composta dai signori");
  expect(rec1985.fullText).toContain(
    "COSTITUZIONALEcomposta resta senza spazio",
  );
  // 3. Fixed-width prose lines join into one paragraph.
  expect(rec1985.paragraphs).toContain(
    "Nel giudizio di legittimità costituzionale dell'art. 1 della legge promosso con ordinanza emessa dal Tribunale di prova in data 10 gennaio.",
  );
  // 4. Numbered point, Presidente:, Giudici:, quoted list, and signature blocks keep their starts.
  expect(rec1985.paragraphs).toContain(
    "1. - La questione è stata sollevata con riferimento al principio di eguaglianza e alla tutela della libertà personale nel procedimento.",
  );
  expect(rec1985.paragraphs).toContain("Presidente: prof. Nome Uno;");
  expect(rec1985.paragraphs).toContain(
    "Giudici: avv. Nome Due, dott. Nome Tre, prof. Nome Quattro, avv. Nome Cinque.",
  );
  expect(rec1985.paragraphs).toContain(
    "«Il testo citato resta su riga separata»",
  );
  expect(rec1985.paragraphs).toContain(
    "                    Firma Uno - Firma Due",
  );
  expect(rec1985.paragraphs).toContain(
    "                    Firma Tre - Cancelliere",
  );
  // 5. Word divided by a hyphen at line end is NOT joined and is counted.
  expect(rec1985.paragraphs).toContain(
    "La parola spezzata dal trattino costi-",
  );
  expect(rec1985.paragraphs).toContain("tuzionale non viene mai riunita.");
  expect(rec1985.hyphenatedLineBreaks).toBe(1);

  // 6. From 2001 onward: byte-for-byte unchanged (no lines joined, hyphenatedLineBreaks = 0).
  const parsed2001 = parseItalianDecisions(
    makeFixedWidthXml("2001", body1985),
  ).unwrap();
  const rec2001 = parsed2001[0] ?? panic("Missing 2001 decision");
  expect(rec2001.paragraphs).toContain(
    "Nel giudizio di legittimità costituzionale dell'art. 1 della legge",
  );
  expect(rec2001.paragraphs).toContain(
    "promosso con ordinanza emessa dal Tribunale di prova in data 10 gennaio.",
  );
  expect(rec2001.hyphenatedLineBreaks).toBe(0);

  // 7. Property: non-whitespace characters are always preserved identically for 1956-2000.
  await assertProperty(
    "1956-2000 fixed-width line wraps are joined safely while 2001+ stays byte-for-byte unchanged",
    fc.property(
      fc.array(
        fc.constantFrom(
          "Nel giudizio di legittimità costituzionale dell'articolo 3 della Costituzione",
          "promosso con ordinanza del tribunale di esempio nel procedimento pendente.",
          "1. - Primo motivo di ricorso formulato dalla parte ricorrente in udienza.",
          "Presidente: prof. Alfa;",
          "Giudici: dott. Beta, avv. Gamma, prof. Delta, dott. Epsilon, avv. Zeta",
          "parola spezzata costi-",
          "tuzionale nel testo.",
          "                    Firma Alfa - Firma Beta",
          "«Testo citato tra virgolette»",
          "",
        ),
        { minLength: 1, maxLength: 15 },
      ),
      (lines) => {
        const text = lines.join("\r\n");
        const xml = makeFixedWidthXml(
          "1975",
          `<collegio><titolo>CORTE</titolo></collegio><epigrafe/><testo>${text}</testo><dispositivo>FINE</dispositivo>`,
        );
        const rec = parseItalianDecisions(xml).unwrap()[0] ?? panic("Missing");
        expect(rec.fullText.replace(/\s+/gu, "")).toBe(
          `CORTE${text}FINE`.replace(/\s+/gu, ""),
        );
      },
    ),
    { numRuns: 50 },
  );
});

test("fixed-width unwrap keeps separate paragraphs ending on short lines and joins indented paragraph first lines", () => {
  const makeXml = (bodyText: string) =>
    `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>1985</anno_pronuncia><numero_pronuncia>2</numero_pronuncia><ecli>ECLI:IT:COST:1985:2</ecli><tipologia_pronuncia>S</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>10/03/1985</data_decisione><data_deposito>20/03/1985</data_deposito></pronuncia_testata><pronuncia_testo><collegio><titolo>CORTE</titolo></collegio><epigrafe/><testo>${bodyText}</testo><dispositivo>FINE</dispositivo></pronuncia_testo></pronuncia></elenco_pronunce>`;

  const threeParagraphs = [
    "La questione sollevata dal giudice rimettente riguarda la norma della legge",
    "impugnata, che secondo il giudice viola il principio di eguaglianza e quello",
    "di tutela della salute.",
    "Il giudice osserva inoltre che la disposizione censurata non distingue tra",
    "i diversi casi e che per questo non supera il controllo.",
    "Nel giudizio si costituiva la parte privata, che chiedeva una pronuncia di",
    "accoglimento.",
  ].join("\n");

  const parsedThree = parseItalianDecisions(makeXml(threeParagraphs)).unwrap();
  const recThree = parsedThree[0] ?? panic("Missing three-paragraph decision");
  expect(recThree.paragraphs.slice(1, -1)).toEqual([
    "La questione sollevata dal giudice rimettente riguarda la norma della legge impugnata, che secondo il giudice viola il principio di eguaglianza e quello di tutela della salute.",
    "Il giudice osserva inoltre che la disposizione censurata non distingue tra i diversi casi e che per questo non supera il controllo.",
    "Nel giudizio si costituiva la parte privata, che chiedeva una pronuncia di accoglimento.",
  ]);
  expect(recThree.joinedSentenceEndBreaks).toBe(0);

  const indentedStart = [
    "     La questione sollevata dal giudice rimettente riguarda la norma della",
    "legge impugnata, che secondo il giudice viola il principio di eguaglianza e",
    "quello di tutela della salute.",
  ].join("\n");
  const parsedIndented = parseItalianDecisions(makeXml(indentedStart)).unwrap();
  const recIndented = parsedIndented[0] ?? panic("Missing indented decision");
  expect(recIndented.paragraphs.slice(1, -1)).toEqual([
    "     La questione sollevata dal giudice rimettente riguarda la norma della legge impugnata, che secondo il giudice viola il principio di eguaglianza e quello di tutela della salute.",
  ]);

  // A short printed line without a full stop also ends its paragraph.
  const shortWithoutStop = [
    "La questione sollevata dal giudice rimettente riguarda la norma della legge",
    "titolo breve senza punto",
    "Il secondo paragrafo inizia qui e prosegue sulla riga successiva senza fondersi",
    "con il titolo precedente.",
  ].join("\n");
  const parsedShort = parseItalianDecisions(makeXml(shortWithoutStop)).unwrap();
  const recShort = parsedShort[0] ?? panic("Missing short-line decision");
  expect(recShort.paragraphs.slice(1, -1)).toEqual([
    "La questione sollevata dal giudice rimettente riguarda la norma della legge titolo breve senza punto",
    "Il secondo paragrafo inizia qui e prosegue sulla riga successiva senza fondersi con il titolo precedente.",
  ]);
});

test("walking many years keeps a constant bounded number of cached periods and annual snapshots", async () => {
  const makeYearZip = async (collection: "Pronunce" | "Massime") => {
    const outer = new ZipArchive();
    for (let y = 1956; y <= 1980; y++) {
      const inner = new ZipArchive();
      const xml =
        collection === "Pronunce"
          ? `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>${y}</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><ecli>ECLI:IT:COST:${y}:1</ecli><tipologia_pronuncia>S</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>10/03/${y}</data_decisione><data_deposito>20/03/${y}</data_deposito></pronuncia_testata><pronuncia_testo><collegio><titolo>CORTE</titolo></collegio><epigrafe/><testo>Testo ${y}</testo><dispositivo>FINE</dispositivo></pronuncia_testo></pronuncia></elenco_pronunce>`
          : `<corte_costituzionale_archiviomassime><pronuncia><pronuncia_testata><anno_pronuncia>${y}</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia><data_decisione>10/03/${y}</data_decisione><data_deposito>20/03/${y}</data_deposito><tipologia_giudizio/></pronuncia_testata><massime/></pronuncia></corte_costituzionale_archiviomassime>`;
      inner.set(`Cc_Opendata_${collection}_${y}.xml`, xml);
      outer.set(`Cc_Opendata_${collection}_${y}.zip`, await inner.generate());
    }
    return await outer.generate();
  };

  const pronunceZip = await makeYearZip("Pronunce");
  const massimeZip = await makeYearZip("Massime");
  const observed: {
    year: unknown;
    cachedPeriods: unknown;
    cachedSnapshots: unknown;
  }[] = [];
  const sink = getIngestionDiagnosticsSink();
  const origInfo = sink.info;
  sink.info = (message, attrs) => {
    if (message === "case_law.ingestion.annual_archive_summary" && attrs) {
      observed.push({
        year: attrs["year"],
        cachedPeriods: attrs["cachedPeriods"],
        cachedSnapshots: attrs["cachedSnapshots"],
      });
    }
    origInfo(message, attrs);
  };
  try {
    await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        return await Promise.resolve(
          new Response(
            url.pathname.includes("Pronunce") ? pronunceZip : massimeZip,
            {
              headers: {
                "Content-Type": "application/zip",
                "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT",
              },
            },
          ),
        );
      }),
      async () => {
        let cursor: string | null = null;
        for (let y = 1956; y <= 1980; y++) {
          cursor = (
            await itConstitutionalAdapter.fetchPage(cursor, {})
          ).unwrap().nextCursor;
        }
      },
    );
  } finally {
    sink.info = origInfo;
  }

  expect(observed).toHaveLength(25);
  expect(
    observed.every(
      (item) => item.cachedPeriods === 1 && item.cachedSnapshots === 1,
    ),
  ).toBe(true);
});

test("already-unwrapped prose-per-paragraph decisions before 2001 are left untouched", () => {
  const longPara1 =
    "1. - Con ricorso notificato il 10 gennaio 1993 la Regione ha impugnato la legge statale ritenendo violata la competenza legislativa concorrente prevista dalla Costituzione e chiedendo la dichiarazione di illegittimità costituzionale dell'articolo impugnato in ogni sua parte.";
  const longPara2 =
    "2.- Si è costituito in giudizio il Presidente del Consiglio dei ministri deducendo l'infondatezza della questione sollevata e chiedendo il rigetto del ricorso con ogni conseguente statuizione di legge e di regolamento.";
  const body = [
    longPara1,
    longPara2,
    "Così deciso in Roma, nella sede della Corte costituzionale, Palazzo della Consulta, il 18 dicembre 1992.",
    "F.to:",
    "Mario Rossi, Presidente",
  ].join("\n");
  const xml = `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>1993</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia></pronuncia_testata><pronuncia_testo><testo>${body}</testo></pronuncia_testo></pronuncia></elenco_pronunce>`;

  const [parsed] = parseItalianDecisions(xml).unwrap();
  expect(parsed?.fullText).toBe(body);
});

test("three-space paragraph indents, dotted section numbers and F.to stay separate while mid-sentence Presidente joins", () => {
  const body = [
    "   1. - Nel corso di un procedimento penale il tribunale sollevava la",
    " questione di legittimità costituzionale degli atti di intervento del",
    " Presidente del Consiglio dei Ministri in riferimento all'art. 3 Cost.",
    "   Nel prosieguo del dibattimento si procedeva all'esame delle parti e",
    " si disponeva l'acquisizione dei verbali richiesti dalle difese stesse.",
    "   1.1. - Si è costituito il resistente chiedendo il rigetto integrale",
    " della questione proposta dal giudice rimettente nel giudizio a quo.",
    "   Depositato in cancelleria il 10 gennaio 1998.",
    "   F.to: Mario Rossi",
  ].join("\n");
  const xml = `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>1998</anno_pronuncia><numero_pronuncia>361</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia></pronuncia_testata><pronuncia_testo><testo>${body}</testo></pronuncia_testo></pronuncia></elenco_pronunce>`;

  const [parsed] = parseItalianDecisions(xml).unwrap();
  const lines = parsed?.fullText.split("\n") ?? [];
  expect(lines).toHaveLength(5);
  expect(lines[0]).toContain("intervento del Presidente del Consiglio");
  expect(lines[1]?.trimStart().startsWith("Nel prosieguo")).toBe(true);
  expect(lines[2]?.trimStart().startsWith("1.1. -")).toBe(true);
  expect(lines[3]?.trimStart().startsWith("Depositato in cancelleria")).toBe(
    true,
  );
  expect(lines[4]?.trimStart().startsWith("F.to:")).toBe(true);
});

test("walk rests at the end without refetching, stops on broken archives with cursor unmoved, and retries aborted pages cleanly", async () => {
  const buildArchivePair = async (years: number[]) => {
    const pOuter = new ZipArchive();
    const mOuter = new ZipArchive();
    for (const year of years) {
      const pInner = new ZipArchive();
      pInner.set(
        `Cc_Opendata_Pronunce_${year}.xml`,
        `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>${year}</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><ecli>ECLI:IT:COST:${year}:1</ecli><tipologia_pronuncia>S</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>01/02/${year}</data_decisione><data_deposito>10/02/${year}</data_deposito></pronuncia_testata><pronuncia_testo><collegio><titolo>CORTE</titolo></collegio><epigrafe/><testo>Decision ${year}</testo><dispositivo>FINE</dispositivo></pronuncia_testo></pronuncia></elenco_pronunce>`,
      );
      pOuter.set(`Cc_Opendata_Pronunce_${year}.zip`, await pInner.generate());
      const mInner = new ZipArchive();
      mInner.set(
        `Cc_Opendata_Massime_${year}.xml`,
        `<corte_costituzionale_archiviomassime><pronuncia><pronuncia_testata><anno_pronuncia>${year}</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia><data_decisione>01/02/${year}</data_decisione><data_deposito>10/02/${year}</data_deposito><tipologia_giudizio/></pronuncia_testata><massime/></pronuncia></corte_costituzionale_archiviomassime>`,
      );
      mOuter.set(`Cc_Opendata_Massime_${year}.zip`, await mInner.generate());
    }
    return {
      pronunce: await pOuter.generate(),
      massime: await mOuter.generate(),
    };
  };

  const valid2001 = await buildArchivePair(
    Array.from({ length: 26 }, (_, i) => 2001 + i),
  );
  let fetches = 0;
  let broken = false;
  let abortMassime = true;

  await withTestFetch(
    asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
      fetches++;
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (broken) {
        return await Promise.resolve(
          new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 }),
        );
      }
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (abortMassime && url.pathname.includes("Massime")) {
        throw new DOMException("Aborted mid-pair", "AbortError");
      }
      const bytes = url.pathname.includes("Pronunce")
        ? valid2001.pronunce
        : valid2001.massime;
      return await Promise.resolve(
        new Response(bytes, {
          headers: {
            "Content-Type": "application/zip",
            "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT",
          },
        }),
      );
    }),
    async () => {
      // 1) An aborted page mid-pair (Pronunce read, Massime aborted) fails
      // without caching half-read state or advancing the cursor.
      const cursor2026 = `2026:0::${sha256Hex(valid2001.pronunce)}:${sha256Hex(valid2001.massime)}`;
      const abortedRes = await itConstitutionalAdapter.fetchPage(
        cursor2026,
        {},
      );
      expect(abortedRes.isErr()).toBe(true);
      expect(fetches).toBe(2);

      // 2) Retrying the exact same cursor succeeds cleanly and rests at the end (nextCursor === null).
      abortMassime = false;
      fetches = 0;
      const tail = (
        await itConstitutionalAdapter.fetchPage(cursor2026, {})
      ).unwrap();
      expect(tail.decisions).toHaveLength(1);
      expect(tail.nextCursor).toBeNull();
      expect(fetches).toBe(2);

      // 3) Re-reading the resting tail within the cache window does not refetch.
      const rested = (
        await itConstitutionalAdapter.fetchPage(cursor2026, {})
      ).unwrap();
      expect(rested.decisions).toHaveLength(1);
      expect(rested.nextCursor).toBeNull();
      expect(fetches).toBe(2);

      // 4) A broken archive on a fresh walk stops with an error (cursor stays unmoved).
      broken = true;
      const failed = await itConstitutionalAdapter.fetchPage(null, {});
      expect(failed.isErr()).toBe(true);
    },
  );
});

test("headnotes preserve words inside double angle brackets in titles and text", () => {
  const built1984 = buildItalianDecision({
    period: "1981_2000",
    asOf: "2026-12-30",
    archiveYear: 1984,
    decisionXml: `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>1984</anno_pronuncia><numero_pronuncia>136</numero_pronuncia><ecli>ECLI:IT:COST:1984:136</ecli><tipologia_pronuncia>S</tipologia_pronuncia><presidente>[omesso]</presidente><relatore_pronuncia>[omesso]</relatore_pronuncia><redattore_pronuncia/><data_decisione>01/02/1984</data_decisione><data_deposito>10/02/1984</data_deposito></pronuncia_testata><pronuncia_testo><collegio><titolo>CORTE</titolo></collegio><epigrafe/><testo>Testo</testo><dispositivo>FINE</dispositivo></pronuncia_testo></pronuncia></elenco_pronunce>`,
    massimeXml: `<corte_costituzionale_archiviomassime><pronuncia><pronuncia_testata><anno_pronuncia>1984</anno_pronuncia><numero_pronuncia>136</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia><data_decisione>01/02/1984</data_decisione><data_deposito>10/02/1984</data_deposito><tipologia_giudizio/></pronuncia_testata><massime><massima><numero>1</numero><titolo>ALTERAZIONE &lt;&lt;IN MISURA RILEVANTE&gt;&gt;</titolo><testo>La &lt;&lt;Cassa per il trattamento di richiamo alle armi&gt;&gt; è tenuta.</testo></massima></massime></pronuncia></corte_costituzionale_archiviomassime>`,
    retrieval: {
      retrievedAt: "2026-12-30T00:00:00Z",
      pronunceSha256: "a".repeat(64),
      massimeSha256: "b".repeat(64),
    },
  }).unwrap();
  const serialized = JSON.stringify(built1984.linkedMassime ?? []);
  expect(serialized).toContain("IN MISURA RILEVANTE");
  expect(serialized).toContain(
    "Cassa per il trattamento di richiamo alle armi",
  );
});

test("long unwrapped lines in short runs, centered headings, signatures and recitals stay separate while mid-sentence wraps join", () => {
  const longLine =
    "nel giudizio di legittimità costituzionale promosso con ordinanza del Pretore di Roma iscritta al n. 123 del registro ordinanze 1980 e pubblicata nella Gazzetta Ufficiale della Repubblica n. 45 dell'anno 1980;";
  const body = [
    longLine,
    "Visto l'atto di intervento del Presidente del Consiglio dei Ministri;",
    "                         LA CORTE COSTITUZIONALE",
    "ordina la restituzione degli atti al giudice a quo per un nuovo esame.",
    "   1. - Nel giudizio di legittimità costituzionale promosso davanti con",
    " ordinanza emessa il 17 maggio 1994 dal Tribunale in relazione alla",
    " «questione di legittimità» della legge regionale n. 12 del",
    " 1984. Come ha osservato il giudice rimettente anche per",
    " il Presidente del Consiglio dei Ministri, il ricorso va respinto.",
    "  Nuovo paragrafo rientrato di due spazi dopo la fine del periodo.",
    "                                   GIOVANNI CONSO.",
    "                                   GIOVANNI VITALE - Cancelliere",
  ].join("\n");
  const xml = `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>1987</anno_pronuncia><numero_pronuncia>209</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia></pronuncia_testata><pronuncia_testo><testo>${body}</testo></pronuncia_testo></pronuncia></elenco_pronunce>`;

  const [parsed] = parseItalianDecisions(xml).unwrap();
  const lines = parsed?.fullText.split("\n") ?? [];
  expect(lines[0]).toBe(longLine);
  expect(lines[1]).toBe(
    "Visto l'atto di intervento del Presidente del Consiglio dei Ministri;",
  );
  expect(lines[2]?.trim()).toBe("LA CORTE COSTITUZIONALE");
  expect(lines[3]).toBe(
    "ordina la restituzione degli atti al giudice a quo per un nuovo esame.",
  );
  expect(lines[4]).toContain(
    "promosso davanti con ordinanza emessa il 17 maggio 1994",
  );
  expect(lines[4]).toContain("alla «questione di legittimità»");
  expect(lines[4]).toContain("n. 12 del 1984. Come ha osservato");
  expect(lines[4]).toContain(
    "anche per il Presidente del Consiglio dei Ministri",
  );
  expect(lines[5]?.trim()).toBe(
    "Nuovo paragrafo rientrato di due spazi dopo la fine del periodo.",
  );
  expect(lines[6]?.trim()).toBe("GIOVANNI CONSO.");
  expect(lines[7]?.trim()).toBe("GIOVANNI VITALE - Cancelliere");
});

test("joins 9-space che paragraphs, judge panels ending with titles/initials, 138-char mid-sentence lines, and art./n. abbreviations", () => {
  const order2000Body = [
    "composta dai signori: Avv. NOME UNO, Presidente - Prof.",
    "NOME DUE - Dott. NOME TRE - Avv. NOME QUATTRO - prof. Francesco P.",
    "NOME CINQUE, Giudici,",
    "                         Ritenuto in fatto",
    "         che detta norma prevede che, in caso di licenziamento",
    "collettivo per riduzione di personale, il datore applichi l'art.",
    "  2738 del codice civile e la legge 23 luglio 1991, n.",
    "  223 in materia di mobilità;",
    "nel giudizio di legittimità costituzionale promosso dal Tribunale di prova nel procedimento civile pendente tra le parti con ordinanza del 9",
    "dicembre 1983;",
  ].join("\n");
  const xml = `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>2000</anno_pronuncia><numero_pronuncia>462</numero_pronuncia><tipologia_pronuncia>O</tipologia_pronuncia></pronuncia_testata><pronuncia_testo><testo>${order2000Body}</testo></pronuncia_testo></pronuncia></elenco_pronunce>`;

  const [parsed] = parseItalianDecisions(xml).unwrap();
  const lines = parsed?.fullText.split("\n") ?? [];
  expect(lines[0]).toBe(
    "composta dai signori: Avv. NOME UNO, Presidente - Prof. NOME DUE - Dott. NOME TRE - Avv. NOME QUATTRO - prof. Francesco P. NOME CINQUE, Giudici,",
  );
  expect(lines[1]?.trim()).toBe("Ritenuto in fatto");
  expect(lines[2]?.trim()).toBe(
    "che detta norma prevede che, in caso di licenziamento collettivo per riduzione di personale, il datore applichi l'art. 2738 del codice civile e la legge 23 luglio 1991, n. 223 in materia di mobilità;",
  );
  expect(lines[3]).toBe(
    "nel giudizio di legittimità costituzionale promosso dal Tribunale di prova nel procedimento civile pendente tra le parti con ordinanza del 9 dicembre 1983;",
  );
});

test("deeply indented full-width right-column signature or centered heading stays separate from flush-left next line", () => {
  // Synthetic 1982:104:S layout: 35 leading spaces + 34 visible chars = 69 total
  // (>= shortLineCutoff and >= sentenceEndCutoff), followed by flush-left next line.
  const body = [
    "Nel giudizio di legittimità costituzionale promosso dal Tribunale di",
    "prova con ordinanza iscritta al registro ordinanze dell'anno 1982 per",
    "la questione relativa al principio di eguaglianza nella legge impugnata.",
    "                                   - NOME UNO ALFA - NOME DUE BETA.",
    "NOME TRE GAMMA - Cancelliere",
  ].join("\n");
  const xml = `<elenco_pronunce><pronuncia><pronuncia_testata><anno_pronuncia>1982</anno_pronuncia><numero_pronuncia>104</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia></pronuncia_testata><pronuncia_testo><testo>${body}</testo></pronuncia_testo></pronuncia></elenco_pronunce>`;

  const [parsed] = parseItalianDecisions(xml).unwrap();
  const lines = parsed?.fullText.split("\n") ?? [];
  expect(lines.at(-2)?.trim()).toBe("- NOME UNO ALFA - NOME DUE BETA.");
  expect(lines.at(-1)?.trim()).toBe("NOME TRE GAMMA - Cancelliere");
});

test("rejects unknown text-bearing elements anywhere in the tree by full path, naming decision, archive, and stopping source", () => {
  const cases = [
    {
      label: "renamed testo",
      run: () =>
        parseItalianMassime(
          massime.replace(
            /<testo>([\s\S]*?)<\/testo>/u,
            "<testo_nuovo>$1</testo_nuovo>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/testo_nuovo",
      archive: "Massime",
    },
    {
      label: "unknown inside norme",
      run: () =>
        parseItalianMassime(
          massime.replace(
            "</norme>",
            "<odd>Contenuto imprevisto</odd></norme>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/norme/odd",
      archive: "Massime",
    },
    {
      label: "unknown inside parametri",
      run: () =>
        parseItalianMassime(
          massime.replace(
            "</parametri>",
            "<odd>Parametro imprevisto</odd></parametri>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/parametri/odd",
      archive: "Massime",
    },
    {
      label: "unknown inside pronuncia",
      run: () =>
        parseItalianDecisions(
          wrap(
            entry("<testo>Testo.</testo>").replace(
              "</pronuncia>",
              "<campo_nuovo>Testo extra</campo_nuovo></pronuncia>",
            ),
          ),
        ),
      expectedPath: "pronuncia/campo_nuovo",
      archive: "Pronunce",
    },
    {
      label: "unknown inside pronuncia_testata",
      run: () =>
        parseItalianDecisions(
          wrap(
            entry("<testo>Testo.</testo>").replace(
              "</pronuncia_testata>",
              "<intestazione_nuova>Valore</intestazione_nuova></pronuncia_testata>",
            ),
          ),
        ),
      expectedPath: "pronuncia/pronuncia_testata/intestazione_nuova",
      archive: "Pronunce",
    },
  ];

  for (const item of cases) {
    const result = item.run();
    expect(result.isErr(), item.label).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain(item.expectedPath);
      expect(result.error.message).toContain(item.archive);
      expect(result.error.message).toContain("2001:1:O");
      expect(result.error.message.toLowerCase()).toContain("stopping");
    }
  }
});

test("getTotalCount returns no-count-endpoint with zero requests, cursor carries period digests across restarts, restarts period on digest drift, and reconciliation reads live archive", async () => {
  const makePeriodRangeZip = async (
    collection: "Pronunce" | "Massime",
    first: number,
    last: number,
    templateForYear: (year: number) => string,
  ) => {
    const outer = new ZipArchive();
    for (let year = first; year <= last; year++) {
      const inner = new ZipArchive();
      inner.set(`Cc_Opendata_${collection}_${year}.xml`, templateForYear(year));
      outer.set(
        `Cc_Opendata_${collection}_${year}.zip`,
        await inner.generate({ compression: "store" }),
      );
    }
    return outer.generate({ compression: "store" });
  };

  let fetches = 0;
  let mutated2025 = false;
  let masV2 = false;

  const decFor = (year: number) =>
    wrap(
      entry(
        year === 2025 && mutated2025
          ? "<testo>Testo 2025 aggiornato.</testo>"
          : `<testo>Testo ${year}.</testo>`,
      ).replaceAll("2001", () => String(year)),
    );
  const masFor = (year: number) =>
    (masV2
      ? massime.replace("Intervento & natura", "Intervento & natura modificata")
      : massime
    ).replaceAll("2001", () => String(year));

  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      fetches++;
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("CC_OpenPronunce_2001_oggi.zip")) {
        return new Response(
          await makePeriodRangeZip("Pronunce", 2001, 2026, decFor),
          {
            status: 200,
            headers: { "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT" },
          },
        );
      }
      return new Response(
        await makePeriodRangeZip("Massime", 2001, 2026, masFor),
        {
          status: 200,
          headers: { "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT" },
        },
      );
    }),
    async () => {
      // 1) getTotalCount makes ZERO requests and reports no-count-endpoint.
      const total = await itConstitutionalAdapter.getTotalCount(
        AbortSignal.timeout(1000),
      );
      expect(total).toEqual({ type: "no-count-endpoint" });
      expect(fetches).toBe(0);

      // 2) Same digests across a simulated process restart continue normally.
      resetItalianArchiveForTests();
      const page2001 = (
        await itConstitutionalAdapter.fetchPage("2001:0", {})
      ).unwrap();
      expect(page2001.decisions[0]?.sourceDocumentId).toBe("2001:1:O");
      const cursor2002 = page2001.nextCursor;
      expect(cursor2002).toMatch(/^2002:0::[a-f0-9]{64}:[a-f0-9]{64}$/u);

      resetItalianArchiveForTests();
      const page2002 = (
        await itConstitutionalAdapter.fetchPage(cursor2002, {})
      ).unwrap();
      expect(page2002.decisions[0]?.sourceDocumentId).toBe("2002:1:O");
      const cursor2003 = page2002.nextCursor;

      // 3) 2025 changes AFTER the cursor is at 2003 -> after restart, digests differ,
      //    so the walk restarts from 2001:0 (beginning of 2001_oggi) instead of mixing versions.
      mutated2025 = true;
      resetItalianArchiveForTests();
      const restarted = (
        await itConstitutionalAdapter.fetchPage(cursor2003, {})
      ).unwrap();
      expect(restarted.decisions[0]?.sourceDocumentId).toBe("2001:1:O");
      expect(restarted.nextCursor).not.toBe(cursor2002);

      // 4) Legacy cursor without digests in mid-period restarts once at period start.
      resetItalianArchiveForTests();
      const legacy = (
        await itConstitutionalAdapter.fetchPage("2025:0", {})
      ).unwrap();
      expect(legacy.decisions[0]?.sourceDocumentId).toBe("2001:1:O");

      // 5) Reconciliation reads the live archive after a headnote-only change without walk memory.
      const slice1 = await itConstitutionalAdapter.reconciliation.listSlicePage(
        { slice: "2025", page: 0 },
      );
      const rev1 = itConstitutionalAdapter.reconciliation.revisionOf(
        slice1.items[0]?.payload,
      );
      masV2 = true;
      resetItalianArchiveForTests();
      const slice2 = await itConstitutionalAdapter.reconciliation.listSlicePage(
        { slice: "2025", page: 0 },
      );
      const rev2 = itConstitutionalAdapter.reconciliation.revisionOf(
        slice2.items[0]?.payload,
      );
      expect(rev2).not.toEqual(rev1);
    },
  );
});

test("repeated single XML fields in Pronunce or Massime are refused by path, archive, and decision", () => {
  const cases = [
    {
      label: "two testo inside massima",
      run: () =>
        parseItalianMassime(
          massime.replace("</testo>", "</testo><testo>LOST</testo>"),
        ),
      expectedPath: "pronuncia/massime/massima/testo",
      archive: "Massime",
    },
    {
      label: "two numero inside massima",
      run: () =>
        parseItalianMassime(
          massime.replace("</numero>", "</numero><numero>99999</numero>"),
        ),
      expectedPath: "pronuncia/massime/massima/numero",
      archive: "Massime",
    },
    {
      label: "two titolo inside massima",
      run: () =>
        parseItalianMassime(
          massime.replace(
            "</titolo>",
            "</titolo><titolo>Secondo titolo</titolo>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/titolo",
      archive: "Massime",
    },
    {
      label: "two articolo inside parametro",
      run: () =>
        parseItalianMassime(
          massime.replace(
            "<articolo>21</articolo>",
            "<articolo>21</articolo><articolo>24</articolo>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/parametri/parametro/articolo",
      archive: "Massime",
    },
    {
      label: "two comma inside norma",
      run: () =>
        parseItalianMassime(
          massime.replace(
            "<comma>2</comma>",
            "<comma>2</comma><comma>3</comma>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/norme/norma/comma",
      archive: "Massime",
    },
    {
      label: "two norme containers inside massima",
      run: () =>
        parseItalianMassime(
          massime.replace(
            "</norme>",
            "</norme><norme><norma><articolo>2</articolo></norma></norme>",
          ),
        ),
      expectedPath: "pronuncia/massime/massima/norme",
      archive: "Massime",
    },
    {
      label: "two presidente inside pronuncia_testata",
      run: () =>
        parseItalianDecisions(
          wrap(
            entry("<testo>Testo.</testo>").replace(
              "</presidente>",
              "</presidente><presidente>Altro</presidente>",
            ),
          ),
        ),
      expectedPath: "pronuncia/pronuncia_testata/presidente",
      archive: "Pronunce",
    },
    {
      label: "two pronuncia_testo inside pronuncia",
      run: () =>
        parseItalianDecisions(
          wrap(
            entry("<testo>Testo.</testo>").replace(
              "</pronuncia_testo>",
              "</pronuncia_testo><pronuncia_testo><testo>Altro.</testo></pronuncia_testo>",
            ),
          ),
        ),
      expectedPath: "pronuncia/pronuncia_testo",
      archive: "Pronunce",
    },
  ];

  for (const item of cases) {
    const result = item.run();
    expect(result.isErr(), item.label).toBe(true);
    if (result.isErr()) {
      expect(result.error.message, item.label).toContain(item.expectedPath);
      expect(result.error.message, item.label).toContain(item.archive);
      expect(result.error.message, item.label).toContain("2001:1:O");
      expect(result.error.message.toLowerCase(), item.label).toContain(
        "stopping",
      );
    }
  }
});

test("transient 503 mid-year keeps cursor without restarting from page 0, real archive change restarts once, and persistent 503 returns error without looping", async () => {
  const decisionXmlForNumber = (year: number, num: number, suffix = "") =>
    entry(`<testo>Testo ${year}-${num}${suffix}.</testo>`)
      .replaceAll("2001", () => String(year))
      .replace(
        "<numero_pronuncia>1</numero_pronuncia>",
        () => `<numero_pronuncia>${num}</numero_pronuncia>`,
      )
      .replace(`ECLI:IT:COST:${year}:1`, () => `ECLI:IT:COST:${year}:${num}`);

  const massimaXmlForNumber = (year: number, num: number) =>
    massime
      .replace(
        /^<corte_costituzionale_archiviomassime>|<\/corte_costituzionale_archiviomassime>$/gu,
        "",
      )
      .replaceAll("2001", () => String(year))
      .replace(
        "<numero_pronuncia>1</numero_pronuncia>",
        () => `<numero_pronuncia>${num}</numero_pronuncia>`,
      )
      .replace(
        "<numero>26498</numero>",
        () => `<numero>${26_000 + num}</numero>`,
      );

  const buildArchive = async (
    collection: "Pronunce" | "Massime",
    suffix: string,
  ) => {
    const outer = new ZipArchive();
    for (let year = 2001; year <= 2026; year++) {
      const inner = new ZipArchive();
      const count = year === 2001 ? 25 : 1;
      const body = Array.from({ length: count }, (_, idx) =>
        collection === "Pronunce"
          ? decisionXmlForNumber(year, idx + 1, suffix)
          : massimaXmlForNumber(year, idx + 1),
      ).join("");
      const xml =
        collection === "Pronunce"
          ? `<elenco_pronunce>${body}</elenco_pronunce>`
          : `<corte_costituzionale_archiviomassime>${body}</corte_costituzionale_archiviomassime>`;
      inner.set(`Cc_Opendata_${collection}_${year}.xml`, xml);
      outer.set(
        `Cc_Opendata_${collection}_${year}.zip`,
        await inner.generate({ compression: "store" }),
      );
    }
    return outer.generate({ compression: "store" });
  };

  let fetches = 0;
  let failNext = 0;
  let alwaysFail = false;
  let suffix = "";

  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      fetches++;
      if (alwaysFail || failNext > 0) {
        if (failNext > 0) {
          failNext--;
        }
        return new Response("Service Unavailable", { status: 503 });
      }
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("CC_OpenPronunce_2001_oggi.zip")) {
        return new Response(await buildArchive("Pronunce", suffix), {
          status: 200,
          headers: { "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT" },
        });
      }
      return new Response(await buildArchive("Massime", suffix), {
        status: 200,
        headers: { "Last-Modified": "Wed, 30 Dec 2026 04:11:48 GMT" },
      });
    }),
    async () => {
      // Page 0 of 2001 (20 of 25 decisions) succeeds.
      resetItalianArchiveForTests();
      const page0 = (
        await itConstitutionalAdapter.fetchPage("2001:0", {})
      ).unwrap();
      expect(page0.decisions).toHaveLength(20);
      expect(page0.decisions[0]?.sourceDocumentId).toBe("2001:1:O");
      const cursorPage1 = page0.nextCursor;
      expect(cursorPage1).toMatch(
        /^2001:1:[a-f0-9]{64}:[a-f0-9]{64}:[a-f0-9]{64}$/u,
      );

      // 1) Transient 503 once in the middle of the year:
      //    must fail with error (NOT restart from 2001:0), then next run resumes at page 1.
      resetItalianArchiveForTests();
      failNext = 1;
      const fetchesBefore503 = fetches;
      const transientErr = await itConstitutionalAdapter.fetchPage(
        cursorPage1,
        {},
      );
      expect(transientErr.isErr()).toBe(true);
      expect(fetches - fetchesBefore503).toBe(1);

      // Next run uses the exact same stored cursorPage1 against the unchanged archive:
      // resumes at page 1 (decisions 21..25), never re-reading page 0.
      resetItalianArchiveForTests();
      const page1 = (
        await itConstitutionalAdapter.fetchPage(cursorPage1, {})
      ).unwrap();
      expect(page1.decisions).toHaveLength(5);
      expect(page1.decisions[0]?.sourceDocumentId).toBe("2001:21:O");
      expect(page1.nextCursor).toMatch(/^2002:0::[a-f0-9]{64}:[a-f0-9]{64}$/u);

      // 2) Really changed archive mid-year: restarts at 2001:0 exactly once, then page 1 succeeds.
      suffix = "-v2";
      resetItalianArchiveForTests();
      const restartedPage0 = (
        await itConstitutionalAdapter.fetchPage(cursorPage1, {})
      ).unwrap();
      expect(restartedPage0.decisions).toHaveLength(20);
      expect(restartedPage0.decisions[0]?.sourceDocumentId).toBe("2001:1:O");
      expect(restartedPage0.nextCursor).not.toBe(cursorPage1);

      resetItalianArchiveForTests();
      const restartedPage1 = (
        await itConstitutionalAdapter.fetchPage(restartedPage0.nextCursor, {})
      ).unwrap();
      expect(restartedPage1.decisions).toHaveLength(5);
      expect(restartedPage1.decisions[0]?.sourceDocumentId).toBe("2001:21:O");

      // 3) Persistent 503 forever: returns error immediately with no loop.
      resetItalianArchiveForTests();
      alwaysFail = true;
      const fetchesBeforeAlways503 = fetches;
      const persistentErr = await itConstitutionalAdapter.fetchPage(
        restartedPage0.nextCursor,
        {},
      );
      expect(persistentErr.isErr()).toBe(true);
      expect(fetches - fetchesBeforeAlways503).toBe(1);
    },
  );
});

test("structured AST preserves Italian XML sections, headings, and roles for Sentenze, 1956 inline Sentenze, and Ordinanze with empty testo", () => {
  // 1) Standard Sentenza with <fatto> and <diritto>
  const sentenzaXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.</epigrafe>` +
      `<testo><fatto>Ritenuto in fatto\nCon ordinanza del tribunale è stata sollevata la questione.</fatto>` +
      `<diritto>Considerato in diritto\nLa questione non è fondata.</diritto></testo>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  ).replaceAll(
    "<tipologia_pronuncia>O</tipologia_pronuncia>",
    () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
  );

  const builtS = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: sentenzaXml,
    massimeXml: "",
  }).unwrap();
  const sBlocks = builtS.documentAst.blocks;
  expect(
    sBlocks.some(
      (b) =>
        b.type === "heading" &&
        b.role === "decision-title" &&
        b.plainText === "LA CORTE COSTITUZIONALE",
    ),
  ).toBe(true);
  expect(
    sBlocks.some((b) => b.type === "paragraph" && b.role === "panel"),
  ).toBe(true);
  expect(
    sBlocks.some((b) => b.type === "paragraph" && b.role === "opening-formula"),
  ).toBe(true);
  expect(
    sBlocks.some(
      (b) =>
        b.type === "heading" &&
        b.role === "decision-title" &&
        b.plainText === "SENTENZA",
    ),
  ).toBe(true);
  expect(
    sBlocks.some((b) => b.type === "paragraph" && b.role === "intro"),
  ).toBe(true);
  expect(
    sBlocks.some(
      (b) =>
        b.type === "heading" &&
        b.role === "section-heading" &&
        b.plainText === "Ritenuto in fatto",
    ),
  ).toBe(true);
  expect(
    sBlocks.some((b) => b.type === "paragraph" && b.role === "history"),
  ).toBe(true);
  expect(
    sBlocks.some(
      (b) =>
        b.type === "heading" &&
        b.role === "section-heading" &&
        b.plainText === "Considerato in diritto",
    ),
  ).toBe(true);
  expect(
    sBlocks.some((b) => b.type === "paragraph" && b.role === "argumentation"),
  ).toBe(true);
  expect(
    sBlocks.some(
      (b) =>
        b.type === "heading" &&
        b.role === "section-heading" &&
        b.plainText === "PER QUESTI MOTIVI",
    ),
  ).toBe(true);
  expect(
    sBlocks.some((b) => b.type === "paragraph" && b.role === "holding"),
  ).toBe(true);

  // 2) Ordinanza with empty <testo> and Ritenuto che / Considerato che inside <epigrafe>
  const ordXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio di legittimità costituzionale.\nRitenuto che il giudice rimettente ha sollevato la questione.\nConsiderato che la questione è manifestamente infondata.</epigrafe>` +
      `<testo/>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara la manifesta infondatezza.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  );
  const builtO = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: ordXml,
    massimeXml: "",
  }).unwrap();
  expect(
    builtO.documentAst.blocks.some(
      (b) => b.type === "paragraph" && b.role === "intro",
    ),
  ).toBe(true);
  expect(
    builtO.documentAst.blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "history" &&
        b.plainText.startsWith("Ritenuto che"),
    ),
  ).toBe(true);
  expect(
    builtO.documentAst.blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "argumentation" &&
        b.plainText.startsWith("Considerato che"),
    ),
  ).toBe(true);

  // 3) 1956 Sentenza without <fatto>/<diritto> tags (inline Ritenuto, in fatto: / Considerato in diritto:)
  const s1956Xml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.</epigrafe>` +
      `<testo>Ritenuto, in fatto: La questione riguarda la disciplina impugnata.\nConsiderato in diritto: La Corte è competente a giudicare.</testo>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara l'illegittimità costituzionale.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  )
    .replaceAll("2001", () => "1956")
    .replaceAll(
      "<tipologia_pronuncia>O</tipologia_pronuncia>",
      () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
    );
  const built1956 = buildItalianDecision({
    period: "1956_1980",
    asOf: "2026-12-30",
    decisionXml: s1956Xml,
    massimeXml: "",
  }).unwrap();
  expect(
    built1956.documentAst.blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "history" &&
        b.plainText.startsWith("Ritenuto, in fatto:"),
    ),
  ).toBe(true);
  expect(
    built1956.documentAst.blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "argumentation" &&
        b.plainText.startsWith("Considerato in diritto:"),
    ),
  ).toBe(true);

  // 4) Untagged <testo> without Ritenuto/Considerato leaves paragraphs without a role
  const untaggedXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio di legittimità costituzionale.</epigrafe>` +
      `<testo>Premessa procedurale senza formula di sezione.</testo>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndispone il rinvio.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  );
  const builtUntagged = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: untaggedXml,
    massimeXml: "",
  }).unwrap();
  const untaggedBlock = builtUntagged.documentAst.blocks.find(
    (b) => b.plainText === "Premessa procedurale senza formula di sezione.",
  );
  expect(untaggedBlock?.type).toBe("paragraph");
  if (untaggedBlock?.type === "paragraph") {
    expect(untaggedBlock.role).toBeUndefined();
  }
});

test("dispositivo separates operative holding from closing formula and signatures", () => {
  const dispXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.</epigrafe>` +
      `<testo><fatto>Ritenuto in fatto\nQuestione sollevata.</fatto><diritto>Considerato in diritto\nMotivi.</diritto></testo>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\n1) dichiara l'illegittimità costituzionale della norma.\n2) dichiara non fondata la questione residua.\nCosì deciso in Roma, nella sede della Corte costituzionale, Palazzo della Consulta, il 10 giugno 2020.\nF.to:\nNOME UNO, Presidente\nNOME DUE, Redattore\nNOME TRE, Cancelliere\nDepositata in Cancelleria il 25 giugno 2020.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  ).replaceAll(
    "<tipologia_pronuncia>O</tipologia_pronuncia>",
    () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
  );

  const built = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: dispXml,
    massimeXml: "",
  }).unwrap();
  const blocks = built.documentAst.blocks;
  expect(
    blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "holding" &&
        b.plainText.startsWith("1) dichiara l'illegittimità"),
    ),
  ).toBe(true);
  expect(
    blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "closing" &&
        b.plainText.startsWith("Così deciso in Roma"),
    ),
  ).toBe(true);
  expect(
    blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "signature" &&
        b.plainText.startsWith("F.to:"),
    ),
  ).toBe(true);
  expect(
    blocks.some(
      (b) =>
        b.type === "paragraph" &&
        b.role === "signature" &&
        b.plainText.startsWith("Depositata in Cancelleria"),
    ),
  ).toBe(true);
});

test("numbered points in fatto and diritto carry part-scoped unique anchors and listDepth while quoted numbered text stays plain", () => {
  const pointsXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.</epigrafe>` +
      `<testo>` +
      `<fatto>Ritenuto in fatto\n1. – Con ordinanza il giudice rimettente ha sollevato la questione.\n1.1. – La norma impugnata così dispone: «Testo citato:\n2. Il comma citato non è un punto della sentenza».\n2. – Il Presidente del Consiglio è intervenuto.</fatto>` +
      `<diritto>Considerato in diritto\n1. – La questione riguarda la disciplina regionale.\n«1. Testo normativo tra virgolette.»\n2.1. – Nel merito la censura è fondata.\n3.2.1. – Segue la dichiarazione conseguenziale.</diritto>` +
      `</testo>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara l'illegittimità costituzionale.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  ).replaceAll(
    "<tipologia_pronuncia>O</tipologia_pronuncia>",
    () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
  );

  const built = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: pointsXml,
    massimeXml: "",
  }).unwrap();
  const blocks = built.documentAst.blocks;

  // All anchors unique
  const anchors = blocks.map((b) => b.anchorId);
  expect(new Set(anchors).size).toBe(anchors.length);

  // Part-scoped anchors and listDepth
  const fatto1 = blocks.find((b) => b.anchorId === "fatto-punto-1");
  const fatto11 = blocks.find((b) => b.anchorId === "fatto-punto-1.1");
  const fatto2 = blocks.find((b) => b.anchorId === "fatto-punto-2");
  const diritto1 = blocks.find((b) => b.anchorId === "diritto-punto-1");
  const diritto21 = blocks.find((b) => b.anchorId === "diritto-punto-2.1");
  const diritto321 = blocks.find((b) => b.anchorId === "diritto-punto-3.2.1");

  expect(fatto1?.type).toBe("paragraph");
  if (fatto1?.type === "paragraph") {
    expect(fatto1.listDepth).toBe(1);
  }
  expect(fatto11?.type).toBe("paragraph");
  if (fatto11?.type === "paragraph") {
    expect(fatto11.listDepth).toBe(2);
  }
  expect(fatto2?.type).toBe("paragraph");
  expect(diritto1?.type).toBe("paragraph");
  if (diritto1?.type === "paragraph") {
    expect(diritto1.listDepth).toBe(1);
  }
  expect(diritto21?.type).toBe("paragraph");
  if (diritto21?.type === "paragraph") {
    expect(diritto21.listDepth).toBe(2);
  }
  expect(diritto321?.type).toBe("paragraph");
  if (diritto321?.type === "paragraph") {
    expect(diritto321.listDepth).toBe(3);
  }

  // Quoted numbered text must NOT become a point
  const quotedInline = blocks.find((b) =>
    b.plainText.includes("Testo normativo tra virgolette"),
  );
  const quotedMulti = blocks.find((b) =>
    b.plainText.includes("Il comma citato non è un punto"),
  );
  expect(quotedInline?.anchorId).not.toContain("punto-");
  expect(quotedMulti?.anchorId).not.toContain("punto-");
  if (quotedInline?.type === "paragraph") {
    expect(quotedInline.listDepth).toBeUndefined();
  }
  if (quotedMulti?.type === "paragraph") {
    expect(quotedMulti.listDepth).toBeUndefined();
  }

  // Real archive XML layout: <fatto> and <diritto> are heading markers with sibling #text in <testo>
  const markerLayoutXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.</epigrafe>` +
      `<testo><fatto>Ritenuto in fatto</fatto>\n1. – Prima questione in fatto.\n<diritto>Considerato in diritto</diritto>\n1. – Primo punto in diritto.\n2.1. – Sottopunto in diritto.</testo>` +
      `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  ).replaceAll(
    "<tipologia_pronuncia>O</tipologia_pronuncia>",
    () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
  );
  const builtMarker = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: markerLayoutXml,
    massimeXml: "",
  }).unwrap();
  expect(
    builtMarker.documentAst.blocks.some(
      (b) =>
        b.anchorId === "fatto-punto-1" &&
        b.type === "paragraph" &&
        b.role === "history" &&
        b.listDepth === 1,
    ),
  ).toBe(true);
  expect(
    builtMarker.documentAst.blocks.some(
      (b) =>
        b.anchorId === "diritto-punto-1" &&
        b.type === "paragraph" &&
        b.role === "argumentation" &&
        b.listDepth === 1,
    ),
  ).toBe(true);
  expect(
    builtMarker.documentAst.blocks.some(
      (b) =>
        b.anchorId === "diritto-punto-2.1" &&
        b.type === "paragraph" &&
        b.role === "argumentation" &&
        b.listDepth === 2,
    ),
  ).toBe(true);
});

test("Italian orders split facts and reasons only on unambiguous paragraph-initial Ritenuto/Considerato wording with no invented heading", () => {
  const makeOrder = (epigrafeBody: string) =>
    wrap(
      `<pronuncia>${head}<pronuncia_testo>` +
        `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
        `<epigrafe>ha pronunciato la seguente<titolo>ORDINANZA</titolo>${epigrafeBody}</epigrafe>` +
        `<testo></testo>` +
        `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara la manifesta infondatezza.</dispositivo>` +
        `</pronuncia_testo></pronuncia>`,
    );

  // 1. Clean split: paragraph-initial Ritenuto che + Considerato che -> roles only, no heading invented, exact words preserved
  const cleanXml = makeOrder(
    "nel giudizio di legittimità costituzionale.\n" +
      "Ritenuto che il giudice rimettente ha sollevato la questione;\n" +
      "che la difesa ha chiesto il rigetto;\n" +
      "Considerato che la questione è manifestamente infondata;\n" +
      "che non emergono nuovi profili.",
  );
  const cleanBuilt = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: cleanXml,
    massimeXml: "",
  }).unwrap();
  const cleanBlocks = cleanBuilt.documentAst.blocks;
  // No section-heading invented for facts or reasons
  expect(
    cleanBlocks.filter(
      (b) =>
        b.type === "heading" &&
        (/ritenuto/iu.test(b.plainText) || /considerato/iu.test(b.plainText)),
    ),
  ).toHaveLength(0);
  expect(
    cleanBlocks
      .filter((b) => b.type === "paragraph" && b.role === "history")
      .map((b) => b.plainText),
  ).toEqual([
    "Ritenuto che il giudice rimettente ha sollevato la questione;",
    "che la difesa ha chiesto il rigetto;",
  ]);
  expect(
    cleanBlocks
      .filter((b) => b.type === "paragraph" && b.role === "argumentation")
      .map((b) => b.plainText),
  ).toEqual([
    "Considerato che la questione è manifestamente infondata;",
    "che non emergono nuovi profili.",
  ]);

  // 2. Printed variants: lowercase "ritenuto che," and standalone "Considerato:"
  const variantBuilt = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeOrder(
      "nel giudizio di legittimità costituzionale.\n" +
        "ritenuto che, con ordinanza in epigrafe, è stata sollevata la questione;\n" +
        "Considerato:\n" +
        "che la questione è già stata decisa.",
    ),
    massimeXml: "",
  }).unwrap();
  expect(
    variantBuilt.documentAst.blocks.some(
      (b) => b.type === "paragraph" && b.role === "history",
    ),
  ).toBe(true);
  expect(
    variantBuilt.documentAst.blocks.some(
      (b) => b.type === "paragraph" && b.role === "argumentation",
    ),
  ).toBe(true);

  // 3. Mid-sentence and doubtful cases: NO split (no history, no argumentation)
  const unsplitCases = [
    // Mid-sentence only
    "nel giudizio di legittimità.\nIl giudice, ritenuto che la questione sia rilevante, ha considerato che la norma contrasti con la Costituzione.",
    // Inverted order: Considerato before Ritenuto
    "nel giudizio di legittimità.\nConsiderato che con ordinanza in epigrafe è stata sollevata la questione;\nRitenuto che tale questione è già stata decisa.",
    // Interleaved / closing Ritenuto after Considerato
    "nel giudizio di legittimità.\nRitenuto che la questione è stata sollevata;\nConsiderato che la norma è mutata;\nRitenuto che occorre restituire gli atti.",
    // Only Ritenuto che (no Considerato che)
    "nel giudizio di legittimità.\nRitenuto che la questione è stata già decisa.\nche non sussistono ragioni diverse.",
    // Only Considerato che (no Ritenuto che)
    "nel giudizio di legittimità.\nConsiderato che la questione è manifestamente infondata.",
    // Quoted Considerato che inside open guillemets
    "nel giudizio di legittimità.\nRitenuto che il giudice ha scritto «testo aperto\nConsiderato che la parte citata prosegue».",
  ];
  for (const body of unsplitCases) {
    const built = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      decisionXml: makeOrder(body),
      massimeXml: "",
    }).unwrap();
    expect(
      built.documentAst.blocks.some(
        (b) =>
          b.type === "paragraph" &&
          (b.role === "history" || b.role === "argumentation"),
      ),
    ).toBe(false);
  }
});

test("Italian dispositivo resets on renewed rulings and attached orders after signatures (2000:511:S, 2007:344:S, 2014:244:S patterns)", () => {
  const makeSentenza = (dispositivo: string) =>
    wrap(
      `<pronuncia>${head}<pronuncia_testo>` +
        `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
        `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità.</epigrafe>` +
        `<testo><fatto>Ritenuto in fatto</fatto>\n1.- Fatto.\n<diritto>Considerato in diritto</diritto>\n1.- Diritto.</testo>` +
        `<dispositivo>${dispositivo}</dispositivo>` +
        `</pronuncia_testo></pronuncia>`,
    ).replaceAll(
      "<tipologia_pronuncia>O</tipologia_pronuncia>",
      () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
    );

  // 2000:511:S pattern: renewed ruling after an intervention signature
  const renewed = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "per questi motivi\nLA CORTE COSTITUZIONALE\nDichiara irricevibile l'atto di intervento.\nIl Presidente: [omesso]\n" +
        "Per questi motivi\nLA CORTE COSTITUZIONALE\na) Dichiara che spetta allo Stato.\nCosì deciso in Roma, il 13 novembre 2000.\nIl Presidente: [omesso]\nDepositata in cancelleria il 20 novembre 2000.",
    ),
    massimeXml: "",
  }).unwrap();
  const renewedBlocks = renewed.documentAst.blocks;
  const mainHolding = renewedBlocks.find((b) =>
    b.plainText.includes("a) Dichiara che spetta allo Stato."),
  );
  const mainClosing = renewedBlocks.find((b) =>
    b.plainText.startsWith("Così deciso in Roma"),
  );
  expect(mainHolding?.type).toBe("paragraph");
  if (mainHolding?.type === "paragraph") {
    expect(mainHolding.role).toBe("holding");
  }
  expect(mainClosing?.type).toBe("paragraph");
  if (mainClosing?.type === "paragraph") {
    expect(mainClosing.role).toBe("closing");
  }

  // 2007:344:S pattern: multi-line attached order after main signatures
  const attached = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara che non spettava allo Stato.\nCosì deciso in Roma, il 10 ottobre 2007.\nF.to: [omesso]\nDepositata in Cancelleria il 19 ottobre 2007.\n" +
        "Allegato:\nOrdinanza letta all'udienza del 25 settembre 2007\nORDINANZA\nVisto l'intervento.\nConsiderato che è inammissibile.\nPer questi motivi\nLA CORTE COSTITUZIONALE\ndichiara inammissibile l'intervento.\nF.to: [omesso], Presidente",
    ),
    massimeXml: "",
  }).unwrap();
  const attachedBlocks = attached.documentAst.blocks;
  const allegatoHeading = attachedBlocks.find(
    (b) => b.plainText === "Allegato:",
  );
  const attachedBody = attachedBlocks.find((b) =>
    b.plainText.includes("Considerato che è inammissibile."),
  );
  const attachedHolding = attachedBlocks.find((b) =>
    b.plainText.includes("dichiara inammissibile l'intervento."),
  );
  expect(allegatoHeading?.type).toBe("heading");
  expect(attachedBody?.type).toBe("paragraph");
  if (attachedBody?.type === "paragraph") {
    expect(attachedBody.role).toBeUndefined();
  }
  expect(attachedHolding?.type).toBe("paragraph");
  if (attachedHolding?.type === "paragraph") {
    expect(attachedHolding.role).toBe("holding");
  }

  // 2014:244:S pattern: single-line attached order after signatures
  const oneLine = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.\nCosì deciso in Roma, il 22 ottobre 2014.\nF.to: [omesso]\n" +
        "Allegato:Ordinanza emessa all'udienza del 7 ottobre 2014ORDINANZAVisti gli atti relativi al giudizio.",
    ),
    massimeXml: "",
  }).unwrap();
  const oneLineBlock = oneLine.documentAst.blocks.find((b) =>
    b.plainText.startsWith("Allegato:Ordinanza"),
  );
  expect(oneLineBlock?.type).toBe("paragraph");
  if (oneLineBlock?.type === "paragraph") {
    expect(oneLineBlock.role).toBeUndefined();
  }
});

test("Italian quoted orders do not switch parts and unexplained point restarts drop roles (1957:34:S, 1956:3:S, 1993:350:S patterns)", () => {
  const makeSentenza = (testo: string) =>
    wrap(
      `<pronuncia>${head}<pronuncia_testo>` +
        `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
        `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità.</epigrafe>` +
        `<testo>${testo}</testo>` +
        `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.</dispositivo>` +
        `</pronuncia_testo></pronuncia>`,
    ).replaceAll(
      "<tipologia_pronuncia>O</tipologia_pronuncia>",
      () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
    );

  // 1957:34:S pattern: quoted referring order starting with "considerato che" inside Ritenuto in fatto stays history
  const quotedOrder = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\nIl giudice pronunciò la seguente ordinanza:\nconsiderato che l'eccezione non è manifestamente infondata;\nritenuto che il giudizio va sospeso.\n<diritto>Considerato in diritto</diritto>\n1. - La questione non è fondata.",
    ),
    massimeXml: "",
  }).unwrap();
  const quotedCons = quotedOrder.documentAst.blocks.find((b) =>
    b.plainText.startsWith("considerato che"),
  );
  expect(quotedCons?.type).toBe("paragraph");
  if (quotedCons?.type === "paragraph") {
    expect(quotedCons.role).toBe("history");
  }

  // 1956:3:S / 1993:350:S pattern: unexplained restart to 1. - without Considerato in diritto drops role and point anchor
  const restart = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\n1. - Prima deduzione.\n2. - Seconda deduzione.\n1. - Della eccezione di incompetenza.\n2. - Nel merito la questione è infondata.",
    ),
    massimeXml: "",
  }).unwrap();
  const beforeRestart = restart.documentAst.blocks.find((b) =>
    b.plainText.includes("Seconda deduzione"),
  );
  const atRestart = restart.documentAst.blocks.find((b) =>
    b.plainText.includes("Della eccezione di incompetenza"),
  );
  const afterRestart = restart.documentAst.blocks.find((b) =>
    b.plainText.includes("Nel merito la questione"),
  );
  expect(beforeRestart?.type).toBe("paragraph");
  if (beforeRestart?.type === "paragraph") {
    expect(beforeRestart.role).toBe("history");
    expect(beforeRestart.anchorId).toBe("fatto-punto-2");
  }
  expect(atRestart?.type).toBe("paragraph");
  if (atRestart?.type === "paragraph") {
    expect(atRestart.role).toBeUndefined();
    expect(atRestart.anchorId).not.toContain("punto-");
  }
  expect(afterRestart?.type).toBe("paragraph");
  if (afterRestart?.type === "paragraph") {
    expect(afterRestart.role).toBeUndefined();
    expect(afterRestart.anchorId).not.toContain("punto-");
  }

  // 2001:30:S / 2002:376:S pattern: XML <fatto>/<diritto> tag ALWAYS wins over line-initial "ritenuto che" / "considerato che"
  const xmlTagWins = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\n1.- Il giudice ha\nconsiderato che la norma contrasta.\n<diritto>Considerato in diritto</diritto>\n1.- Questa Corte ha\nritenuto che la questione non è fondata.\n2.- Conclusione in diritto.",
    ),
    massimeXml: "",
  }).unwrap();
  const consInFatto = requireParagraphBlock(
    xmlTagWins.documentAst.blocks,
    "considerato che",
  );
  const ritInDiritto = requireParagraphBlock(
    xmlTagWins.documentAst.blocks,
    "ritenuto che",
  );
  const pt2InDiritto = requireParagraphBlock(
    xmlTagWins.documentAst.blocks,
    "Conclusione in diritto",
  );
  expect(consInFatto.role).toBe("history");
  expect(ritInDiritto.role).toBe("argumentation");
  expect(pt2InDiritto.role).toBe("argumentation");
  expect(pt2InDiritto.anchorId).toBe("diritto-punto-2");

  // 1956:3:S / 1956:15:S pattern: "Considerato, in diritto:" at the end of a facts paragraph drops role from there on without altering text
  const trailingDiritto = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\nLa difesa ha concluso.Considerato, in diritto:\nLa Corte osserva che la questione non è fondata.",
    ),
    massimeXml: "",
  }).unwrap();
  const afterTrailing = requireParagraphBlock(
    trailingDiritto.documentAst.blocks,
    "La Corte osserva",
  );
  expect(afterTrailing.role).toBeUndefined();
});

test("Italian citable points exclude inner lists, straight quotes, and sums while supporting duplicates, mixed quotes, spaced decimals, and &#8210;", () => {
  const makeSentenza = (testo: string) =>
    wrap(
      `<pronuncia>${head}<pronuncia_testo>` +
        `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
        `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità.</epigrafe>` +
        `<testo>${testo}</testo>` +
        `<dispositivo>PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.</dispositivo>` +
        `</pronuncia_testo></pronuncia>`,
    ).replaceAll(
      "<tipologia_pronuncia>O</tipologia_pronuncia>",
      () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
    );

  // 2015:186:S + 1991:203:S + 1987:168:S + 1970:193:S + 2024:153:S
  const built1 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\n" +
        "1.&amp;#8210; Con ricorso sono censurati:\n" +
        "1. Gli artt. 1 e 4 Cost.\n" +
        "2. L'art. 2 Cost.\n" +
        "2.- Nel giudizio è intervenuto il Presidente.\n" +
        "1.500.000 lire di risarcimento.\n" +
        "368.44.61 ettari di terreno.\n" +
        "<diritto>Considerato in diritto</diritto>\n" +
        "1. - La norma recita:\n" +
        '"2. Se la violenza consiste in altro fatto."\n' +
        "2. - La questione non è fondata.\n" +
        "2.1 - Sottopunto senza punto finale.\n" +
        '3. - Un passaggio con «virgolette miste non chiuse".\n' +
        "4. 1. – Sottopunto con spazio nel decimale.\n" +
        "4.2. - Primo punto quattro punto due.\n" +
        "4.2. - Secondo punto quattro punto due.\n" +
        "5. - Punto cinque dopo virgolette miste.",
    ),
    massimeXml: "",
  }).unwrap();
  const blocks = built1.documentAst.blocks;

  // 2024:153:S: 1.&#8210; recognized as fatto-punto-1 with verbatim text
  expect(blocks.find((b) => b.anchorId === "fatto-punto-1")?.plainText).toBe(
    "1.&#8210; Con ricorso sono censurati:",
  );

  // 2015:186:S: inner space-only list items do NOT take fatto-punto-2
  const innerList2 = blocks.find((b) => b.plainText === "2. L'art. 2 Cost.");
  expect(innerList2?.anchorId).not.toContain("punto-");
  expect(blocks.find((b) => b.anchorId === "fatto-punto-2")?.plainText).toBe(
    "2.- Nel giudizio è intervenuto il Presidente.",
  );

  // 1987:168:S / 1970:193:S: sums of money and land areas are NEVER points
  expect(
    blocks.find((b) => b.plainText.startsWith("1.500.000"))?.anchorId,
  ).not.toContain("punto-");
  expect(
    blocks.find((b) => b.plainText.startsWith("368.44.61"))?.anchorId,
  ).not.toContain("punto-");

  // 1991:203:S: straight-quoted statutory item stays plain; real point 2 gets diritto-punto-2
  expect(
    blocks.find((b) => b.plainText.includes("Se la violenza"))?.anchorId,
  ).not.toContain("punto-");
  expect(blocks.find((b) => b.anchorId === "diritto-punto-2")?.plainText).toBe(
    "2. - La questione non è fondata.",
  );

  // 1987:346:S: 2.1 - without trailing dot
  expect(
    blocks.find((b) => b.anchorId === "diritto-punto-2.1")?.plainText,
  ).toBe("2.1 - Sottopunto senza punto finale.");

  // 2007:350:S: 4. 1. – normalized to diritto-punto-4.1
  expect(
    blocks.find((b) => b.anchorId === "diritto-punto-4.1")?.plainText,
  ).toBe("4. 1. – Sottopunto con spazio nel decimale.");

  // 1988:332:S: repeated 4.2 -> neither gets plain diritto-punto-4.2; both visible as -dup-1 and -dup-2
  expect(blocks.some((b) => b.anchorId === "diritto-punto-4.2")).toBe(false);
  expect(
    blocks.find((b) => b.anchorId === "diritto-punto-4.2-dup-1")?.plainText,
  ).toBe("4.2. - Primo punto quattro punto due.");
  expect(
    blocks.find((b) => b.anchorId === "diritto-punto-4.2-dup-2")?.plainText,
  ).toBe("4.2. - Secondo punto quattro punto due.");

  // 1998:200:S / 2004:17:S: mixed/unclosed quote does not hide point 5
  expect(blocks.find((b) => b.anchorId === "diritto-punto-5")?.plainText).toBe(
    "5. - Punto cinque dopo virgolette miste.",
  );
});

test("Italian parser recognizes alternate fact headings, ruling inside testo, and leaves unmarked pre-1980 judge names unroled", () => {
  const makeSentenza = (testo: string, dispositivo: string) =>
    wrap(
      `<pronuncia>${head}<pronuncia_testo>` +
        `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
        `<epigrafe>ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità.</epigrafe>` +
        `<testo>${testo}</testo>` +
        `<dispositivo>${dispositivo}</dispositivo>` +
        `</pronuncia_testo></pronuncia>`,
    ).replaceAll(
      "<tipologia_pronuncia>O</tipologia_pronuncia>",
      () => "<tipologia_pronuncia>S</tipologia_pronuncia>",
    );

  // Alternate fact headings: Cenni del fatto, Cenno del fatto, Rilevato in fatto, standalone Ritenuto:
  for (const heading of [
    "Cenni del fatto",
    "Cenno del fatto",
    "Rilevato in fatto",
    "Ritenuto:",
  ]) {
    const built = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      decisionXml: makeSentenza(
        `${heading}\n1. - Esposizione del fatto.\nConsiderato in diritto\n1. - Motivazione.`,
        "PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata la questione.",
      ),
      massimeXml: "",
    }).unwrap();
    expect(
      built.documentAst.blocks.some(
        (b) => b.type === "heading" && b.plainText === heading,
      ),
    ).toBe(true);
    expect(
      built.documentAst.blocks.some(
        (b) =>
          b.type === "paragraph" &&
          b.role === "history" &&
          b.plainText.includes("Esposizione del fatto"),
      ),
    ).toBe(true);
  }

  // 2008:385:O pattern: ruling and signatures inside epigrafe/testo when dispositivo is empty
  const inlineRulingXml = wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.\n` +
      `Ritenuto che il giudice ha sollevato la questione.\n` +
      `Considerato che la questione è manifestamente infondata.\n` +
      `per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara la manifesta infondatezza.\n` +
      `Così deciso in Roma, il 17 novembre 2008.\nF.to:\n[omesso], Presidente</epigrafe>` +
      `<testo></testo><dispositivo></dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  );
  const inlineRuling = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: inlineRulingXml,
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      inlineRuling.documentAst.blocks,
      "dichiara la manifesta infondatezza",
    ).role,
  ).toBe("holding");
  expect(
    requireParagraphBlock(
      inlineRuling.documentAst.blocks,
      "Così deciso in Roma",
    ).role,
  ).toBe("closing");
  expect(
    requireParagraphBlock(
      inlineRuling.documentAst.blocks,
      "[omesso], Presidente",
    ).role,
  ).toBe("signature");

  // 1968:103:S pattern: unmarked judge names after "Così deciso" get NO role (not closing, not unproven signature)
  const pre1980 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\nFatto.\n<diritto>Considerato in diritto</diritto>\nDiritto.",
      "PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata.\nCosì deciso in Roma, il 15 giugno 1956.\nGIUDICE UNO - GIUDICE DUE.",
    ),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(pre1980.documentAst.blocks, "Così deciso").role,
  ).toBe("closing");
  expect(
    requireParagraphBlock(pre1980.documentAst.blocks, "GIUDICE UNO").role,
  ).toBeUndefined();

  // 2026 pattern: "Così deciso ... 2026.F.to:" transitions following lines to signature
  const inlineFto = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: makeSentenza(
      "<fatto>Ritenuto in fatto</fatto>\nFatto.\n<diritto>Considerato in diritto</diritto>\nDiritto.",
      "PER QUESTI MOTIVI\nLA CORTE COSTITUZIONALE\ndichiara non fondata.\nCosì deciso in Roma, il 10 gennaio 2026.F.to:\n[omesso], Presidente",
    ),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(inlineFto.documentAst.blocks, "[omesso], Presidente")
      .role,
  ).toBe("signature");
});

const requireParagraphBlock = (
  blocks: readonly {
    type: string;
    plainText: string;
    role?: string | undefined;
    anchorId?: string | undefined;
  }[],
  needle: string,
) => {
  const found = blocks.find((b) => b.plainText.includes(needle));
  expect(found).toBeDefined();
  expect(found?.type).toBe("paragraph");
  if (!found || found.type !== "paragraph") {
    return panic(`Expected paragraph containing: ${needle}`);
  }
  return found;
};

const wrapRound3Decision = ({
  tipo,
  epigrafe,
  testo,
  dispositivo,
}: {
  tipo: "S" | "O";
  epigrafe: string;
  testo: string;
  dispositivo: string;
}) =>
  wrap(
    `<pronuncia>${head}<pronuncia_testo>` +
      `<collegio><titolo>LA CORTE COSTITUZIONALE</titolo>composta dai signori: Presidente [omesso]</collegio>` +
      `<epigrafe>${epigrafe}</epigrafe><testo>${testo}</testo><dispositivo>${dispositivo}</dispositivo>` +
      `</pronuncia_testo></pronuncia>`,
  ).replaceAll(
    "<tipologia_pronuncia>O</tipologia_pronuncia>",
    () => `<tipologia_pronuncia>${tipo}</tipologia_pronuncia>`,
  );

test("round 3 class A: trailing heading quote state (1956:19:S), XML-tag authority (1957:44:S, 2014:141:S), short Ritenuto/Considerato judgments (1981:63:S), and standalone order headings (2020:182:O)", () => {
  // 1956:19:S (real shortened text): earlier paragraph has an odd straight quote, and the heading line closes its own quote before "Considerato, in diritto:"
  const s1956_19 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>sul ricorso proposto dalla Regione autonoma della Sardegna.",
      testo:
        "<fatto>Ritenuto, in fatto:\n" +
        'Con ricorso notificato al Presidente del Consiglio dei Ministri, dedusse "un primo mezzo senza chiusura.\n' +
        'La Regione ha replicato con note depositate il 16 maggio 1956, dichiarando di essere "d\'accordo sul principio costituzionale".Considerato, in diritto:\n' +
        "Le parti sono d'accordo nel riconoscere che l'intervento di una legge statale in materia.\n" +
        "È anche improponibile il secondo motivo del ricorso, con il quale si deduce la violazione.\n</fatto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\nDichiara improponibile il ricorso.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(s1956_19.documentAst.blocks, "Con ricorso notificato")
      .role,
  ).toBe("history");
  expect(
    requireParagraphBlock(
      s1956_19.documentAst.blocks,
      "Le parti sono d'accordo",
    ).role,
  ).toBeUndefined();
  expect(
    requireParagraphBlock(
      s1956_19.documentAst.blocks,
      "È anche improponibile il secondo motivo",
    ).role,
  ).toBeUndefined();

  // 1957:44:S (real shortened text): XML <fatto> + <diritto>; restarted 1. - list inside <fatto> drops points only, keeps role="history"
  const s1957_44 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunziato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.",
      testo:
        "<fatto>Ritenuto in fatto\n" +
        "1. - La Regione siciliana non ha alcuna potestà legislativa.\n" +
        "2. - Quand'anche, in via di mera ipotesi, si volesse ritenere.\n" +
        "Si è costituito in giudizio il Presidente della Regione:\n" +
        "1. - Sostiene, anzitutto, la Regione, che il ricorso è inammissibile.\n" +
        "2. - Il ricorso è, poi, inammissibile per difetto di legittimazione.\n</fatto>" +
        "<diritto>Considerato in diritto\nCon sentenza n. 38 del 27 febbraio 1957 è stato deciso.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\n1) respinge l'eccezione.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      s1957_44.documentAst.blocks,
      "1. - La Regione siciliana",
    ).role,
  ).toBe("history");
  const restartedFact = requireParagraphBlock(
    s1957_44.documentAst.blocks,
    "1. - Sostiene, anzitutto, la Regione",
  );
  expect(restartedFact.role).toBe("history");
  expect(restartedFact.anchorId).toBe("fatto-punto-1-dup-2");

  // 2014:141:S pattern (real shortened text): XML <fatto> + <diritto>; sentence ending with "nel Considerato in diritto." stays history
  const s2014_141 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio di legittimità costituzionale.",
      testo:
        "<fatto>Ritenuto in fatto\n" +
        "1.- Come si dirà nel Considerato in diritto.\n" +
        "2.- La difesa regionale ha depositato memoria insistendo per il rigetto.\n</fatto>" +
        "<diritto>Considerato in diritto\n1.- Le questioni non sono fondate.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondate le questioni.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      s2014_141.documentAst.blocks,
      "2.- La difesa regionale",
    ).role,
  ).toBe("history");

  // 1981:63:S (real shortened text): judgment in epigrafe with unambiguous Ritenuto che / Considerato che
  const s1981_63 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio promosso con ricorso della Regione siciliana.\n" +
        "Ritenuto che con ricorso 2 luglio 1977 il Presidente della Regione siciliana ha sollevato questione.\n" +
        "Ritenuto che il Presidente della Regione ha rinunziato al ricorso con atto 10 agosto 1978.\n" +
        "Considerato che, in conseguenza dei regolari atti di rinunzia e di accettazione suindicati, si deve dichiarare estinto il processo.\n" +
        "Visto l'art. 27, quarto comma, delle Norme integrative.",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara estinto il processo per rinunzia.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      s1981_63.documentAst.blocks,
      "Ritenuto che con ricorso 2 luglio 1977",
    ).role,
  ).toBe("history");
  expect(
    requireParagraphBlock(
      s1981_63.documentAst.blocks,
      "Considerato che, in conseguenza dei regolari atti",
    ).role,
  ).toBe("argumentation");

  // 2020:182:O (real shortened text): order with standalone "Considerato in diritto" line and no Ritenuto line
  const o2020_182 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nei giudizi di legittimità costituzionale dell'art. 1, comma 125.\n" +
        "deliberato nella camera di consiglio dell'8 luglio 2020.\n" +
        "Considerato in diritto\n" +
        "1.- Questa Corte è chiamata a pronunciarsi sulla compatibilità dell'art. 1, comma 125.\n" +
        "2.- Pur tenendo conto delle peculiarità delle prestazioni esaminate.",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndispone di sottoporre alla Corte di giustizia.",
    }),
    massimeXml: "",
  }).unwrap();
  const heading2020 = o2020_182.documentAst.blocks.find(
    (b) =>
      b.type === "heading" && b.plainText.trim() === "Considerato in diritto",
  );
  expect(heading2020).toBeDefined();
  const pt1_2020 = requireParagraphBlock(
    o2020_182.documentAst.blocks,
    "1.- Questa Corte è chiamata",
  );
  expect(pt1_2020.role).toBe("argumentation");
  expect(pt1_2020.anchorId).toBe("diritto-punto-1");
  const pt2_2020 = requireParagraphBlock(
    o2020_182.documentAst.blocks,
    "2.- Pur tenendo conto",
  );
  expect(pt2_2020.role).toBe("argumentation");
  expect(pt2_2020.anchorId).toBe("diritto-punto-2");
});

test("round 3 class B: mixed Ritenut*/Considerat*/Rilevat* wording prevents order split (1987:421:O, 1982:194:O, 1983:17:O, 1980:88:O, 1984:21:O)", () => {
  const mixedCases = [
    // 1987:421:O (real shortened text): "Considerato quanto alla questione sub a):" before "Considerato che"
    "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nei giudizi di legittimità costituzionale.\n" +
      "Ritenuto che con le ordinanze in epigrafe è stata sollevata questione;\n" +
      "Considerato quanto alla questione sub a):\n" +
      "1) che l'ipotesi del concorso formale;\n" +
      "Considerato che per le ragioni esposte entrambe le questioni risultano manifestamente infondate;",
    // 1982:194:O (real shortened text): "Rilevato che" opens facts before "ritenuto che i giudizi vanno riuniti"
    "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nei giudizi riuniti di legittimità costituzionale.\n" +
      "Rilevato che il Tribunale di Venezia, con ordinanza 10 giugno 1981, ha denunciato l'art. 688 c.p.;\n" +
      "ritenuto che i giudizi vanno riuniti e congiuntamente decisi;\n" +
      "considerato che la questione è stata già dichiarata non fondata.",
    // 1983:17:O (real shortened text): "Ritenuto, inoltre, che" after "Considerato che"
    "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nei giudizi riuniti di legittimità costituzionale.\n" +
      "Ritenuto che con le ordinanze indicate in epigrafe i giudici hanno sollevato questione.\n" +
      "Considerato che tali questioni sono state dichiarate non fondate.\n" +
      "Ritenuto, inoltre, che con l'ordinanza in epigrafe il giudice istruttore ha denunciato altra norma.\n" +
      "Considerato che l'eventuale responsabilità è manifestamente infondata.",
    // 1980:88:O (real shortened text): "Considerata la connessione" before "Considerato che"
    "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nei giudizi riuniti di legittimità costituzionale.\n" +
      "Ritenuto:\n" +
      "1) che con trenta delle ordinanze indicate in epigrafe è stata sollevata questione;\n" +
      "Considerata la connessione delle questioni proposte con le ordinanze di rimessione.\n" +
      "Considerato che ambedue le questioni sono già state prospettate.",
    // 1984:21:O (real shortened text): "rilevato che" with Court's own view before "considerato che"
    "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio di legittimità costituzionale.\n" +
      "Ritenuto che il Presidente del Tribunale di Firenze ha sollevato questione;\n" +
      "rilevato che l'art. 8 è sicuramente inapplicabile nel giudizio a quo;\n" +
      "considerato che di conseguenza una pronuncia della Corte non avrebbe alcuna influenza.",
  ];

  for (const epigrafe of mixedCases) {
    const built = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      decisionXml: wrapRound3Decision({
        tipo: "O",
        epigrafe,
        testo: "",
        dispositivo:
          "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara manifestamente infondata la questione.",
      }),
      massimeXml: "",
    }).unwrap();
    expect(
      built.documentAst.blocks.some(
        (b) =>
          b.type === "paragraph" &&
          (b.role === "history" || b.role === "argumentation"),
      ),
    ).toBe(false);
  }
});

test("round 3 class C: misprinted/glued closings (1966:25:S, 1975:33:S, 1975:127:S, 1975:244:O, 2005:231:S), Avvertenza notices (1993:390:O), and Allegato hearing-order reasoning (2005:378:S)", () => {
  // 1966:25:S, 1975:127:S, 1975:244:O, 2005:231:S (real shortened closings)
  for (const closingLine of [
    "Casi' deciso in Roma, nella sede della Corte costituzionale, il 17 marzo 1966.",
    "Cos' deciso in Roma, in camera di consiglio, il 21 maggio 1975.",
    "Così dociso in Roma, in camera di consiglio, 10 dicembre 1975.",
    "\\     Così deciso in Roma, nella sede della Corte costituzionale, l'8 giugno 2005.",
  ]) {
    const built = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      decisionXml: wrapRound3Decision({
        tipo: "S",
        epigrafe:
          "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
        testo:
          "<fatto>Ritenuto in fatto\nFatto.</fatto><diritto>Considerato in diritto\nDiritto.</diritto>",
        dispositivo: `per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.\n${closingLine}\nGIUDICE UNO - GIUDICE DUE.\n[omesso] - Cancelliere`,
      }),
      massimeXml: "",
    }).unwrap();
    expect(
      requireParagraphBlock(built.documentAst.blocks, "in Roma").role,
    ).toBe("closing");
    expect(
      requireParagraphBlock(built.documentAst.blocks, "GIUDICE UNO").role,
    ).toBeUndefined();
    expect(
      requireParagraphBlock(built.documentAst.blocks, "Cancelliere").role,
    ).toBeUndefined();
  }

  // 1975:33:S (real shortened text): "Così deciso in Roma" glued to ruling 2
  const glued = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\nFatto.</fatto><diritto>Considerato in diritto\nDiritto.</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\n" +
        "2) dichiara non fondate le questioni di legittimità costituzionale sollevate in epigrafe. Così deciso in Roma, nella sede della Corte costituzionale, il 19 febbraio 1975.\n" +
        "GIUDICE UNO - GIUDICE DUE.\n" +
        "[omesso] - Cancelliere",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(glued.documentAst.blocks, "2) dichiara non fondate")
      .role,
  ).toBe("holding");
  expect(
    requireParagraphBlock(glued.documentAst.blocks, "GIUDICE UNO").role,
  ).toBeUndefined();
  expect(
    requireParagraphBlock(glued.documentAst.blocks, "Cancelliere").role,
  ).toBeUndefined();

  // 1993:390:O (real shortened text): post-deposit Avvertenza is not signature
  const avv = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara ammissibile.\n" +
        "Così deciso in Roma, il 15 ottobre 1993.\n" +
        "F.to: [omesso], Presidente\n" +
        "Depositata in cancelleria il 28 ottobre 1993.\n" +
        "AVVERTENZA: La decisione sopra pubblicata è relativa al ricorso n. 49 reg. unico amm. confl.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(avv.documentAst.blocks, "Depositata in cancelleria")
      .role,
  ).toBe("signature");
  expect(
    requireParagraphBlock(
      avv.documentAst.blocks,
      "AVVERTENZA: La decisione sopra pubblicata",
    ).role,
  ).toBeUndefined();

  // 2005:378:S (real shortened text): Allegato hearing order reasoning stays unassigned; ruling after P.Q.M. is holding
  const allegato = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nei giudizi.",
      testo:
        "<fatto>Ritenuto in fatto\nFatto.</fatto><diritto>Considerato in diritto\nDiritto.</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.\n" +
        "Così deciso in Roma, il 28 settembre 2005.\n" +
        "F.to:\n[omesso], Presidente\n" +
        "Allegato\n" +
        "Ordinanza letta all'udienza del 7 giugno 2005\n" +
        "LA CORTE COSTITUZIONALE\n" +
        "Ritenuto che, secondo la sua costante giurisprudenza, è inammissibile l'intervento;\n" +
        "P.Q.M.\n" +
        "dichiara inammissibili gli interventi spiegati.\n" +
        "F.to:\n[omesso], Presidente",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      allegato.documentAst.blocks,
      "Ritenuto che, secondo la sua costante giurisprudenza",
    ).role,
  ).toBeUndefined();
  expect(
    requireParagraphBlock(
      allegato.documentAst.blocks,
      "dichiara inammissibili gli interventi spiegati",
    ).role,
  ).toBe("holding");
});

test("round 3 class D: continuation line (1988:589:S), NBSP point (2014:151:S), unclosed straight quote in space points (1957:47:S), quoted statute (2012:221:S), and rule-coverage red tests", () => {
  // 1988:589:S (real shortened text): "1. — verrebbe" continues previous unfinished sentence; real point 1 keeps plain anchor
  const s1988_589 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio promosso con ricorso.",
      testo:
        "<fatto>Ritenuto in fatto\n1. \u2014 Con ricorso la Regione ha promosso conflitto.\n</fatto>" +
        "<diritto>Considerato in diritto\n" +
        "1. \u2014 La Regione Liguria solleva conflitto di attribuzione.\n" +
        "Ad avviso della ricorrente tale disciplina \u2014 per il fatto di non prevedere alcuna presenza della Regione nei vari procedimenti\n" +
        "1. \u2014 verrebbe a incorrere nella violazione degli artt. 117 e 118 Cost.\n" +
        "2. \u2014 Il ricorso è infondato.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara che spetta allo Stato.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      s1988_589.documentAst.blocks,
      "La Regione Liguria solleva",
    ).anchorId,
  ).toBe("diritto-punto-1");
  expect(
    requireParagraphBlock(s1988_589.documentAst.blocks, "verrebbe a incorrere")
      .anchorId,
  ).not.toContain("diritto-punto-1");

  // 2014:151:S (real shortened text): NBSP (\u00a0) after "3.1.-"
  const s2014_151 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\n" +
        "3.- Il collegio rimettente riferisce che la società ha impugnato.\n" +
        "3.1.-\u00a0Il collegio rimettente indica, altresì, che con primi motivi aggiunti.\n" +
        "3.2.- Il collegio rimettente ritiene di dovere prendere atto.\n</fatto>" +
        "<diritto>Considerato in diritto\n1.- La questione è inammissibile.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara inammissibile.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      s2014_151.documentAst.blocks,
      "3.1.-\u00a0Il collegio rimettente",
    ).anchorId,
  ).toBe("fatto-punto-3.1");

  // 1957:47:S (real shortened text): unclosed straight quote in space-numbered reasons does not hide points 2 and 3
  const s1957_47 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunziato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\nL'Ente ha notificato l'accertamento.\n</fatto>" +
        "<diritto>Considerato in diritto\n" +
        "1. La difesa della Società ha sollevato eccezione di inammissibilità.\n" +
        "Il ricordato comma precisa che l'ordinanza è stata pubblicata nella \"Gazzetta Ufficiale n. 316 del 15 dicembre 1956.\n" +
        '2. La "Liquigas" in sede di appello ha sollevato eccezione.\n' +
        "3. Nel merito, giova innanzi tutto fare un sommario cenno.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara la illegittimità costituzionale.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(s1957_47.documentAst.blocks, "1. La difesa").anchorId,
  ).toBe("diritto-punto-1");
  expect(
    requireParagraphBlock(s1957_47.documentAst.blocks, '2. La "Liquigas"')
      .anchorId,
  ).toBe("diritto-punto-2");
  expect(
    requireParagraphBlock(s1957_47.documentAst.blocks, "3. Nel merito")
      .anchorId,
  ).toBe("diritto-punto-3");

  // 2012:221:S (real shortened text): quoted statute comma "2.-" inside «...» does not steal plain diritto-punto-2
  const s2012_221 = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\n1.- La Regione Toscana ha promosso ricorso.\n</fatto>" +
        "<diritto>Considerato in diritto\n" +
        "1.- La Regione Toscana ha promosso questioni di legittimità.\n" +
        "2.- Riservata a separate pronunce la decisione sulle altre questioni.\n" +
        "«1.- I contratti collettivi di lavoro sottoscritti a livello aziendale.\n" +
        "2.- Le specifiche intese di cui al comma 1 possono riguardare la regolazione.\n" +
        "2-bis.- Fermo restando il rispetto della Costituzione».\n" +
        "3.- Le censure mosse dalla ricorrente non sono fondate.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      s2012_221.documentAst.blocks,
      "2.- Riservata a separate pronunce",
    ).anchorId,
  ).toBe("diritto-punto-2");
  expect(
    requireParagraphBlock(
      s2012_221.documentAst.blocks,
      "2.- Le specifiche intese",
    ).anchorId,
  ).not.toContain("diritto-punto-2");
  expect(
    requireParagraphBlock(s2012_221.documentAst.blocks, "3.- Le censure mosse")
      .anchorId,
  ).toBe("diritto-punto-3");

  // Point 13 rule-coverage red tests:
  // (a) prevEndedParagraph in order split: unfinished previous line prevents split
  const unfinishedPrevOrder = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio di legittimità\n" +
        "Ritenuto che la questione riguarda la norma censurata\n" +
        "Considerato che il ricorso è manifestamente infondato.",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara manifestamente infondata.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    unfinishedPrevOrder.documentAst.blocks.some(
      (b) =>
        b.type === "paragraph" &&
        (b.role === "history" || b.role === "argumentation"),
    ),
  ).toBe(false);

  // (b) quoted Ritenuto/Considerato inside an order does not split
  const quotedOrder = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio di legittimità.\n" +
        "«Ritenuto che il giudice ha disposto.\n" +
        "Considerato che la norma va disapplicata».",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara manifestamente infondata.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    quotedOrder.documentAst.blocks.some(
      (b) =>
        b.type === "paragraph" &&
        (b.role === "history" || b.role === "argumentation"),
    ),
  ).toBe(false);

  // (c) unclosed straight quote suppresses a quoted "1. - ..." item
  const straightQuotePoint = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\nFatto.\n</fatto>" +
        "<diritto>Considerato in diritto\n" +
        'La norma dispone quanto segue: "Il testo prevede:\n' +
        "1. - Primo comma della norma trascritta.\n" +
        '2. - Secondo comma della norma trascritta".\n</diritto>',
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      straightQuotePoint.documentAst.blocks,
      "1. - Primo comma",
    ).anchorId,
  ).not.toContain("diritto-punto-1");

  // (d) XML tag guard: when <fatto>/<diritto> exist, inline "Considerato in diritto" in <epigrafe> does not switch role
  const xmlTagEpigrafeGuard = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.\n" +
        "Considerato in diritto che il ricorso è stato depositato.",
      testo:
        "<fatto>Ritenuto in fatto\nFatto.\n</fatto>" +
        "<diritto>Considerato in diritto\nDiritto.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      xmlTagEpigrafeGuard.documentAst.blocks,
      "Considerato in diritto che il ricorso",
    ).role,
  ).toBe("intro");
});

test("round 4: global point scoring, broken signs, order quotation/heading guards, and testo XML tag guard", () => {
  // 1. Order quotation rule: « opened in preceding line suppresses quoted "Considerato che ...»",
  // while an unclosed stray quote earlier in Ritenuto che does NOT block a clean unquoted "Considerato che"
  const quotedConsiderato = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.\n" +
        "Ritenuto che il giudice riporta il passo «Premessa della difesa.\n" +
        "Considerato che il ricorso non è ammissibile».",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara la manifesta inammissibilità.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      quotedConsiderato.documentAst.blocks,
      "Considerato che il ricorso",
    ).role,
  ).not.toBe("argumentation");

  const strayQuoteOrder = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.\n" +
        'Ritenuto che il rimettente cita la "legge regionale n. 4 del 2008.\n' +
        "Considerato che la questione è manifestamente infondata.",
      testo: "",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara la manifesta infondatezza.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(strayQuoteOrder.documentAst.blocks, "Ritenuto che")
      .role,
  ).toBe("history");
  expect(
    requireParagraphBlock(
      strayQuoteOrder.documentAst.blocks,
      "Considerato che la questione",
    ).role,
  ).toBe("argumentation");

  // 2. Second half of XML tag guard (<testo>): when <fatto>/<diritto> exist,
  // an inline "Considerato in diritto" in <testo> outside <diritto> does not switch role
  const xmlTagTestoGuard = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\nFatto.\n</fatto>" +
        "Considerato in diritto che il testo residuo sta fuori tag.\n" +
        "<diritto>Considerato in diritto\nDiritto.\n</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      xmlTagTestoGuard.documentAst.blocks,
      "Considerato in diritto che il testo residuo",
    ).role,
  ).toBe("history");

  // 3. Order with standalone "Ritenuto in fatto" heading + inline "Considerato che" (1988:586 / 1988:910 / 2000:66)
  const mixedHeadingOrder = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "O",
      epigrafe:
        "ha pronunciato la seguente<titolo>ORDINANZA</titolo>nel giudizio.",
      testo:
        "Ritenuto in fatto\n" +
        "Con ordinanza del 10 gennaio 1987 il Pretore ha sollevato la questione.\n" +
        "Considerato che la questione è manifestamente inammissibile.",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara la manifesta inammissibilità.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      mixedHeadingOrder.documentAst.blocks,
      "Con ordinanza del 10 gennaio 1987",
    ).role,
  ).toBe("history");
  expect(
    requireParagraphBlock(
      mixedHeadingOrder.documentAst.blocks,
      "Considerato che la questione",
    ).role,
  ).toBe("argumentation");

  // 4. Broken dash forms (2009:316 "(", 2002:237 "&#9472;", 2003:125 "¨D", 1987:64 "(Reg. ...) -")
  // + sub-points after unclosed quote (2010:325) + continuous 2026 numbering across fatto -> diritto
  const brokenAndSubpoints = buildItalianDecision({
    period: "2001_oggi",
    asOf: "2026-12-30",
    decisionXml: wrapRound3Decision({
      tipo: "S",
      epigrafe:
        "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
      testo:
        "<fatto>Ritenuto in fatto\n" +
        "1. ( Con ricorso depositato il 10 maggio 2009 la Regione impugna la legge.\n" +
        "2. (Reg. ric. 7/1985) - La Provincia autonoma di Trento impugna la norma.\n" +
        "3. &amp;#9472; Preliminarmente la resistente deduce l'inammissibilità.\n" +
        "4. ¨D Il Presidente del Consiglio dei ministri si è costituito.\n" +
        "</fatto>" +
        "<diritto>Considerato in diritto\n" +
        "5. - Il giudice cita «una disposizione senza chiusura.\n" +
        "5.1. - Prima sottoquestione dopo virgoletta aperta.\n" +
        "5.2. - Seconda sottoquestione dopo virgoletta aperta.\n" +
        "6. - Conclusione nel merito.\n" +
        "</diritto>",
      dispositivo:
        "per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.\n" +
        "Cosí deciso in Roma, nella sede della Corte costituzionale, il 10 gennaio 2010.",
    }),
    massimeXml: "",
  }).unwrap();
  expect(
    requireParagraphBlock(
      brokenAndSubpoints.documentAst.blocks,
      "1. ( Con ricorso",
    ).anchorId,
  ).toBe("fatto-punto-1");
  expect(
    requireParagraphBlock(
      brokenAndSubpoints.documentAst.blocks,
      "2. (Reg. ric.",
    ).anchorId,
  ).toBe("fatto-punto-2");
  expect(
    requireParagraphBlock(brokenAndSubpoints.documentAst.blocks, "3. &#9472;")
      .anchorId,
  ).toBe("fatto-punto-3");
  expect(
    requireParagraphBlock(brokenAndSubpoints.documentAst.blocks, "4. ¨D")
      .anchorId,
  ).toBe("fatto-punto-4");
  expect(
    requireParagraphBlock(brokenAndSubpoints.documentAst.blocks, "5.1. -")
      .anchorId,
  ).toBe("diritto-punto-5.1");
  expect(
    requireParagraphBlock(brokenAndSubpoints.documentAst.blocks, "5.2. -")
      .anchorId,
  ).toBe("diritto-punto-5.2");
  expect(
    requireParagraphBlock(brokenAndSubpoints.documentAst.blocks, "Cosí deciso")
      .role,
  ).toBe("closing");

  // 5. Closing-line misprints (cos;, Cosl', Cos", Cosi', Cos¨¬, Cosi`)
  for (const formula of [
    "cos; deciso in Roma, 5 giugno 1984.",
    "Cosl' deciso in Roma, l'8 gennaio 1986.",
    'Cos" deciso in Roma, il 17 giugno 1997.',
    "Cosi' deciso in Roma, il 17 gennaio 2000.",
    "Cos¨¬ deciso in Roma, il 5 giugno 2006.",
    "Cosi` deciso in Roma, il 5 aprile 2022.",
  ]) {
    const built = buildItalianDecision({
      period: "2001_oggi",
      asOf: "2026-12-30",
      decisionXml: wrapRound3Decision({
        tipo: "S",
        epigrafe:
          "ha pronunciato la seguente<titolo>SENTENZA</titolo>nel giudizio.",
        testo: "<fatto>Fatto.</fatto><diritto>Diritto.</diritto>",
        dispositivo: `per questi motivi\nLA CORTE COSTITUZIONALE\ndichiara non fondata.\n${formula}`,
      }),
      massimeXml: "",
    }).unwrap();
    expect(requireParagraphBlock(built.documentAst.blocks, formula).role).toBe(
      "closing",
    );
  }
});
