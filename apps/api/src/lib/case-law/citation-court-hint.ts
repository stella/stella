// parser-output-unchanged: moved unchanged from handlers/case-law to lib/case-law.
import { sql } from "drizzle-orm";
/**
 * The court a citation names, read from the citing sentence.
 *
 * A Czech or Slovak court cites a decision as "rozsudek Krajského soudu v
 * Českých Budějovicích ze dne 21. 5. 2025, č. j. 65 A 3/2025-226". The docket
 * number alone does not identify the decision: regional courts number their
 * files independently, so `65 A 3/2025` exists at several of them at once and
 * the resolver's uniqueness rule cannot pick one. The court phrase does. The
 * extractor's regex keeps the number and drops the phrase; this keeps it,
 * verbatim, as a hint the resolver matches against each candidate's court.
 *
 * The phrase is inflected (genitive after "rozsudek"/"usnesení"), while the
 * corpus stores courts in the nominative. Both sides go through one SQL
 * normalization, `courtNameKeySql`, so the comparison never depends on a
 * per-court spelling list.
 */
import type { SQL } from "drizzle-orm";

import { CITATION_COURT_COUNTRIES } from "@/api/lib/case-law/citation-court-country";
import type { CitationCourtCountry } from "@/api/lib/case-law/citation-court-country";
import {
  CITATION_MARKER_SOURCE,
  DECISION_DATE_SOURCE,
} from "@/api/lib/case-law/citation-decision-date";
import { fitsCitationStorageField } from "@/api/lib/case-law/citation-storage-bounds";

/**
 * How far before the number the court phrase may begin. The longest common
 * form, "rozsudku Krajského soudu v Ústí nad Labem – pobočky v Liberci ze
 * dne 11. 12. 2019, č. j.", is under a hundred characters.
 */
const COURT_WINDOW_CHARS = 140;

// The court phrase, assembled from its parts. Every fragment is a plain
// source string joined into one `u`-flagged expression below; nothing is
// interpolated from input.

/** `Krajského`, `Nejvyššího`, `Ústavního`: the phrase opens capitalised. */
const QUALIFIER = String.raw`\p{Lu}\p{Ll}+`;
/** `správního`: further qualifiers are lowercase, at most two. */
const MORE_QUALIFIERS = String.raw`(?:\p{Ll}+\s+){0,2}`;
/** `soud`, `soudu`, `súd`, `súdu`: the noun in any case. */
const COURT_NOUN = String.raw`s(?:ou|ú)d\p{Ll}*`;
/** A proper name: `Brně`, `Ústí`, `Labem`, `Liberci`. */
const PLACE = String.raw`\p{Lu}\p{L}+`;
/** `v Brně`, `v Ústí nad Labem`, `v Hradci Králové`. */
const SEAT = String.raw`\s+(?:v|ve|vo)\s+${PLACE}(?:\s+(?:nad|pod)\s+${PLACE})?(?:\s+${PLACE})?`;
/** `– pobočky v Liberci`, after a seat. */
const BRANCH = String.raw`\s+[–-]\s+pobo\p{Ll}+\s+(?:v|ve)\s+${PLACE}`;
/** `Slovenskej republiky`, `České republiky`: the supreme courts' suffix. */
const STATE = String.raw`\s+(?:Slovensk|Česk)\p{Ll}+\s+republik\p{Ll}+`;
const COURT_PHRASE = String.raw`${QUALIFIER}\s+${MORE_QUALIFIERS}${COURT_NOUN}(?:${SEAT}(?:${BRANCH})?|${STATE})?`;

/**
 * The court phrase that introduces a citation, followed by at most a date and
 * the marker before the number. The date is optional: "usnesení Nejvyššího
 * soudu sp. zn. …" cites without one. Anchored to the end of the window,
 * which is where the number starts, so an earlier court mentioned in the
 * same sentence cannot bind.
 */
const COURT_PHRASE_BEFORE_CITATION = new RegExp(
  String.raw`(?<court>${COURT_PHRASE})(?:${DECISION_DATE_SOURCE})?,?\s*(?:${CITATION_MARKER_SOURCE})?\s*$`,
  "u",
);

/**
 * The court phrase bound to the citation starting at `matchIndex` in `text`,
 * or null when the sentence does not name one in the standard form.
 * Conservative by construction: a phrase the pattern does not recognise is
 * no hint, never a wrong one.
 */
export const detectCitationCourtHint = (
  text: string,
  matchIndex: number,
): string | null => {
  const windowStart = Math.max(0, matchIndex - COURT_WINDOW_CHARS);
  const window = text.slice(windowStart, matchIndex);
  const court = COURT_PHRASE_BEFORE_CITATION.exec(window)?.groups?.["court"];
  if (court === undefined) {
    return null;
  }
  const normalized = court.replace(/\s+/gu, " ").trim();
  return fitsCitationStorageField("courtHint", normalized) ? normalized : null;
};

