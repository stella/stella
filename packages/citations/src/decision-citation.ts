import { panic } from "better-result";

import {
  DECISION_IDENTIFIER_TYPES,
  isCitableDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type { Temporal } from "@stll/time";

import { createGaps, decisionDetails } from "./citation-details";
import type { Details, Gaps } from "./citation-details";
import {
  capitalized,
  draftOf,
  isSpan,
  repetitionOf,
  shortCaseName,
  shortenedSpan,
  spanOf,
} from "./citation-draft";
import type { CitationDraft } from "./citation-draft";
import type {
  DecisionPinpoint,
  DecisionSource,
  NotePosition,
} from "./citation-source";
import type { CitationStyleId } from "./citation-style";
import { italic, joinPresent } from "./citation-text";
import type { CitationPart } from "./citation-text";
import { abbreviatedCaseName, laterCaseName } from "./indigo-case-name";
import {
  courtBesideReporter,
  courtState,
  INDIGOBOOK_MONTHS,
  indigoCourt,
} from "./indigo-court";
import { formatNationalDecision } from "./national-decision";
import type { DecisionCitationInput } from "./national-decision";

const ENGLISH_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** "12 July 2005" (OSCOLA, EU Interinstitutional Style Guide). */
export const englishDate = (date: Temporal.PlainDate): string =>
  `${String(date.day)} ${ENGLISH_MONTHS[date.month - 1] ?? ""} ${String(date.year)}`;

/** "1. 1. 2026" (ČSN 01 6910). */
export const czechDate = (date: Temporal.PlainDate): string =>
  `${String(date.day)}. ${String(date.month)}. ${String(date.year)}`;

/** A place in a decision, as `style` writes it after the citation. */
const placeIn = (
  style: CitationStyleId,
  pinpoint: DecisionPinpoint,
): string => {
  const { range } = pinpoint;
  switch (style) {
    case "cz": {
      const span = spanOf(range, "–");
      switch (pinpoint.type) {
        case "paragraph":
          return `${isSpan(range) ? "body" : "bod"} ${span}`;
        case "page":
          return `s. ${span}`;
        case "pdf-page":
          return `s. ${span} PDF`;
        default:
          pinpoint satisfies never;
          return panic("Unhandled decision pinpoint");
      }
    }
    case "eu": {
      switch (pinpoint.type) {
        case "paragraph":
          return isSpan(range)
            ? `paragraphs ${spanOf(range, " to ")}`
            : `paragraph ${range.first}`;
        case "page":
          return `${isSpan(range) ? "pp." : "p."} ${spanOf(range, "-")}`;
        case "pdf-page":
          return `PDF ${isSpan(range) ? "pp." : "p."} ${spanOf(range, "-")}`;
        default:
          pinpoint satisfies never;
          return panic("Unhandled decision pinpoint");
      }
    }
    case "oscola": {
      switch (pinpoint.type) {
        // OSCOLA 2.1.6: numbered paragraphs in square brackets, pages bare.
        case "paragraph":
          return isSpan(range)
            ? `[${range.first}]–[${range.last}]`
            : `[${range.first}]`;
        case "page":
          return shortenedSpan(range, "–");
        case "pdf-page":
          return `PDF ${isSpan(range) ? "pp" : "p"} ${shortenedSpan(range, "–")}`;
        default:
          pinpoint satisfies never;
          return panic("Unhandled decision pinpoint");
      }
    }
    case "us-indigo": {
      switch (pinpoint.type) {
        // Indigo Book R11.7: pages bare, numbered paragraphs under "¶".
        case "paragraph":
          return `${isSpan(range) ? "¶¶" : "¶"} ${spanOf(range, "-")}`;
        case "page":
          return shortenedSpan(range, "-");
        case "pdf-page":
          return `PDF ${isSpan(range) ? "pp." : "p."} ${shortenedSpan(range, "-")}`;
        default:
          pinpoint satisfies never;
          return panic("Unhandled decision pinpoint");
      }
    }
    default:
      style satisfies never;
      return panic("Unhandled citation style");
  }
};

type DecisionCitation = {
  gaps: Gaps;
  note: NotePosition;
  pinpoint: DecisionPinpoint | null;
  source: Details<DecisionSource>;
  style: CitationStyleId;
};

/** `, bod 12`: a place, set off from what it follows. */
const placed = (
  { pinpoint, style }: DecisionCitation,
  separator: string,
): string =>
  pinpoint === null ? "" : `${separator}${placeIn(style, pinpoint)}`;

const isUsNeutral = (source: Details<DecisionSource>): boolean =>
  source.country.toUpperCase() === "USA" &&
  source.caseNumberType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION;

/** Countries whose courts' decisions are known by the parties' names. */
const NAMED_CASES = new Set(["COE", "EU", "GB", "GBR", "USA"]);
const isNamedCase = (source: Details<DecisionSource>): boolean =>
  NAMED_CASES.has(source.country.toUpperCase());

/** Countries whose form states no day: the number holds the year. */
const UNDATED_CASES = new Set(["EU", "GB", "GBR"]);
/** Countries whose form opens on what the court handed down. */
const TYPED_DECISIONS = new Set(["CZE", "POL", "SVK"]);

const nationalDay = ({
  gaps,
  source,
}: DecisionCitation): Temporal.PlainDate | null =>
  UNDATED_CASES.has(source.country.toUpperCase()) || isUsNeutral(source)
    ? gaps.allow(source.decisionDate, "the citation holds the year")
    : gaps.require(source.decisionDate, "date");

/** What the national form of a decision prints, each absence accounted for. */
const nationalInput = (
  { gaps, source }: DecisionCitation,
  decisionDate: Temporal.PlainDate | null,
): DecisionCitationInput => {
  const country = source.country.toUpperCase();
  return {
    caseNumber: source.caseNumber,
    caseNumberType: source.caseNumberType,
    country: source.country,
    court: source.court,
    decisionDate,
    decisionType: TYPED_DECISIONS.has(country)
      ? gaps.require(source.decisionType, "decision-type")
      : gaps.allow(source.decisionType, "the national form names no type"),
    ecli:
      country === "EU"
        ? gaps.require(source.ecli, "ecli")
        : gaps.allow(source.ecli, "the national form prints no ECLI"),
    name: isNamedCase(source)
      ? gaps.require(source.name, "case-name")
      : gaps.allow(source.name, "the courts of this country name no cases"),
    paragraph: null,
    pincite: null,
  };
};

/** The citation form of the court's own country, with no place in it. */
const nationalDecision = (citation: DecisionCitation): CitationPart[] => {
  const input = nationalInput(citation, nationalDay(citation));
  const national =
    citation.gaps.need(formatNationalDecision(input), "case-number") ??
    input.court;
  return input.name !== null && national.startsWith(input.name)
    ? [italic(input.name), national.slice(input.name.length)]
    : [capitalized(national)];
};

/** "C-403/03 and C-1/04": a decision in several cases. */
const SEVERAL_NUMBERS_RE = / (?:and|to) |, /u;

const isEuCourt = (source: Details<DecisionSource>): boolean =>
  source.country.toUpperCase() === "EU";

const CZECH_EU_COURTS = new Map([
  ["Court of Justice", "Soudního dvora"],
  ["General Court", "Tribunálu"],
  ["Civil Service Tribunal", "Soudu pro veřejnou službu"],
]);

const CZECH_EU_DECISIONS = new Map([
  ["judgment", "Rozsudek"],
  ["order", "Usnesení"],
]);

/** "C-6/90 and C-9/90", "C-358/07 to C-360/07" with Czech words between. */
const czechNumbers = (numbers: string): string =>
  numbers.replaceAll(" and ", " a ").replaceAll(" to ", " až ");

/**
 * "Rozsudek Soudního dvora ze dne 6. 10. 2009, …, věc C-6/09" (author guide of
 * Časopis pro právní vědu a praxi); joined cases as the Czech supreme courts
 * write them: "…, spojené věci C-316/07 a C-409/07", later "ve spojených
 * věcech". A kind or a court the tables do not settle leaves a gap.
 */
const czechEuDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, note, source } = citation;
  const type = gaps.require(source.decisionType, "decision-type");
  const kind = CZECH_EU_DECISIONS.get(type?.toLowerCase() ?? "");
  const court = CZECH_EU_COURTS.get(source.court);
  if (type !== null && kind === undefined) {
    gaps.miss("decision-type");
  }
  if (court === undefined) {
    gaps.miss("court-abbreviation");
  }
  if (kind === undefined || court === undefined) {
    return nationalDecision(citation);
  }
  const isJoined = SEVERAL_NUMBERS_RE.test(source.caseNumber);
  const number = czechNumbers(source.caseNumber);
  if (note.type !== "first") {
    return [
      `${kind} ${court} ${isJoined ? "ve spojených věcech" : "ve věci"} ${number}`,
    ];
  }
  const date = gaps.require(source.decisionDate, "date");
  const name = gaps.allow(
    source.name,
    "Czech courts also cite by the kind, the court and the number alone",
  );
  const ecli = gaps.allow(source.ecli, "the guide's own sample has no ECLI");
  return [
    `${kind} ${court}`,
    date === null ? null : ` ze dne ${czechDate(date)}`,
    ", ",
    ...(name === null ? [] : [italic(name), ", "]),
    `${isJoined ? "spojené věci" : "věc"} ${number}`,
    ecli === null ? null : `, ${ecli}`,
  ];
};

