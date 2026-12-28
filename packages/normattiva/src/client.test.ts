import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import annexWithoutArticle from "./__fixtures__/act-annex-without-article-invalid.json" with { type: "json" };
import codiceCivileArt1751 from "./__fixtures__/act-codice-civile-art1751.json" with { type: "json" };
import dlgs231Art5In2010 from "./__fixtures__/act-dlgs-2002-231-art5-vigenza.json" with { type: "json" };
import legge448Art2 from "./__fixtures__/act-legge-2001-448-art2-candidates.json" with { type: "json" };
import missingAnnex from "./__fixtures__/act-missing-annex-not-found.json" with { type: "json" };
import actTypes from "./__fixtures__/act-types.json" with { type: "json" };
import unknownNumber from "./__fixtures__/act-unknown-number-invalid.json" with { type: "json" };
import wrongDate from "./__fixtures__/act-wrong-date-not-found.json" with { type: "json" };
import searchDlgs206 from "./__fixtures__/search-dlgs-2005-206.json" with { type: "json" };
import searchDpr447 from "./__fixtures__/search-dpr-1988-447.json" with { type: "json" };
import searchNoResults from "./__fixtures__/search-no-results.json" with { type: "json" };
import { getActByUrn, listActTypes, searchLegislation } from "./client.js";
import { NormattivaUnavailableError } from "./errors.js";
import type {
  NormattivaHttpResponse,
  NormattivaRequest,
  NormattivaTransport,
} from "./transport.js";

// Exchanges recorded from the live OpenData API; long `articoloHtml` bodies
// are cut and the search `facetMap` is dropped. The fake answers only a
// request whose method, path and body equal a recording, so each test also
// pins the exact request the client sends.
type Exchange = {
  request: { method: string; path: string; body?: unknown };
  status: number;
  body: unknown;
};

const RECORDED: readonly Exchange[] = [
  annexWithoutArticle,
  codiceCivileArt1751,
  dlgs231Art5In2010,
  legge448Art2,
  missingAnnex,
  actTypes,
  unknownNumber,
  wrongDate,
  searchDlgs206,
  searchDpr447,
  searchNoResults,
];

const API_PATH = "/t/normattiva.api/bff-opendata/v1/api/v1";
const UNRECORDED_STATUS = 599;

const sentBody = (request: NormattivaRequest): unknown =>
  request.method === "POST" ? JSON.parse(request.jsonBody) : undefined;

const recordedApi = () => {
  const sent: NormattivaRequest[] = [];
  const transport: NormattivaTransport = async (request) => {
    sent.push(request);
    const exchange = RECORDED.find(
      ({ request: recorded }) =>
        recorded.method === request.method &&
        request.url.href ===
          `https://api.normattiva.it${API_PATH}${recorded.path}` &&
        Bun.deepEquals(recorded.body, sentBody(request)),
    );
    return Result.ok(
      exchange === undefined
        ? { status: UNRECORDED_STATUS, body: { type: "not-json" } }
        : {
            status: exchange.status,
            body: { type: "json", value: exchange.body },
          },
    );
  };
  return { sent, transport };
};

const answering =
  (response: NormattivaHttpResponse): NormattivaTransport =>
  async () =>
    Result.ok(response);

