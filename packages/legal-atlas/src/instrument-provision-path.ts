/**
 * Addition admission is closed by printed shape, independently of the richer
 * path data type and its general reader:
 * - one unit-first numeric article alone, or with one numeric paragraph and
 *   an optional lettered point, with explicit labels;
 * - one article followed by a numeric point and a lettered point, both labelled;
 * - one article with two or three numeric paragraphs under one paragraph label;
 * - two or three explicitly repeated article frames, or two numeric articles
 *   under one article label; each frame must fit a shape above;
 * - one article with the single value-first paragraph ordinal druhého/druhom;
 * - one annex with a literal canonical uppercase Roman label and no children.
 * Names must be directly identified; paths precede them in the same sentence.
 * A fully read path is not replaced by a shorter admitted suffix. Earlier
 * independent citations are outside this path, even in the same sentence.
 * Other roots, levels, ordinals, number words, ranges, orders and unclassified
 * punctuation are not admission shapes. The general reader remains available
 * to represent paths that a later audited admission rule may support.
 */
import * as v from "valibot";

import {
  type InstrumentProvisionPart,
  type InstrumentProvisionReference,
  instrumentProvisionReferenceSchema,
} from "./instrument-provision-reference";
// The facade also loads the national resolver, which imports the EU grammar.
// Use its one owned primitive here to keep the reader graph acyclic.
import { readCanonicalRoman } from "./roman-numeral";

type Unit =
  InstrumentProvisionReference["unit"] | InstrumentProvisionPart["unit"];
type UnitWord = {
  unit: Unit;
  pattern: string;
  requiresParent?: Unit;
  admission?: "path-only";
};

/** Complete words only; vocabulary is shared by all citing jurisdictions. */
const UNIT_WORDS: readonly UnitWord[] = [
  {
    unit: "article",
    pattern: String.raw`articles?|articoli?|articolo|art\.?|čl\.?|člán(?:ek|ok|ku|kem|kom)|artykuł(?:u)?|Artikel(?:s)?|cikk(?:ének|e|ét|ben)?`,
  },
  {
    unit: "recital",
    pattern: String.raw`recitals?|considérants?|Erwägungsgr(?:und|ünde|undes)|odůvodnění|odôvodneni[ae]|motyw(?:u|y)?|preambulumbekezdés|considerand[oi]`,
  },
  {
    unit: "annex",
    pattern: String.raw`annex(?:es)?|annexe(?:s)?|Anhang(?:s)?|Anhänge|příloh(?:a|y|u|ou)|príloh(?:a|y|u|ou)|załącznik(?:a|u)?|melléklet(?:e|ének|ében)?|allegat[oi]`,
  },
  {
    unit: "subparagraph",
    pattern: String.raw`subparagraphs?|pododstav(?:ec|ce|ca|ci|com)|akapit(?:u|y)?|Unterabs(?:atz|ätze|atzes)|alinéas?|albekezdés(?:e|ének)?`,
  },
  {
    unit: "paragraph",
    pattern: String.raw`paragraphs?|paragraphes?|para\.?|odst\.?|ods\.?|odstav(?:ec|ce|ci)|odsek(?:u|om)?|ust\.?|ustęp(?:u)?|Abs\.?|Absatz(?:es)?|Absätze|comm[ai]|bekezd(?:és(?:ének|ében|ét|e)?|\.)?`,
  },
  {
    unit: "point",
    requiresParent: "point",
    admission: "path-only",
    pattern: String.raw`subpoints?|podbod(?:u)?|podpunkt(?:u)?|Unterpunkt(?:s)?|sous-points?|sottopunt[oi]|alpont(?:ja|jának)?`,
  },
  {
    unit: "point",
    pattern: String.raw`points?|letters?|písm\.?|písmen[oa]|pism\.?|lit\.?|liter[ay]|pkt\.?|punkt(?:u)?|bod(?:u)?|Buchstab(?:e|en|ens)|Buchst\.?|Ziffer|lettres?|lett\.?|letter[ae]|punt[oi]|pont(?:jának|jában|ját|ja|ban)?`,
  },
  {
    unit: "indent",
    pattern: String.raw`indents?|Spiegelstrich(?:e|s|en)?|zarážk[ay]|tiret(?:s)?|trattin[oi]|franciabekezdés`,
  },
  {
    unit: "sentence",
    pattern: String.raw`sentences?|Satz(?:es)?|Sätze|vět[ay]|vet[ay]|zdani[ae]|phrases?|period[oi]|mondat(?:a|ának)?`,
  },
  {
    unit: "part",
    pattern: String.raw`parts?|část[ei]?|časť|časti|częś(?:ć|ci)|Teil(?:s)?|partie(?:s)?|part[ei]|rész`,
  },
  {
    unit: "title",
    pattern: String.raw`titles?|titres?|Titel(?:s)?|titol[oi]|titulu|cím`,
  },
  {
    unit: "chapter",
    pattern: String.raw`chapters?|chapitres?|Kapitel(?:s)?|kapitol[ay]|rozdział(?:u)?|capitol[oi]|fejezet`,
  },
  {
    unit: "section",
    pattern: String.raw`sections?|Abschnitt(?:s)?|oddíl(?:u)?|oddiel(?:u)?|sezion[ei]|szakasz`,
  },
  {
    unit: "appendix",
    pattern: String.raw`appendi(?:x|ces)|Appendice|dodat(?:ek|ku)|dodatok|függelék`,
  },
];

