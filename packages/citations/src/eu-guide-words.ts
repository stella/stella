import type { UiLanguageCode } from "@stll/locales";

import { englishOrdinal, isSpan, listed, spanOf } from "./citation-draft";
import type { LocatorRange } from "./citation-source";

/** What the guide writes in the language of the work cited. */
export type GuideWords = {
  /** The names as section 5.9.4 joins them: "Butcher, J. and Leach, M.". */
  names: (names: readonly string[]) => string;
  /** Surnames alone, as a later note joins them. */
  surnames: (names: readonly string[]) => string;
  quoted: (title: string) => string;
  /** Before the work a contribution stands in. */
  within: string;
  editor: { one: string; several: string };
  edition: (number: number) => string;
  /** One volume of a work in several. */
  bookVolume: (volume: string) => string;
  /** A volume, and an issue inside it or alone, of a periodical. */
  volume: (volume: string) => string;
  issue: (issue: string, place: "alone" | "in-volume") => string;
  pages: (range: LocatorRange) => string;
  /** Paragraphs by number, as section 5.9.3 cites them. */
  paragraphs: (range: LocatorRange) => string;
};

type Marker = { one: string; several: string };

/** "p. 4", "pp. 4–6": the marker, then the number or the span. */
const before =
  ({ one, several }: Marker, separator: string) =>
  (range: LocatorRange): string =>
    `${isSpan(range) ? several : one} ${spanOf(range, separator)}`;

const same = (word: string): Marker => ({ one: word, several: word });

/** "4. o.", "4–6. o.": the marker after the number. */
const after =
  (
    { one, several }: Marker,
    { closing, separator }: { closing: string; separator: string },
  ) =>
  (range: LocatorRange): string =>
    `${spanOf(range, separator)}${closing} ${isSpan(range) ? several : one}`;

const quotedIn =
  (open: string, close: string) =>
  (title: string): string =>
    `${open}${title}${close}`;

const joinedBy = (conjunction: string) => {
  const join = (names: readonly string[]) => listed(names, conjunction);
  return { names: join, surnames: join };
};

/** "Butcher, J., et Leach, M.": a comma closes the initials as well. */
const joinedAfterComma = (conjunction: string) => ({
  names: (names: readonly string[]) =>
    names.length < 2
      ? names.join("")
      : `${names.slice(0, -1).join(", ")}, ${conjunction} ${names.at(-1) ?? ""}`,
  surnames: (names: readonly string[]) => listed(names, conjunction),
});

const ED = { one: "(ed.)", several: "(eds.)" };

const ENGLISH = {
  ...joinedBy("and"),
  quoted: quotedIn("‘", "’"),
  within: "in: ",
  editor: { one: "(ed.)", several: "(eds)" },
  edition: (number) => `${englishOrdinal(number)} edition`,
  bookVolume: (volume) => `Vol. ${volume}`,
  volume: (volume) => `Vol. ${volume}`,
  issue: (issue, place) =>
    place === "alone" ? `No ${issue}` : `Issue ${issue}`,
  pages: before({ one: "p.", several: "pp." }, "–"),
  paragraphs: before({ one: "paragraph", several: "paragraphs" }, " to "),
} as const satisfies GuideWords;

const ITALIAN_ORDINALS = [
  "prima",
  "seconda",
  "terza",
  "quarta",
  "quinta",
  "sesta",
  "settima",
  "ottava",
  "nona",
  "decima",
] as const;

/** "4-asis", "3-iasis": a third ends otherwise, a thirteenth does not. */
const lithuanianOrdinal = (number: number): string =>
  number % 10 === 3 && number % 100 !== 13
    ? `${String(number)}-iasis`
    : `${String(number)}-asis`;

/**
 * EU Interinstitutional Style Guide, sections 5.9.3 and 5.9.4, by the language
 * edition. Its samples give the words and signs; where an edition has no sample
 * (a Czech, Hungarian or Portuguese numbered edition, a volume of a book), the
 * usual abbreviation of that language stands. The guide has no Arabic edition.
 */