const isEcthr = (source: Details<DecisionSource>): boolean =>
  source.country.toUpperCase() === "COE";

const APPLICATION_NUMBERS_RE = /^\d+\/\d{2}(?:(?:, | and )\d+\/\d{2})*$/u;

/**
 * The application number, as the court prints it. A record without one is
 * stored under the publisher's own item number, which is no application.
 */
const applicationNumber = ({ gaps, source }: DecisionCitation): string | null =>
  gaps.need(
    APPLICATION_NUMBERS_RE.test(source.caseNumber) ? source.caseNumber : null,
    "case-number",
  );

/** What the court handed down; its two official languages name it. */
const ECTHR_KINDS: ReadonlyMap<string, "decision" | "judgment"> = new Map([
  ["judgment", "judgment"],
  ["arrêt", "judgment"],
  ["decision", "decision"],
  ["décision", "decision"],
]);

const ecthrKind = ({
  gaps,
  source,
}: DecisionCitation): "decision" | "judgment" | null => {
  const type = gaps.require(source.decisionType, "decision-type");
  return gaps.need(
    ECTHR_KINDS.get(type?.toLowerCase() ?? "") ?? null,
    "decision-type",
  );
};

const CZECH_ECTHR_KINDS = {
  decision: "Rozhodnutí",
  judgment: "Rozsudek",
} as const;

