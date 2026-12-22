import { panic } from "better-result";
import * as v from "valibot";

import type { AppliedProvisionVersion } from "@stll/api-contract/provision-applied-version";
import { pushEach } from "@stll/collections";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { EU_CITATION_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { regExpEscape } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import { normalizeEuLegalIdentifier } from "./eu-legal-identity";
import {
  admitsInstrumentAdditionPath,
  hasInstrumentPathQualifier,
  hasUnreadInstrumentPathPrefix,
  instrumentPathStarts,
  readInstrumentProvisionPaths,
  startsInstrumentProvisionPath,
} from "./instrument-provision-path";
import type {
  EuOrInternationalInstrumentIdentity,
  InstrumentProvisionReference,
} from "./instrument-provision-reference";
import {
  euOrInternationalInstrumentIdentitySchema,
  instrumentProvisionReferenceSchema,
  instrumentReferenceFromLegacy,
  primaryInstrumentEditionCelex,
} from "./instrument-provision-reference";
import { instrumentSpanIndex } from "./instrument-span-index";
import {
  hasInstrumentActTitleContinuation,
  inspectNamedInstrumentReferences,
} from "./named-instrument-references";

export {
  type EuInstrumentIdentity,
  type EuOrInternationalInstrumentIdentity,
  type InstrumentProvisionPart,
  type InstrumentProvisionReference,
  type InternationalInstrumentIdentity,
  euInstrumentIdentitySchema,
  euOrInternationalInstrumentIdentitySchema,
  formatInstrumentProvisionReference,
  instrumentProvisionReferenceSchema,
  instrumentReferenceFromLegacy,
  instrumentReferenceToLegacy,
  internationalInstrumentIdentitySchema,
} from "./instrument-provision-reference";
export { readInstrumentProvisionPaths } from "./instrument-provision-path";

/** The most digits an EU article number is read and identified with. */
export const EU_ARTICLE_DIGITS = 5;
/** The most digits an EU paragraph or numbered point is read and identified with. */
export const EU_SUBDIVISION_DIGITS = 4;

export const EU_PROVISION_CITATION_LANGUAGES = [
  "cs",
  "sk",
  "pl",
  "hu",
  "en",
  "de",
  "fr",
  "it",
] as const;

type EuInstrumentLanguageProfile = {
  directive: string;
  regulation: string;
  issuer: string;
  euIssuer: string;
};

const EU_INSTRUMENT_LANGUAGE_PROFILES = {
  cs: {
    directive: String.raw`směrnic(?:e|i|í)`,
    regulation: String.raw`nařízen(?:í|i)`,
    issuer: String.raw`(?:Evropského parlamentu a Rady|Rady|Komise)`,
    euIssuer: String.raw`(?:Evropského parlamentu a Rady|Evropské komise|Komise Evropsk(?:é unie|ých společenství)|Rady Evropsk(?:é unie|ých společenství))`,
  },
  sk: {
    directive: String.raw`smernic(?:a|e|i|ou)`,
    regulation: String.raw`nariaden(?:ie|ia|ím)`,
    issuer: String.raw`(?:Európskeho parlamentu a Rady|Rady|Komisie)`,
    euIssuer: String.raw`(?:Európskeho parlamentu a Rady|Európskej komisie|Komisie Európsk(?:ej únie|ych spoločenstiev)|Rady Európsk(?:ej únie|ych spoločenstiev))`,
  },
  pl: {
    directive: String.raw`dyrektyw(?:a|y|ą|ie)`,
    regulation: String.raw`rozporządzeni(?:e|a|em|u)`,
    issuer: String.raw`(?:Parlamentu Europejsk(?:iego|iej) i Rady|Rady|Komisji)`,
    euIssuer: String.raw`(?:Parlamentu Europejsk(?:iego|iej) i Rady|Komisji Europejskiej|Rady Unii Europejskiej|Rady Wspólnot Europejskich|Komisji Wspólnot Europejskich)`,
  },
  hu: {
    directive: String.raw`irányelv(?:ének|et|e|ét|ben)?`,
    regulation: String.raw`rendelet(?:ének|et|e|ét|ben)?`,
    issuer: String.raw`(?:az? )?(?:Európai Parlament és a Tanács|Tanács|Bizottság)`,
    euIssuer: String.raw`(?:az? )?(?:Európai Parlament és a Tanács|Európai Bizottság(?:ának)?|Európai Unió Tanács(?:a|ának)|Európai Közösségek Tanács(?:a|ának))`,
  },
  en: {
    directive: String.raw`Directive`,
    regulation: String.raw`Regulation`,
    issuer: String.raw`(?:of the )?(?:European Parliament and (?:of )?the Council|Council|Commission)`,
    euIssuer: String.raw`(?:of the )?(?:European Parliament and (?:of )?the Council|European Commission|Council of the European (?:Union|Communities))`,
  },
  de: {
    directive: String.raw`Richtlinie`,
    regulation: String.raw`Verordnung`,
    issuer: String.raw`(?:des Europäischen Parlaments und des Rates|des Rates|der Kommission)`,
    euIssuer: String.raw`(?:des Europäischen Parlaments und des Rates|der Europäischen Kommission|des Rates der Europäischen (?:Union|Gemeinschaften))`,
  },
  fr: {
    directive: String.raw`directive`,
    regulation: String.raw`règlement`,
    issuer: String.raw`(?:du Parlement européen et du Conseil|du Conseil|de la Commission)`,
    euIssuer: String.raw`(?:du Parlement européen et du Conseil|de la Commission européenne|du Conseil (?:de l’Union européenne|des Communautés européennes))`,
  },
  it: {
    directive: String.raw`direttiva`,
    regulation: String.raw`regolamento`,
    issuer: String.raw`(?:del Parlamento europeo e del Consiglio|del Consiglio|della Commissione)`,
    euIssuer: String.raw`(?:del Parlamento europeo e del Consiglio|della Commissione europea|del Consiglio (?:dell’Unione europea|delle Comunità europee))`,
  },
} as const satisfies Record<
  (typeof EU_PROVISION_CITATION_LANGUAGES)[number],
  EuInstrumentLanguageProfile
>;

const EU_ACT_KINDS = {
  directive: { celexLetter: "L", eliKind: "dir" },
  regulation: { celexLetter: "R", eliKind: "reg" },
} as const;

type EuActKind = keyof typeof EU_ACT_KINDS;

const ACT_NUMBER_ORDERS = {
  directive: {
    before2015: "year-number",
    from2015: "year-number",
  },
  regulation: {
    before2015: "number-year",
    from2015: "year-number",
  },
} as const satisfies Record<
  EuActKind,
  Record<"before2015" | "from2015", "number-year" | "year-number">
>;

export type EuActIdentity = {
  celex: string;
  eli: string;
} & (
  | { kind: EuActKind; number: number; year: number }
  | { kind: "teu" | "tfeu" | "charter"; number: null; year: null }
);

/** Series identifiers are stable work keys; a stated edition is separate evidence. */
export const EU_PRIMARY_WORKS = {
  teu: {
    kind: "teu",
    celex: "12016M/TXT",
    eli: "http://data.europa.eu/eli/treaty/teu_2016/oj",
    number: null,
    year: null,
  },
  tfeu: {
    kind: "tfeu",
    celex: "12016E/TXT",
    eli: "http://data.europa.eu/eli/treaty/tfeu_2016/oj",
    number: null,
    year: null,
  },
  charter: {
    kind: "charter",
    celex: "12016P/TXT",
    eli: "http://data.europa.eu/eli/treaty/char_2016/oj",
    number: null,
    year: null,
  },
} as const satisfies Record<string, EuActIdentity>;

export const parseEuWorkIdentifier = (raw: string): EuActIdentity | null => {
  const identifier = normalizeEuLegalIdentifier(raw);
  if (identifier === null) {
    return null;
  }
  const primary = Object.values(EU_PRIMARY_WORKS).find(
    ({ celex }) => celex === identifier,
  );
  if (primary !== undefined) {
    return primary;
  }
  const match = /^3(?<year>\d{4})(?<kind>[LR])(?<number>\d{4})$/u.exec(
    identifier,
  );
  const year = match?.groups?.["year"];
  const number = match?.groups?.["number"];
  if (year === undefined || number === undefined) {
    return null;
  }
  const parsedYear = Number(year);
  const parsedNumber = Number(number);
  if (
    parsedYear < 1950 ||
    parsedYear > Temporal.Now.plainDateISO("UTC").year ||
    parsedNumber === 0
  ) {
    return null;
  }
  return actIdentity(
    match?.groups?.["kind"] === "L" ? "directive" : "regulation",
    parsedYear,
    parsedNumber,
  );
};

export const euProvisionSourceUrl = (
  workIdentifier: string,
  reference?: ProvisionReference,
): string | null => {
  const work = parseEuWorkIdentifier(workIdentifier);
  if (work === null) {
    return null;
  }
  const anchor =
    reference === undefined
      ? ""
      : `#art_${String(reference.section)}${reference.sectionSuffix ?? ""}`;
  return `https://eur-lex.europa.eu/legal-content/AUTO/?uri=CELEX:${encodeURIComponent(work.celex)}${anchor}`;
};

export type LocatedEuProvisionCitation = {
  act: EuActIdentity;
  appliedVersion: AppliedProvisionVersion;
  source: "number" | "alias";
  end: number;
  instrumentSpan: EuCitationSpan;
  evidenceSpan: EuCitationSpan;
  provisionSpan: EuCitationSpan;
  jurisdiction: "EU";
  reference: ProvisionReference;
  start: number;
};

type NumberedEuActIdentity = Extract<EuActIdentity, { number: number }>;

type EuActAlias = Extract<EuActIdentity, { kind: EuActKind }> & {
  patterns: readonly string[];
};

const actIdentity = (
  kind: EuActKind,
  year: number,
  number: number,
): Extract<EuActIdentity, { kind: EuActKind }> => {
  const { celexLetter, eliKind } = EU_ACT_KINDS[kind];
  return {
    celex: `3${String(year).padStart(4, "0")}${celexLetter}${String(number).padStart(4, "0")}`,
    eli: `http://data.europa.eu/eli/${eliKind}/${String(year)}/${String(number)}/oj`,
    kind,
    number,
    year,
  };
};

/** Closed aliases whose meaning is independent of the citing decision's language. */
export const EU_ACT_ALIASES = {
  gdpr: {
    ...actIdentity("regulation", 2016, 679),
    patterns: [
      String.raw`GDPR`,
      String.raw`RODO`,
      String.raw`obecn(?:é|e\u0301) nařízení o ochraně osobních údajů`,
    ],
  },
} as const satisfies Record<string, EuActAlias>;

type EuProvisionLabel = { example: string; pattern: string };

export const EU_PROVISION_ARTICLE_LABELS = [
  { example: "Article", pattern: "Article" },
  { example: "Art.", pattern: String.raw`Art\.?` },
  { example: "článek", pattern: "člán(?:ek|ok|ku|kem|kom)" },
  { example: "čl.", pattern: String.raw`čl\.?` },
  { example: "cikk", pattern: "cikk" },
  { example: "Artikel", pattern: "Artikel(?:s)?" },
] as const satisfies readonly EuProvisionLabel[];

const NUMBER_ABBREVIATION = "n.";

export const EU_PROVISION_PARAGRAPH_LABELS = [
  { example: "odst.", pattern: String.raw`odst\.?` },
  { example: "ods.", pattern: String.raw`ods\.?` },
  { example: "ust.", pattern: String.raw`ust\.?` },
  { example: "bekezdés", pattern: String.raw`bekezd(?:és)?` },
  { example: "paragraphe", pattern: "paragraphe" },
  { example: "paragraph", pattern: "paragraph" },
  { example: "para", pattern: String.raw`para\.?` },
  { example: "Abs.", pattern: String.raw`Abs\.?` },
  { example: NUMBER_ABBREVIATION, pattern: String.raw`n\.` },
] as const satisfies readonly EuProvisionLabel[];

export const EU_PROVISION_POINT_LABELS = [
  { example: "písm.", pattern: String.raw`písm\.?` },
  { example: "pism.", pattern: String.raw`pism\.?` },
  { example: "lit.", pattern: String.raw`lit\.?` },
  { example: "letter", pattern: "letters?" },
  { example: "point", pattern: "point" },
  { example: "lettre", pattern: "lettre" },
  { example: "Buchst.", pattern: String.raw`Buchst\.?` },
  { example: "Buchstabe", pattern: "Buchstab(?:e|en|ens)" },
  { example: "pont", pattern: "pont" },
  { example: "lett.", pattern: String.raw`lett\.?` },
] as const satisfies readonly EuProvisionLabel[];

const labelSource = (labels: readonly EuProvisionLabel[]): string =>
  String.raw`(?:${labels.map(({ pattern }) => pattern).join("|")})(?:(?<=\.)|(?!\p{L}))`;

// Finite gaps and a finite path window bound matching work on malformed input.
const WS = String.raw`\s{0,16}`;
const SPACE = String.raw`\s{1,16}`;
const HWS = String.raw`[\t\p{Zs}]{0,16}`;
const HSPACE = String.raw`[\t\p{Zs}]{1,16}`;
const PATH_WINDOW = 512;
const flexibleSpaces = (source: string, whitespace = SPACE): string =>
  source.replaceAll(" ", () => whitespace).replace(/’|\\u2019/gu, "[’']");
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
// The digits an article number and a paragraph or numbered point are read
// with: what an EU citation identity can hold, shared with the EU path.
const ARTICLE_NUMBER = String.raw`\d{1,${EU_ARTICLE_DIGITS}}`;
const SUBDIVISION_NUMBER = String.raw`\d{1,${EU_SUBDIVISION_DIGITS}}`;
const ARTICLE = String.raw`(?<![\p{L}\d])(?:${labelSource(EU_PROVISION_ARTICLE_LABELS)})${WS}(?<article>${ARTICLE_NUMBER}[a-zA-Z]?)${WORD_END}`;
const SEP = String.raw`(?:${WS},${WS}|${SPACE})`;
const PARAGRAPH = String.raw`(?:${WS}\(${WS}(?<parenParagraph>${SUBDIVISION_NUMBER})${WS}\)|${SEP}(?:${labelSource(EU_PROVISION_PARAGRAPH_LABELS)})${WS}(?<wordParagraph>${SUBDIVISION_NUMBER})${WORD_END})?`;
const LETTER_LABEL = labelSource(EU_PROVISION_POINT_LABELS);
const NUMERIC_LABEL = String.raw`(?:point|pkt\.?|bod(?:u)?|Nr\.?|numero|numéro)`;
const POINT = String.raw`(?:${WS}\(${WS}(?<parenthesizedPoint>[a-z])${WS}\)|${SEP}(?:(?:${LETTER_LABEL})${WS}(?<point>[a-z])(?:\)|${WORD_END})|${NUMERIC_LABEL}${SPACE}(?<numericPoint>${SUBDIVISION_NUMBER})${WORD_END}|(?<barePoint>[a-z])\)))?`;
const REFERENCE = String.raw`${ARTICLE}${PARAGRAPH}${POINT}`;
const HUNGARIAN_REFERENCE = String.raw`(?<![\p{L}\d])(?<article>${ARTICLE_NUMBER}[a-zA-Z]?)\.${WS}cikk(?:ének|e|ét|ben)?${WORD_END}(?:${SPACE}\(${WS}(?<parenParagraph>${SUBDIVISION_NUMBER})${WS}\)${SPACE}bekezd(?:és(?:ének|ében|ét|e)?|\.)?${WORD_END})?(?:${SPACE}(?<point>[a-z])\)${SPACE}pont(?:jának|jában|ját|ja|ban)?${WORD_END})?`;
const PREPOSITION = String.raw`(?:(?:of(?:${SPACE}the)?|de(?:${SPACE}la)?|du|der|des|del|della|dello)${SPACE}|(?:dell|de${SPACE}l)[’']${WS})`;
// A comma may introduce a preposition, never an independent instrument clause.
const LINK = String.raw`(?:${WS}(?:${PREPOSITION})?|${WS},${WS}${PREPOSITION})`;
const YEAR_NUMBER = String.raw`(?<first>\d{1,4})${HWS}\/${HWS}(?<second>\d{1,4})(?!\d)`;
const EU_MARKER_SOURCE = String.raw`(?:EU|EÚ|UE|EG|EC|ES|CE|WE|EK|EEC|EHS|EWG|EGK)${WORD_END}`;
const NUMBER_LABEL = String.raw`(?:No\.?|Nr\.?|č\.?|c\.|n\.)`;

export type EuCitationSpan = { start: number; end: number };
export type EuCitationOptions = {
  citedOn?: string | null;
};
export type EuBindingEvidence = "eu-marker" | "eu-issuer" | "closed-alias";
export type EuCitationUnboundReason =
  | "missing-eu-evidence"
  | "ambiguous-numbering"
  | "invalid-numbering"
  | "unsupported-path"
  | "conflicting-instruments"
  | "contradictory-collection"
  | "contradictory-alias-title";
export type LocatedEuInstrumentReference = EuCitationSpan & {
  act: EuActIdentity;
  source: LocatedEuProvisionCitation["source"];
  evidence: EuBindingEvidence;
  evidenceSpan: EuCitationSpan;
  appliedVersion: AppliedProvisionVersion;
};
export type EuInstrumentReferenceAnalysis =
  | ({ status: "resolved" } & LocatedEuInstrumentReference)
  | ({
      status: "unbound";
      reason: EuCitationUnboundReason;
      source: LocatedEuProvisionCitation["source"];
    } & EuCitationSpan);
export type EuProvisionCitationAnalysis =
  | ({ status: "resolved" } & LocatedEuProvisionCitation)
  | ({
      status: "unbound";
      reason: EuCitationUnboundReason;
      instrumentSpan: EuCitationSpan;
      provisionSpan: EuCitationSpan;
    } & EuCitationSpan);

type IdentityOutcome =
  | { status: "resolved"; act: EuActIdentity }
  | { status: "unbound"; reason: "ambiguous-numbering" | "invalid-numbering" };
const normalizeYear = (raw: string): number => {
  const year = Number(raw);
  if (raw.length === 4) {
    return year;
  }
  return year >= 50 ? 1900 + year : 2000 + year;
};

const numberedActCandidates = (
  kind: EuActKind,
  groups: Record<string, string | undefined>,
  maxYear: number,
): NumberedEuActIdentity[] => {
  const first = groups["first"];
  const second = groups["second"];
  if (first === undefined || second === undefined) {
    return [];
  }
  const candidates: NumberedEuActIdentity[] = [];
  for (const order of ["year-number", "number-year"] as const) {
    const rawYear = order === "year-number" ? first : second;
    const rawNumber = order === "year-number" ? second : first;
    const year = normalizeYear(rawYear);
    const number = Number(rawNumber);
    if (
      (rawYear.length !== 2 && rawYear.length !== 4) ||
      year < 1950 ||
      year > maxYear ||
      number < 1
    ) {
      continue;
    }
    const era = year >= 2015 ? "from2015" : "before2015";
    if (
      ACT_NUMBER_ORDERS[kind][era] !== order ||
      (era === "from2015" && rawYear.length !== 4)
    ) {
      continue;
    }
    candidates.push(actIdentity(kind, year, number));
  }
  return candidates;
};

const numberedActIdentity = (
  kind: EuActKind,
  groups: Record<string, string | undefined>,
  maxYear: number,
): IdentityOutcome => {
  const marker =
    groups["markerBefore"] ?? groups["markerAfter"] ?? groups["markerSuffix"];
  const legacyMarker =
    (marker !== undefined && !/^(?:EU|EÚ|UE)$/iu.test(marker)) ||
    [groups["issuerBefore"], groups["issuerAfter"], groups["issuerPost"]].some(
      (issuer) => issuer !== undefined && LEGACY_EU_ISSUER.test(issuer),
    );
  const first = groups["first"] ?? "";
  const second = groups["second"] ?? "";
  const rawCandidates = numberedActCandidates(kind, groups, maxYear);
  const firstYear = normalizeYear(first);
  if (
    kind === "regulation" &&
    !legacyMarker &&
    first.length === 4 &&
    firstYear >= 1950 &&
    firstYear < 2015 &&
    firstYear <= maxYear &&
    rawCandidates.some((act) => act.year < 2015)
  ) {
    // Era rejection of year/number is not evidence for the reverse reading.
    return { status: "unbound", reason: "ambiguous-numbering" };
  }
  const candidates = rawCandidates.filter((act) => {
    if (act.year >= 2015 && legacyMarker) {
      return false;
    }
    // Without legacy evidence, a sole plausible four-digit first component
    // is year evidence; a label cannot rescue it as an older act's number.
    return !(
      kind === "regulation" &&
      act.year < 2015 &&
      first.length === 4 &&
      second.length !== 4 &&
      firstYear >= 1950 &&
      !legacyMarker
    );
  });
  const act = candidates.at(0);
  return candidates.length === 1 && act !== undefined
    ? { status: "resolved", act }
    : {
        status: "unbound",
        reason:
          candidates.length > 1 ? "ambiguous-numbering" : "invalid-numbering",
      };
};

const referenceFrom = (
  groups: Record<string, string | undefined>,
): ProvisionReference | null => {
  const matched = /^(?<number>\d+)(?<suffix>[a-zA-Z]?)$/u.exec(
    groups["article"] ?? "",
  );
  const number = matched?.groups?.["number"];
  if (number === undefined || Number(number) < 1) {
    return null;
  }
  return {
    letter:
      groups["parenthesizedPoint"]?.toLowerCase() ??
      groups["point"]?.toLowerCase() ??
      groups["barePoint"]?.toLowerCase() ??
      null,
    openEnded: false,
    point: groups["numericPoint"] ?? null,
    section: Number(number),
    sectionSuffix: matched?.groups?.["suffix"]?.toLowerCase() || null,
    sentence: null,
    subsection: groups["parenParagraph"] ?? groups["wordParagraph"] ?? null,
    unit: "article",
  };
};

const CHARTER_TITLE_PROFILES = [
  {
    title: "Charter of Fundamental Rights",
    qualification: "of the European Union",
  },
  { title: "Listin(?:a|y) základních práv", qualification: "Evropské unie" },
  { title: "Chart(?:a|y) základných práv", qualification: "Európskej únie" },
  {
    title: "Kart(?:a|y) praw podstawowych",
    qualification: "Unii Europejskiej",
  },
  { title: "Charta der Grundrechte", qualification: "der Europäischen Union" },
  {
    title: "Charte des droits fondamentaux",
    qualification: "de l’Union européenne",
  },
  {
    title: "Carta dei diritti fondamentali",
    qualification: "dell’Unione europea",
  },
] as const;
const CHARTER_TITLE_SOURCE = CHARTER_TITLE_PROFILES.map(
  ({ title }) => title,
).join("|");
const ADJACENT_EU = String.raw`(?:EU|EÚ|UE)`;
const QUALIFIED_CHARTER_NAME = [
  ...CHARTER_TITLE_PROFILES.map(
    ({ title, qualification }) => `${title} ${qualification}`,
  ),
  String.raw`Európai Unió Alapjogi Chartája`,
  String.raw`${ADJACENT_EU}(?:${SPACE}|${WS}[-–]${WS})(?:${CHARTER_TITLE_SOURCE}|GRCh)`,
  String.raw`(?:${CHARTER_TITLE_SOURCE}|GRCh)${SPACE}(?:\(${WS}${ADJACENT_EU}${WS}\)|${ADJACENT_EU})`,
].join("|");

const PRIMARY_ALIASES = {
  teu: String.raw`(?:TEU|SEU|ZEÚ|EUV|EUSZ|TUE|Treaty on European Union|Smlouvy o Evropské unii|Zmluvy o Európskej únii|Traktatu o Unii Europejskiej|Vertrag(?:s)? über die Europäische Union|traité sur l’Union européenne)`,
  tfeu: String.raw`(?:TFEU|SFEU|ZFEÚ|AEUV|EUMSZ|TFUE|Treaty on the Functioning of the European Union|Smlouvy o fungování Evropské unie|Zmluvy o fungovaní Európskej únie|Traktatu o funkcjonowaniu Unii Europejskiej|Vertrag(?:s)? über die Arbeitsweise der Europäischen Union|traité sur le fonctionnement de l’Union européenne)`,
  charter: String.raw`(?:${QUALIFIED_CHARTER_NAME})`,
} as const satisfies Record<keyof typeof EU_PRIMARY_WORKS, string>;

type InstrumentRule =
  | { source: "number"; kind: EuActKind; pattern: RegExp }
  | { source: "alias"; act: EuActIdentity; pattern: RegExp };

const ANY_INSTRUMENT_NOUN = String.raw`(?:${Object.values(
  EU_INSTRUMENT_LANGUAGE_PROFILES,
)
  .flatMap((profile) => [profile.directive, profile.regulation])
  .join("|")})${WORD_END}`;
const LEGACY_EU_ISSUER = new RegExp(
  String.raw`(?:Evropských${HSPACE}společenství|Európskych${HSPACE}spoločenstiev|Wspólnot${HSPACE}Europejskich|European${HSPACE}Communities|Europäischen${HSPACE}Gemeinschaften|Communautés${HSPACE}européennes|Comunità${HSPACE}europee|Európai${HSPACE}Közösségek)`,
  "iu",
);
const QUALIFIED_EU_ISSUER = new RegExp(
  String.raw`^(?:${Object.values(EU_INSTRUMENT_LANGUAGE_PROFILES)
    .map((profile) => flexibleSpaces(profile.euIssuer, HSPACE))
    .join("|")})$`,
  "iu",
);
const POST_ISSUER_FOLLOWER = String.raw`(?:$|[,;:.()!?]|(?:of|vom|du|ze?|dne|del|de|z${HSPACE}dnia)${HSPACE}\d)`;
const POST_ISSUER_END = new RegExp(
  String.raw`^${HWS}${POST_ISSUER_FOLLOWER}`,
  "iu",
);

const numberedInstrumentRules = (kind: EuActKind): InstrumentRule[] => {
  const rules = Object.values(EU_INSTRUMENT_LANGUAGE_PROFILES).map(
    (profile) => {
      const issuer = flexibleSpaces(
        `(?:${profile.euIssuer}|${profile.issuer})`,
        HSPACE,
      );
      const markerBefore = String.raw`\(${HWS}(?<markerBefore>${EU_MARKER_SOURCE})${HWS}\)`;
      const markerAfter = String.raw`\(${HWS}(?<markerAfter>${EU_MARKER_SOURCE})${HWS}\)`;
      const pattern = String.raw`(?<!\p{L})(?:(?<issuerBefore>${issuer})${HSPACE})?${profile[kind]}${WORD_END}(?:${HWS}${markerBefore})?(?:${HSPACE}(?<issuerAfter>${issuer})${WORD_END})?(?:${HWS}${markerAfter})?(?:${HWS}${NUMBER_LABEL})?${HWS}${YEAR_NUMBER}(?:${HWS}\/${HWS}(?<markerSuffix>${EU_MARKER_SOURCE}))?${WORD_END}(?!/)(?:${HSPACE}(?<issuerPost>${issuer})${WORD_END}(?!${SPACE}${ANY_INSTRUMENT_NOUN})(?=${HWS}${POST_ISSUER_FOLLOWER}))?`;
      return {
        source: "number",
        kind,
        pattern: new RegExp(pattern, "dgiu"),
      } as const;
    },
  );
  return [
    ...rules,
    {
      source: "number",
      kind,
      pattern: new RegExp(
        String.raw`(?<![\p{L}\d])(?:\(${HWS}(?<markerBefore>${EU_MARKER_SOURCE})${HWS}\)${HWS})?${YEAR_NUMBER}${HWS}\/${HWS}(?<markerSuffix>${EU_MARKER_SOURCE})${HSPACE}${EU_INSTRUMENT_LANGUAGE_PROFILES.hu[kind]}${WORD_END}`,
        "dgiu",
      ),
    },
    {
      source: "number",
      kind,
      pattern: new RegExp(
        String.raw`(?<![\p{L}\d])\(${HWS}(?<markerBefore>${EU_MARKER_SOURCE})${HWS}\)${HWS}${YEAR_NUMBER}${HSPACE}${EU_INSTRUMENT_LANGUAGE_PROFILES.hu[kind]}${WORD_END}`,
        "dgiu",
      ),
    },
  ];
};
const CHARTER_TITLE_CONTINUATION = new RegExp(
  String.raw`^${SPACE}(?:and|a|et|und|e|és|i)${SPACE}(?:[\p{L}]{1,24}${SPACE}){0,3}(?:freedoms|svobod\p{L}{0,8}|slobôd|libertés|Grundfreiheiten|libertà|szabadság\p{L}{0,16}|wolności)${WORD_END}`,
  "iu",
);
const UK_GDPR_QUALIFIER = new RegExp(
  String.raw`(?<!\p{L})(?:UK|United${SPACE}Kingdom)(?:[’']s)?[\s–—-]{1,512}$`,
  "iu",
);

const UK_GDPR_SUFFIX = new RegExp(
  String.raw`^${WS}(?:\(${WS}(?:UK|United${SPACE}Kingdom)${WS}\)|[\s–—-]{1,512}(?:UK|United${SPACE}Kingdom)${WORD_END})`,
  "iu",
);
const INSTRUMENT_RULES: readonly InstrumentRule[] = [
  ...numberedInstrumentRules("directive"),
  ...numberedInstrumentRules("regulation"),
  ...Object.values(EU_ACT_ALIASES).map((alias) => ({
    source: "alias" as const,
    act: actIdentity(alias.kind, alias.year, alias.number),
    pattern: new RegExp(
      String.raw`(?<!\p{L})(?:${alias.patterns.map((pattern) => flexibleSpaces(pattern)).join("|")})${WORD_END}`,
      "dgiu",
    ),
  })),
  ...Object.values(EU_PRIMARY_WORKS).map((act) => ({
    source: "alias" as const,
    act,
    pattern: new RegExp(
      String.raw`(?<!\p{L})${flexibleSpaces(PRIMARY_ALIASES[act.kind])}${WORD_END}(?:${SPACE}\((?<edition>2008|2010|2012|2016)\))?`,
      "dgiu",
    ),
  })),
];
const citingYear = ({ citedOn }: EuCitationOptions): number => {
  const currentYear = Temporal.Now.plainDateISO("UTC").year;
  return citedOn === null || citedOn === undefined
    ? currentYear
    : Math.min(currentYear, Number(citedOn.slice(0, 4)));
};
const versionFrom = (
  groups: Record<string, string | undefined>,
  act: EuActIdentity,
  span: EuCitationSpan,
): AppliedProvisionVersion => {
  const edition = groups["edition"];
  if (edition === undefined || act.number !== null) {
    return { type: "not_stated" };
  }
  const letter = { teu: "M", tfeu: "E", charter: "P" } as const;
  return {
    type: "stated_version",
    amendmentWorkIdentifier: `1${edition}${letter[act.kind]}/TXT`,
    evidence: { ...span, kind: "stated_version" },
  };
};

const bindingEvidence = (
  rule: InstrumentRule,
  match: RegExpExecArray,
  text: string,
): EuBindingEvidence | null => {
  if (rule.source === "alias") {
    return "closed-alias";
  }
  const groups = match.groups ?? {};
  if (
    groups["markerBefore"] !== undefined ||
    groups["markerAfter"] !== undefined ||
    groups["markerSuffix"] !== undefined
  ) {
    return "eu-marker";
  }
  for (const name of ["issuerBefore", "issuerAfter", "issuerPost"]) {
    const issuer = groups[name];
    if (issuer === undefined || !QUALIFIED_EU_ISSUER.test(issuer)) {
      continue;
    }
    const coordinates = match.indices?.groups?.[name];
    if (coordinates === undefined) {
      panic("EU issuer matcher did not retain evidence coordinates");
    }
    if (
      coordinates[0] < match.index ||
      coordinates[1] > match.index + match[0].length ||
      /[\r\n\u2028\u2029]/u.test(issuer)
    ) {
      panic("EU issuer evidence escaped its instrument span");
    }
    if (
      name === "issuerPost" &&
      !POST_ISSUER_END.test(
        text.slice(coordinates[1], coordinates[1] + PATH_WINDOW),
      )
    ) {
      continue;
    }
    return "eu-issuer";
  }
  return null;
};

/** Inspect explicit mentions; missing EU evidence and numbering ambiguity stay typed. */
export const inspectEuInstrumentReferences = (
  text: string,
  options: EuCitationOptions = {},
): EuInstrumentReferenceAnalysis[] => {
  const maxYear = citingYear(options);
  if (!Number.isInteger(maxYear) || maxYear < 1950) {
    return [];
  }
  const found: EuInstrumentReferenceAnalysis[] = [];
  for (const rule of INSTRUMENT_RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const span = { start: match.index, end: match.index + match[0].length };
      const groups = match.groups ?? {};
      const evidence = bindingEvidence(rule, match, text);
      if (
        rule.source === "alias" &&
        (hasInstrumentActTitleContinuation(
          text.slice(span.end, span.end + PATH_WINDOW),
        ) ||
          (rule.act.kind === "charter" &&
            CHARTER_TITLE_CONTINUATION.test(
              text.slice(span.end, span.end + PATH_WINDOW),
            )) ||
          (rule.act.celex === EU_ACT_ALIASES.gdpr.celex &&
            (UK_GDPR_QUALIFIER.test(
              text.slice(Math.max(0, span.start - PATH_WINDOW), span.start),
            ) ||
              UK_GDPR_SUFFIX.test(
                text.slice(span.end, span.end + PATH_WINDOW),
              ))))
      ) {
        found.push({
          ...span,
          source: rule.source,
          status: "unbound",
          reason: "contradictory-alias-title",
        });
        continue;
      }
      if (
        CONTRADICTORY_COLLECTION.test(
          text.slice(span.end, span.end + PATH_WINDOW),
        )
      ) {
        found.push({
          ...span,
          source: rule.source,
          status: "unbound",
          reason: "contradictory-collection",
        });
        continue;
      }
      if (evidence === null) {
        found.push({
          ...span,
          source: rule.source,
          status: "unbound",
          reason: "missing-eu-evidence",
        });
        continue;
      }
      const identity =
        rule.source === "number"
          ? numberedActIdentity(rule.kind, groups, maxYear)
          : ({ status: "resolved", act: rule.act } as const);
      if (identity.status === "unbound") {
        found.push({ ...span, source: rule.source, ...identity });
        continue;
      }
      if (
        Number(groups["edition"] ?? 0) > maxYear ||
        (identity.act.year !== null && identity.act.year > maxYear)
      ) {
        continue;
      }
      found.push({
        ...span,
        source: rule.source,
        status: "resolved",
        act: identity.act,
        evidence,
        evidenceSpan: span,
        appliedVersion: versionFrom(groups, identity.act, span),
      });
    }
  }
  const deduplicated: EuInstrumentReferenceAnalysis[] = [];
  const ends = new Map<string, number>();
  let resolvedEnd = -1;
  for (const item of found.toSorted((a, b) => {
    const position = a.start - b.start || b.end - a.end;
    if (position !== 0) {
      return position;
    }
    if (a.status === b.status) {
      return 0;
    }
    return a.status === "resolved" ? -1 : 1;
  })) {
    if (item.status === "unbound" && resolvedEnd >= item.end) {
      continue;
    }
    if (item.status === "resolved") {
      resolvedEnd = Math.max(resolvedEnd, item.end);
    }
    const key = item.status === "resolved" ? item.act.celex : item.reason;
    if ((ends.get(key) ?? -1) >= item.end) {
      continue;
    }
    ends.set(key, item.end);
    deduplicated.push(item);
  }
  return deduplicated;
};