describe("getActByUrn", () => {
  test("reads the article of an unambiguous URN", async () => {
    const { transport } = recordedApi();
    const urn = "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751";
    const detail = (await getActByUrn(urn, transport)).unwrap();
    expect(detail).toMatchObject({
      type: "act",
      urn,
      act: {
        titolo: "REGIO DECRETO 16 marzo 1942, n. 262",
        numeroProvvedimento: 262,
        articoloDataFineVigenza: "99999999",
      },
    });
    expect(detail.type === "act" && detail.act.articoloHtml).toContain(
      "bodyTesto",
    );
  });

  test("keeps only the fields it documents", async () => {
    const { transport } = recordedApi();
    const detail = (
      await getActByUrn(
        "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751",
        transport,
      )
    ).unwrap();
    expect(detail.type === "act" && Object.keys(detail.act).toSorted()).toEqual(
      [
        "annoProvvedimento",
        "articoloDataFineVigenza",
        "articoloDataInizioVigenza",
        "articoloHtml",
        "giornoProvvedimento",
        "meseProvvedimento",
        "numeroProvvedimento",
        "sottoTitolo",
        "tipoProvvedimentoCodice",
        "tipoProvvedimentoDescrizione",
        "titolo",
      ],
    );
  });

  test("sends the OpenData spelling of a normattiva.it link URN", async () => {
    const { sent, transport } = recordedApi();
    const detail = await getActByUrn(
      "urn:nir:stato:codice.civile:1942-03-16;262~art1751-com2",
      transport,
    );
    expect(detail.unwrap().urn).toBe(
      "urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751",
    );
    expect(sent).toHaveLength(1);
  });

  test("reads the version in force on the selected date", async () => {
    const { transport } = recordedApi();
    const detail = await getActByUrn(
      "urn:nir:stato:decreto.legislativo:2002-10-09;231~art5!vig=2010-01-01",
      transport,
    );
    expect(detail.unwrap()).toMatchObject({
      type: "act",
      act: {
        articoloDataInizioVigenza: "20021107",
        articoloDataFineVigenza: "20121229",
      },
    });
  });

  test("returns every publication an ambiguous URN matches", async () => {
    const { transport } = recordedApi();
    const detail = (
      await getActByUrn("urn:nir:stato:legge:2001-12-28;448~art2", transport)
    ).unwrap();
    expect(detail.type).toBe("candidates");
    expect(detail.type === "candidates" && detail.candidates).toHaveLength(
      legge448Art2.body.data.lista.length,
    );
  });

  test("reports a missing article and a wrong act date as not found", async () => {
    const { transport } = recordedApi();
    const urns = [
      "urn:nir:stato:regio.decreto:1942-03-16;262~art1751",
      "urn:nir:stato:decreto.legislativo:2002-10-10;231~art5",
    ];
    const details = await Promise.all(
      urns.map(async (urn) => await getActByUrn(urn, transport)),
    );
    expect(details).toMatchObject(
      urns.map((urn) => ({
        error: { _tag: "NormattivaNotFoundError", urn },
      })),
    );
  });

  test("reports a URN the API refuses, in the API's own words", async () => {
    const { transport } = recordedApi();
    const details = await Promise.all(
      [
        "urn:nir:stato:regio.decreto:1942-03-16;262:2",
        "urn:nir:stato:legge:1999-01-01;99999~art1",
      ].map(async (urn) => await getActByUrn(urn, transport)),
    );
    const refusal = {
      error: {
        _tag: "NormattivaValidationError",
        httpStatus: 400,
        message: expect.stringContaining("urn assente o non valido"),
      },
    };
    expect(details).toMatchObject([refusal, refusal]);
  });

  test("refuses what is not a NIR URN without a request", async () => {
    const { sent, transport } = recordedApi();
    const detail = await getActByUrn("legge 448/2001", transport);
    expect(detail).toMatchObject({
      error: { _tag: "NormattivaValidationError", httpStatus: null },
    });
    expect(sent).toHaveLength(0);
  });

  test("does not read a 200 without an act as an act", async () => {
    const detail = await getActByUrn(
      "urn:nir:stato:legge:2001-12-28;448",
      answering({
        status: 200,
        body: { type: "json", value: { data: { atto: null, lista: [] } } },
      }),
    );
    expect(detail).toMatchObject({
      error: { _tag: "NormattivaResponseError", httpStatus: 200 },
    });
  });
});