/**
 * "Rozsudek Evropského soudu pro lidská práva ze dne 22. 6. 2004, Broniowski
 * v. Poland, č. stížnosti 31443/96".
 */
const czechEcthrDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, note, source } = citation;
  const name = gaps.require(source.name, "case-name");
  const number = applicationNumber(citation);
  const named = name === null ? [] : [italic(name)];
  const application =
    number === null
      ? null
      : `č. ${SEVERAL_NUMBERS_RE.test(number) ? "stížností" : "stížnosti"} ${czechNumbers(number)}`;
  if (note.type !== "first" && name !== null) {
    return [...named, application === null ? null : `, ${application}`];
  }
  const kind = ecthrKind(citation);
  const date = gaps.require(source.decisionDate, "date");
  return [
    joinPresent(
      [
        kind === null
          ? "Evropský soud"
          : `${CZECH_ECTHR_KINDS[kind]} Evropského soudu`,
        "pro lidská práva",
        date === null ? null : `ze dne ${czechDate(date)}`,
      ],
      " ",
    ),
    ...named.flatMap((part) => [", ", part]),
    application === null ? null : `, ${application}`,
  ];
};

const isNumberedByFile = ({ country }: Details<DecisionSource>): boolean =>
  ["CZE", "SVK"].includes(country.toUpperCase());

