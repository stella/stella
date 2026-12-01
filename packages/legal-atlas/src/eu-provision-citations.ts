import { panic } from "better-result";

import type { AppliedProvisionVersion } from "@stll/api-contract/provision-applied-version";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { EU_CITATION_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { Temporal } from "@stll/time";

import { normalizeEuLegalIdentifier } from "./eu-legal-identity";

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
  clauseFollower: string;
  nationalQualifier: string;
  nationalHeading: string;
  euHeading: string;
};

const EU_INSTRUMENT_LANGUAGE_PROFILES = {
  cs: {
    directive: String.raw`směrnic(?:e|i|í)`,
    regulation: String.raw`nařízen(?:í|i)`,
    issuer: String.raw`(?:Evropského parlamentu a Rady|Rady|Komise)`,
    euIssuer: String.raw`(?:Evropského parlamentu a Rady|Evropské komise|Komise Evropsk(?:é unie|ých společenství)|Rady Evropsk(?:é unie|ých společenství))`,
    clauseFollower: String.raw`(?:kter(?:ý|á|é|ého|ému|ou|ým|ých)|stanoví|upravuje|vyplývá)`,
    nationalQualifier: String.raw`(?:vnitrostátn\p{L}{0,8}|tuzemsk\p{L}{0,8}|obecní|místní)`,
    nationalHeading: String.raw`(?:vnitrostátní právo|tuzemské právo)`,
    euHeading: String.raw`(?:právo Evropské unie|právo EU|unijní právo)`,
  },
  sk: {
    directive: String.raw`smernic(?:a|e|i|ou)`,
    regulation: String.raw`nariaden(?:ie|ia|ím)`,
    issuer: String.raw`(?:Európskeho parlamentu a Rady|Rady|Komisie)`,
    euIssuer: String.raw`(?:Európskeho parlamentu a Rady|Európskej komisie|Komisie Európsk(?:ej únie|ych spoločenstiev)|Rady Európsk(?:ej únie|ych spoločenstiev))`,
    clauseFollower: String.raw`(?:ktor(?:ý|á|é|ého|ému|ú|ým|ých|ej)|stanovuje|upravuje|vyplýva|v spojení s|ďalej vyplýva|toto právo|treba vykladať|keďže|podľa ktor(?:ého|ej)|vykladané spoločne|čo|pokiaľ ide o|\(\s{0,16}pozri|sa|rozhodla|vymenované|však|možno|ako aj|nič to|ako je|a spôsobil|vyžaduje|zakladá|dostal)`,
    nationalQualifier: String.raw`(?:vnútroštátn\p{L}{0,8}|domác\p{L}{0,8}|obecn\p{L}{0,8}|miestn\p{L}{0,8})`,
    nationalHeading: String.raw`(?:vnútroštátne právo|domáce právo)`,
    euHeading: String.raw`(?:právo Európskej únie|právo EÚ)`,
  },
  pl: {
    directive: String.raw`dyrektyw(?:a|y|ą|ie)`,
    regulation: String.raw`rozporządzeni(?:e|a|em|u)`,
    issuer: String.raw`(?:Parlamentu Europejsk(?:iego|iej) i Rady|Rady|Komisji)`,
    euIssuer: String.raw`(?:Parlamentu Europejsk(?:iego|iej) i Rady|Komisji Europejskiej|Rady Unii Europejskiej|Rady Wspólnot Europejskich|Komisji Wspólnot Europejskich)`,
    clauseFollower: String.raw`(?:któr(?:y|a|e|ego|emu|ą|ym|ych|ej)|stanowi|przewiduje|wynika|wymóg|jak i|w zw\.)`,
    nationalQualifier: String.raw`(?:krajow\p{L}{0,8}|wewnętrzn\p{L}{0,8}|gminn\p{L}{0,8}|miejsk\p{L}{0,8})`,
    nationalHeading: String.raw`(?:prawo krajowe|prawo wewnętrzne)`,
    euHeading: String.raw`(?:prawo Unii Europejskiej|prawo unijne)`,
  },
  hu: {
    directive: String.raw`irányelv(?:ének|et|e|ét|ben)?`,
    regulation: String.raw`rendelet(?:ének|et|e|ét|ben)?`,
    issuer: String.raw`(?:az? )?(?:Európai Parlament és a Tanács|Tanács|Bizottság)`,
    euIssuer: String.raw`(?:az? )?(?:Európai Parlament és a Tanács|Európai Bizottság(?:ának)?|Európai Unió Tanács(?:a|ának)|Európai Közösségek Tanács(?:a|ának))`,
    clauseFollower: String.raw`(?:amely(?:nek|et|ben)?|szerint|alapján|előírja|rendelkezik)`,
    nationalQualifier: String.raw`(?:nemzeti|belföldi|helyi|önkormányzati)`,
    nationalHeading: String.raw`(?:nemzeti jog|belföldi jog)`,
    euHeading: String.raw`(?:Európai Unió joga|uniós jog)`,
  },
  en: {
    directive: String.raw`Directive`,
    regulation: String.raw`Regulation`,
    issuer: String.raw`(?:of the )?(?:European Parliament and (?:of )?the Council|Council|Commission)`,
    euIssuer: String.raw`(?:of the )?(?:European Parliament and (?:of )?the Council|European Commission|Council of the European (?:Union|Communities))`,
    clauseFollower: String.raw`(?:which|that|provides|requires|sets|applies)`,
    nationalQualifier: String.raw`(?:national|domestic|municipal|local)`,
    nationalHeading: String.raw`(?:national|domestic|municipal|local) (?:law|legislation)`,
    euHeading: String.raw`(?:European Union law|EU law)`,
  },
  de: {
    directive: String.raw`Richtlinie`,
    regulation: String.raw`Verordnung`,
    issuer: String.raw`(?:des Europäischen Parlaments und des Rates|des Rates|der Kommission)`,
    euIssuer: String.raw`(?:des Europäischen Parlaments und des Rates|der Europäischen Kommission|des Rates der Europäischen (?:Union|Gemeinschaften))`,
    clauseFollower: String.raw`(?:welch(?:e|er|es|en|em)|bestimmt|regelt|vorsieht|gilt)`,
    nationalQualifier: String.raw`(?:national\p{L}{0,8}|innerstaatlich\p{L}{0,8}|kommunal\p{L}{0,8})`,
    nationalHeading: String.raw`(?:nationales Recht|innerstaatliches Recht)`,
    euHeading: String.raw`(?:Recht der Europäischen Union|Unionsrecht)`,
  },
  fr: {
    directive: String.raw`directive`,
    regulation: String.raw`règlement`,
    issuer: String.raw`(?:du Parlement européen et du Conseil|du Conseil|de la Commission)`,
    euIssuer: String.raw`(?:du Parlement européen et du Conseil|de la Commission européenne|du Conseil (?:de l’Union européenne|des Communautés européennes))`,
    clauseFollower: String.raw`(?:qui|que|dont|prévoit|dispose|établit)`,
    nationalQualifier: String.raw`(?:national\p{L}{0,8}|interne|municipal\p{L}{0,8}|local\p{L}{0,8})`,
    nationalHeading: String.raw`(?:droit national|législation nationale)`,
    euHeading: String.raw`droit de l’Union européenne`,
  },
  it: {
    directive: String.raw`direttiva`,
    regulation: String.raw`regolamento`,
    issuer: String.raw`(?:del Parlamento europeo e del Consiglio|del Consiglio|della Commissione)`,
    euIssuer: String.raw`(?:del Parlamento europeo e del Consiglio|della Commissione europea|del Consiglio (?:dell’Unione europea|delle Comunità europee))`,
    clauseFollower: String.raw`(?:che|quale|prevede|stabilisce)`,
    nationalQualifier: String.raw`(?:nazional\p{L}{0,8}|intern\p{L}{0,8}|comunal\p{L}{0,8}|local\p{L}{0,8})`,
    nationalHeading: String.raw`(?:diritto nazionale|normativa nazionale)`,
    euHeading: String.raw`diritto dell’Unione europea`,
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
  source: "number" | "alias" | "same-instrument-in-document";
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
  { example: "Artikel", pattern: "Artikel" },
] as const satisfies readonly EuProvisionLabel[];

export const EU_PROVISION_PARAGRAPH_LABELS = [
  { example: "odst.", pattern: String.raw`odst\.?` },
  { example: "ods.", pattern: String.raw`ods\.?` },
  { example: "ust.", pattern: String.raw`ust\.?` },
  { example: "bekezdés", pattern: String.raw`bekezd(?:és)?` },
  { example: "paragraphe", pattern: "paragraphe" },
  { example: "paragraph", pattern: "paragraph" },
  { example: "para", pattern: String.raw`para\.?` },
  { example: "Abs.", pattern: String.raw`Abs\.?` },
  { example: "n.", pattern: String.raw`n\.` },
] as const satisfies readonly EuProvisionLabel[];

export const EU_PROVISION_POINT_LABELS = [
  { example: "písm.", pattern: String.raw`písm\.?` },
  { example: "pism.", pattern: String.raw`pism\.?` },
  { example: "lit.", pattern: String.raw`lit\.?` },
  { example: "point", pattern: "point" },
  { example: "lettre", pattern: "lettre" },
  { example: "Buchst.", pattern: String.raw`Buchst\.?` },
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
const ARTICLE = String.raw`(?<![\p{L}\d])(?:${labelSource(EU_PROVISION_ARTICLE_LABELS)})${WS}(?<article>\d{1,5}[a-zA-Z]?)${WORD_END}`;
const SEP = String.raw`(?:${WS},${WS}|${SPACE})`;
const PARAGRAPH = String.raw`(?:${WS}\(${WS}(?<parenParagraph>\d{1,4})${WS}\)|${SEP}(?:${labelSource(EU_PROVISION_PARAGRAPH_LABELS)})${WS}(?<wordParagraph>\d{1,4})${WORD_END})?`;
const LETTER_LABEL = labelSource(EU_PROVISION_POINT_LABELS);
const NUMERIC_LABEL = String.raw`(?:point|pkt\.?|bod(?:u)?|Nr\.?|numero|numéro)`;
const POINT = String.raw`(?:${WS}\(${WS}(?<parenthesizedPoint>[a-z])${WS}\)|${SEP}(?:(?:${LETTER_LABEL})${WS}(?<point>[a-z])(?:\)|${WORD_END})|${NUMERIC_LABEL}${SPACE}(?<numericPoint>\d{1,4})${WORD_END}|(?<barePoint>[a-z])\)))?`;
const REFERENCE = String.raw`${ARTICLE}${PARAGRAPH}${POINT}`;
const HUNGARIAN_REFERENCE = String.raw`(?<![\p{L}\d])(?<article>\d{1,5}[a-zA-Z]?)\.${WS}cikk(?:ének|e|ét|ben)?${WORD_END}(?:${SPACE}\(${WS}(?<parenParagraph>\d{1,4})${WS}\)${SPACE}bekezd(?:és(?:ének|ében|ét|e)?|\.)?${WORD_END})?(?:${SPACE}(?<point>[a-z])\)${SPACE}pont(?:jának|jában|ját|ja|ban)?${WORD_END})?`;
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
export type EuBindingEvidence =
  "eu-marker" | "eu-issuer" | "closed-alias" | "same-instrument-in-document";
export type EuCitationUnboundReason =
  | "missing-eu-evidence"
  | "no-prior-instrument-evidence"
  | "unsupported-instrument-continuation"
  | "ambiguous-numbering"
  | "invalid-numbering"
  | "unsupported-path"
  | "conflicting-instruments"
  | "contradictory-collection"
  | "contradictory-instrument-context";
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
  const candidates = numberedActCandidates(kind, groups, maxYear).filter(
    (act) => {
      if (act.year >= 2015 && legacyMarker) {
        return false;
      }
      // Without legacy evidence, a sole modern four-digit first component is
      // year evidence; a label cannot rescue it as an older act's number.
      return !(
        kind === "regulation" &&
        act.year < 2015 &&
        first.length === 4 &&
        second.length !== 4 &&
        Number(first) >= 2015 &&
        !legacyMarker
      );
    },
  );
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

const PRIMARY_ALIASES = {
  teu: String.raw`(?:TEU|SEU|ZEÚ|EUV|EUSZ|TUE|Treaty on European Union|Smlouvy o Evropské unii|Zmluvy o Európskej únii|Traktatu o Unii Europejskiej|Vertrag(?:s)? über die Europäische Union|traité sur l’Union européenne)`,
  tfeu: String.raw`(?:TFEU|SFEU|ZFEÚ|AEUV|EUMSZ|TFUE|Treaty on the Functioning of the European Union|Smlouvy o fungování Evropské unie|Zmluvy o fungovaní Európskej únie|Traktatu o funkcjonowaniu Unii Europejskiej|Vertrag(?:s)? über die Arbeitsweise der Europäischen Union|traité sur le fonctionnement de l’Union européenne)`,
  charter: String.raw`(?:Charter of Fundamental Rights(?: of the European Union)?|Listiny základních práv Evropské unie|Charty základných práv Európskej únie|Karty praw podstawowych(?: Unii Europejskiej)?|Charta der Grundrechte(?: der Europäischen Union)?|Charte des droits fondamentaux(?: de l’Union européenne)?|Európai Unió Alapjogi Chartája|GRCh)`,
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

const DOCUMENT_MENTION_END = new RegExp(
  String.raw`^${HWS}(?:$|[);:.!?]|(?:,${HWS})?(?:${Object.values(
    EU_INSTRUMENT_LANGUAGE_PROFILES,
  )
    .map((profile) => flexibleSpaces(profile.clauseFollower, HSPACE))
    .join("|")})${WORD_END}|${HUNGARIAN_REFERENCE})`,
  "iu",
);

const NATIONAL_MODIFIER = new RegExp(
  String.raw`(?<!\p{L})(?:${Object.values(EU_INSTRUMENT_LANGUAGE_PROFILES)
    .map((profile) => flexibleSpaces(profile.nationalQualifier, HSPACE))
    .join("|")})${WORD_END}${HSPACE}$`,
  "iu",
);
const LAW_HEADINGS = new RegExp(
  String.raw`(?<!\p{L})(?:(?<national>${Object.values(
    EU_INSTRUMENT_LANGUAGE_PROFILES,
  )
    .map((profile) => flexibleSpaces(profile.nationalHeading, HSPACE))
    .join("|")})|(?<eu>${Object.values(EU_INSTRUMENT_LANGUAGE_PROFILES)
    .map((profile) => flexibleSpaces(profile.euHeading, HSPACE))
    .join("|")}))${WORD_END}${HWS}:`,
  "giu",
);
type LawScopeHeading = { start: number; scope: "national" | "eu" };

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
        String.raw`(?<![\p{L}\d])${YEAR_NUMBER}${HSPACE}${EU_INSTRUMENT_LANGUAGE_PROFILES.hu[kind]}${WORD_END}`,
        "dgiu",
      ),
    },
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

type DocumentInstrumentCandidate = {
  keys: readonly string[];
  closed: boolean;
  nationalModifier: boolean;
};
const occurrenceKey = ({ start, end }: EuCitationSpan): string =>
  `${start}:${end}`;

/** Positive inheritance is forward-only. Later evidence can only veto it. */
const bindSameInstrumentInDocument = (
  references: readonly EuInstrumentReferenceAnalysis[],
  candidates: ReadonlyMap<string, DocumentInstrumentCandidate>,
  headings: readonly LawScopeHeading[],
): EuInstrumentReferenceAnalysis[] => {
  // A heading can veto an inherited identity, never establish an EU identity.
  let headingAt = 0;
  let scope: LawScopeHeading["scope"] | undefined;
  const scoped = references.map((item) => {
    while (headingAt < headings.length) {
      const heading = headings.at(headingAt);
      if (heading === undefined) {
        panic("document scope sweep lost its heading");
      }
      if (heading.start >= item.start) {
        break;
      }
      scope = heading.scope;
      headingAt++;
    }
    if (
      item.status === "unbound" &&
      item.reason === "missing-eu-evidence" &&
      (scope === "national" ||
        candidates.get(occurrenceKey(item))?.nationalModifier === true)
    ) {
      return {
        ...item,
        reason: "contradictory-instrument-context",
      } satisfies EuInstrumentReferenceAnalysis;
    }
    return item;
  });
  const declarations = new Map<
    string,
    Extract<EuInstrumentReferenceAnalysis, { status: "resolved" }>
  >();
  const blocked = new Set<string>();
  for (const item of scoped) {
    if (item.status === "resolved" && item.source === "number") {
      const previous = declarations.get(item.act.celex);
      if (previous === undefined || item.start < previous.start) {
        declarations.set(item.act.celex, item);
      }
    } else if (
      item.status === "unbound" &&
      (item.reason === "contradictory-collection" ||
        item.reason === "contradictory-instrument-context" ||
        item.reason === "ambiguous-numbering" ||
        item.reason === "invalid-numbering")
    ) {
      for (const key of candidates.get(occurrenceKey(item))?.keys ?? []) {
        blocked.add(key);
      }
    }
  }
  return scoped.map((item) => {
    if (item.status !== "unbound" || item.reason !== "missing-eu-evidence") {
      return item;
    }
    const candidate = candidates.get(occurrenceKey(item));
    if (candidate === undefined) {
      return item;
    }
    const matches = candidate.keys.flatMap((key) => {
      const declaration = declarations.get(key);
      return declaration === undefined ? [] : [declaration];
    });
    if (matches.length > 1 || candidate.keys.some((key) => blocked.has(key))) {
      return {
        ...item,
        reason: "conflicting-instruments",
      } satisfies EuInstrumentReferenceAnalysis;
    }
    const prior = matches.at(0);
    if (prior === undefined) {
      return item;
    }
    if (prior.end > item.start) {
      return {
        ...item,
        reason: "no-prior-instrument-evidence",
      } satisfies EuInstrumentReferenceAnalysis;
    }
    if (!candidate.closed) {
      return {
        ...item,
        reason: "unsupported-instrument-continuation",
      } satisfies EuInstrumentReferenceAnalysis;
    }
    return {
      start: item.start,
      end: item.end,
      status: "resolved",
      source: "same-instrument-in-document",
      evidence: "same-instrument-in-document",
      evidenceSpan: { start: prior.start, end: prior.end },
      act: prior.act,
      appliedVersion: { type: "not_stated" },
    } satisfies EuInstrumentReferenceAnalysis;
  });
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
  const documentCandidates = new Map<string, DocumentInstrumentCandidate>();
  for (const rule of INSTRUMENT_RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const span = { start: match.index, end: match.index + match[0].length };
      const groups = match.groups ?? {};
      const evidence = bindingEvidence(rule, match, text);
      if (rule.source === "number") {
        documentCandidates.set(occurrenceKey(span), {
          keys: numberedActCandidates(rule.kind, groups, maxYear).map(
            (act) => act.celex,
          ),
          nationalModifier: NATIONAL_MODIFIER.test(
            text.slice(Math.max(0, span.start - PATH_WINDOW), span.start),
          ),
          closed: DOCUMENT_MENTION_END.test(
            text.slice(span.end, span.end + PATH_WINDOW),
          ),
        });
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
  const headings = [...text.matchAll(LAW_HEADINGS)].map(
    (match) =>
      ({
        start: match.index,
        scope: match.groups?.["national"] !== undefined ? "national" : "eu",
      }) as const satisfies LawScopeHeading,
  );
  return bindSameInstrumentInDocument(
    deduplicated,
    documentCandidates,
    headings,
  );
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
const PRE_ARTICLE_QUALIFIER = new RegExp(
  String.raw`(?<!\p{L})(?:subparagraphs?|paragraphs?|sentences?|points?|indents?|recitals?|annex(?:es)?|Unterabs(?:atz|ätze)|Abs(?:atz|ätze)|S(?:atz|ätze)|pododstav\p{L}{1,12}|odstav\p{L}{1,12}|vět\p{L}{0,12}|vet\p{L}{0,12}|akapit\p{L}{0,12}|zdani\p{L}{1,12}|alinéas?|paragraphes?|comm(?:a|i)|allegat(?:o|i)|albekezd\p{L}{0,24}|mondat\p{L}{0,24})${WORD_END}(?:${WS}\([a-z0-9]{1,8}\)|${SPACE}(?:\d{1,4}[.)]?|[ivxlcdm]{1,8}[.)]?|[a-z][.)]|\p{L}{1,32}(?:-\p{L}{1,16})?)){0,6}(?:${WS}(?:of|in|within|du|de|der|des|von|del|della|dell|dans|w|v|ve)(?:${SPACE}(?:the|la|l))?[’']?)?${WS}$`,
  "iu",
);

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
    PRE_ARTICLE_QUALIFIER.test(leading) ||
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
const EU_ANCHOR_STEP = RegExp.escape(EU_ANCHOR_SEPARATOR);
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