const WORDS_BY_LANGUAGE = {
  ar: ENGLISH,
  cs: {
    ...joinedBy("a"),
    quoted: quotedIn("„", "“"),
    within: "in: ",
    editor: ED,
    edition: (number) => `${String(number)}. vydání`,
    bookVolume: (volume) => `sv. ${volume}`,
    volume: (volume) => `roč. ${volume}`,
    issue: (issue) => `č. ${issue}`,
    pages: before(same("s."), "–"),
    paragraphs: before({ one: "bod", several: "body" }, " až "),
  },
  de: {
    ...joinedBy("und"),
    quoted: quotedIn("„", "“"),
    within: "in: ",
    editor: { one: "(Hg.)", several: "(Hrsg.)" },
    edition: (number) => `${String(number)}. Ausgabe`,
    bookVolume: (volume) => `Bd. ${volume}`,
    volume: (volume) => `Bd. ${volume}`,
    issue: (issue, place) =>
      place === "alone" ? `Nr. ${issue}` : `Ausgabe ${issue}`,
    pages: before(same("S."), "-"),
    paragraphs: before(same("Rn."), " bis "),
  },
  en: ENGLISH,
  es: {
    ...joinedAfterComma("y"),
    quoted: quotedIn("«", "»"),
    within: "en ",
    editor: ED,
    edition: (number) => `${String(number)}.ª ed.`,
    bookVolume: (volume) => `vol. ${volume}`,
    volume: (volume) => `vol. ${volume}`,
    issue: (issue) => `n.º ${issue}`,
    pages: before({ one: "p.", several: "pp." }, "-"),
    paragraphs: before({ one: "apartado", several: "apartados" }, " a "),
  },
  et: {
    ...joinedBy("ja"),
    quoted: quotedIn("„", "“"),
    within: "väljaandes ",
    editor: same("(toim.)"),
    edition: (number) => `${String(number)}. väljaanne`,
    bookVolume: (volume) => `kd ${volume}`,
    volume: (volume) => `kd ${volume}`,
    issue: (issue, place) =>
      place === "alone" ? `nr ${issue}` : `väljaanne ${issue}`,
    pages: before(same("lk"), "–"),
    paragraphs: before({ one: "punkt", several: "punktid" }, "–"),
  },
  fr: {
    ...joinedAfterComma("et"),
    quoted: quotedIn("«", "»"),
    within: "dans ",
    editor: same("(dir.)"),
    edition: (number) =>
      number === 1 ? "1re édition" : `${String(number)}e édition`,
    bookVolume: (volume) => `vol. ${volume}`,
    volume: (volume) => `vol. ${volume}`,
    issue: (issue) => `nº ${issue}`,
    pages: before(same("p."), "-"),
    paragraphs: before({ one: "point", several: "points" }, " à "),
  },
  hu: {
    ...joinedBy("és"),
    quoted: quotedIn("„", "”"),
    within: "in: ",
    editor: same("(szerk.)"),
    edition: (number) => `${String(number)}. kiadás`,
    bookVolume: (volume) => `${volume}. kötet`,
    volume: (volume) => `${volume}. évf.`,
    issue: (issue) => `${issue}. sz.`,
    pages: after(same("o."), { closing: ".", separator: "–" }),
    paragraphs: after(same("pont"), { closing: ".", separator: "–" }),
  },
  it: {
    ...joinedBy("e"),
    quoted: quotedIn("«", "»"),
    within: "in: ",
    editor: same("(a cura di)"),
    edition: (number) =>
      `${ITALIAN_ORDINALS[number - 1] ?? `${String(number)}ª`} edizione`,
    bookVolume: (volume) => `vol. ${volume}`,
    volume: (volume) => `vol. ${volume}`,
    issue: (issue) => `n. ${issue}`,
    pages: before({ one: "pag.", several: "pagg." }, "-"),
    paragraphs: before({ one: "punto", several: "punti da" }, " a "),
  },
  lt: {
    ...joinedAfterComma("ir"),
    quoted: quotedIn("„", "“"),
    within: "iš: ",
    editor: same("(red.)"),
    edition: (number) => `${lithuanianOrdinal(number)} leidimas`,
    bookVolume: (volume) => `t. ${volume}`,
    volume: (volume) => `t. ${volume}`,
    issue: (issue) => `Nr. ${issue}`,
    pages: before(same("p."), "–"),
    paragraphs: after(
      { one: "punktas", several: "punktai" },
      { closing: "", separator: "–" },
    ),
  },
  lv: {
    ...joinedBy("un"),
    quoted: quotedIn("“", "”"),
    within: "no: ",
    editor: same("(red.)"),
    edition: (number) => `${String(number)}. izdevums`,
    bookVolume: (volume) => `${volume}. sēj.`,
    volume: (volume) => `${volume}. sēj.`,
    issue: (issue) => `Nr. ${issue}`,
    pages: after(same("lpp."), { closing: ".", separator: ".–" }),
    paragraphs: after(same("punkts"), { closing: ".", separator: ".–" }),
  },
  pl: {
    ...joinedBy("i"),
    quoted: quotedIn("„", "”"),
    within: "w: ",
    editor: same("(red.)"),
    edition: (number) => `wyd. ${String(number)}`,
    bookVolume: (volume) => `t. ${volume}`,
    volume: (volume) => `t. ${volume}`,
    issue: (issue) => `nr ${issue}`,
    pages: before(same("s."), "–"),
    paragraphs: before(same("pkt"), "–"),
  },
  pt: {
    ...joinedBy("e"),
    quoted: quotedIn("«", "»"),
    within: "in ",
    editor: ED,
    edition: (number) => `${String(number)}.ª edição`,
    bookVolume: (volume) => `vol. ${volume}`,
    volume: (volume) => `vol. ${volume}`,
    issue: (issue) => `n.º ${issue}`,
    pages: before({ one: "p.", several: "pp." }, "-"),
    paragraphs: before({ one: "n.º", several: "n.os" }, " a "),
  },
  sk: {
    ...joinedBy("a"),
    quoted: quotedIn("„", "“"),
    within: "in: ",
    editor: ED,
    edition: (number) => `${String(number)}. vyd.`,
    bookVolume: (volume) => `zv. ${volume}`,
    volume: (volume) => `roč. ${volume}`,
    issue: (issue) => `č. ${issue}`,
    pages: before(same("s."), " – "),
    paragraphs: before({ one: "bod", several: "body" }, " až "),
  },
} as const satisfies Record<UiLanguageCode, GuideWords>;

const isGuideLanguage = (language: string): language is UiLanguageCode =>
  Object.hasOwn(WORDS_BY_LANGUAGE, language);

/** The words for a work in `language` (BCP 47); English ones for any other. */
export const guideWordsFor = (language: string | null): GuideWords => {
  const base = language?.split("-").at(0)?.toLowerCase() ?? "";
  return isGuideLanguage(base) ? WORDS_BY_LANGUAGE[base] : ENGLISH;
};
