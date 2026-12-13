// The NIR URN grammar the Normattiva OpenData API resolves
// (`/atto/dettaglio-atto-urn`):
//
//   urn:nir:<autorità>:<tipo>:<estremi>[<articolo>][<versione>]
//   <estremi>  ::= YYYY-MM-DD;<numero> | YYYY;<numero>
//   <articolo> ::= ~art<N> | :<allegato>~art<N>
//   <versione> ::= @originale | !vig=YYYY-MM-DD
//
// e.g. urn:nir:stato:regio.decreto:1942-03-16;262:2~art1751 (art. 1751 c.c.).
//
// It is narrower than the NIR spelling normattiva.it prints in the links inside
// article HTML (`urn:nir:presidente.repubblica:decreto:…`,
// `urn:nir:stato:codice.civile:…`, `~art2-com3`): the API answers those with
// 400 or 404. `toOpenDataUrn` (normalize-urn.ts) rewrites them into this form.

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const YEAR_PATTERN = /^\d{4}$/u;
const NUMERO_PATTERN = /^[0-9a-z]+$/iu;
// "1751", "2645-bis", "2645 bis", "art. 415-bis", "Articolo 13bis".
const ARTICLE_PATTERN = /^(?:art(?:icolo)?\.?\s*)?(\d+)(?:[\s-]*([a-z]+))?$/u;

const MIN_YEAR = 1861;
const MAX_YEAR = 2100;

/** Digits a pattern already matched; null past the safe integer range. */
const unsignedInteger = (digits: string): number | null =>
  parseIntegerToken(digits, { sign: "unsigned" }).unwrapOr(null);

const isYearInRange = (year: number): boolean =>
  year >= MIN_YEAR && year <= MAX_YEAR;

