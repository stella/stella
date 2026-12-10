// parser-output-unchanged: the citation hint reads only the Czech, Slovak and Hungarian forms, which give the hints they gave before the move.
// parser-output-unchanged: [case-law-citations] the English, French and German forms are read only by the citation check, never by the citation hint.
// parser-output-unchanged: [case-law-reviews] the English, French and German forms are read only by the citation check, never by the review projection.
import type { DecisionTypeKind } from "./case-law-decision-types";

/**
 * The words a citing text names a decision's kind with, by language, each
 * inflected form mapped to the kind it names.
 *
 * Courts cite a file by its number, and a file may hold several decisions:
 * the judgment on the merits and the order that prepared it share one
 * number. The citing sentence usually says which one it means ("nález sp. zn.
 * II. ÚS 2766/14", "postanowieniem Sądu Najwyższego z dnia …"), and every
 * reader of that word reads it here, so the extractor and the citation
 * resolvers agree on what a word names.
 *
 * Forms are lowercase and listed in full, because these languages inflect
 * the noun a citing sentence introduces its number with. Plurals are included
 * because an enumeration ("nálezy sp. zn. … a …") introduces every number in
 * it with one word. Hungarian inflects by suffix, so its forms are the ones a
 * citing sentence prints: the bare noun, the third-person possessive the
 * court's name governs (`ítélete`), and the cases that introduce a number:
 * inessive (`ítéletében`), instrumental (`ítéletével`), accusative
 * (`ítéletet`), dative (`ítéletének`) and plural (`ítéletek`).
 *
 * The kinds are the ones `decision_type` is classified into, so a word and a
 * stored decision of the same kind compare equal.
 */
export const DECISION_KIND_WORDS = {
  cs: {
    nález: "finding",
    nálezu: "finding",
    nálezem: "finding",
    nálezy: "finding",
    nálezů: "finding",
    nálezech: "finding",
    usnesení: "order",
    usnesením: "order",
    usneseních: "order",
    rozsudek: "judgment",
    rozsudku: "judgment",
    rozsudkem: "judgment",
    rozsudky: "judgment",
    rozsudků: "judgment",
    rozsudcích: "judgment",
    stanovisko: "opinion",
    stanoviska: "opinion",
    stanovisku: "opinion",
    stanoviskem: "opinion",
  },
  sk: {
    nález: "finding",
    nálezu: "finding",
    nálezom: "finding",
    nálezy: "finding",
    nálezov: "finding",
    nálezoch: "finding",
    uznesenie: "order",
    uznesenia: "order",
    uzneseniu: "order",
    uznesením: "order",
    uzneseniach: "order",
    rozsudok: "judgment",
    rozsudku: "judgment",
    rozsudkom: "judgment",
    rozsudky: "judgment",
    rozsudkov: "judgment",
    rozsudkoch: "judgment",
    stanovisko: "opinion",
    stanoviska: "opinion",
    stanovisku: "opinion",
    stanoviskom: "opinion",
  },
  hu: {
    ítélet: "judgment",
    ítélete: "judgment",
    ítéletében: "judgment",
    ítéletével: "judgment",
    ítéletet: "judgment",
    ítéletének: "judgment",
    ítéletek: "judgment",
    végzés: "order",
    végzése: "order",
    végzésében: "order",
    végzésével: "order",
    végzést: "order",
    végzésének: "order",
    végzések: "order",
    // `határozat` is a decision of any kind; a court prints it where the
    // document names no narrower one.
    határozat: "decision",
    határozata: "decision",
    határozatában: "decision",
    határozatával: "decision",
    határozatot: "decision",
    határozatának: "decision",
    határozatok: "decision",
  },
  pl: {
    wyrok: "judgment",
    wyroku: "judgment",
    wyrokowi: "judgment",
    wyrokiem: "judgment",
    wyroki: "judgment",
    wyroków: "judgment",
    wyrokom: "judgment",
    wyrokami: "judgment",
    wyrokach: "judgment",
    postanowienie: "order",
    postanowienia: "order",
    postanowieniu: "order",
    postanowieniem: "order",
    postanowień: "order",
    postanowieniom: "order",
    postanowieniami: "order",
    postanowieniach: "order",
    uchwała: "resolution",
    uchwały: "resolution",
    uchwale: "resolution",
    uchwałę: "resolution",
    uchwałą: "resolution",
    uchwał: "resolution",
    uchwałom: "resolution",
    uchwałami: "resolution",
    uchwałach: "resolution",
    // An administrative authority's decision.
    decyzja: "administrative_decision",
    decyzji: "administrative_decision",
    decyzję: "administrative_decision",
    decyzją: "administrative_decision",
    decyzje: "administrative_decision",
    decyzjom: "administrative_decision",
    decyzjami: "administrative_decision",
    decyzjach: "administrative_decision",
    opinia: "opinion",
    opinii: "opinion",
    opinię: "opinion",
    opinią: "opinion",
    opinie: "opinion",
    opiniom: "opinion",
    opiniami: "opinion",
    opiniach: "opinion",
  },
  // The languages the European courts' case numbers are cited in, beyond
  // the ones above: a judgment and the Advocate General's opinion in it
  // share one number, and the citing sentence says which it means.
  en: {
    judgment: "judgment",
    judgments: "judgment",
    judgement: "judgment",
    judgements: "judgment",
    order: "order",
    orders: "order",
    opinion: "opinion",
    opinions: "opinion",
  },
  fr: {
    arrêt: "judgment",
    arrêts: "judgment",
    arret: "judgment",
    arrets: "judgment",
    ordonnance: "order",
    ordonnances: "order",
  },
  de: {
    urteil: "judgment",
    urteils: "judgment",
    urteile: "judgment",
    urteilen: "judgment",
    beschluss: "order",
    beschlusses: "order",
    beschlüsse: "order",
    beschlüssen: "order",
    schlussantrag: "opinion",
    schlussantrags: "opinion",
    schlussanträge: "opinion",
    schlussanträgen: "opinion",
  },
  it: {
    sentenza: "judgment",
    sentenze: "judgment",
    ordinanza: "order",
    ordinanze: "order",
  },
  // Not `despacho`, the Portuguese order: in Spanish, read beside it, the
  // same word is an office or a law firm.
  pt: {
    acórdão: "judgment",
    acórdãos: "judgment",
    acordão: "judgment",
    acordãos: "judgment",
  },
  // Not `auto`, the Spanish order: in most languages read beside it the same
  // word is a car.
  es: {
    sentencia: "judgment",
    sentencias: "judgment",
  },
} as const satisfies Record<string, Readonly<Record<string, DecisionTypeKind>>>;

