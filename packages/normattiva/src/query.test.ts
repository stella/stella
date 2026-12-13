import { describe, expect, test } from "bun:test";

import {
  buildSearchBody,
  isAdvancedQuery,
  searchQueryProblem,
} from "./query.js";

const PAGE = { paginaCorrente: 1, numeroElementiPerPagina: 25 };

describe("search queries", () => {
  test("only a filter beyond text makes a query advanced", () => {
    expect(isAdvancedQuery({ text: "appalti" })).toBe(false);
    expect(isAdvancedQuery({ text: "appalti", title: " " })).toBe(false);
    expect(isAdvancedQuery({ anno: 2001 })).toBe(true);
    expect(isAdvancedQuery({ inForceOn: "2020-01-01" })).toBe(true);
    expect(isAdvancedQuery({ denominazioneAtto: "LEGGE" })).toBe(true);
  });

  test("sends only the filters that are set, under the API's names", () => {
    expect(buildSearchBody({ text: "appalti" }, PAGE)).toEqual({
      testoRicerca: "appalti",
      orderType: "recente",
      paginazione: PAGE,
    });
    expect(
      buildSearchBody(
        {
          title: " codice ",
          denominazioneAtto: "DECRETO LEGISLATIVO",
          enactedFrom: "2005-01-01",
          enactedTo: "2005-12-31",
          publishedFrom: "2005-10-08",
          publishedTo: "2005-10-08",
          inForceOn: "2020-01-01",
          numero: 206,
          anno: 2005,
          orderType: "vecchio",
        },
        PAGE,
      ),
    ).toEqual({
      titoloRicerca: "codice",
      denominazioneAtto: "DECRETO LEGISLATIVO",
      dataInizioEmanazione: "2005-01-01",
      dataFineEmanazione: "2005-12-31",
      dataInizioPubProvvedimento: "2005-10-08",
      dataFinePubProvvedimento: "2005-10-08",
      vigenza: "2020-01-01",
      numeroProvvedimento: 206,
      annoProvvedimento: 2005,
      orderType: "vecchio",
      paginazione: PAGE,
    });
  });

  test("names the date filter that is not a calendar date", () => {
    expect(searchQueryProblem({ text: "appalti" })).toBeNull();
    expect(searchQueryProblem({})).toContain("text or at least one filter");
    expect(searchQueryProblem({ publishedTo: "08/10/2005" })).toContain(
      "publishedTo",
    );
  });
});