const daysInMonth = (year: number, month: number): number => {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

/**
 * A calendar date written YYYY-MM-DD. The search endpoint ignores a filter
 * whose date does not exist and answers unfiltered, so the date is checked
 * here, before it is sent.
 */
export const validateIsoDate = (date: string): boolean => {
  if (!ISO_DATE_PATTERN.test(date)) {
    return false;
  }
  const year = unsignedInteger(date.slice(0, 4));
  const month = unsignedInteger(date.slice(5, 7));
  const day = unsignedInteger(date.slice(8, 10));
  return (
    year !== null &&
    month !== null &&
    day !== null &&
    isYearInRange(year) &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
};

/** The `<estremi>` date: a full ISO date, or the year alone. */
const validateEnactmentDate = (date: string): boolean => {
  if (!YEAR_PATTERN.test(date)) {
    return validateIsoDate(date);
  }
  const year = unsignedInteger(date);
  return year !== null && isYearInRange(year);
};

/**
 * Map an act denomination to its `<tipo>` token: lower-case, every run of
 * non-letters becomes one dot. "DECRETO DEL PRESIDENTE DELLA REPUBBLICA" ->
 * "decreto.del.presidente.della.repubblica", "DECRETO-LEGGE" ->
 * "decreto.legge". A token maps to itself, so the search vocabulary
 * ("DECRETO LEGISLATIVO") and a token ("decreto.legislativo") are both
 * accepted. Verified against the live API for costituzione, legge,
 * legge.costituzionale, decreto, decreto.legge, decreto.legislativo,
 * decreto.ministeriale, decreto.del.presidente.della.repubblica,
 * decreto.del.presidente.del.consiglio.dei.ministri, regio.decreto,
 * regio.decreto.legislativo and decreto.legislativo.luogotenenziale.
 */
export const denominazioneToUrnType = (denominazione: string): string =>
  denominazione
    .toLowerCase()
    .split(/[^a-z]+/u)
    .filter((word) => word.length > 0)
    .join(".");

/**
 * Normalize an article reference to the `~art<N>` selector body: "2645-bis",
 * "2645 bis" and "Art. 2645bis" all become "2645bis" (the API rejects the
 * hyphen). Returns null when the input is not an article number.
 */
export const normalizeArticle = (article: string): string | null => {
  const match = ARTICLE_PATTERN.exec(article.trim().toLowerCase());
  if (match === null) {
    return null;
  }
  const [, digits, suffix] = match;
  const number = digits === undefined ? null : unsignedInteger(digits);
  return number === null ? null : `${String(number)}${suffix ?? ""}`;
};

export type BuildActUrnOptions = {
  /** Act denomination ("DECRETO LEGISLATIVO") or its token ("decreto.legislativo"). */
  denominazioneAtto: string;
  /** Enactment date (YYYY-MM-DD), or the year alone: the API resolves "2002;231". */
  date: string;
  /** Provision number. Omit only for an act without one (the Costituzione). */
  numero?: string | undefined;
  /**
   * Normattiva's annex index (`:<allegato>`), which is not always the legal
   * "Allegato N": the Codice civile is annex 2 of R.D. 262/1942. The API
   * rejects an annex without an article.
   */
  allegato?: number | undefined;
  /** Article number as cited, e.g. "1751" or "2645-bis". */
  articolo?: string | undefined;
  /** Version in force on this date (YYYY-MM-DD). */
  vigenza?: string | undefined;
};

export type UrnField = "date" | "numero" | "allegato" | "articolo" | "vigenza";

export type BuildActUrnResult =
  | { type: "urn"; urn: string }
  | { type: "invalid"; field: UrnField; message: string };

const invalid = (field: UrnField, message: string): BuildActUrnResult => ({
  type: "invalid",
  field,
  message,
});

/**
 * Build an OpenData URN from an act's coordinates. Returns the offending field
 * rather than a URN the API would reject or, worse, resolve to another act.
 */
export const buildActUrn = (options: BuildActUrnOptions): BuildActUrnResult => {
  const { denominazioneAtto, date, numero, allegato, articolo, vigenza } =
    options;
  if (!validateEnactmentDate(date)) {
    return invalid("date", `Expected YYYY-MM-DD or YYYY, got "${date}"`);
  }
  const trimmedNumero = numero?.trim();
  if (trimmedNumero !== undefined && !NUMERO_PATTERN.test(trimmedNumero)) {
    return invalid(
      "numero",
      `Expected a provision number, got "${trimmedNumero}"`,
    );
  }
  if (allegato !== undefined && (!Number.isInteger(allegato) || allegato < 1)) {
    return invalid("allegato", "The annex index is a positive integer");
  }
  if (allegato !== undefined && articolo === undefined) {
    return invalid("allegato", "An annex needs an article: the API rejects it");
  }
  const article = articolo === undefined ? null : normalizeArticle(articolo);
  if (articolo !== undefined && article === null) {
    return invalid(
      "articolo",
      `Expected an article number such as 1751 or 2645-bis, got "${articolo}"`,
    );
  }
  if (vigenza !== undefined && !validateIsoDate(vigenza)) {
    return invalid("vigenza", `Expected YYYY-MM-DD, got "${vigenza}"`);
  }

  const estremi =
    trimmedNumero === undefined
      ? date
      : `${date};${trimmedNumero.toLowerCase()}`;
  const annex = allegato === undefined ? "" : `:${String(allegato)}`;
  const selector = article === null ? "" : `${annex}~art${article}`;
  const version = vigenza === undefined ? "" : `!vig=${vigenza}`;
  return {
    type: "urn",
    urn: `urn:nir:stato:${denominazioneToUrnType(denominazioneAtto)}:${estremi}${selector}${version}`,
  };
};

// Lenient on purpose: it also reads the normattiva.it link spellings
// (other authorities, `-com3` sub-article selectors) so they can be rewritten.
const URN_PARTS_PATTERN =
  /^urn:nir:([a-z0-9.]+):([a-z0-9.-]+):(\d{4}(?:-\d{2}-\d{2})?)(?:;([0-9a-z]+))?(?::(\d+))?(?:~art(\d+[a-z]*)((?:-[a-z0-9]+)*))?(@originale|!vig=\d{4}-\d{2}-\d{2})?$/u;

export type UrnParts = {
  autorita: string;
  tipo: string;
  date: string;
  numero: string | null;
  allegato: number | null;
  articolo: string | null;
  /** Sub-article selector the API does not support, e.g. "-com3-letb". */
  subArticle: string | null;
  versione: string | null;
};

/** Split a NIR URN (lower-cased) into its parts; null when it does not parse. */
export const parseUrn = (urn: string): UrnParts | null => {
  const match = URN_PARTS_PATTERN.exec(urn.trim().toLowerCase());
  if (match === null) {
    return null;
  }
  const [, autorita, tipo, date, numero, allegato, articolo, sub, versione] =
    match;
  const annex = allegato === undefined ? null : unsignedInteger(allegato);
  if (
    autorita === undefined ||
    tipo === undefined ||
    date === undefined ||
    (allegato !== undefined && annex === null)
  ) {
    return null;
  }
  return {
    autorita,
    tipo,
    date,
    numero: numero ?? null,
    allegato: annex,
    articolo: articolo ?? null,
    subArticle: sub === undefined || sub === "" ? null : sub,
    versione: versione ?? null,
  };
};

/**
 * Grammar check: a URN that does not parse is never sent, so a lookup carries
 * act coordinates only. The API resolves the URN and reports unknown acts.
 */
export const validateUrn = (urn: string): boolean => parseUrn(urn) !== null;

/** Serialize parts back into a URN (the inverse of `parseUrn`). */
export const formatUrn = (parts: UrnParts): string => {
  const numero = parts.numero === null ? "" : `;${parts.numero}`;
  const allegato = parts.allegato === null ? "" : `:${String(parts.allegato)}`;
  const articolo =
    parts.articolo === null
      ? ""
      : `~art${parts.articolo}${parts.subArticle ?? ""}`;
  return `urn:nir:${parts.autorita}:${parts.tipo}:${parts.date}${numero}${allegato}${articolo}${parts.versione ?? ""}`;
};
