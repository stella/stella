// Readers for the Normattiva OpenData payloads. Unknown extra fields are
// ignored and every read field may be absent or null, but a read field that
// carries another type refuses the whole payload: a schema change surfaces as
// a rejected response, not as a silently missing value.
import {
  ACT_ARTICLE_NUMBER_FIELDS,
  ACT_ARTICLE_TEXT_FIELDS,
  SEARCH_HIT_TEXT_FIELDS,
} from "./types.js";
import type {
  NormattivaActArticle,
  NormattivaActType,
  RawSearchHit,
} from "./types.js";

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAbsent = (value: unknown): boolean =>
  value === undefined || value === null;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const count = (value: unknown): number | null =>
  typeof value === "number" ? value : null;

const areTextFields = (record: JsonRecord, fields: readonly string[]) =>
  fields.every(
    (field) => isAbsent(record[field]) || text(record[field]) !== null,
  );

const areNumberFields = (record: JsonRecord, fields: readonly string[]) =>
  fields.every(
    (field) => isAbsent(record[field]) || count(record[field]) !== null,
  );

/** Every element read, or null when any element is refused. */
const readAll = <T>(
  values: readonly unknown[],
  read: (value: unknown) => T | null,
): T[] | null => {
  const items = values.flatMap((value) => {
    const item = read(value);
    return item === null ? [] : [item];
  });
  return items.length === values.length ? items : null;
};

const readSearchHit = (value: unknown): RawSearchHit | null => {
  if (!isRecord(value) || !areTextFields(value, SEARCH_HIT_TEXT_FIELDS)) {
    return null;
  }
  return {
    titoloAtto: text(value["titoloAtto"]),
    descrizioneAtto: text(value["descrizioneAtto"]),
    denominazioneAtto: text(value["denominazioneAtto"]),
    numeroProvvedimento: text(value["numeroProvvedimento"]),
    annoProvvedimento: text(value["annoProvvedimento"]),
    dataEmanazione: text(value["dataEmanazione"]),
    dataGU: text(value["dataGU"]),
    numeroGU: text(value["numeroGU"]),
    codiceRedazionale: text(value["codiceRedazionale"]),
  };
};

export type RawSearchPage = {
  hits: RawSearchHit[];
  totalHits: number | null;
  totalPages: number | null;
};

const SEARCH_COUNT_FIELDS = ["numeroAttiTrovati", "numeroPagine"] as const;

/** A `/ricerca/semplice` or `/ricerca/avanzata` result page. */
export const readSearchPage = (body: unknown): RawSearchPage | null => {
  if (!isRecord(body) || !areNumberFields(body, SEARCH_COUNT_FIELDS)) {
    return null;
  }
  const { listaAtti } = body;
  const hits = Array.isArray(listaAtti)
    ? readAll(listaAtti, readSearchHit)
    : null;
  return hits === null
    ? null
    : {
        hits,
        totalHits: count(body["numeroAttiTrovati"]),
        totalPages: count(body["numeroPagine"]),
      };
};

const readActArticle = (value: unknown): NormattivaActArticle | null => {
  if (
    !isRecord(value) ||
    !areTextFields(value, ACT_ARTICLE_TEXT_FIELDS) ||
    !areNumberFields(value, ACT_ARTICLE_NUMBER_FIELDS)
  ) {
    return null;
  }
  return {
    titolo: text(value["titolo"]),
    sottoTitolo: text(value["sottoTitolo"]),
    articoloHtml: text(value["articoloHtml"]),
    tipoProvvedimentoDescrizione: text(value["tipoProvvedimentoDescrizione"]),
    tipoProvvedimentoCodice: text(value["tipoProvvedimentoCodice"]),
    articoloDataInizioVigenza: text(value["articoloDataInizioVigenza"]),
    articoloDataFineVigenza: text(value["articoloDataFineVigenza"]),
    annoProvvedimento: count(value["annoProvvedimento"]),
    meseProvvedimento: count(value["meseProvvedimento"]),
    giornoProvvedimento: count(value["giornoProvvedimento"]),
    numeroProvvedimento: count(value["numeroProvvedimento"]),
  };
};

/**
 * The articles of a `/atto/dettaglio-atto-urn` answer: `data.atto` for an
 * unambiguous URN, `data.lista` for one that matches several publications.
 */
export const readActArticles = (
  body: unknown,
): NormattivaActArticle[] | null => {
  const data = isRecord(body) ? body["data"] : null;
  if (!isRecord(data)) {
    return null;
  }
  const { atto, lista } = data;
  if (!isAbsent(atto)) {
    const article = readActArticle(atto);
    return article === null ? null : [article];
  }
  return Array.isArray(lista) ? readAll(lista, readActArticle) : null;
};

const readActType = (value: unknown): NormattivaActType | null => {
  if (!isRecord(value)) {
    return null;
  }
  const code = text(value["label"]);
  const name = text(value["value"]);
  return code === null || name === null ? null : { code, name };
};

/** The `/tipologiche/denominazione-atto` vocabulary. */
export const readActTypes = (body: unknown): NormattivaActType[] | null =>
  Array.isArray(body) ? readAll(body, readActType) : null;

export type ApiErrorBody = { code: string | null; message: string | null };

/** The `{ code, message }` body the API sends with an error status. */
export const readApiError = (body: unknown): ApiErrorBody =>
  isRecord(body)
    ? { code: text(body["code"]), message: text(body["message"]) }
    : { code: null, message: null };
