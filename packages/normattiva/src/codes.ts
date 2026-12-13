import { buildActUrn, denominazioneToUrnType, parseUrn } from "./urn.js";
import type { BuildActUrnResult } from "./urn.js";

type ItalianCodeEntry = {
  /** Title as cited. */
  title: string;
  /** Citation abbreviations, e.g. "c.c.". */
  abbreviations: readonly string[];
  /** The act that enacts the code. */
  act: {
    denominazioneAtto: string;
    date: string;
    numero?: string;
  };
  /**
   * Normattiva's annex index holding the code's articles; absent when they
   * are the act's own. The index is Normattiva's, not the legal "Allegato N":
   * the Codice civile is annex 2 of R.D. 262/1942 (annex 1 holds the
   * preleggi), and the c.p.a. is annex 2 of D.Lgs. 104/2010 (annex 1 is the
   * index).
   */
  allegato?: number;
  /**
   * `<autorità>:<tipo>` that normattiva.it prints for this code in the links
   * inside article HTML, which the OpenData API answers with 400 or 404.
   */
  websiteAlias?: string;
};

/** Code ids in catalog order, for a picklist. */
export const ITALIAN_CODE_IDS = [
  "costituzione",
  "disposizioni-preliminari",
  "codice-civile",
  "disposizioni-attuazione-codice-civile",
  "codice-procedura-civile",
  "disposizioni-attuazione-codice-procedura-civile",
  "codice-penale",
  "codice-procedura-penale",
  "codice-navigazione",
  "legge-fallimentare",
  "codice-crisi-impresa",
  "codice-consumo",
  "codice-privacy",
  "codice-strada",
  "codice-contratti-pubblici",
  "codice-amministrazione-digitale",
  "codice-processo-amministrativo",
  "testo-unico-bancario",
  "testo-unico-finanza",
  "codice-assicurazioni-private",
  "codice-proprieta-industriale",
  "codice-ambiente",
  "statuto-lavoratori",
  "testo-unico-spese-giustizia",
] as const;

export type ItalianCodeId = (typeof ITALIAN_CODE_IDS)[number];

// Every entry was resolved against the live OpenData API by fetching one of
// its articles and checking the article heading belongs to the code rather
// than to the enacting decree.
const ITALIAN_CODES = {
  costituzione: {
    title: "Costituzione della Repubblica italiana",
    abbreviations: ["Cost."],
    act: { denominazioneAtto: "COSTITUZIONE", date: "1947-12-27" },
  },
  "disposizioni-preliminari": {
    title: "Disposizioni sulla legge in generale (preleggi)",
    abbreviations: ["disp. prel. c.c.", "preleggi"],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1942-03-16",
      numero: "262",
    },
    allegato: 1,
  },
  "codice-civile": {
    title: "Codice civile",
    abbreviations: ["c.c."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1942-03-16",
      numero: "262",
    },
    allegato: 2,
    websiteAlias: "stato:codice.civile",
  },
  "disposizioni-attuazione-codice-civile": {
    title: "Disposizioni per l'attuazione del codice civile",
    abbreviations: ["disp. att. c.c."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1942-03-30",
      numero: "318",
    },
    allegato: 1,
  },
  "codice-procedura-civile": {
    title: "Codice di procedura civile",
    abbreviations: ["c.p.c."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1940-10-28",
      numero: "1443",
    },
    allegato: 1,
    websiteAlias: "stato:codice.procedura.civile",
  },
  "disposizioni-attuazione-codice-procedura-civile": {
    title: "Disposizioni di attuazione del codice di procedura civile",
    abbreviations: ["disp. att. c.p.c."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1941-12-18",
      numero: "1368",
    },
    allegato: 1,
  },
  "codice-penale": {
    title: "Codice penale",
    abbreviations: ["c.p."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1930-10-19",
      numero: "1398",
    },
    allegato: 1,
    websiteAlias: "stato:codice.penale",
  },
  "codice-procedura-penale": {
    title: "Codice di procedura penale",
    abbreviations: ["c.p.p."],
    act: {
      denominazioneAtto: "DECRETO DEL PRESIDENTE DELLA REPUBBLICA",
      date: "1988-09-22",
      numero: "447",
    },
    websiteAlias: "presidente.repubblica:codice.procedura.penale",
  },
  "codice-navigazione": {
    title: "Codice della navigazione",
    abbreviations: ["cod. nav."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1942-03-30",
      numero: "327",
    },
    allegato: 1,
  },
  "legge-fallimentare": {
    title: "Legge fallimentare",
    abbreviations: ["l. fall."],
    act: {
      denominazioneAtto: "REGIO DECRETO",
      date: "1942-03-16",
      numero: "267",
    },
    allegato: 1,
  },
  "codice-crisi-impresa": {
    title: "Codice della crisi d'impresa e dell'insolvenza",
    abbreviations: ["CCII"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2019-01-12",
      numero: "14",
    },
  },
  "codice-consumo": {
    title: "Codice del consumo",
    abbreviations: ["cod. cons."],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2005-09-06",
      numero: "206",
    },
  },
  "codice-privacy": {
    title: "Codice in materia di protezione dei dati personali",
    abbreviations: ["cod. privacy"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2003-06-30",
      numero: "196",
    },
  },
  "codice-strada": {
    title: "Nuovo codice della strada",
    abbreviations: ["C.d.S."],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "1992-04-30",
      numero: "285",
    },
  },
  "codice-contratti-pubblici": {
    title: "Codice dei contratti pubblici",
    abbreviations: [],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2023-03-31",
      numero: "36",
    },
  },
  "codice-amministrazione-digitale": {
    title: "Codice dell'amministrazione digitale",
    abbreviations: ["CAD"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2005-03-07",
      numero: "82",
    },
  },
  "codice-processo-amministrativo": {
    title: "Codice del processo amministrativo",
    abbreviations: ["c.p.a."],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2010-07-02",
      numero: "104",
    },
    allegato: 2,
  },
  "testo-unico-bancario": {
    title: "Testo unico bancario",
    abbreviations: ["TUB"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "1993-09-01",
      numero: "385",
    },
  },
  "testo-unico-finanza": {
    title: "Testo unico della finanza",
    abbreviations: ["TUF"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "1998-02-24",
      numero: "58",
    },
  },
  "codice-assicurazioni-private": {
    title: "Codice delle assicurazioni private",
    abbreviations: ["CAP"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2005-09-07",
      numero: "209",
    },
  },
  "codice-proprieta-industriale": {
    title: "Codice della proprietà industriale",
    abbreviations: ["CPI"],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2005-02-10",
      numero: "30",
    },
  },
  "codice-ambiente": {
    title: "Codice dell'ambiente",
    abbreviations: ["T.U.A."],
    act: {
      denominazioneAtto: "DECRETO LEGISLATIVO",
      date: "2006-04-03",
      numero: "152",
    },
  },
  "statuto-lavoratori": {
    title: "Statuto dei lavoratori",
    abbreviations: ["St. lav."],
    act: { denominazioneAtto: "LEGGE", date: "1970-05-20", numero: "300" },
  },
  "testo-unico-spese-giustizia": {
    title: "Testo unico in materia di spese di giustizia",
    abbreviations: ["T.U. spese di giustizia"],
    act: {
      denominazioneAtto: "DECRETO DEL PRESIDENTE DELLA REPUBBLICA",
      date: "2002-05-30",
      numero: "115",
    },
  },
} as const satisfies Record<ItalianCodeId, ItalianCodeEntry>;