/**
 * The marker after a court name that says which state the court belongs to:
 * the republic's name in any case, or its abbreviation. Total over the
 * states, so a state added to the vocabulary must say how it is written.
 * The Czechoslovak forms are the names before 1993 in full ("Československé
 * socialistické republiky") or abbreviated (`ČSSR`, `ČSFR`, and `ČSR`,
 * which is also the Czech Socialist Republic of 1969 to 1990); all of them
 * read as `CSK`.
 */
const COURT_COUNTRY_MARKERS = {
  // Not "Československé": that is the common state, not the Czech Republic.
  CZE: [String.raw`Česk(?!oslovensk)\p{Ll}+\s+[Rr]epublik\p{Ll}+`, "ČR"],
  SVK: [String.raw`Slovensk\p{Ll}+\s+[Rr]epublik\p{Ll}+`, "SR"],
  CSK: [
    String.raw`Československ\p{Ll}+\s+(?:socialistick\p{Ll}+\s+)?[Rr]epublik\p{Ll}+`,
    "ČSSR",
    "ČSFR",
    "ČSR",
  ],
} as const satisfies Record<CitationCourtCountry, readonly string[]>;

/**
 * Where the court is the subject of the sentence, the decision follows it as
 * "v rozsudku", "v náleze", "ve stanovisku": "Najvyšší súd Slovenskej
 * republiky v rozsudku sp. zn. 8Sžk/45/2020". Only these words may stand
 * between the state marker and the number besides a date, so the marker
 * still binds the number it introduces.
 */
const DECISION_IN = String.raw`\s+ve?\s+(?:rozsudku|nálezu|náleze|usnesení|uznesení|rozhodnutí|stanovisku)`;

/**
 * Slovak courts also introduce a number with "č. k." ("rozsudku Najvyššieho
 * súdu ČR č. k. 32Cdo 3851/2007"), and after an abbreviated state with "so
 * sp. zn." ("Najvyššieho súdu ČR so sp. zn. 29 Odo 689/2006").
 */
const COUNTRY_CITATION_MARKER = String.raw`(?:so\s+)?(?:${CITATION_MARKER_SOURCE}|č\.\s*k\.)`;

/**
 * A court name, its state marker, then at most a decision word, a date and
 * the marker before the number, anchored at the number like the court
 * phrase above.
 */
const COURT_COUNTRY_BEFORE_CITATION = new RegExp(
  String.raw`${QUALIFIER}\s+${MORE_QUALIFIERS}${COURT_NOUN}\s+(?:${CITATION_COURT_COUNTRIES.map(
    (state) => `(?<${state}>${COURT_COUNTRY_MARKERS[state].join("|")})`,
  ).join(
    "|",
  )})(?![\p{L}\p{N}])(?:${DECISION_IN})?(?:${DECISION_DATE_SOURCE})?,?\s*(?:${COUNTRY_CITATION_MARKER})?\s*$`,
  "u",
);

/**
 * The state whose court the citation starting at `matchIndex` names, or null
 * when the court phrase bound to it carries no state marker.
 *
 * A court name alone is no evidence: each country writes the other's courts
 * in its own language ("Najvyšší súd" can be either supreme court in a
 * Slovak text), so only the explicit marker counts. A docket listed after a
 * marked one without a court phrase of its own carries none either; that
 * misses a link rather than guessing one.
 */
export const detectCitationCourtCountry = (
  text: string,
  matchIndex: number,
): CitationCourtCountry | null => {
  const windowStart = Math.max(0, matchIndex - COURT_WINDOW_CHARS);
  const groups = COURT_COUNTRY_BEFORE_CITATION.exec(
    text.slice(windowStart, matchIndex),
  )?.groups;
  return groups === undefined
    ? null
    : (CITATION_COURT_COUNTRIES.find((state) => groups[state] !== undefined) ??
        null);
};

/**
 * One court name as a comparison key, in SQL so the hint from the text and
 * the court stored on a candidate are folded the same way in the same
 * statement.
 *
 * Lowercases, strips Czech and Slovak diacritics, collapses whitespace, and
 * cuts the inflectional ending off every word. The endings list covers the
 * adjective and noun cases a court name takes in a citing sentence
 * ("Krajského soudu" → "krajsk soud", "Krajský soud" → "krajsk soud";
 * "Najvyššieho súdu" and "Najvyšší súd" both → "najvyss sud"). The stem is
 * crude on purpose: it only has to be the same function on both sides and
 * keep different courts apart, which the place name after `v` guarantees.
 */
export const courtNameKeySql = (name: SQL): SQL => sql`
  regexp_replace(
    regexp_replace(
      lower(translate(${name},
        'áäčďéěíĺľňóôöřšťúůüýžÁÄČĎÉĚÍĹĽŇÓÔÖŘŠŤÚŮÜÝŽ',
        'aacdeeillnooorstuuuyzaacdeeillnooorstuuuyz')),
      '(ieho|ého|eho|iho|ému|emu|ymi|ych|ich|ou|em|om|u|y|i|e|a|o)\\M',
      '',
      'g'
    ),
    '\\s+',
    ' ',
    'g'
  )`;