const UNIT_READERS = UNIT_WORDS.map(({ unit, pattern, requiresParent }) => ({
  unit,
  requiresParent,
  pattern: new RegExp(String.raw`^(?:${pattern})(?![\p{L}\p{N}])`, "iu"),
}));

const UNIT_START = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:${UNIT_WORDS.map(({ pattern }) => pattern).join("|")})(?![\p{L}\p{N}])`,
  "giu",
);

const additionLabel = (unit: Unit): string =>
  String.raw`(?:${UNIT_WORDS.filter(
    (entry) => entry.unit === unit && entry.admission !== "path-only",
  )
    .map(({ pattern }) => pattern)
    .join("|")})(?![\p{L}\p{N}])`;
const ADDITION_GAP = String.raw`[\t\p{Zs}]{1,16}`;
const ADDITION_SPACE = String.raw`[\t\p{Zs}]{0,16}`;
const ADDITION_NUMBER = String.raw`[1-9]\d{0,4}`;
const ADDITION_JOIN = `(?:${ADDITION_SPACE},${ADDITION_SPACE}|${ADDITION_GAP}(?:and|oraz|a|i|et|und|e|és)${ADDITION_GAP})`;
const ADDITION_ARTICLE = `${additionLabel("article")}${ADDITION_GAP}${ADDITION_NUMBER}`;
const ADDITION_PARAGRAPH = `${ADDITION_GAP}${additionLabel("paragraph")}${ADDITION_GAP}${ADDITION_NUMBER}`;
const ADDITION_POINT = String.raw`${ADDITION_GAP}${additionLabel("point")}${ADDITION_GAP}[a-z]\)?`;
const ADDITION_PARAGRAPH_FRAME = `${ADDITION_ARTICLE}${ADDITION_PARAGRAPH}(?:${ADDITION_POINT})?`;
const ADDITION_TWO_POINTS = `${ADDITION_ARTICLE}${ADDITION_GAP}${additionLabel("point")}${ADDITION_GAP}${ADDITION_NUMBER}${ADDITION_POINT}`;
const ADDITION_PARAGRAPH_LIST = `${ADDITION_ARTICLE}${ADDITION_PARAGRAPH}(?:${ADDITION_JOIN}${ADDITION_NUMBER}){1,2}`;
const ADDITION_ORDINAL_PARAGRAPH = `${ADDITION_ARTICLE}${ADDITION_GAP}(?:druhého|druhom)${ADDITION_GAP}${additionLabel("paragraph")}`;
const ADDITION_FRAME = `(?:${ADDITION_PARAGRAPH_FRAME}|${ADDITION_TWO_POINTS}|${ADDITION_PARAGRAPH_LIST}|${ADDITION_ARTICLE})`;
const ADDITION_PATH = new RegExp(
  `^(?:${ADDITION_FRAME}(?:${ADDITION_JOIN}${ADDITION_FRAME}){0,2}|${ADDITION_ARTICLE}${ADDITION_JOIN}${ADDITION_NUMBER}|${ADDITION_ORDINAL_PARAGRAPH}|${additionLabel("annex")}${ADDITION_GAP}[IVXLCDM]{1,10})$`,
  "iu",
);

const ORDINALS: Readonly<Record<string, string>> = {
  first: "1",
  second: "2",
  third: "3",
  fourth: "4",
  fifth: "5",
  premier: "1",
  première: "1",
  deuxième: "2",
  seconde: "2",
  troisième: "3",
  primo: "1",
  prima: "1",
  secondo: "2",
  seconda: "2",
  terzo: "3",
  terza: "3",
  erste: "1",
  ersten: "1",
  erster: "1",
  zweite: "2",
  zweiten: "2",
  zweiter: "2",
  dritte: "3",
  dritten: "3",
  první: "1",
  prvního: "1",
  prvnímu: "1",
  druhý: "2",
  druhého: "2",
  druhá: "2",
  druhém: "2",
  třetí: "3",
  prvý: "1",
  prvého: "1",
  druhom: "2",
  tretí: "3",
  tretieho: "3",
  pierwszy: "1",
  pierwszego: "1",
  drugi: "2",
  drugiego: "2",
  trzeci: "3",
  trzeciego: "3",
  első: "1",
  második: "2",
  harmadik: "3",
};

const HORIZONTAL_GAP = /^[\t\p{Zs}]{0,16}/u;
const RELATION =
  /^(?:of(?:[\t\p{Zs}]{1,16}the)?|in|within|du|de(?:[\t\p{Zs}]{1,16}la)?|der|des|von|del|della|dell[’']|de[\t\p{Zs}]{1,16}l[’']|dans|w|v|ve)(?!\p{L})[\t\p{Zs}]{0,16}/iu;
const CONJUNCTION = /^(?:and|oraz|or|a|i|et|und|e|és)[\t\p{Zs}]{1,16}/iu;
const VALUE =
  /^(?:\([\t\p{Zs}]{0,8}(?<bracket>[1-9]\d{0,4}[a-z]?|[a-z]{1,2})[\t\p{Zs}]{0,8}\)|(?<digits>[1-9]\d{0,4}(?:\.[1-9]\d{0,4}){0,5}[a-z]?)|(?<word>\p{L}{1,32}))(?![\p{L}\p{N}])/iu;

type ValueRead = {
  designator: string;
  rest: string;
  ordinal: boolean;
  sentenceStop: boolean;
};
const readValue = (text: string): ValueRead | null => {
  const match = VALUE.exec(text);
  if (match === null) {
    return null;
  }
  const word = match.groups?.["word"];
  const ordinal = word === undefined ? undefined : ORDINALS[word.toLowerCase()];
  const literal =
    word !== undefined &&
    (/^[a-z]{1,2}$/iu.test(word) || readCanonicalRoman(word) !== null)
      ? word
      : undefined;
  const designator =
    match.groups?.["bracket"] ?? match.groups?.["digits"] ?? ordinal ?? literal;
  if (designator === undefined) {
    return null;
  }
  let rest = text.slice(match[0].length);
  const sentenceStop = /^\.(?!\d)/u.test(rest);
  if (/^[).]/u.test(rest) && !/^\.\d/u.test(rest)) {
    rest = rest.slice(1);
  }
  return { designator, rest, ordinal: ordinal !== undefined, sentenceStop };
};

type Term = {
  unit: Unit;
  values: string[];
  parent: boolean;
  requiresParent: Unit | undefined;
};
const gap = (text: string): string =>
  text.slice(HORIZONTAL_GAP.exec(text)?.[0].length ?? 0);

const readUnit = (
  text: string,
): { unit: Unit; rest: string; requiresParent: Unit | undefined } | null => {
  for (const { unit, pattern, requiresParent } of UNIT_READERS) {
    const match = pattern.exec(text);
    if (match !== null) {
      return { unit, rest: gap(text.slice(match[0].length)), requiresParent };
    }
  }
  return null;
};

const ordinalDesignator = (unit: Unit, raw: string): string => {
  if (
    (unit === "indent" || unit === "sentence" || unit === "subparagraph") &&
    /^[IVXLC]+$/u.test(raw)
  ) {
    const value = readCanonicalRoman(raw);
    if (value !== null) {
      return String(value);
    }
  }
  return raw;
};

const readTerm = (text: string): { term: Term; rest: string } | null => {
  const firstUnit = readUnit(text);
  if (firstUnit !== null) {
    const value = readValue(firstUnit.rest);
    return value === null ||
      (firstUnit.unit === "annex" && value.ordinal) ||
      (value.sentenceStop && gap(value.rest) !== "")
      ? null
      : {
          term: {
            unit: firstUnit.unit,
            requiresParent: firstUnit.requiresParent,
            values: [ordinalDesignator(firstUnit.unit, value.designator)],
            parent: false,
          },
          rest: gap(value.rest),
        };
  }
  const value = readValue(text);
  if (value === null) {
    return null;
  }
  const unit = readUnit(gap(value.rest));
  return unit === null || (unit.unit === "annex" && value.ordinal)
    ? null
    : {
        term: {
          unit: unit.unit,
          requiresParent: unit.requiresParent,
          values: [ordinalDesignator(unit.unit, value.designator)],
          parent: false,
        },
        rest: unit.rest,
      };
};

const isRoot = (unit: Unit): unit is InstrumentProvisionReference["unit"] =>
  unit === "article" || unit === "recital" || unit === "annex";

const ROOT_CHILDREN = new Set<Unit>([
  "paragraph",
  "subparagraph",
  "point",
  "indent",
  "sentence",
]);

const pathsOf = (
  terms: readonly Term[],
): InstrumentProvisionReference[] | null => {
  const first = terms.at(0);
  if (first === undefined) {
    return null;
  }
  const rootIndex = terms.findIndex(({ unit }) => isRoot(unit));
  if (rootIndex === -1) {
    return null;
  }
  const preposed = rootIndex > 0 || terms.some(({ parent }) => parent);
  const ordered = preposed ? terms.toReversed() : [...terms];
  // Mixed parent relations are not a licence to rearrange a partially read path.
  if (preposed && terms.slice(1).some(({ parent }) => !parent)) {
    return null;
  }
  const root = ordered.at(0);
  if (root === undefined || !isRoot(root.unit)) {
    return null;
  }
  const rootUnit = root.unit;
  let paths: InstrumentProvisionReference[] = root.values.map((designator) => ({
    unit: rootUnit,
    designator,
    parts: [],
  }));
  let parent: Unit = root.unit;
  for (const term of ordered.slice(1)) {
    if (term.requiresParent !== undefined && term.requiresParent !== parent) {
      return null;
    }
    if (
      term.unit === "annex" ||
      term.unit === "recital" ||
      (root.unit !== "annex" && !ROOT_CHILDREN.has(term.unit))
    ) {
      return null;
    }
    if (paths.length > 1) {
      return null;
    } // No guessed distribution of a later qualifier over a list.
    const path = paths.at(0);
    if (path === undefined) {
      return null;
    }
    const childUnit = term.unit;
    parent = childUnit;
    paths = term.values.map((designator) => ({
      ...path,
      parts: [...path.parts, { unit: childUnit, designator }],
    }));
  }
  return paths.every(
    (path) => v.safeParse(instrumentProvisionReferenceSchema, path).success,
  )
    ? paths
    : null;
};

export type InstrumentPathReading =
  | { status: "resolved"; references: InstrumentProvisionReference[] }
  | { status: "unbound"; reason: "path-unsupported" };

const unsupportedPath = (): InstrumentPathReading => ({
  status: "unbound",
  reason: "path-unsupported",
});

const readParents = (text: string, terms: Term[]): string | null => {
  let rest = text;
  while (rest !== "") {
    const relation = RELATION.exec(rest);
    if (relation === null) {
      return null;
    }
    const next = readTerm(rest.slice(relation[0].length));
    if (next === null || terms.length >= 32) {
      return null;
    }
    next.term.parent = true;
    terms.push(next.term);
    rest = gap(next.rest);
  }
  return rest;
};

// A stacked glyph does not prove a structural level. The future act-structure
// profile owns that proof; explicit value-first unit labels remain readable.
const readArticleShorthand = (text: string): string | null =>
  text.startsWith("(") && readTerm(text) === null ? null : text;

const pathSeparator = (text: string) => {
  let rest = text;
  let separated = false;
  if (rest.startsWith(",")) {
    rest = gap(rest.slice(1));
    separated = true;
  }
  const join = CONJUNCTION.exec(rest);
  if (join !== null) {
    rest = rest.slice(join[0].length);
    separated = true;
  }
  return { rest, separated, conjunction: join !== null };
};

// A coordinated repeat denotes siblings, never ancestry. Repeated paragraph
// labels also cannot denote a paragraph nested within another paragraph.
const repeatsSiblingLevel = (
  terms: readonly Term[],
  unit: Unit,
  separator: ReturnType<typeof pathSeparator>,
): boolean =>
  separator.separated &&
  (separator.conjunction || unit === "paragraph") &&
  !isRoot(unit) &&
  terms.some((term) => term.unit === unit);

const readSiblingValues = (text: string, last: Term): string | null => {
  const value = readValue(text);
  if (
    value === null ||
    (last.unit === "annex" && value.ordinal) ||
    (value.sentenceStop && gap(value.rest) !== "")
  ) {
    return null;
  }
  last.values.push(ordinalDesignator(last.unit, value.designator));
  let rest = gap(value.rest);
  while (rest !== "") {
    const tail = pathSeparator(rest);
    if (!tail.separated || readTerm(tail.rest) !== null) {
      break;
    }
    const next = readValue(tail.rest);
    if (
      next === null ||
      last.values.length >= 32 ||
      (last.unit === "annex" && next.ordinal) ||
      (next.sentenceStop && gap(next.rest) !== "")
    ) {
      return null;
    }
    last.values.push(ordinalDesignator(last.unit, next.designator));
    rest = gap(next.rest);
  }
  return rest;
};

const finishPathGroups = (groups: readonly Term[][]): InstrumentPathReading => {
  const paths = groups.map(pathsOf);
  if (paths.some((path) => path === null)) {
    return unsupportedPath();
  }
  const references = paths.flatMap((path) => path ?? []);
  const distinct = new Set(
    references.map((reference) => JSON.stringify(reference)),
  );
  return references.length > 0 &&
    references.length <= 32 &&
    distinct.size === references.length
    ? { status: "resolved", references }
    : unsupportedPath();
};

/**
 * Read the entire path, never a successful prefix. Gaps, path length, terms
 * and expansions are bounded; ranges and implicit list distribution refuse.
 */
export const readInstrumentProvisionPaths = (
  raw: string,
): InstrumentPathReading => {
  if (raw.length > 512 || /[\r\n\u2028\u2029]/u.test(raw)) {
    return unsupportedPath();
  }
  let rest = raw.trim();
  const groups: Term[][] = [];
  let terms: Term[] = [];
  let iterations = 0;
  while (rest.length > 0 && iterations++ < 64) {
    const term = readTerm(rest);
    if (term === null) {
      return unsupportedPath();
    }
    terms.push(term.term);
    rest = gap(term.rest);
    if (rest === "") {
      break;
    }
    if (RELATION.test(rest)) {
      const parents = readParents(rest, terms);
      if (parents === null) {
        return unsupportedPath();
      }
      rest = parents;
      break;
    }
    const shorthand = readArticleShorthand(rest);
    if (shorthand === null) {
      return unsupportedPath();
    }
    rest = shorthand;
    if (rest === "") {
      break;
    }
    const last = terms.at(-1);
    const separator = pathSeparator(rest);
    rest = separator.rest;
    const nextTerm = readTerm(rest);
    if (nextTerm !== null) {
      if (repeatsSiblingLevel(terms, nextTerm.term.unit, separator)) {
        return unsupportedPath();
      }
      const annexArticle =
        terms.at(0)?.unit === "annex" &&
        nextTerm.term.unit === "article" &&
        !separator.conjunction;
      if (separator.separated && isRoot(nextTerm.term.unit) && !annexArticle) {
        groups.push(terms);
        terms = [];
      }
      continue;
    }
    if (!separator.separated || last === undefined) {
      return unsupportedPath();
    }
    const siblings = readSiblingValues(rest, last);
    if (siblings === null) {
      return unsupportedPath();
    }
    rest = siblings;
    if (rest !== "") {
      rest = pathSeparator(rest).rest;
      if (readTerm(rest) === null) {
        return unsupportedPath();
      }
      groups.push(terms);
      terms = [];
    }
  }
  if (rest !== "" || terms.length > 32) {
    return unsupportedPath();
  }
  if (terms.length > 0) {
    groups.push(terms);
  }
  return finishPathGroups(groups);
};

/** Full phrase classification; a successful suffix is not an admission. */
export const admitsInstrumentAdditionPath = (raw: string): boolean => {
  if (raw.length > 512 || !ADDITION_PATH.test(raw)) {
    return false;
  }
  const reading = readInstrumentProvisionPaths(raw);
  return (
    reading.status === "resolved" &&
    reading.references.every(
      (path) =>
        path.unit !== "annex" ||
        (path.designator === path.designator.toUpperCase() &&
          readCanonicalRoman(path.designator) !== null),
    )
  );
};

const unreadPrefixValue =
  /^(?:\[[^\]\r\n]{1,48}\]|\([^)\r\n]{1,48}\)|[\p{L}\p{N}]{1,32}(?:[-’'][\p{L}\p{N}]{1,32}){0,3})(?![\p{L}\p{N}])/u;
const prefixRange =
  /^(?:[-–—]|\.{2,3}|(?:to|through|bis|až|do|à|al)(?!\p{L}))[\t\p{Zs}]{0,16}/iu;

// The only measured independent-clause frame is Slovak: “v časti, v ktorej
// sa domáhali ... podľa [an independent reference] ... podľa [this path]”.
// No multilingual prose fallback: every intervening word is classified below.
// A printed designation cannot disappear inside a relative clause. Numbers
// are consumed only inside a complete, separately introduced national citation.
const CLAUSE_PROSE_WORDS = new Set([
  "porušenia",
  "základného",
  "práva",
  "na",
  "súdnu",
  "ochranu",
  "spravodlivé",
  "súdne",
  "konanie",
  // The coordinator is consumed only with the earlier complete citation.
]);
const CLAUSE_SPACE = /^[\t\p{Zs}]{1,16}/u;
const CLAUSE_INTRODUCER = /^podľa[\t\p{Zs}]{1,16}/u;

// This is an independent printed reference, not a value of the earlier part.
// Its path, title and optional transparent name note must all be consumed.
const independentNationalClause = (text: string): string | null => {
  if (!/^čl\.[\t\p{Zs}]{1,16}[1-9]\d{0,4}(?![\p{L}\p{N}])/u.test(text)) {
    return null;
  }
  const article = readTerm(text);
  if (
    article?.term.unit !== "article" ||
    !/^[1-9]\d{0,4}$/u.test(article.term.values[0] ?? "")
  ) {
    return null;
  }
  if (
    !/^ods\.[\t\p{Zs}]{1,16}[1-9]\d{0,4}(?![\p{L}\p{N}])/u.test(
      gap(article.rest),
    )
  ) {
    return null;
  }
  const paragraph = readTerm(gap(article.rest));
  if (
    paragraph?.term.unit !== "paragraph" ||
    !/^[1-9]\d{0,4}$/u.test(paragraph.term.values[0] ?? "")
  ) {
    return null;
  }
  const title =
    /^Ústavy[\t\p{Zs}]{1,16}Slovenskej[\t\p{Zs}]{1,16}republiky(?!\p{L})/u.exec(
      gap(paragraph.rest),
    );
  if (title === null) {
    return null;
  }
  const rest = gap(paragraph.rest).slice(title[0].length);
  const note = /^[\t\p{Zs}]{1,16}\(ďalej len ,,ústava“\)/u.exec(rest);
  return rest.slice(note?.[0].length ?? 0);
};

const independentlyIntroducedClause = (text: string): boolean => {
  let rest = text;
  let words = 0;
  for (let steps = 0; steps < 96; steps++) {
    const introducer = CLAUSE_INTRODUCER.exec(rest);
    if (introducer !== null) {
      rest = rest.slice(introducer[0].length);
      if (rest === "") {
        return words > 0;
      }
      const independent = independentNationalClause(rest);
      if (independent === null) {
        return false;
      }
      const space = CLAUSE_SPACE.exec(independent);
      if (space === null) {
        return false;
      }
      const rights = /^a[\t\p{Zs}]{1,16}práva[\t\p{Zs}]{1,16}/u.exec(
        independent.slice(space[0].length),
      );
      if (rights === null) {
        return false;
      }
      rest = independent.slice(space[0].length + rights[0].length);
      continue;
    }
    const word = /^(\p{L}{1,32})[\t\p{Zs}]{1,16}/u.exec(rest);
    if (word === null || !CLAUSE_PROSE_WORDS.has(word[1] ?? "")) {
      return false;
    }
    words++;
    rest = rest.slice(word[0].length);
  }
  return false;
};

export const admitsMeasuredInstrumentClause = (
  tail: string,
  leading: string,
  unitText: string,
): boolean => {
  // Only the measured lowercase preposition and level form are admitted.
  // I/i, V/v, opaque labels and preposed/oblique ordinals are not folded.
  if (
    !/(?:^|[\t\p{Zs}])v[\t\p{Zs}]{1,16}$/u.test(leading) ||
    !/^časti(?![\p{L}\p{N}])/u.test(unitText)
  ) {
    return false;
  }
  const opener =
    /^,[\t\p{Zs}]{1,16}v[\t\p{Zs}]{1,16}ktorej[\t\p{Zs}]{1,16}sa[\t\p{Zs}]{1,16}domáhali[\t\p{Zs}]{1,16}/u.exec(
      tail,
    );
  return (
    opener !== null &&
    independentlyIntroducedClause(tail.slice(opener[0].length))
  );
};

// Diagnostic lexing only: unknown values/ranges can veto a truncated suffix,
// but are never converted to a designator or a binding. Unknown prose after a
// completed term ends the previous reference (for example a national title).
const unreadPathPrefixAt = (raw: string, leading: string): boolean => {
  let rest = raw.trimStart();
  let sawUnit = false;
  let sawValue = false;
  let bareValue = false;
  for (let steps = 0; rest !== "" && steps < 64; steps++) {
    const term = readTerm(rest);
    if (term !== null) {
      sawUnit = true;
      sawValue = true;
      rest = term.rest.trimStart();
      bareValue = false;
      continue;
    }
    const unit = readUnit(rest);
    if (unit !== null) {
      sawUnit = true;
      const tail = unit.rest.trimStart();
      const unread = unreadPrefixValue.exec(tail);
      if (unread === null) {
        const beforeUnit = leading + raw.slice(0, raw.length - rest.length);
        return (
          sawValue || !admitsMeasuredInstrumentClause(tail, beforeUnit, rest)
        );
      }
      sawValue = true;
      rest = tail.slice(unread[0].length).trimStart();
      bareValue = false;
      continue;
    }
    const separated = pathSeparator(rest);
    if (separated.separated) {
      rest = separated.rest;
      bareValue = true;
      continue;
    }
    const relation = RELATION.exec(rest);
    if (relation !== null) {
      rest = rest.slice(relation[0].length);
      bareValue = false;
      continue;
    }
    const range = prefixRange.exec(rest);
    if (range !== null) {
      rest = rest.slice(range[0].length);
      bareValue = true;
      continue;
    }
    const value = unreadPrefixValue.exec(rest);
    if (value !== null && (bareValue || rest.startsWith("("))) {
      sawValue = true;
      rest = rest.slice(value[0].length).trimStart();
      bareValue = false;
      continue;
    }
    return sawUnit && /^[([:]/u.test(rest);
  }
  return sawUnit && rest === "";
};

const unadmittedContainer = new Set<Unit>([
  "part",
  "title",
  "chapter",
  "section",
  "appendix",
  "annex",
  "recital",
]);
const pathPrefixConnectorEnd = new RegExp(
  String.raw`(?<!\p{L})(?:${RELATION.source.slice(1)}|${CONJUNCTION.source.slice(1)})$`,
  "iu",
);

export const hasUnreadInstrumentPathPrefix = (
  leading: string,
  context: string = leading,
): boolean => {
  if (!context.endsWith(leading)) {
    return true;
  }
  const contextOffset = context.length - leading.length;
  const labelEnds = new Set(
    [...leading.matchAll(UNIT_START)].map(
      (match) => match.index + match[0].length,
    ),
  );
  // An unclassified stop inside this candidate clause cannot erase its level
  // noun before the closed exception is checked (for example a delayed prv.).
  // Keeping the frame can only veto an addition, never join across a sentence.
  const clauseStart =
    /(?<!\p{L})časti,[\t\p{Zs}]{1,16}v[\t\p{Zs}]{1,16}ktorej[\t\p{Zs}]{1,16}sa[\t\p{Zs}]{1,16}domáhali[\t\p{Zs}]/u.exec(
      leading,
    )?.index;
  let boundary = 0;
  for (const mark of leading.matchAll(/[.;!?\r\n\u2028\u2029]/gu)) {
    const end = mark.index + mark[0].length;
    const internalDot =
      mark[0] === "." &&
      (labelEnds.has(end) ||
        (/\d/u.test(leading.at(mark.index - 1) ?? "") &&
          /\d/u.test(leading.at(end) ?? "")) ||
        leading.at(end) === "." ||
        leading.at(mark.index - 1) === ".");
    if (
      !internalDot &&
      (clauseStart === undefined || mark.index < clauseStart)
    ) {
      boundary = end;
    }
  }
  const scope = leading.slice(boundary);
  const last = [...scope.matchAll(UNIT_START)].at(-1);
  const unitStart = last?.index ?? 0;
  const unit = last === undefined ? null : readUnit(scope.slice(unitStart));
  if (
    unit !== null &&
    unadmittedContainer.has(unit.unit) &&
    pathPrefixConnectorEnd.test(scope) &&
    !admitsMeasuredInstrumentClause(
      unit.rest,
      context.slice(0, contextOffset + boundary + unitStart),
      scope.slice(unitStart),
    )
  ) {
    return true;
  }
  return instrumentPathStarts(scope).some((start) =>
    unreadPathPrefixAt(
      scope.slice(start),
      context.slice(0, contextOffset + boundary + start),
    ),
  );
};

export const startsInstrumentProvisionPath = (text: string): boolean => {
  const term = readTerm(text);
  return term !== null && isRoot(term.term.unit);
};

/** An adjacent unit/value, including an opaque value, cannot vanish before an article. */
export const hasInstrumentPathQualifier = (leading: string): boolean => {
  const labels = [...leading.matchAll(UNIT_START)];
  const labelEnds = new Set(
    labels.map((label) => label.index + label[0].length),
  );
  let boundary = 0;
  for (const mark of leading.matchAll(/[;!?\r\n]|\.(?=\s|$)/gu)) {
    const end = mark.index + mark[0].length;
    if (mark[0] !== "." || !labelEnds.has(end)) {
      boundary = end;
    }
  }
  const scoped = leading.slice(boundary);
  const last = [...scoped.matchAll(UNIT_START)].at(-1);
  if (last === undefined || readUnit(last[0])?.unit === "article") {
    return false;
  }
  const text = scoped.slice(last.index);
  const term = readTerm(text);
  if (term !== null) {
    const tail = gap(term.rest);
    if (tail === "") {
      return true;
    }
    const relation = RELATION.exec(tail);
    return relation !== null && tail.slice(relation[0].length) === "";
  }
  const value = scoped.slice(last.index + last[0].length);
  const opaque =
    /^[\t\p{Zs}]{0,16}(?:\[[^\]\r\n]{1,48}\]|\([^)\r\n]{1,48}\)|[a-z]?[\p{P}\p{S}]{1,16})[\t\p{Zs}]{0,16}/iu.exec(
      value,
    );
  if (opaque === null) {
    return false;
  }
  const tail = value.slice(opaque[0].length);
  const relation = RELATION.exec(tail);
  return (
    tail === "" || (relation !== null && tail.slice(relation[0].length) === "")
  );
};

/** Candidate starts include number-first Hungarian terms and ordinal qualifiers. */
export const instrumentPathStarts = (text: string): number[] => {
  const starts = new Set<number>();
  for (const match of text.matchAll(UNIT_START)) {
    starts.add(match.index);
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    const value =
      /(?<![\p{L}\p{N}])(?:\(?[\p{L}\p{N}]{1,32}[.)]?)[\t\p{Zs}]{1,16}$/u.exec(
        before,
      );
    const parsed = value === null ? null : readValue(value[0].trim());
    if (
      value !== null &&
      parsed !== null &&
      (parsed.ordinal || /^[\d(A-Z]/u.test(value[0]))
    ) {
      starts.add(Math.max(0, match.index - 40) + value.index);
    }
  }
  return [...starts].toSorted((a, b) => a - b);
};