/** Widened read of an entry, so optional fields read uniformly. */
export const getItalianCode = (id: ItalianCodeId): ItalianCodeEntry =>
  ITALIAN_CODES[id];

export type BuildCodeArticleUrnOptions = {
  code: ItalianCodeId;
  /** Article number as cited, e.g. "1751" or "2645-bis". */
  articolo: string;
  /** Version in force on this date (YYYY-MM-DD). */
  vigenza?: string | undefined;
};

/** The OpenData URN of one article of a code. */
export const buildCodeArticleUrn = ({
  code,
  articolo,
  vigenza,
}: BuildCodeArticleUrnOptions): BuildActUrnResult => {
  const { act, allegato } = getItalianCode(code);
  return buildActUrn({ ...act, allegato, articolo, vigenza });
};

const isSameAct = (
  entry: ItalianCodeEntry,
  { tipo, date, numero }: { tipo: string; date: string; numero: string | null },
): boolean =>
  denominazioneToUrnType(entry.act.denominazioneAtto) === tipo &&
  (entry.act.numero ?? null) === numero &&
  (date === entry.act.date || date === entry.act.date.slice(0, 4));

export type CodeTargetSuggestion = {
  code: ItalianCodeId;
  /** The article the URN selected, normalized ("2645bis"); null without one. */
  articolo: string | null;
};

/**
 * Codes whose articles live in an annex of the act this URN addresses without
 * selecting that annex, e.g. `…regio.decreto:1942-03-16;262~art1751`, which
 * reaches the enacting decree instead of the Codice civile. Lets a caller
 * name the code to use instead of reporting a bare "not found".
 */
export const suggestCodeTargetsForUrn = (
  urn: string,
): CodeTargetSuggestion[] => {
  const parts = parseUrn(urn);
  if (parts === null) {
    return [];
  }
  const { allegato, articolo } = parts;
  if (allegato !== null) {
    return [];
  }
  return ITALIAN_CODE_IDS.filter((id) => {
    const entry = getItalianCode(id);
    return entry.allegato !== undefined && isSameAct(entry, parts);
  }).map((code) => ({ code, articolo }));
};

/** The code a normattiva.it link spelling (`stato:codice.civile`) names. */
export const findCodeByWebsiteAlias = (
  alias: string,
  numero: string | null,
): ItalianCodeId | null =>
  ITALIAN_CODE_IDS.find((id) => {
    const entry = getItalianCode(id);
    return (
      entry.websiteAlias === alias && (entry.act.numero ?? null) === numero
    );
  }) ?? null;