/**
 * "Usnesení Nejvyššího soudu sp. zn. 33 Cdo 4272/2009": the day tells nothing
 * new once the file number has been given in full.
 */
const numberedDecision = (citation: DecisionCitation): string | null => {
  const national = formatNationalDecision(nationalInput(citation, null));
  return national === null
    ? null
    : capitalized(national.replace(", sp. zn. ", " sp. zn. "));
};

const czechDecision = (citation: DecisionCitation): CitationPart[] => {
  const { note, pinpoint, source } = citation;
  const place = placed(citation, ", ");
  const repetition = repetitionOf(note, pinpoint);
  if (repetition !== "none") {
    return [repetition === "same-place" ? "Tamtéž" : `Tamtéž${place}`];
  }
  if (isEcthr(source)) {
    return [...czechEcthrDecision(citation), place];
  }
  if (isEuCourt(source)) {
    return [...czechEuDecision(citation), place];
  }
  const cited =
    note.type === "first" || !isNumberedByFile(source)
      ? null
      : numberedDecision(citation);
  return cited === null
    ? [...nationalDecision(citation), place]
    : [cited, place];
};

const DOCKET_PREFIX_RE = /^Nos?\.\s/u;
const REPORTER_RE = /^(?<volume>\d+) (?<reporter>.+?) (?<page>\d+)$/u;

/** Reporters that print one court alone, which the citation then omits. */
const SUPREME_COURT_REPORTERS = new Set([
  "U.S.",
  "S. Ct.",
  "L. Ed.",
  "L. Ed. 2d",
]);

/**
 * The court the parenthetical names; null where the reporter already says it
 * (Indigo Book R12.3.1).
 */
const usCourtOf = ({ gaps, source }: DecisionCitation): string | null => {
  const reporter = REPORTER_RE.exec(source.caseNumber)?.groups?.["reporter"];
  if (reporter !== undefined && SUPREME_COURT_REPORTERS.has(reporter)) {
    return null;
  }
  const court = gaps.need(indigoCourt(source.court), "court-abbreviation");
  return court === null || reporter === undefined
    ? court
    : courtBesideReporter(court, reporter);
};

const americanDate = (date: Temporal.PlainDate): string =>
  `${INDIGOBOOK_MONTHS[date.month - 1] ?? ""} ${String(date.day)}, ${String(date.year)}`;

const PARTIES_SEPARATOR_RE = /( v\.? )/u;

/** Case names with the parties in italics and the "v" between them upright. */
const italicParties = (name: string): CitationPart[] =>
  name
    .split(PARTIES_SEPARATOR_RE)
    .map((part, index) => (index % 2 === 0 ? italic(part) : part));

const withoutPeriods = (text: string): string => text.replaceAll(".", "");

const oscolaCaseName = ({ gaps, source }: DecisionCitation): CitationPart[] => {
  const name = gaps.require(source.name, "case-name");
  return name === null ? [] : [italic(name.replaceAll(" v. ", " v ")), " "];
};

/** OSCOLA 2.1.5: courts a report does not itself name. */
const OSCOLA_COURTS = new Map([
  ["House of Lords", "HL"],
  ["Judicial Committee of the Privy Council", "PC"],
  ["Privy Council", "PC"],
  ["Court of Appeal", "CA"],
  ["King's Bench Division", "KBD"],
  ["Queen's Bench Division", "QBD"],
  ["Chancery Division", "Ch D"],
  ["Family Division", "Fam"],
]);

const OSCOLA_COURT_IDENTIFIERS = new Set(OSCOLA_COURTS.values());

