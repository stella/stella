import { findCodeByWebsiteAlias, getItalianCode } from "./codes.js";
import { denominazioneToUrnType, formatUrn, parseUrn } from "./urn.js";
import type { UrnParts } from "./urn.js";

const STATE_AUTHORITY = "stato";
const DECREE_TIPO = "decreto";
const PRESIDENT_DECREE_TIPO = denominazioneToUrnType(
  "DECRETO DEL PRESIDENTE DELLA REPUBBLICA",
);
const PRIME_MINISTER_DECREE_TIPO = denominazioneToUrnType(
  "DECRETO DEL PRESIDENTE DEL CONSIGLIO DEI MINISTRI",
);
const PRIME_MINISTER_AUTHORITIES = new Set([
  "presidente.consiglio",
  "presidente.consiglio.ministri",
]);

/**
 * The OpenData `<tipo>` for a normattiva.it `<autorità>:<tipo>` pair, which
 * names decrees by their issuer (`presidente.repubblica:decreto`) where the
 * API only resolves the `stato` authority. Null when there is no single
 * reading, so the URN reaches the API unchanged and its 400 reaches the model.
 */
const toStateTipo = ({ autorita, tipo }: UrnParts): string | null => {
  if (autorita === STATE_AUTHORITY) {
    return denominazioneToUrnType(tipo);
  }
  if (tipo !== DECREE_TIPO) {
    return null;
  }
  if (autorita === "presidente.repubblica") {
    return PRESIDENT_DECREE_TIPO;
  }
  if (PRIME_MINISTER_AUTHORITIES.has(autorita)) {
    return PRIME_MINISTER_DECREE_TIPO;
  }
  // Ministerial decrees: `ministero.sviluppo.economico:decreto:2017-04-07;101`
  // resolves as `stato:decreto:2017-04-07;101`.
  return autorita.startsWith("ministero.") ? DECREE_TIPO : null;
};

/**
 * Rewrite a NIR URN into the spelling the OpenData API resolves. Models copy
 * the normattiva.it spelling from article links and training data, and the
 * API rejects each of these rewrites' inputs outright:
 *
 * - `presidente.repubblica:decreto`, `presidente.consiglio:decreto` and
 *   `ministero.*:decreto` become `stato:<tipo>`;
 * - a code alias (`stato:codice.civile:1942-03-16;262~art1751`) becomes the
 *   enacting act plus the annex holding the code's articles;
 * - a sub-article selector (`~art2-com3-letb`) is dropped: the API returns
 *   whole articles only.
 *
 * Idempotent; a URN that does not parse is returned trimmed and unchanged.
 */
export const toOpenDataUrn = (urn: string): string => {
  const parts = parseUrn(urn);
  if (parts === null) {
    return urn.trim();
  }
  const code = findCodeByWebsiteAlias(
    `${parts.autorita}:${parts.tipo}`,
    parts.numero,
  );
  if (code !== null) {
    const { act, allegato } = getItalianCode(code);
    return formatUrn({
      autorita: STATE_AUTHORITY,
      tipo: denominazioneToUrnType(act.denominazioneAtto),
      date: parts.date,
      numero: parts.numero,
      allegato: allegato ?? null,
      // An annex needs an article; the API's own default is the first one.
      articolo: parts.articolo ?? (allegato === undefined ? null : "1"),
      subArticle: null,
      versione: parts.versione,
    });
  }
  const tipo = toStateTipo(parts);
  return formatUrn({
    autorita: tipo === null ? parts.autorita : STATE_AUTHORITY,
    tipo: tipo ?? parts.tipo,
    date: parts.date,
    numero: parts.numero,
    allegato: parts.allegato,
    articolo: parts.articolo,
    subArticle: null,
    versione: parts.versione,
  });
};