export const locateEuInstrumentReferences = (
  text: string,
  options: EuCitationOptions = {},
): LocatedEuInstrumentReference[] =>
  inspectEuInstrumentReferences(text, options).flatMap((item) =>
    item.status === "resolved"
      ? [
          {
            start: item.start,
            end: item.end,
            act: item.act,
            source: item.source,
            evidence: item.evidence,
            evidenceSpan: item.evidenceSpan,
            appliedVersion: item.appliedVersion,
          },
        ]
      : [],
  );

const REFERENCE_PATTERNS = [REFERENCE, HUNGARIAN_REFERENCE].map(
  (pattern) => new RegExp(`^(?:${pattern})$`, "iu"),
);
export const parseEuProvisionReference = (
  raw: string,
): ProvisionReference | null => {
  for (const pattern of REFERENCE_PATTERNS) {
    const match = pattern.exec(raw.trim());
    if (match !== null) {
      return referenceFrom(match.groups ?? {});
    }
  }
  return null;
};
const BEFORE_PATHS = [REFERENCE, HUNGARIAN_REFERENCE].map(
  (pattern) => new RegExp(String.raw`(?<provision>${pattern})${LINK}$`, "diu"),
);
const AFTER_PATH = new RegExp(
  String.raw`^${SPACE}(?<provision>${HUNGARIAN_REFERENCE})`,
  "diu",
);
// Instrument-first paths end at a clause delimiter, not at an arbitrary word.
const HUNGARIAN_PATH_END = new RegExp(
  String.raw`^${WS}(?:$|[);:.!?]|(?:,${WS})?(?:szerint|alapján|értelmében|alkalmazásában|amely(?:nek|et|ben)?)${WORD_END})`,
  "iu",
);
const PRE_ARTICLE_SUBUNIT_LABELS: readonly EuProvisionLabel[] = [
  ...EU_PROVISION_PARAGRAPH_LABELS.filter(
    ({ example }) => example !== NUMBER_ABBREVIATION,
  ),
  // `n. 3 dell'articolo 5`; without its value `N.` is a person's initial.
  {
    example: NUMBER_ABBREVIATION,
    pattern: String.raw`n\.(?=${WS}(?:[(\[{/]{0,2}(?:\d|(?:[a-z]|[ivx]{2,6})[)\]}/])|[ivx]{2,6}(?!\p{L})|[a-z]${SPACE}of(?!\p{L})))`,
  },
  ...EU_PROVISION_POINT_LABELS,
  { example: "numeric point", pattern: NUMERIC_LABEL },
  { example: "paragraphs", pattern: "paragraphs?|paragraphes?|alinéas?" },
  {
    example: "subparagraph",
    pattern: String.raw`subparagraphs?|Unterabs(?:atz|ätze)\p{L}{0,8}`,
  },
  { example: "sentence", pattern: "sentences?|S(?:atz|ätze)" },
  {
    example: "paragraph word",
    pattern: String.raw`Abs(?:atz|ätze)\p{L}{0,8}|odstav\p{L}{1,12}|akapit\p{L}{0,12}|comm(?:a|i)`,
  },
  {
    example: "subparagraph word",
    pattern: String.raw`pododstav\p{L}{1,12}|albekezd\p{L}{0,24}`,
  },
  {
    example: "sentence word",
    pattern: String.raw`vět\p{L}{0,12}|vet\p{L}{0,12}|zdani\p{L}{1,12}|mondat\p{L}{0,24}`,
  },
  {
    example: "letter word",
    pattern: String.raw`písmen\p{L}{0,12}|pismen\p{L}{0,12}|liter\p{L}{0,8}|lettres?|letter(?:a|e)|Buchstab\p{L}{1,8}`,
  },
  {
    example: "paragraph inflection",
    pattern: String.raw`paragraph\p{L}{0,8}|paragraf\p{L}{0,8}|odsek\p{L}{0,10}|ustęp\p{L}{0,10}|bekezd\p{L}{0,24}|alinéa\p{L}{0,8}`,
  },
  {
    example: "point inflection",
    pattern: String.raw`bod\p{L}{0,8}|punkt\p{L}{0,10}|pont\p{L}{0,24}|alpont\p{L}{0,24}|Ziffer\p{L}{0,8}|Nummer\p{L}{0,8}|numbers?|čísl\p{L}{0,10}|čisl\p{L}{0,10}`,
  },
  {
    example: "sentence variants",
    pattern: String.raw`Halbsatz\p{L}{0,8}|Spiegelstrich\p{L}{0,8}|phrases?|period\p{L}{1,8}`,
  },
  {
    example: "other unit",
    pattern:
      "points?|subpoints?|clauses?|subclauses?|subsections?|sections?|items?|indents?|recitals?|annex(?:es)?|appendi(?:x|ces)|allegat(?:o|i)",
  },
];
const QUALIFIER_VALUE = String.raw`(?:[\(\[\{/]{1,2}(?:\p{L}{1,32}|\d{1,8})[)\]}/.]{1,2}|(?:\d{1,8}|[a-z]|[ivxlcdm]{1,8})[)./]{1,2}|\d{1,8}|\p{L}{1,32}(?:-\p{L}{1,16})?)`;
const PRE_ARTICLE_QUALIFIER = new RegExp(
  String.raw`(?<!\p{L})${labelSource(PRE_ARTICLE_SUBUNIT_LABELS)}(?:${WS}${QUALIFIER_VALUE}(?:${SPACE}${QUALIFIER_VALUE}){0,5})?(?:${WS},${WS})?(?:${WS}(?:of|in|within|du|de|der|des|von|del|della|dell|dans|w|v|ve)(?:${SPACE}(?:the|la|l))?[’']?)?${WS}$`,
  "iu",
);