const oscolaCourt = (court: string): string | null =>
  OSCOLA_COURT_IDENTIFIERS.has(court)
    ? court
    : (OSCOLA_COURTS.get(court.replace("’", "'")) ?? null);

const ECLI_PREFIX_RE = /^ECLI:/u;
const NEUTRAL_CITATION_RE = /^\[\d{4}\] [A-Z]/u;

const oscolaUkDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, source } = citation;
  const name = oscolaCaseName(citation);
  const place = placed(citation, " ");
  if (source.caseNumberType === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION) {
    const court = gaps.need(oscolaCourt(source.court), "court-abbreviation");
    return [
      ...name,
      source.caseNumber,
      court === null ? null : ` (${court})`,
      place,
    ];
  }
  if (
    source.caseNumberType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION ||
    NEUTRAL_CITATION_RE.test(source.caseNumber)
  ) {
    return [...name, source.caseNumber, place];
  }
  // OSCOLA 2.1.4, unreported cases: the court and the day of the judgment.
  const court =
    gaps.need(oscolaCourt(source.court), "court-abbreviation") ?? source.court;
  const date = gaps.require(source.decisionDate, "date");
  return [
    ...name,
    `(${date === null ? court : `${court}, ${englishDate(date)}`})`,
    place,
  ];
};

/** An opinion is cited under its Advocate General, whom no record names. */
const isEuOpinion = (type: string | null): boolean =>
  type?.toLowerCase() === "opinion";

/** OSCOLA 4.4.2: number, name, ECLI without its prefix. */
const oscolaEuDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, source } = citation;
  const type = gaps.allow(source.decisionType, "4.4.2 names no type");
  if (isEuOpinion(type)) {
    gaps.miss("advocate-general");
  }
  const ecli = gaps.require(source.ecli, "ecli");
  const cases = SEVERAL_NUMBERS_RE.test(source.caseNumber)
    ? "Joined Cases"
    : "Case";
  return [
    `${cases} ${source.caseNumber} `,
    ...oscolaCaseName(citation),
    ecli?.replace(ECLI_PREFIX_RE, "") ?? null,
    placed(citation, " "),
  ];
};

const FORMATIONS = {
  chamber: "",
  committee: " [Committee]",
  "grand-chamber": " [GC]",
} as const satisfies Record<NonNullable<DecisionSource["formation"]>, string>;

/** OSCOLA 4.4.4: decisions of the European Court of Human Rights. */
const oscolaEcthrDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, source } = citation;
  const formation = gaps.require(source.formation, "formation");
  const date = gaps.require(source.decisionDate, "date");
  const number = applicationNumber(citation);
  const applications =
    number !== null && SEVERAL_NUMBERS_RE.test(number) ? "App Nos" : "App No";
  const kind = ecthrKind(citation);
  return [
    ...oscolaCaseName(citation),
    kind === null ? null : `(${capitalized(kind)})`,
    formation === null ? null : FORMATIONS[formation],
    number === null ? " ECtHR" : ` ECtHR ${applications} ${number}`,
    date === null ? null : ` (${englishDate(date)})`,
    placed(citation, " "),
  ];
};

/** OSCOLA 2.6.1: a foreign case as at home, with minimal punctuation. */
const oscolaUsDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, source } = citation;
  const name = oscolaCaseName(citation);
  const number = withoutPeriods(source.caseNumber);
  const court = usCourtOf(citation);
  const place = placed(citation, " ");
  if (source.caseNumberType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    const date = gaps.require(source.decisionDate, "date");
    const docket = DOCKET_PREFIX_RE.test(source.caseNumber)
      ? number
      : `No ${number}`;
    const decided = [
      withoutPeriods(court ?? source.court),
      ...(date === null ? [] : [englishDate(date)]),
    ].join(", ");
    return [...name, `${docket} (${decided})`, place];
  }
  if (source.caseNumberType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION) {
    return [...name, number, place];
  }
  const year = gaps.require(source.decisionDate, "date")?.year;
  const decided = [
    ...(court === null ? [] : [withoutPeriods(court)]),
    ...(year === undefined ? [] : [String(year)]),
  ].join(" ");
  return [...name, number, decided === "" ? null : ` (${decided})`, place];
};

