import { describe, expect, test } from "bun:test";

import {
  readActArticles,
  readActTypes,
  readApiError,
  readSearchPage,
} from "./parse.js";

describe("readSearchPage", () => {
  test("reads hits and totals, with absent fields as null", () => {
    expect(
      readSearchPage({
        listaAtti: [{ titoloAtto: "[Codice del consumo]", unknownField: 1 }],
        numeroAttiTrovati: 1,
      }),
    ).toEqual({
      hits: [
        {
          titoloAtto: "[Codice del consumo]",
          descrizioneAtto: null,
          denominazioneAtto: null,
          numeroProvvedimento: null,
          annoProvvedimento: null,
          dataEmanazione: null,
          dataGU: null,
          numeroGU: null,
          codiceRedazionale: null,
        },
      ],
      totalHits: 1,
      totalPages: null,
    });
  });

  test("refuses a page without a list, or with a field of another type", () => {
    expect(readSearchPage({})).toBeNull();
    expect(readSearchPage({ listaAtti: null })).toBeNull();
    expect(readSearchPage({ listaAtti: [{ dataGU: 20_051_008 }] })).toBeNull();
    expect(readSearchPage({ listaAtti: [], numeroPagine: "1" })).toBeNull();
    expect(readSearchPage([])).toBeNull();
  });
});

describe("readActArticles", () => {
  test("reads data.atto as one article and data.lista as several", () => {
    const article = { titolo: "LEGGE 28 dicembre 2001, n. 448" };
    expect(readActArticles({ data: { atto: article } })).toHaveLength(1);
    expect(
      readActArticles({ data: { atto: null, lista: [article, article] } }),
    ).toHaveLength(2);
  });

  test("refuses an envelope without data, and an article of another shape", () => {
    expect(readActArticles({})).toBeNull();
    expect(readActArticles({ data: { atto: null, lista: null } })).toBeNull();
    expect(readActArticles({ data: { atto: { titolo: 7 } } })).toBeNull();
    expect(
      readActArticles({ data: { atto: { annoProvvedimento: "2001" } } }),
    ).toBeNull();
    expect(
      readActArticles({ data: { lista: [{ articoloHtml: [] }] } }),
    ).toBeNull();
  });
});

describe("readActTypes", () => {
  test("refuses a non-list and an entry without both fields", () => {
    expect(readActTypes([{ label: "PLE", value: "LEGGE" }])).toEqual([
      { code: "PLE", name: "LEGGE" },
    ]);
    expect(readActTypes({ label: "PLE", value: "LEGGE" })).toBeNull();
    expect(readActTypes([{ label: "PLE" }])).toBeNull();
  });
});

describe("readApiError", () => {
  test("reads the code and message of an error body, when there are any", () => {
    expect(readApiError({ message: "atto non trovato", code: "404" })).toEqual({
      code: "404",
      message: "atto non trovato",
    });
    expect(readApiError("<html>")).toEqual({ code: null, message: null });
  });
});