const PRE_ARTICLE_UNIT_WORD = new RegExp(
  String.raw`(?<!\p{L})${labelSource(PRE_ARTICLE_SUBUNIT_LABELS)}`,
  "giu",
);
const PRE_ARTICLE_OWNERSHIP = new RegExp(
  String.raw`(?<!\p{L})(?:of|in|within|du|de|der|des|von|del|della|dell|dans|w|v|ve)(?:${SPACE}(?:the|la|l))?[’']?${WS}$`,
  "iu",
);
const UNIT_CLAUSE_BOUNDARY = /[;:!?\r\n\u2028\u2029]|\p{L}{2,32}\.(?=\s|$)/gu;
const COORDINATED_ARTICLE_SUFFIX = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:and|or|oraz|a|i|et|und|e|és)${SPACE}(?:(?:of|in|v|ve|w|du|de|der|des|von|del|della|a|az|the)${WS})?$`,
  "iu",
);
const PREVIOUS_ARTICLE_MARKER = new RegExp(
  String.raw`(?<![\p{L}\d])(?:(?:${labelSource(EU_PROVISION_ARTICLE_LABELS)}|artykuł\p{L}{0,8})${WS}${ARTICLE_NUMBER}[a-z]?${WORD_END}|${ARTICLE_NUMBER}[a-z]?\.${WS}cikk\p{L}{0,12}${WORD_END})`,
  "giu",
);
const UNIT_LABEL_AT_END = new RegExp(
  String.raw`(?<!\p{L})${labelSource(PRE_ARTICLE_SUBUNIT_LABELS)}${WS}$`,
  "iu",
);
const REFERENCE_LABEL_WORD = new RegExp(
  String.raw`(?<!\p{L})${labelSource([...EU_PROVISION_ARTICLE_LABELS, ...PRE_ARTICLE_SUBUNIT_LABELS])}`,
  "giu",
);
const qualifierScope = (leading: string): string => {
  const coordination = COORDINATED_ARTICLE_SUFFIX.exec(leading);
  if (coordination === null) {
    return leading;
  }
  const prior = leading.slice(0, coordination.index);
  // A letter designator such as “i” must not masquerade as a conjunction.
  if (
    /^(?:a|i|e)(?=\s|$)/iu.test(coordination[0]) &&
    UNIT_LABEL_AT_END.test(prior)
  ) {
    return leading;
  }
  const allArticles = [...prior.matchAll(PREVIOUS_ARTICLE_MARKER)];
  const labelEnds = new Set(
    [...prior.matchAll(REFERENCE_LABEL_WORD)].map(
      (match) => match.index + match[0].length,
    ),
  );
  const ordinalEnds = new Set(
    allArticles
      .filter((match) => /^\d/u.test(match[0]))
      .map((match) => match.index + match[0].indexOf(".") + 1),
  );
  let boundary = 0;
  for (const match of prior.matchAll(/[;:!?\r\n\u2028\u2029]|\.(?=\s|$)/gu)) {
    const end = match.index + match[0].length;
    if (match[0] !== "." || (!labelEnds.has(end) && !ordinalEnds.has(end))) {
      boundary = end;
    }
  }
  const articles = allArticles.filter((match) => match.index >= boundary);
  if (articles.length === 0) {
    return leading;
  }
  let previousEnd = boundary;
  for (const [index, article] of articles.entries()) {
    const between = prior.slice(previousEnd, article.index);
    // A preposed qualifier can apply to the entire coordinated article group.
    if (
      (index === 0 || PRE_ARTICLE_OWNERSHIP.test(between)) &&
      unscopedPreArticleQualifier(between)
    ) {
      return leading;
    }
    previousEnd = article.index + article[0].length;
  }
  return "";
};
const unscopedPreArticleQualifier = (leading: string): boolean => {
  if (PRE_ARTICLE_QUALIFIER.test(leading)) {
    return true;
  }
  const ownership = PRE_ARTICLE_OWNERSHIP.exec(leading);
  if (ownership === null) {
    return false;
  }
  // An explicit ownership connector still qualifies unknown designators.
  const context = leading.slice(0, ownership.index);
  let boundary = 0;
  for (const match of context.matchAll(UNIT_CLAUSE_BOUNDARY)) {
    if (!/^[ivxlcdm]{1,8}\.$/iu.test(match[0])) {
      boundary = match.index + match[0].length;
    }
  }
  return [...context.matchAll(PRE_ARTICLE_UNIT_WORD)].some(
    (match) => match.index + match[0].length >= boundary,
  );
};

const hasPreArticleQualifier = (leading: string): boolean =>
  unscopedPreArticleQualifier(qualifierScope(leading));

const CONTRADICTORY_COLLECTION = new RegExp(
  String.raw`^${SPACE}(?:\(${WS})?(?:Sb(?:\.|írky${SPACE}zákonů)?|Zb\.?|Zbierky${SPACE}zákonov|Z\.?${WS}z\.|Dz\.?${SPACE}U\.?|Coll\.)${WORD_END}`,
  "iu",
);

type EuCitationProjectionOptions = {
  instrument: EuInstrumentReferenceAnalysis;
  match: RegExpExecArray;
  offset: number;
  trailing: string;
  leading: string;
};
const citationFor = ({
  instrument,
  match,
  offset,
  trailing,
  leading,
}: EuCitationProjectionOptions): EuProvisionCitationAnalysis => {
  const indices = match.indices?.groups?.["provision"];
  if (indices === undefined) {
    panic("EU provision matcher did not retain path coordinates");
  }
  const provisionSpan = {
    start: offset + indices[0],
    end: offset + indices[1],
  };
  const instrumentSpan = { start: instrument.start, end: instrument.end };
  const span = {
    start: Math.min(provisionSpan.start, instrument.start),
    end: Math.max(provisionSpan.end, instrument.end),
  };
  const reference = referenceFrom(match.groups ?? {});
  if (
    reference === null ||
    hasPreArticleQualifier(leading) ||
    (trailing !== "" && !HUNGARIAN_PATH_END.test(trailing))
  ) {
    return {
      ...span,
      status: "unbound",
      reason: "unsupported-path",
      instrumentSpan,
      provisionSpan,
    };
  }
  if (instrument.status === "unbound") {
    return {
      ...span,
      status: "unbound",
      reason: instrument.reason,
      instrumentSpan,
      provisionSpan,
    };
  }
  const appliedVersion =
    instrument.appliedVersion.type === "stated_version"
      ? {
          ...instrument.appliedVersion,
          evidence: { ...span, kind: "stated_version" as const },
        }
      : instrument.appliedVersion;
  return {
    ...span,
    status: "resolved",
    act: instrument.act,
    source: instrument.source,
    appliedVersion,
    reference,
    instrumentSpan,
    evidenceSpan: instrument.evidenceSpan,
    provisionSpan,
    jurisdiction: "EU",
  };
};

/** Each instrument scans at most two finite windows; overlap groups use a sorted sweep. */
export const inspectEuProvisionCitations = (
  text: string,
  options: EuCitationOptions = {},
): EuProvisionCitationAnalysis[] => {
  const found: EuProvisionCitationAnalysis[] = [];
  for (const instrument of inspectEuInstrumentReferences(text, options)) {
    const start = Math.max(0, instrument.start - PATH_WINDOW);
    const before = text.slice(start, instrument.start);
    for (const pattern of BEFORE_PATHS) {
      const match = pattern.exec(before);
      if (match !== null) {
        found.push(
          citationFor({
            instrument,
            match,
            offset: start,
            trailing: "",
            leading: before.slice(0, match.index),
          }),
        );
      }
    }
    const after = text.slice(instrument.end, instrument.end + PATH_WINDOW);
    const match = AFTER_PATH.exec(after);
    if (match !== null) {
      found.push(
        citationFor({
          instrument,
          match,
          offset: instrument.end,
          trailing: after.slice(match[0].length),
          leading: "",
        }),
      );
    }
  }
  const sorted = found.toSorted(
    (a, b) =>
      a.provisionSpan.start - b.provisionSpan.start ||
      b.provisionSpan.end - a.provisionSpan.end,
  );
  const result: EuProvisionCitationAnalysis[] = [];
  let at = 0;
  while (at < sorted.length) {
    let end = at + 1;
    const first = sorted.at(at);
    if (first === undefined) {
      panic("EU provision sweep lost its first occurrence");
    }
    let groupEnd = first.provisionSpan.end;
    const identities = new Set<string>();
    while (end < sorted.length) {
      const next = sorted.at(end);
      if (next === undefined) {
        panic("EU provision sweep lost its next occurrence");
      }
      if (next.provisionSpan.start >= groupEnd) {
        break;
      }
      groupEnd = Math.max(groupEnd, next.provisionSpan.end);
      end++;
    }
    const group = sorted.slice(at, end);
    for (const item of group) {
      if (item.status === "resolved") {
        identities.add(item.act.celex);
      }
    }
    const refusal = group.find((item) => item.status === "unbound");
    let reason: EuCitationUnboundReason | null = null;
    if (identities.size > 1) {
      reason = "conflicting-instruments";
    } else if (refusal?.status === "unbound") {
      reason = refusal.reason;
    }
    const seen = new Set<string>();
    for (const item of group) {
      const key = JSON.stringify([
        item.provisionSpan,
        item.instrumentSpan,
        item.status,
        item.status === "resolved" ? item.act.celex : item.reason,
      ]);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      result.push(
        reason !== null
          ? {
              start: item.start,
              end: item.end,
              status: "unbound",
              reason,
              provisionSpan: item.provisionSpan,
              instrumentSpan: item.instrumentSpan,
            }
          : item,
      );
    }
    at = end;
  }
  return result.toSorted((a, b) => a.start - b.start);
};
export const locateEuProvisionCitations = (
  text: string,
  options: EuCitationOptions = {},
): LocatedEuProvisionCitation[] =>
  inspectEuProvisionCitations(text, options).flatMap((item) =>
    item.status === "resolved"
      ? [
          {
            start: item.start,
            end: item.end,
            act: item.act,
            source: item.source,
            appliedVersion: item.appliedVersion,
            reference: item.reference,
            instrumentSpan: item.instrumentSpan,
            evidenceSpan: item.evidenceSpan,
            provisionSpan: item.provisionSpan,
            jurisdiction: item.jurisdiction,
          },
        ]
      : [],
  );

const EU_ANCHOR_SEPARATOR = EU_CITATION_ANCHORS.segmentSeparator;
const EU_ANCHOR_STEP = regExpEscape(EU_ANCHOR_SEPARATOR);
const EU_PROVISION_ANCHOR = new RegExp(
  String.raw`^art_(?<article>[1-9]\d*[a-z]?)(?:${EU_ANCHOR_STEP}par_(?<wordParagraph>[1-9]\d*))?(?:${EU_ANCHOR_STEP}pt_(?<point>[a-z]))?(?:${EU_ANCHOR_STEP}num_(?<numericPoint>[1-9]\d*))?$`,
  "u",
);

/** Stable citation identity; publisher links deliberately stop at the article. */
export const euProvisionAnchor = (reference: ProvisionReference): string => {
  const parts = [
    `art_${String(reference.section)}${reference.sectionSuffix ?? ""}`,
  ];
  if (reference.subsection !== null) {
    parts.push(`par_${reference.subsection}`);
  }
  if (reference.letter !== null) {
    parts.push(`pt_${reference.letter}`);
  }
  if (reference.point !== null) {
    parts.push(`num_${reference.point}`);
  }
  return parts.join(EU_ANCHOR_SEPARATOR);
};

export const parseEuProvisionAnchor = (
  raw: string,
): ProvisionReference | null => {
  const match = EU_PROVISION_ANCHOR.exec(raw);
  if (match?.groups !== undefined) {
    const reference = referenceFrom(match.groups);
    return reference === null
      ? null
      : { ...reference, point: match.groups["numericPoint"] ?? null };
  }
  return null;
};

export const normalizeEuProvisionReference = (
  reference: ProvisionReference,
): ProvisionReference | null => {
  if (
    reference.unit !== "article" ||
    !Number.isSafeInteger(reference.section) ||
    reference.section < 1
  ) {
    return null;
  }
  const canonical = (value: string | null) =>
    value === null ? null : value.toLowerCase().replace(/^0+(?=\d)/u, "");
  const normalized = {
    ...reference,
    sectionSuffix: canonical(reference.sectionSuffix),
    subsection: canonical(reference.subsection),
    letter: canonical(reference.letter),
    point: canonical(reference.point),
  };
  return parseEuProvisionAnchor(euProvisionAnchor(normalized)) === null
    ? null
    : normalized;
};

export type InstrumentCitationUnboundReason =
  | EuCitationUnboundReason
  | "path-unsupported"
  | "unsupported-instrument"
  | "unsupported-edition"
  | "definition-binding-unsupported"
  | "instrument-continuation"
  | "contradicted-number";

export type LocatedInstrumentReference = EuCitationSpan & {
  identity: EuOrInternationalInstrumentIdentity;
  source: "number" | "alias" | "full-title";
  evidence: EuBindingEvidence | "full-title";
  evidenceSpan: EuCitationSpan;
  appliedVersion: AppliedProvisionVersion;
};
export type InstrumentReferenceAnalysis =
  | ({ status: "resolved" } & LocatedInstrumentReference)
  | (EuCitationSpan & {
      status: "unbound";
      reason: InstrumentCitationUnboundReason;
    });

const instrumentIdentityOf = (
  act: EuActIdentity,
  appliedVersion: AppliedProvisionVersion,
): EuOrInternationalInstrumentIdentity => {
  if (act.number !== null) {
    return { namespace: "eu", ...act };
  }
  const edition =
    appliedVersion.type === "stated_version"
      ? (/^1(?<year>\d{4})[MEP]\/TXT$/u.exec(
          appliedVersion.amendmentWorkIdentifier,
        )?.groups?.["year"] ?? null)
      : null;
  return { namespace: "eu", kind: "primary", work: act.kind, edition };
};

/** Direct text evidence only. No local definitions or same-number inheritance. */
export const inspectInstrumentReferences = (
  text: string,
  options: EuCitationOptions = {},
): InstrumentReferenceAnalysis[] => {
  const named = inspectNamedInstrumentReferences(text);
  const names = instrumentSpanIndex(named);
  const eu: InstrumentReferenceAnalysis[] = inspectEuInstrumentReferences(
    text,
    options,
  )
    .filter(
      (item) =>
        !names
          .overlapping(item)
          .some((name) => name.start <= item.start && name.end >= item.end),
    )
    .map((item) =>
      item.status === "unbound"
        ? {
            start: item.start,
            end: item.end,
            status: "unbound",
            reason: item.reason,
          }
        : {
            start: item.start,
            end: item.end,
            status: "resolved",
            identity: instrumentIdentityOf(item.act, item.appliedVersion),
            source: item.source,
            evidence: item.evidence,
            evidenceSpan: item.evidenceSpan,
            appliedVersion: item.appliedVersion,
          },
    );
  return [
    ...eu,
    ...named.map((item): InstrumentReferenceAnalysis =>
      item.status === "unbound"
        ? item
        : {
            ...item,
            source: "full-title",
            evidence: "full-title",
            appliedVersion: item.appliedVersion,
          },
    ),
  ].toSorted((a, b) => a.start - b.start || b.end - a.end);
};

export type LocatedInstrumentProvisionCitation = EuCitationSpan & {
  identity: EuOrInternationalInstrumentIdentity;
  reference: InstrumentProvisionReference;
  source: LocatedInstrumentReference["source"];
  evidence: LocatedInstrumentReference["evidence"] | "legacy";
  evidenceSpan: EuCitationSpan;
  appliedVersion: AppliedProvisionVersion;
  instrumentSpan: EuCitationSpan;
  provisionSpan: EuCitationSpan;
};
export type InstrumentProvisionCitationAnalysis =
  | ({ status: "resolved" } & LocatedInstrumentProvisionCitation)
  | (EuCitationSpan & {
      status: "unbound";
      reason: InstrumentCitationUnboundReason;
      instrumentSpan: EuCitationSpan;
      provisionSpan: EuCitationSpan;
    });

const DIRECT_TITLE_LINK =
  /[\t\p{Zs}]{0,16}(?:,[\t\p{Zs}]{0,16})?(?:of(?:[\t\p{Zs}]{1,16}the)?|du|de(?:[\t\p{Zs}]{1,16}la)?|der|des|del|della|dell[’']|de[\t\p{Zs}]{1,16}l[’'])[\t\p{Zs}]{0,16}$/iu;
const DIRECT_AFTER_END =
  /^(?:$|[;:!?\r\n\u2028\u2029]|\.(?:\s|$)|[\t\p{Zs}]{1,16}(?:szerint|alapján|értelmében|alkalmazásában)(?!\p{L}))/iu;

const INSTRUMENT_FIRST_FRAMES = new Set([
  "",
  "a",
  "az",
  "the",
  "der",
  "des",
  "die",
  "das",
  "le",
  "la",
  "du",
  "de la",
  "de l'",
  "de l’",
  "l'",
  "l’",
  "il",
  "lo",
  "i",
  "gli",
  "del",
  "della",
  "dell'",
  "dell’",
  "under",
  "under the",
  "according to",
  "according to the",
  "pursuant to",
  "pursuant to the",
  "podle",
  "podľa",
  "w rozumieniu",
  "na podstawie",
  "zgodnie z",
  "gemäß",
  "nach",
  "conformément à",
  "conformément à la",
  "ai sensi del",
  "ai sensi della",
]);

/** A fully read citing frame, not a parent name inside an unparsed outer title.
 * Periods and line breaks are not boundaries here: an abbreviation or a
 * wrapped "Protocol ... to" must not hide an article's enclosing instrument.
 */
const directInstrumentFirstFrame = (text: string, start: number): boolean => {
  const offset = Math.max(0, start - PATH_WINDOW);
  const leading = text.slice(offset, start);
  let boundary = 0;
  for (const match of leading.matchAll(/[;!?]/gu)) {
    boundary = match.index + match[0].length;
  }
  if (offset > 0 && boundary === 0) {
    return false;
  }
  const frame = leading
    .slice(boundary)
    .trim()
    .replaceAll(/\s{1,16}/gu, " ")
    .replace(/^(?:[1-9]\d{0,5}\.|\[[1-9]\d{0,5}\]) ?/u, "")
    .toLowerCase();
  return INSTRUMENT_FIRST_FRAMES.has(frame);
};

type PrintedPath = {
  span: EuCitationSpan;
  reading: ReturnType<typeof readInstrumentProvisionPaths>;
  legacyCompatible: boolean;
};

const beforeInstrumentPath = (
  text: string,
  instrument: EuCitationSpan,
  previousInstrumentEnd: number,
): PrintedPath | null => {
  const offset = Math.max(
    previousInstrumentEnd,
    instrument.start - PATH_WINDOW,
  );
  const before = text.slice(offset, instrument.start);
  // A published sentence/field boundary cannot become an instrument connector.
  let boundary = 0;
  for (const match of before.matchAll(
    /[;!?\r\n\u2028\u2029]|\p{L}{4,32}\.(?=\s|$)/gu,
  )) {
    if (/^(?:odst|para)\.$/iu.test(match[0])) {
      continue;
    }
    boundary = match.index + match[0].length;
  }
  const scope = before.slice(boundary);
  // The connector fixes the end of THIS path. An earlier independent
  // citation may precede it in the sentence; it is not part of this phrase.
  // Keep the longest fully read path, so a list is never reduced to its suffix.
  const connector = DIRECT_TITLE_LINK.exec(scope);
  const pathEnd = connector?.index ?? scope.trimEnd().length;
  const starts = instrumentPathStarts(scope.slice(0, pathEnd));
  let unsupported: PrintedPath | null = null;
  for (const start of starts) {
    const path = scope.slice(start, pathEnd).trimEnd();
    if (path === "") {
      continue;
    }
    // A final stop after a provision value ends the sentence. Dots inside
    // dotted designators and number-first Hungarian terms remain inside it.
    const reading: ReturnType<typeof readInstrumentProvisionPaths> =
      path.endsWith(".")
        ? { status: "unbound", reason: "path-unsupported" }
        : readInstrumentProvisionPaths(path);
    const candidate: PrintedPath = {
      span: {
        start: offset + boundary + start,
        end: offset + boundary + start + path.length,
      },
      reading,
      legacyCompatible: true,
    };
    unsupported ??= candidate;
    if (reading.status === "unbound") {
      continue;
    }
    const leading = scope.slice(0, start);
    return hasPreArticleQualifier(leading) ||
      hasInstrumentPathQualifier(qualifierScope(leading)) ||
      hasUnreadInstrumentPathPrefix(leading, before.slice(0, boundary + start))
      ? {
          ...candidate,
          reading: { status: "unbound", reason: "path-unsupported" },
          legacyCompatible: false,
        }
      : candidate;
  }
  return unsupported;
};

const afterInstrumentPath = (
  text: string,
  instrument: EuCitationSpan,
  nextInstrumentStart: number,
): PrintedPath | null => {
  const after = text.slice(
    instrument.end,
    Math.min(nextInstrumentStart, instrument.end + PATH_WINDOW),
  );
  const space = /^[\t\p{Zs}]{1,16}/u.exec(after);
  if (space === null) {
    return null;
  }
  const content = after.slice(space[0].length);
  const starts = instrumentPathStarts(content);
  if (!starts.includes(0)) {
    return null;
  }
  for (let end = content.length; end > 0; end--) {
    if (!DIRECT_AFTER_END.test(content.slice(end))) {
      continue;
    }
    const reading = readInstrumentProvisionPaths(content.slice(0, end));
    if (reading.status === "resolved") {
      return {
        span: {
          start: instrument.end + space[0].length,
          end: instrument.end + space[0].length + end,
        },
        reading,
        legacyCompatible: true,
      };
    }
  }
  return {
    span: {
      start: instrument.end + space[0].length,
      end:
        instrument.end +
        space[0].length +
        (/[;:!?\r\n\u2028\u2029]/u.exec(content)?.index ?? content.length),
    },
    reading: { status: "unbound", reason: "path-unsupported" },
    legacyCompatible: true,
  };
};

type InstrumentPathWindows = {
  text: string;
  instrument: EuCitationSpan;
  previousEnd: number;
  nextStart: number;
};
const instrumentPathsAround = ({
  text,
  instrument,
  previousEnd,
  nextStart,
}: InstrumentPathWindows): PrintedPath[] => {
  let before = beforeInstrumentPath(text, instrument, previousEnd);
  const after = afterInstrumentPath(text, instrument, nextStart);
  if (
    before !== null &&
    after?.reading.status === "unbound" &&
    !startsInstrumentProvisionPath(text.slice(after.span.start, after.span.end))
  ) {
    // A sub-unit across the name cannot silently become the bare earlier article.
    before = {
      span: before.span,
      legacyCompatible: false,
      reading: { status: "unbound", reason: "path-unsupported" },
    };
  }
  return [before, after].filter((path) => path !== null);
};

/**
 * One rich owner path per atomic target. Explicit lists retain their full
 * printed occurrence; no first-target shortcut or unsupported-prefix binding.
 * Each instrument scans two 512-unit windows. Worst case is O(n + m*log(m) + m*512^2)
 * for m instrument mentions; neither regex whitespace nor path expansion grows
 * with the unbounded document length.
 */
const resolveInstrumentClaimOverlaps = (
  results: readonly InstrumentProvisionCitationAnalysis[],
  legacy: readonly EuProvisionCitationAnalysis[],
): InstrumentProvisionCitationAnalysis[] => {
  const refusals = instrumentSpanIndex(
    legacy.flatMap((row) =>
      row.status === "unbound"
        ? [
            {
              ...row,
              start: row.provisionSpan.start,
              end: row.provisionSpan.end,
            },
          ]
        : [],
    ),
  );
  const seen = new Set<string>();
  const unique = results
    .map((item): InstrumentProvisionCitationAnalysis => {
      if (item.status === "unbound") {
        return item;
      }
      const refusal = refusals
        .overlapping(item.provisionSpan)
        .find(
          (prior) =>
            (prior.reason !== "unsupported-path" ||
              (prior.provisionSpan.start === item.provisionSpan.start &&
                prior.provisionSpan.end === item.provisionSpan.end)) &&
            prior.provisionSpan.start < item.provisionSpan.end &&
            item.provisionSpan.start < prior.provisionSpan.end,
        );
      return refusal !== undefined
        ? {
            start: item.start,
            end: item.end,
            status: "unbound",
            reason: refusal.reason,
            instrumentSpan: item.instrumentSpan,
            provisionSpan: item.provisionSpan,
          }
        : item;
    })
    .filter((item) => {
      const key = JSON.stringify([
        item.instrumentSpan,
        item.provisionSpan,
        item.status,
        item.status === "resolved"
          ? [item.identity, item.reference]
          : item.reason,
      ]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .toSorted(
      (a, b) =>
        a.provisionSpan.start - b.provisionSpan.start ||
        b.provisionSpan.end - a.provisionSpan.end,
    );
  const kept: InstrumentProvisionCitationAnalysis[] = [];
  let at = 0;
  while (at < unique.length) {
    const first = unique.at(at);
    if (first === undefined) {
      break;
    }
    let end = at + 1;
    let spanEnd = first.provisionSpan.end;
    while (end < unique.length) {
      const next = unique.at(end);
      if (next === undefined || next.provisionSpan.start >= spanEnd) {
        break;
      }
      spanEnd = Math.max(spanEnd, next.provisionSpan.end);
      end++;
    }
    const group = unique.slice(at, end);
    const identities = new Set(
      group.flatMap((item) =>
        item.status === "resolved" ? [JSON.stringify(item.identity)] : [],
      ),
    );
    const refusal = group.find((item) => item.status === "unbound");
    let reason: InstrumentCitationUnboundReason | null = null;
    if (identities.size > 1) {
      reason = "conflicting-instruments";
    } else if (refusal?.status === "unbound") {
      reason = refusal.reason;
    }
    for (const item of group) {
      kept.push(
        reason === null
          ? item
          : {
              start: item.start,
              end: item.end,
              status: "unbound",
              reason,
              instrumentSpan: item.instrumentSpan,
              provisionSpan: item.provisionSpan,
            },
      );
    }
    at = end;
  }
  return kept.toSorted((a, b) => a.start - b.start);
};

const legacyInstrumentPaths = (
  instrument: LocatedInstrumentReference,
  legacy: readonly EuProvisionCitationAnalysis[],
  directAfter: boolean,
): InstrumentProvisionCitationAnalysis[] => {
  const results: InstrumentProvisionCitationAnalysis[] = [];
  const instrumentSpan = { start: instrument.start, end: instrument.end };
  for (const item of legacy) {
    if (
      item.status !== "resolved" ||
      item.instrumentSpan.start !== instrument.start ||
      item.instrumentSpan.end !== instrument.end
    ) {
      continue;
    }
    const reference = instrumentReferenceFromLegacy(item.reference);
    if (item.provisionSpan.start >= instrument.end && !directAfter) {
      results.push({
        start: item.start,
        end: item.end,
        status: "unbound",
        reason: "unsupported-instrument",
        instrumentSpan,
        provisionSpan: item.provisionSpan,
      });
      continue;
    }
    if (reference !== null) {
      results.push({
        ...item,
        status: "resolved",
        identity: instrument.identity,
        evidence: instrument.evidence,
        reference,
      });
    }
  }
  return results;
};

const admitsInstrumentAddition = (
  text: string,
  row: LocatedInstrumentProvisionCitation,
): boolean =>
  row.provisionSpan.end <= row.instrumentSpan.start &&
  admitsInstrumentAdditionPath(
    text.slice(row.provisionSpan.start, row.provisionSpan.end),
  ) &&
  /^[\t\p{Zs}]{1,16}(?:(?:of(?:[\t\p{Zs}]{1,16}the)?|du|de(?:[\t\p{Zs}]{1,16}la)?|der|des|del|della|dell[’']|de[\t\p{Zs}]{1,16}l[’'])[\t\p{Zs}]{1,16})?$/iu.test(
    text.slice(row.provisionSpan.end, row.instrumentSpan.start),
  );

const inspectInstrumentProvisionAdditions = (
  text: string,
  options: EuCitationOptions = {},
): InstrumentProvisionCitationAnalysis[] => {
  const results: InstrumentProvisionCitationAnalysis[] = [];
  const legacy = inspectEuProvisionCitations(text, options);
  const instruments = inspectInstrumentReferences(text, options);
  const bounds = instrumentSpanIndex(instruments);
  const legacyByInstrument = new Map<string, EuProvisionCitationAnalysis[]>();
  for (const row of legacy) {
    const key = `${row.instrumentSpan.start}:${row.instrumentSpan.end}`;
    const group = legacyByInstrument.get(key);
    if (group === undefined) {
      legacyByInstrument.set(key, [row]);
    } else {
      group.push(row);
    }
  }
  for (const instrument of instruments) {
    const ownLegacy =
      legacyByInstrument.get(`${instrument.start}:${instrument.end}`) ?? [];
    const instrumentSpan = { start: instrument.start, end: instrument.end };
    const directAfter = directInstrumentFirstFrame(text, instrument.start);
    const previousEnd = bounds.precedingEnd(instrument.start);
    const nextStart = bounds.nextStart(instrument.end, text.length);
    const paths = instrumentPathsAround({
      text,
      instrument,
      previousEnd,
      nextStart,
    });
    if (paths.length === 0 && instrument.status === "resolved") {
      pushEach(
        results,
        legacyInstrumentPaths(instrument, ownLegacy, directAfter),
      );
    }
    for (const { span: provisionSpan, reading, legacyCompatible } of paths) {
      const span = {
        start: Math.min(provisionSpan.start, instrument.start),
        end: Math.max(provisionSpan.end, instrument.end),
      };
      if (provisionSpan.start >= instrument.end && !directAfter) {
        results.push({
          ...span,
          status: "unbound",
          reason: "unsupported-instrument",
          instrumentSpan,
          provisionSpan,
        });
        continue;
      }
      if (instrument.status === "unbound" || reading.status === "unbound") {
        // Existing fully read article paths keep the compatibility reader's
        // established scope handling. No unsupported legacy prefix is accepted.
        const old = ownLegacy.filter(
          (item) =>
            item.status === "resolved" &&
            item.instrumentSpan.start === instrument.start &&
            item.instrumentSpan.end === instrument.end &&
            item.provisionSpan.start < provisionSpan.end &&
            provisionSpan.start < item.provisionSpan.end,
        );
        if (
          instrument.status === "resolved" &&
          legacyCompatible &&
          old.length > 0
        ) {
          for (const item of old) {
            if (item.status !== "resolved") {
              continue;
            }
            const reference = instrumentReferenceFromLegacy(item.reference);
            if (reference !== null) {
              results.push({
                ...item,
                status: "resolved",
                identity: instrument.identity,
                evidence: instrument.evidence,
                reference,
              });
            }
          }
        } else {
          results.push({
            ...span,
            status: "unbound",
            reason:
              instrument.status === "unbound"
                ? instrument.reason
                : "path-unsupported",
            instrumentSpan,
            provisionSpan,
          });
        }
        continue;
      }
      for (const reference of reading.references) {
        // A numbered "point" is not the Convention's numbered paragraph.
        // Without publisher-level proof, retain the instrument and refuse the
        // path instead of silently turning Czech "bod 2" into paragraph 2.
        if (
          instrument.identity.namespace === "international" &&
          reference.parts.some(
            (part) => part.unit === "point" && /^\d/u.test(part.designator),
          )
        ) {
          results.push({
            ...span,
            status: "unbound",
            reason: "path-unsupported",
            instrumentSpan,
            provisionSpan,
          });
          continue;
        }
        results.push({
          ...span,
          status: "resolved",
          identity: instrument.identity,
          reference,
          source: instrument.source,
          evidence: instrument.evidence,
          evidenceSpan: instrument.evidenceSpan,
          appliedVersion: instrument.appliedVersion,
          instrumentSpan,
          provisionSpan,
        });
      }
    }
  }
  return resolveInstrumentClaimOverlaps(results, legacy).map((row) =>
    row.status === "resolved" && !admitsInstrumentAddition(text, row)
      ? {
          start: row.start,
          end: row.end,
          status: "unbound" as const,
          reason: "path-unsupported" as const,
          instrumentSpan: row.instrumentSpan,
          provisionSpan: row.provisionSpan,
        }
      : row,
  );
};

export type InstrumentCitationOptions = EuCitationOptions & {
  /** Baseline rows are always returned unchanged, before any marked additions. */
  namedForms?: boolean;
};
export type InstrumentProvisionAddition = LocatedInstrumentProvisionCitation & {
  provenance:
    { type: "addition" } | { type: "expanded-list"; legacyIndices: number[] };
};
export type InstrumentProvisionCitationResult =
  LocatedEuProvisionCitation | InstrumentProvisionAddition;

/** Explicit adapter; the additive result itself retains the original legacy object. */
export const instrumentProvisionCitationDetails = (
  row: InstrumentProvisionCitationResult,
): LocatedInstrumentProvisionCitation => {
  if ("identity" in row) {
    return row;
  }
  const reference = instrumentReferenceFromLegacy(row.reference);
  if (reference === null) {
    panic(
      "The legacy article path must be representable by the instrument owner",
    );
  }
  return {
    ...row,
    identity: instrumentIdentityOf(row.act, row.appliedVersion),
    reference,
    evidence: "legacy",
  };
};

export const instrumentIdentityKey = (
  identity: EuOrInternationalInstrumentIdentity,
): string => {
  if (identity.namespace === "international") {
    return `coe:${identity.work}`;
  }
  if (identity.kind === "primary") {
    return `eu:${identity.work}:${identity.edition ?? ""}`;
  }
  return `eu:${identity.celex}`;
};

const markedInstrumentAdditions = (
  text: string,
  baseline: readonly LocatedEuProvisionCitation[],
  candidates: readonly InstrumentProvisionCitationAnalysis[],
): InstrumentProvisionAddition[] => {
  const baselineIndex = instrumentSpanIndex(
    baseline.map((old, index) => ({
      start: old.provisionSpan.start,
      end: old.provisionSpan.end,
      old,
      index,
    })),
  );
  const additions: InstrumentProvisionAddition[] = [];
  for (const row of candidates) {
    if (row.status !== "resolved") {
      continue;
    }
    const covered = baselineIndex.overlapping(row.provisionSpan);
    if (covered.length === 0) {
      additions.push({ ...row, provenance: { type: "addition" } });
      continue;
    }
    const reading = readInstrumentProvisionPaths(
      text.slice(row.provisionSpan.start, row.provisionSpan.end),
    );
    if (reading.status !== "resolved" || reading.references.length < 2) {
      continue;
    }
    const expanded = covered.every(({ old }) => {
      const prior = instrumentProvisionCitationDetails(old);
      return (
        instrumentIdentityKey(prior.identity) ===
          instrumentIdentityKey(row.identity) &&
        reading.references.some(
          (reference) =>
            JSON.stringify(reference) === JSON.stringify(prior.reference),
        ) &&
        old.instrumentSpan.start === row.instrumentSpan.start &&
        old.instrumentSpan.end === row.instrumentSpan.end &&
        row.provisionSpan.start <= old.provisionSpan.start &&
        row.provisionSpan.end >= old.provisionSpan.end &&
        row.provisionSpan.end - row.provisionSpan.start >
          old.provisionSpan.end - old.provisionSpan.start
      );
    });
    if (expanded) {
      additions.push({
        ...row,
        provenance: {
          type: "expanded-list",
          legacyIndices: covered.map(({ index }) => index),
        },
      });
    }
  }
  return additions;
};

/** Additive by construction: the baseline is an unchanged ordered prefix. */
export const locateInstrumentProvisionCitations = (
  text: string,
  options: InstrumentCitationOptions = {},
): InstrumentProvisionCitationResult[] => {
  const baseline = locateEuProvisionCitations(text, options);
  if (options.namedForms === false) {
    return baseline;
  }
  return [
    ...baseline,
    ...markedInstrumentAdditions(
      text,
      baseline,
      inspectInstrumentProvisionAdditions(text, options),
    ),
  ];
};

export const inspectInstrumentProvisionCitations = (
  text: string,
  options: InstrumentCitationOptions = {},
): (EuProvisionCitationAnalysis | InstrumentProvisionCitationAnalysis)[] => {
  const baseline = inspectEuProvisionCitations(text, options);
  if (options.namedForms === false) {
    return baseline;
  }
  const candidates = inspectInstrumentProvisionAdditions(text, options);
  const located = locateEuProvisionCitations(text, options);
  const baselineClaims = instrumentSpanIndex(
    located.map((row) => row.provisionSpan),
  );
  const baselineInstruments = instrumentSpanIndex(
    located.map((row) => row.instrumentSpan),
  );
  return [
    ...baseline,
    ...markedInstrumentAdditions(text, located, candidates).map((row) => ({
      ...row,
      status: "resolved" as const,
    })),
    ...candidates.filter(
      (row) =>
        row.status === "unbound" &&
        baselineClaims.overlapping(row.provisionSpan).length === 0 &&
        baselineInstruments.overlapping(row.instrumentSpan).length === 0,
    ),
  ];
};

export type InstrumentProvisionSource =
  | { href: string; precision: "work" | "article" }
  | { href: null; precision: "unavailable" };

/** International/uneditioned primary targets retain their path without a guessed fragment. */
export const instrumentProvisionSource = (
  identity: EuOrInternationalInstrumentIdentity,
  reference: InstrumentProvisionReference,
): InstrumentProvisionSource => {
  if (
    !v.safeParse(euOrInternationalInstrumentIdentitySchema, identity).success ||
    !v.safeParse(instrumentProvisionReferenceSchema, reference).success
  ) {
    return { href: null, precision: "unavailable" };
  }
  const article =
    reference.unit === "article" &&
    /^[1-9]\d{0,4}[a-z]?$/u.test(reference.designator);
  if (identity.namespace === "international") {
    return {
      href: `https://www.coe.int/en/web/conventions/full-list?module=treaty-detail&treatynum=${identity.work.slice(-3)}`,
      precision: "work",
    };
  }
  if (identity.kind === "primary") {
    const celex = primaryInstrumentEditionCelex(identity);
    return celex === null
      ? { href: null, precision: "unavailable" }
      : {
          href: `https://eur-lex.europa.eu/legal-content/AUTO/?uri=CELEX:${encodeURIComponent(celex)}${article ? `#art_${reference.designator}` : ""}`,
          precision: article ? "article" : "work",
        };
  }
  return {
    href: `https://eur-lex.europa.eu/legal-content/AUTO/?uri=CELEX:${encodeURIComponent(identity.celex)}${article ? `#art_${reference.designator}` : ""}`,
    precision: article ? "article" : "work",
  };
};