/** OSCOLA 1.2.1 and 2.1.2: the first party, or the case's own short name. */
const oscolaShortName = ({ gaps, source }: DecisionCitation): string | null => {
  const short = gaps.allow(source.shortName, "the parties' names shorten");
  if (short !== null) {
    return short;
  }
  const name = isNamedCase(source)
    ? gaps.require(source.name, "case-name")
    : gaps.allow(
        source.name,
        "1.2.1: a case without a name goes by its number",
      );
  return name === null ? null : shortCaseName(name.replaceAll(" v. ", " v "));
};

const oscolaDecision = (citation: DecisionCitation): CitationPart[] => {
  const { note, source } = citation;
  if (note.type !== "first") {
    // OSCOLA 1.2.1: a short name and the note that cites the case in full.
    const name = oscolaShortName(citation);
    return [
      name === null ? source.caseNumber : italic(name),
      ` (n ${String(note.firstNote)})`,
      placed(citation, " "),
    ];
  }
  switch (source.country.toUpperCase()) {
    case "GB":
    case "GBR":
      return oscolaUkDecision(citation);
    case "EU":
      return oscolaEuDecision(citation);
    case "COE":
      return oscolaEcthrDecision(citation);
    case "USA":
      return oscolaUsDecision(citation);
    default:
      return [...nationalDecision(citation), placed(citation, " ")];
  }
};

const EU_COURTS = new Set([
  "Court of Justice",
  "General Court",
  "Civil Service Tribunal",
]);

/**
 * The Strasbourg court in the pattern of 5.9.3, which names no form of its
 * own for that court.
 */
const euEcthrDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, note, source } = citation;
  const kind = capitalized(ecthrKind(citation) ?? "case");
  const name = gaps.require(source.name, "case-name");
  const named =
    name === null ? [] : italicParties(name.replaceAll(" v. ", " v "));
  const number = applicationNumber(citation);
  const applications =
    number === null
      ? null
      : `, ${SEVERAL_NUMBERS_RE.test(number) ? "applications Nos" : "application No"} ${number}`;
  if (note.type !== "first" && name !== null) {
    return [`${kind} in `, ...named, applications];
  }
  const date = gaps.require(source.decisionDate, "date");
  return [
    `${kind} of the European Court of Human Rights`,
    date === null ? null : ` of ${englishDate(date)}`,
    ...(name === null ? [] : [", ", ...named]),
    applications,
  ];
};

/** EU Interinstitutional Style Guide 5.9.3, footnotes outside the ECR. */
const euDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, note, source } = citation;
  const place = placed(citation, ", ");
  if (isEcthr(source)) {
    return [...euEcthrDecision(citation), place];
  }
  if (!isEuCourt(source)) {
    return [...nationalDecision(citation), place];
  }
  const type = gaps.require(source.decisionType, "decision-type");
  const kind = capitalized(type ?? "decision");
  if (isEuOpinion(type)) {
    gaps.miss("advocate-general");
  }
  if (note.type !== "first") {
    const cases = SEVERAL_NUMBERS_RE.test(source.caseNumber)
      ? "Joined Cases"
      : "Case";
    return [`${kind} in ${cases} ${source.caseNumber}`, place];
  }
  const name = gaps.require(source.name, "case-name");
  const date = gaps.require(source.decisionDate, "date");
  const ecli = gaps.require(source.ecli, "ecli");
  const court = EU_COURTS.has(source.court) ? "the " : "";
  return [
    `${kind} of ${court}${source.court}`,
    date === null ? null : ` of ${englishDate(date)}`,
    ", ",
    ...(name === null
      ? []
      : [...italicParties(name.replaceAll(" v. ", " v ")), ", "]),
    source.caseNumber,
    ecli === null ? null : `, ${ecli}`,
    place,
  ];
};

