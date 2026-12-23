import { courtAbbreviation } from "@stll/api-contract/case-law-court-abbreviations";
import { CASE_LAW_REGION_BY_JURISDICTION } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawBrowserCountry } from "@stll/api-contract/case-law-launch-readiness";
import { courtCitationGenitive } from "@stll/api-contract/court-citation-aliases";
import { pushEach } from "@stll/collections";
import {
  DECISION_IDENTIFIER_TYPES,
  isCitableDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import type { Temporal } from "@stll/time";

import { abbreviatedUsCourt, INDIGOBOOK_MONTHS } from "./indigo-court";
import { quotationMarksFor, quoteIn } from "./quotation";

/**
 * Jurisdiction-conventional citation of one decision, for the reader's
 * legal copy modes. The convention follows the COURT's jurisdiction, never
 * the UI language: a Czech decision is cited in Czech form everywhere.
 *
 * Pincites: reporter pages where the convention uses them (USA), Hungarian
 * bracketed locators, and the court's paragraph number for Czech and Slovak
 * decisions ("bod N") when the caller located the passage; EU paragraph
 * pincites are not emitted yet. Czech and
 * Slovak decision bodies are named in the genitive the court directory
 * records for them; a name it does not list passes through unchanged rather
 * than guessing.
 */

export type DecisionCitationInput = {
  caseNumber: string;
  /** What `caseNumber` is: a docket, a reference number, or a citation. */
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
  court: string;
  decisionDate: Temporal.PlainDate | null;
  decisionType: string | null;
  ecli: string | null;
  /** Citable case name where the tradition uses one (USA, EU). */
  name: string | null;
  /** Supplied pinpoint locator, formatted by the cited jurisdiction. */
  pincite: string | null;
  /**
   * The numbers the court printed on the first and last cited paragraph,
   * when the quotation was located in numbered blocks (Czech and Slovak
   * "bod N", "body N–M"); null when the passage is unlocated or the court
   * numbered none of them.
   */
  paragraph: CitedParagraphs | null;
};

/** The court's numbered paragraphs a quotation runs over, in reading order. */
export type CitedParagraphs = { first: number; last: number };

/** "17. 5. 1954" — Czech and Slovak legal writing. */
const dottedDate = (date: Temporal.PlainDate): string =>
  `${String(date.day)}. ${String(date.month)}. ${String(date.year)}`;

/**
 * A Czech or Slovak citation names the decision body in the genitive. The
 * court directory owns that form; a name it does not list stands as stored
 * rather than being guessed at.
 */
const genitiveCourt = (court: string, country: "CZE" | "SVK"): string =>
  courtCitationGenitive(country, court) ?? court;

// Czech and Slovak practice pinpoints a passage by the court's own numbered
// paragraphs: "…, sp. zn. III. ÚS 2429/24, bod 12", and a passage over
// several "body 12–14", with an unspaced en dash in both languages.
const paragraphPincite = ({ paragraph }: DecisionCitationInput): string => {
  if (paragraph === null) {
    return "";
  }
  return paragraph.first === paragraph.last
    ? `, bod ${String(paragraph.first)}`
    : `, body ${String(paragraph.first)}–${String(paragraph.last)}`;
};

const czechCitation = (input: DecisionCitationInput): string => {
  const type = input.decisionType ?? "rozhodnutí";
  const court = genitiveCourt(input.court, "CZE");
  const date = input.decisionDate;
  const dated = date === null ? "" : ` ze dne ${dottedDate(date)}`;
  return `${type} ${court}${dated}, sp. zn. ${input.caseNumber}${paragraphPincite(input)}`;
};

const slovakCitation = (input: DecisionCitationInput): string => {
  const type = input.decisionType ?? "rozhodnutie";
  const court = genitiveCourt(input.court, "SVK");
  const date = input.decisionDate;
  const dated = date === null ? "" : ` zo dňa ${dottedDate(date)}`;
  return `${type} ${court}${dated}, sp. zn. ${input.caseNumber}${paragraphPincite(input)}`;
};

/**
 * Polish month names in the genitive, as a date inside a citation reads
 * ("z dnia 17 maja 1954 r."). A fixed table, not a locale formatter: the
 * convention belongs to the court, not to the reader's locale settings.
 */
const POLISH_GENITIVE_MONTHS = [
  "stycznia",
  "lutego",
  "marca",
  "kwietnia",
  "maja",
  "czerwca",
  "lipca",
  "sierpnia",
  "września",
  "października",
  "listopada",
  "grudnia",
] as const;

/**
 * Polish genitive of a court name: the head noun and its adjectives inflect
 * ("Sąd Apelacyjny w Łodzi" → "Sądu Apelacyjnego w Łodzi"), while the
 * locality after a preposition stays. All-or-nothing: if any word before
 * the preposition falls outside the known patterns, the nominative passes
 * through unchanged rather than half-inflected.
 */
const POLISH_PREPOSITION_RE = /^(?:w|we|dla)$/u;

const polishGenitiveWord = (word: string): string | null => {
  if (word === "Sąd") {
    return "Sądu";
  }
  if (word === "Trybunał") {
    return "Trybunału";
  }
  if (word.endsWith("ni") || word.endsWith("ki")) {
    return `${word.slice(0, -1)}iego`;
  }
  if (word.endsWith("y")) {
    return `${word.slice(0, -1)}ego`;
  }
  return null;
};

const polishGenitiveCourt = (court: string): string => {
  const words = court.split(" ");
  const inflected: string[] = [];
  for (const [index, word] of words.entries()) {
    if (POLISH_PREPOSITION_RE.test(word)) {
      pushEach(inflected, words.slice(index));
      return inflected.join(" ");
    }
    const genitive = polishGenitiveWord(word);
    if (genitive === null) {
      return court;
    }
    inflected.push(genitive);
  }
  return inflected.join(" ");
};

const polishCitation = (input: DecisionCitationInput): string => {
  const type = input.decisionType ?? "orzeczenie";
  const date = input.decisionDate;
  const month = date === null ? null : POLISH_GENITIVE_MONTHS[date.month - 1];
  const dated =
    date === null || month === undefined || month === null
      ? ""
      : ` z dnia ${String(date.day)} ${month} ${String(date.year)} r.`;
  // A docket is a file's signature; an authority numbers its decision.
  const number =
    input.caseNumberType ===
    DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER
      ? `nr ${input.caseNumber}`
      : `sygn. akt ${input.caseNumber}`;
  return `${type} ${polishGenitiveCourt(input.court)}${dated}, ${number}`;
};

/** Hungarian month names, as a date inside a citation reads. */
const HUNGARIAN_MONTHS = [
  "január",
  "február",
  "március",
  "április",
  "május",
  "június",
  "július",
  "augusztus",
  "szeptember",
  "október",
  "november",
  "december",
] as const;

const hungarianCitation = (input: DecisionCitationInput): string => {
  const locator = input.pincite === null ? "" : ` [${input.pincite}]`;
  const date = input.decisionDate;
  const month = date === null ? undefined : HUNGARIAN_MONTHS[date.month - 1];
  if (date === null || month === undefined) {
    return `${input.court}, ${input.caseNumber}${locator}`;
  }
  return `${input.court}, ${input.caseNumber}, ${String(date.year)}. ${month} ${String(date.day)}.${locator}`;
};

const JURISDICTION_BY_REGION: ReadonlyMap<string, string> = new Map(
  Object.entries(CASE_LAW_REGION_BY_JURISDICTION).flatMap(
    ([jurisdiction, region]) =>
      region === null ? [] : [[region, jurisdiction]],
  ),
);

/**
 * Quotation typography follows the cited jurisdiction, like the citation: the
 * marks of its working language. Accepts the route, corpus or region form.
 */
export const jurisdictionQuotationMarks = (country: string) => {
  const normalized = country.toUpperCase();
  return quotationMarksFor({
    country: JURISDICTION_BY_REGION.get(normalized) ?? normalized,
    language: null,
  });
};

export const formatJurisdictionQuotation = (
  text: string,
  country: string,
): string => quoteIn(jurisdictionQuotationMarks(country), text);

const austrianCitation = (input: DecisionCitationInput): string => {
  const date = input.decisionDate;
  const dated =
    date === null
      ? ""
      : ` ${String(date.day)}. ${String(date.month)}. ${String(date.year)},`;
  return `${input.court}${dated} ${input.caseNumber}`;
};

const euCitation = (input: DecisionCitationInput): string => {
  const named = input.name === null ? "" : `${input.name}, `;
  const ecli = input.ecli === null ? "" : `, ${input.ecli}`;
  return `${named}${input.caseNumber}${ecli}`;
};

/** A court without a decided abbreviation is cited by its name as it stands. */
const usCourt = (court: string): string => abbreviatedUsCourt(court) ?? court;

const DOCKET_PREFIX_RE = /^Nos?\.\s/u;

/**
 * A decision known only by its docket, cited as a slip opinion:
 * "Name, No. 17-1618 (U.S. June 15, 2020)". The pincite is left out: the
 * reader's page markers are not known to be slip-opinion pages, and a
 * reporter page cited as "slip op. at N" would point at the wrong text.
 */
const usDocketCitation = (input: DecisionCitationInput): string => {
  const docket = DOCKET_PREFIX_RE.test(input.caseNumber)
    ? input.caseNumber
    : `No. ${input.caseNumber}`;
  const named = input.name === null ? docket : `${input.name}, ${docket}`;
  const court = usCourt(input.court);
  const date = input.decisionDate;
  const month = date === null ? undefined : INDIGOBOOK_MONTHS[date.month - 1];
  const dated =
    date === null || month === undefined
      ? ""
      : ` ${month} ${String(date.day)}, ${String(date.year)}`;
  return `${named} (${court}${dated})`;
};

const usCitation = (input: DecisionCitationInput): string => {
  if (input.caseNumberType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    return usDocketCitation(input);
  }
  const cite =
    input.pincite === null
      ? input.caseNumber
      : `${input.caseNumber}, ${input.pincite}`;
  const named = input.name === null ? cite : `${input.name}, ${cite}`;
  // A neutral citation states its year already; it takes no parenthetical.
  if (input.caseNumberType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION) {
    return named;
  }
  const date = input.decisionDate;
  return date === null ? named : `${named} (${String(date.year)})`;
};

const genericCitation = (input: DecisionCitationInput): string => {
  const named = input.name === null ? "" : `${input.name}, `;
  const date = input.decisionDate;
  const dated = date === null ? "" : ` (${String(date.year)})`;
  return `${named}${input.court}, ${input.caseNumber}${dated}`;
};

const britishCitation = (input: DecisionCitationInput): string => {
  const named = input.name === null ? "" : `${input.name} `;
  const locator = input.pincite === null ? "" : ` [${input.pincite}]`;
  return `${named}${input.caseNumber}${locator}`;
};

/**
 * Brazilian practice: the court by its sigla, the case, and the judgment
 * date as "j." (julgado em) in day/month/year ("STF, RE 1234567 AgR, j.
 * 10/02/2020"). The rapporteur and the gazette date some styles add are not
 * part of the citation input.
 */
const brazilianCitation = (input: DecisionCitationInput): string => {
  const court =
    courtAbbreviation({
      country: "BRA",
      court: input.court,
      ecli: input.ecli,
    }) ?? input.court;
  const date = input.decisionDate;
  const dated =
    date === null
      ? ""
      : `, j. ${String(date.day).padStart(2, "0")}/${String(date.month).padStart(2, "0")}/${String(date.year)}`;
  const locator = input.pincite === null ? "" : `, ${input.pincite}`;
  return `${court}, ${input.caseNumber}${dated}${locator}`;
};

const CITATION_FORMATTERS = {
  AUT: austrianCitation,
  BRA: brazilianCitation,
  CZE: czechCitation,
  EU: euCitation,
  GBR: britishCitation,
  HUN: hungarianCitation,
  POL: polishCitation,
  SVK: slovakCitation,
  USA: usCitation,
} as const satisfies Record<
  CaseLawBrowserCountry | "AUT" | "BRA" | "GBR" | "USA",
  (input: DecisionCitationInput) => string
>;

const hasCitationFormatter = (
  country: string,
): country is keyof typeof CITATION_FORMATTERS =>
  Object.hasOwn(CITATION_FORMATTERS, country);

/** The corpus code of a jurisdiction a caller may name by its region. */
const citationCountryOf = (normalized: string): string => {
  if (normalized === "GB") {
    return "GBR";
  }
  if (normalized === "BR") {
    return "BRA";
  }
  return normalized;
};

export const formatNationalDecision = (
  input: DecisionCitationInput,
): string | null => {
  if (!isCitableDecisionIdentifier(input.caseNumberType)) {
    return null;
  }
  const country = citationCountryOf(input.country.toUpperCase());
  return (
    hasCitationFormatter(country)
      ? CITATION_FORMATTERS[country]
      : genericCitation
  )(input);
};