/** A language whose kind words are listed. */
export type DecisionKindWordLanguage = keyof typeof DECISION_KIND_WORDS;

// Maps, not the objects: a word such as "constructor" must not find a
// prototype member.
const KIND_OF_WORD = new Map(
  Object.entries(DECISION_KIND_WORDS).map(([language, words]) => [
    language,
    new Map<string, DecisionTypeKind>(Object.entries(words)),
  ]),
);

const titleWords = (source: string): string =>
  String.raw`(?<![\p{L}\p{N}])(?:${source})(?![\p{L}\p{N}])`;

/**
 * An Advocate General's title, in the languages above. A writer naming the
 * Advocate General cites what they delivered, so the title names the
 * opinion. Titles are two words that both inflect, so they are read as
 * patterns rather than listed forms.
 */
export const ADVOCATE_GENERAL_TITLE = new RegExp(
  titleWords(
    [
      String.raw`advocates?[- ]generals?`,
      String.raw`generáln\p{L}* advokát\p{L}*`,
      String.raw`generaln\p{L}* advokat\p{L}*`,
      String.raw`rzeczni\p{L}* generaln\p{L}*`,
      String.raw`avocat\p{L}* g[ée]n[ée]r\p{L}*`,
      String.raw`generalanw[aä]\p{L}*`,
      String.raw`avvocat\p{L}* general\p{L}*`,
      String.raw`advogad\p{L}*[- ]gera\p{L}*`,
      String.raw`abogad\p{L}* general\p{L}*`,
    ].join("|"),
  ),
  "giu",
);

/**
 * `AG`, the English abbreviation of the title (German writes `GA`). It
 * counts only as printed, after a citation signal or an opinion's `of` or
 * `by`, and before the Advocate General's name, initial or surname (`the
 * opinion of AG Kokott`, `See AG M. Szpunar`, `cf. AG O'Leary`): `Daimler
 * AG` is a company, and `referred by AG Frankfurt` a German local court. The
 * words it reads are joined by single spaces, so one space each side is
 * exact. Not global: it is only tested.
 */
export const ADVOCATE_GENERAL_ABBREVIATION =
  /(?<=(?<![\p{L}\p{N}])(?:[Oo]pinions?\s(?:of|by)|[Pp]er|[Ss]ee|[Cc]f\.?)\s)AG(?=\s(?:\p{Lu}\.\s)?\p{Lu}[\p{L}'’])/u;

/**
 * The kind `word` names in the first of `languages` that lists it, or null.
 * The word is read case-insensitively and must carry no punctuation.
 */
export const decisionKindOfWord = (
  word: string,
  languages: readonly DecisionKindWordLanguage[],
): DecisionTypeKind | null => {
  const lower = word.toLowerCase();
  for (const language of languages) {
    const kind = KIND_OF_WORD.get(language)?.get(lower);
    if (kind !== undefined) {
      return kind;
    }
  }
  return null;
};