/** The docket and its slip opinion (Indigo Book R12.4). */
const usDocket = ({ pinpoint, source, style }: DecisionCitation): string => {
  const docket = DOCKET_PREFIX_RE.test(source.caseNumber)
    ? source.caseNumber
    : `No. ${source.caseNumber}`;
  if (pinpoint === null) {
    return `${docket}, slip op.`;
  }
  const at = pinpoint.type === "page" ? "at " : "";
  return `${docket}, slip op. ${at}${placeIn(style, pinpoint)}`;
};

const LOUISIANA_COURT_PREFIX = "La.";

/** T3 names a page beside a Louisiana number, which holds none: ", p. 7". */
const besidePlace = (citation: DecisionCitation): string => {
  const { pinpoint, source } = citation;
  return pinpoint?.type === "page" &&
    source.caseNumberType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION &&
    indigoCourt(source.court)?.startsWith(LOUISIANA_COURT_PREFIX) === true
    ? placed(citation, isSpan(pinpoint.range) ? ", pp. " : ", p. ")
    : placed(citation, ", ");
};

const usLaterDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, pinpoint, source, style } = citation;
  const short = gaps.allow(source.shortName, "the parties' names shorten");
  // R15.1 drops the name only where the sentence states it, which a note
  // cannot tell.
  const full = short === null ? gaps.require(source.name, "case-name") : null;
  const name =
    short ??
    (full === null ? null : laterCaseName(full, courtState(source.court)));
  const named = name === null ? [] : [italic(name), ", "];
  if (source.caseNumberType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    return [...named, usDocket(citation)];
  }
  const reported = REPORTER_RE.exec(source.caseNumber)?.groups;
  // Indigo Book R15.2.2: the first page gives way to "at" and the pincite.
  if (pinpoint?.type === "page" && reported !== undefined) {
    return [
      ...named,
      `${reported["volume"] ?? ""} ${reported["reporter"] ?? ""} at ${placeIn(style, pinpoint)}`,
    ];
  }
  return [...named, source.caseNumber, besidePlace(citation)];
};

const usCourtAndYear = (citation: DecisionCitation): string => {
  const { gaps, source } = citation;
  const year = gaps.require(source.decisionDate, "date")?.year;
  return joinPresent(
    [usCourtOf(citation), year === undefined ? null : String(year)],
    " ",
  );
};

/** Ohio numbers the decisions of all its courts in one series. */
const OHIO_CITATION_RE = /^\d{4}-Ohio-\d+$/u;
const OHIO_PREFIX_RE = /^Ohio /u;
/** T3: "2019 CO 44", "2011 IL App (1st) 101234", "2021-NCSC-57". */
const COURT_AND_YEAR_RE = /^\d{4}(?: [A-Z].* |-[A-Z]+-)\d+[A-Z]?$/u;
/**
 * What a medium-neutral citation leaves unsaid of its court and year. The year
 * is never repeated where the citation holds it (R12.3.2), although the
 * guide's examples for Ohio repeat it; those of R11.7.3 leave out the state
 * the number names, as beside a reporter: "(Ct. App.)". Table T3 dates Louisiana's numbers in
 * full, and gives court and year beside Mississippi's docket numbers.
 */
const besideNeutralCitation = (citation: DecisionCitation): string | null => {
  const { gaps, source } = citation;
  if (OHIO_CITATION_RE.test(source.caseNumber)) {
    return source.court === "Supreme Court of Ohio"
      ? null
      : (usCourtOf(citation)?.replace(OHIO_PREFIX_RE, "") ?? null);
  }
  const court = indigoCourt(source.court);
  if (court?.startsWith(LOUISIANA_COURT_PREFIX)) {
    const date = gaps.require(source.decisionDate, "date");
    return joinPresent(
      [
        court,
        date === null
          ? null
          : `${String(date.month)}/${String(date.day)}/${String(date.year).slice(-2)}`,
      ],
      " ",
    );
  }
  return COURT_AND_YEAR_RE.test(source.caseNumber)
    ? null
    : usCourtAndYear(citation);
};