describe("searchLegislation", () => {
  test("derives a URN the API resolves for each hit", async () => {
    const { transport } = recordedApi();
    const decree = await searchLegislation(
      { anno: 1988, numero: 447, limit: 1 },
      transport,
    );
    expect(decree.unwrap().hits.map(({ urn }) => urn)).toEqual([
      "urn:nir:stato:decreto.del.presidente.della.repubblica:1988-09-22;447",
    ]);

    const code = (
      await searchLegislation({ anno: 2005, numero: 206 }, transport)
    ).unwrap();
    expect(code).toMatchObject({
      page: 1,
      pageSize: 25,
      totalHits: 1,
      totalPages: 1,
      hits: [
        {
          urn: "urn:nir:stato:decreto.legislativo:2005-09-06;206",
          denominazioneAtto: "DECRETO LEGISLATIVO",
          dataGU: "2005-10-08",
        },
      ],
    });
  });

  test("sends plain text to the simple endpoint and reads no result as an empty page", async () => {
    const { sent, transport } = recordedApi();
    const page = await searchLegislation({ text: " zzzqqqxxyy " }, transport);
    expect(page.unwrap()).toEqual({
      hits: [],
      page: 1,
      pageSize: 25,
      totalHits: 0,
      totalPages: 0,
    });
    expect(sent.map(({ url }) => url.pathname)).toEqual([
      `${API_PATH}/ricerca/semplice`,
    ]);
  });

  test("refuses a query the API would answer unfiltered or with 422, without a request", async () => {
    const { sent, transport } = recordedApi();
    const queries = [
      {},
      { text: "   " },
      { enactedFrom: "2005-13-45" },
      { text: "consumo", inForceOn: "2023-02-29" },
      { text: "consumo", page: 0 },
      { text: "consumo", limit: 2.5 },
    ];
    const pages = await Promise.all(
      queries.map(async (query) => await searchLegislation(query, transport)),
    );
    expect(pages).toMatchObject(
      queries.map(() => ({
        error: { _tag: "NormattivaValidationError", httpStatus: null },
      })),
    );
    expect(sent).toHaveLength(0);
  });

  test("caps the page size it asks for", async () => {
    const sent: NormattivaRequest[] = [];
    const transport: NormattivaTransport = async (request) => {
      sent.push(request);
      return Result.ok({
        status: 200,
        body: { type: "json", value: searchNoResults.body },
      });
    };
    const page = await searchLegislation(
      { text: "consumo", limit: 5000 },
      transport,
    );
    expect(page.unwrap().pageSize).toBe(100);
    expect(sent.map(sentBody)).toEqual([
      {
        testoRicerca: "consumo",
        orderType: "recente",
        paginazione: { paginaCorrente: 1, numeroElementiPerPagina: 100 },
      },
    ]);
  });

  test("reports a search the API refuses, in the API's own words", async () => {
    // The body the API sent for an advanced search with a date it could not read.
    const page = await searchLegislation(
      { text: "consumo" },
      answering({
        status: 422,
        body: {
          type: "json",
          value: { message: null, code: "Data non valida" },
        },
      }),
    );
    expect(page).toMatchObject({
      error: {
        _tag: "NormattivaValidationError",
        httpStatus: 422,
        message: "Normattiva refused the search: Data non valida",
      },
    });
  });

  test("never reads a failure as an empty page", async () => {
    const failures: readonly NormattivaHttpResponse[] = [
      { status: 404, body: { type: "json", value: { message: "x" } } },
      { status: 200, body: { type: "not-json" } },
      { status: 200, body: { type: "json", value: { listaAtti: null } } },
      {
        status: 200,
        body: { type: "json", value: { listaAtti: [{ titoloAtto: 7 }] } },
      },
    ];
    const pages = await Promise.all(
      failures.map(
        async (failure) =>
          await searchLegislation({ text: "consumo" }, answering(failure)),
      ),
    );
    expect(pages).toMatchObject(
      failures.map(({ status }) => ({
        error: { _tag: "NormattivaResponseError", httpStatus: status },
      })),
    );
  });
});

describe("listActTypes", () => {
  test("reads the vocabulary as code and name", async () => {
    const { transport } = recordedApi();
    const types = (await listActTypes(transport)).unwrap();
    expect(types).toContainEqual({ code: "PLL", name: "DECRETO LEGISLATIVO" });
    expect(types).toHaveLength(actTypes.body.length);
  });

  test("refuses a vocabulary with an entry it cannot read", async () => {
    const types = await listActTypes(
      answering({
        status: 200,
        body: { type: "json", value: [{ label: "PLL" }] },
      }),
    );
    expect(types).toMatchObject({
      error: { _tag: "NormattivaResponseError" },
    });
  });
});

describe("an unavailable API", () => {
  test("passes a transport failure through", async () => {
    const failure = new NormattivaUnavailableError({ message: "timed out" });
    const transport: NormattivaTransport = async () => Result.err(failure);
    expect(await listActTypes(transport)).toEqual(
      expect.objectContaining({ error: failure }),
    );
    expect(
      await getActByUrn("urn:nir:stato:legge:2001-12-28;448", transport),
    ).toEqual(expect.objectContaining({ error: failure }));
  });

  test("reads throttling and server errors as unavailable", async () => {
    const pages = await Promise.all(
      [429, 500, 503].map(
        async (status) =>
          await searchLegislation(
            { text: "consumo" },
            answering({ status, body: { type: "not-json" } }),
          ),
      ),
    );
    const unavailable = { error: { _tag: "NormattivaUnavailableError" } };
    expect(pages).toMatchObject([unavailable, unavailable, unavailable]);
  });
});