/**
 * The Strasbourg court as R12.4 cites a docket: number, place, then the court
 * and the full day. The guide names no form of its own for that court.
 */
const usEcthrDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, note, source } = citation;
  const short =
    note.type === "first"
      ? null
      : gaps.allow(source.shortName, "the parties' names shorten");
  const name = short === null ? gaps.require(source.name, "case-name") : null;
  const cited =
    note.type === "first" || name === null
      ? (short ?? name)
      : shortCaseName(name);
  const number = applicationNumber(citation);
  const applications =
    number !== null && SEVERAL_NUMBERS_RE.test(number)
      ? "App. Nos."
      : "App. No.";
  const stated = [
    cited === null ? null : italic(cited),
    cited === null || number === null ? null : ", ",
    number === null ? null : `${applications} ${number}`,
    placed(citation, ", "),
  ];
  // Without a name or a number, only the court and the day identify the case.
  if (note.type !== "first" && (cited !== null || number !== null)) {
    return stated;
  }
  const date = gaps.require(source.decisionDate, "date");
  const court = joinPresent(
    ["Eur. Ct. H.R.", date === null ? null : americanDate(date)],
    " ",
  );
  return [...stated, ` (${court})`];
};

const usDecision = (citation: DecisionCitation): CitationPart[] => {
  const { gaps, note, pinpoint, source, style } = citation;
  const repetition = repetitionOf(note, pinpoint);
  if (repetition === "same-place") {
    return [italic("Id.")];
  }
  if (repetition === "another-place" && pinpoint !== null) {
    // Indigo Book R6.2.2: "at" for a page, never before "¶".
    const at = pinpoint.type === "paragraph" ? " " : " at ";
    return [italic("Id."), `${at}${placeIn(style, pinpoint)}`];
  }
  if (isEcthr(source)) {
    return usEcthrDecision(citation);
  }
  const isUs = source.country.toUpperCase() === "USA";
  if (!isUs) {
    return [...nationalDecision(citation), placed(citation, ", ")];
  }
  if (note.type !== "first") {
    return usLaterDecision(citation);
  }
  if (!isCitableDecisionIdentifier(source.caseNumberType)) {
    return [...nationalDecision(citation), placed(citation, ", ")];
  }
  const name = gaps.require(source.name, "case-name");
  const named =
    name === null
      ? []
      : [italic(abbreviatedCaseName(name, courtState(source.court))), ", "];
  if (source.caseNumberType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION) {
    const beside = besideNeutralCitation(citation);
    return [
      ...named,
      source.caseNumber,
      besidePlace(citation),
      beside === null || beside === "" ? null : ` (${beside})`,
    ];
  }
  if (source.caseNumberType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    const date = gaps.require(source.decisionDate, "date");
    const decided = joinPresent(
      [
        usCourtOf(citation) ?? source.court,
        date === null ? null : americanDate(date),
      ],
      " ",
    );
    return [...named, `${usDocket(citation)} (${decided})`];
  }
  const decided = usCourtAndYear(citation);
  return [
    ...named,
    source.caseNumber,
    placed(citation, ", "),
    decided === "" ? null : ` (${decided})`,
  ];
};

const DECISION_STYLES = {
  cz: czechDecision,
  eu: euDecision,
  oscola: oscolaDecision,
  "us-indigo": usDecision,
} as const satisfies Record<
  CitationStyleId,
  (citation: DecisionCitation) => CitationPart[]
>;

export const decisionDraft = ({
  source,
  ...citation
}: Omit<DecisionCitation, "gaps" | "source"> & {
  source: DecisionSource;
}): CitationDraft => {
  const gaps = createGaps();
  const parts = DECISION_STYLES[citation.style]({
    ...citation,
    gaps,
    source: decisionDetails(source),
  });
  return draftOf(parts, gaps);
};
