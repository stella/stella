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
};

const EU_INSTRUMENT_LANGUAGE_PROFILES = {
  cs: {
    directive: String.raw`směrnic(?:e|i|í)`,
    regulation: String.raw`nařízen(?:í|i)`,
    issuer: String.raw`(?:Evropského parlamentu a Rady|Rady|Komise)`,
  },
  sk: {
    directive: String.raw`smernic(?:a|e|i|ou)`,
    regulation: String.raw`nariaden(?:ie|ia|ím)`,
    issuer: String.raw`(?:Európskeho parlamentu a Rady|Rady|Komisie)`,
  },
  pl: {
    directive: String.raw`dyrektyw(?:a|y|ą|ie)`,
    regulation: String.raw`rozporządzeni(?:e|a|em|u)`,
    issuer: String.raw`(?:Parlamentu Europejsk(?:iego|iej) i Rady|Rady|Komisji)`,
  },
  hu: {
    directive: String.raw`irányelv(?:ének|et|e|ét|ben)?`,
    regulation: String.raw`rendelet(?:ének|et|e|ét|ben)?`,
    issuer: String.raw`(?:az? )?(?:Európai Parlament és a Tanács|Tanács|Bizottság)`,
  },
  en: {
    directive: String.raw`Directive`,
    regulation: String.raw`Regulation`,
    issuer: String.raw`(?:of the )?(?:European Parliament and (?:of )?the Council|Council|Commission)`,
  },
  de: {
    directive: String.raw`Richtlinie`,
    regulation: String.raw`Verordnung`,
    issuer: String.raw`(?:des Europäischen Parlaments und des Rates|des Rates|der Kommission)`,
  },
  fr: {
    directive: String.raw`directive`,
    regulation: String.raw`règlement`,
    issuer: String.raw`(?:du Parlement européen et du Conseil|du Conseil|de la Commission)`,
  },
  it: {
    directive: String.raw`direttiva`,
    regulation: String.raw`regolamento`,
    issuer: String.raw`(?:del Parlamento europeo e del Consiglio|del Consiglio|della Commissione)`,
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
  if (
    year === undefined ||
    number === undefined ||
    Number(year) < 1950 ||
    Number(year) > Temporal.Now.plainDateISO("UTC").year ||
    Number(number) === 0
  ) {
    return null;
  }
  return actIdentity(
    match?.groups?.["kind"] === "L" ? "directive" : "regulation",
    Number(year),
    Number(number),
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
  provisionSpan: EuCitationSpan;
  jurisdiction: "EU";
  reference: ProvisionReference;
  start: number;
};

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
  labels.map(({ pattern }) => pattern).join("|");

const ARTICLE = String.raw`(?<!\p{L})(?:${labelSource(EU_PROVISION_ARTICLE_LABELS)})\s*(?<article>\d+[a-zA-Z]?)`;
const PARAGRAPH = String.raw`(?:\s*,?\s*(?:\(\s*(?<parenParagraph>\d+)\s*\)|(?:${labelSource(EU_PROVISION_PARAGRAPH_LABELS)})\s*(?<wordParagraph>\d+)))?`;
const POINT = String.raw`(?:\s*,?\s*(?:\((?<parenthesizedPoint>[a-z])\)|(?:(?:${labelSource(EU_PROVISION_POINT_LABELS)})\s*)?(?<point>[a-z])\)))?`;
// Both components are bounded by non-digits: a longer number is a different
// (or unsupported) instrument, never a truncated prefix of one.
const YEAR_NUMBER = String.raw`(?<!\d)(?<first>\d{1,4})\s*\/\s*(?<second>\d{1,4})(?!\d)`;
const EU_MARKER_SOURCE = String.raw`(?:EU|EÚ|UE|EG|EC|ES|CE|WE|EK|EEC|EHS|EWG|EGK)(?![\p{L}\p{N}])`;
const EU_MARKER = String.raw`(?:\(\s*${EU_MARKER_SOURCE}\s*\)\s*)?`;
const NATIONAL_AUTHORITY_SUFFIX = String.raw`(?!(?:\s*,?\s*)(?:del Comune|della Regione|dello Stato|du maire|du conseil municipal|du gouvernement|national|domestic)(?!\p{L}))`;
const NATIONAL_COLLECTION = String.raw`(?!(?:\s*,?\s*)(?:Sb(?:\.|írky\s+zákonů)?|Zb\.?|Zbierky\s+zákonov|Z\.?\s*z\.|Dz\.?\s*U\.?|Coll\.)(?!\p{L}))`;
const NUMBER_MARKER = String.raw`(?<hasNumberFirst>(?:No\.?|Nr\.?|č\.?|c\.|n\.)\s*)?`;
const LINK = String.raw`\s*,?\s*(?:of\s+(?:the\s+)?|de\s+(?:la\s+|l[’']\s*)?|du\s+|der\s+|des\s+|del(?:lo|la)?\s+|dell[’']\s*)?`;
const HUNGARIAN_REFERENCE = String.raw`(?<![\p{L}\d])(?<article>\d+[a-zA-Z]?)\.\s*cikk(?:ének|e|ét|ben)?(?!\p{L})(?:\s*\(\s*(?<parenParagraph>\d+)\s*\)\s*bekezd(?:és(?:ét|e|ében)?)?)?(?:\s*(?<point>[a-z])\)\s*pont(?:ja|ját|ban)?)?`;

const numberedInstrumentSources = (kind: EuActKind) => {
  const prefixes = [
    ...new Set(
      Object.values(EU_INSTRUMENT_LANGUAGE_PROFILES).map(
        (profile) =>
          String.raw`${profile[kind]}(?!\p{L})\s*(?:${profile.issuer}\s+)?${EU_MARKER}(?:${profile.issuer}\s+)?`,
      ),
    ),
  ];
  return [
    String.raw`(?<!\p{L})(?:${prefixes.join("|")})${NUMBER_MARKER}${YEAR_NUMBER}(?:\s*\/${EU_MARKER_SOURCE})?(?![\p{L}\d/])${NATIONAL_COLLECTION}${NATIONAL_AUTHORITY_SUFFIX}`,
    String.raw`(?<!\d)${EU_MARKER}${YEAR_NUMBER}\s*\/${EU_MARKER_SOURCE}\s*${EU_INSTRUMENT_LANGUAGE_PROFILES.hu[kind]}(?!\p{L})`,
    String.raw`(?<!\d)\(\s*${EU_MARKER_SOURCE}\s*\)\s*${YEAR_NUMBER}\s*${EU_INSTRUMENT_LANGUAGE_PROFILES.hu[kind]}(?!\p{L})`,
  ];
};

const PRIMARY_ALIASES = {
  teu: String.raw`(?:TEU|SEU|ZEÚ|EUV|EUSZ|TUE|Treaty on European Union|Smlouvy o Evropské unii|Zmluvy o Európskej únii|Traktatu o Unii Europejskiej|Vertrag(?:s)? über die Europäische Union|traité sur l’Union européenne)`,
  tfeu: String.raw`(?:TFEU|SFEU|ZFEÚ|AEUV|EUMSZ|TFUE|Treaty on the Functioning of the European Union|Smlouvy o fungování Evropské unie|Zmluvy o fungovaní Európskej únie|Traktatu o funkcjonowaniu Unii Europejskiej|Vertrag(?:s)? über die Arbeitsweise der Europäischen Union|traité sur le fonctionnement de l’Union européenne)`,
  charter: String.raw`(?:Charter of Fundamental Rights(?: of the European Union)?|Listiny základních práv Evropské unie|Charty základných práv Európskej únie|Karty praw podstawowych(?: Unii Europejskiej)?|Charta der Grundrechte(?: der Europäischen Union)?|Charte des droits fondamentaux(?: de l’Union européenne)?|Európai Unió Alapjogi Chartája|GRCh)`,
} as const satisfies Record<keyof typeof EU_PRIMARY_WORKS, string>;
const REFERENCE_PATTERNS = [
  new RegExp(String.raw`^${ARTICLE}${PARAGRAPH}${POINT}\s*$`, "iu"),
  new RegExp(String.raw`^${HUNGARIAN_REFERENCE}\s*$`, "iu"),
];

export const parseEuProvisionReference = (
  raw: string,
): ProvisionReference | null => {
  for (const pattern of REFERENCE_PATTERNS) {
    const match = pattern.exec(raw);
    if (match !== null) {
      return referenceFrom(match.groups ?? {});
    }
  }
  return null;
};

const normalizeYear = (raw: string): number => {
  const year = Number(raw);
  if (raw.length === 4) {
    return year;
  }
  return year >= 50 ? 1900 + year : 2000 + year;
};

type NumberedActIdentityOptions = {
  kind: EuActKind;
  groups: Record<string, string | undefined>;
  maxYear: number;
};

const numberedActIdentity = ({
  kind,
  groups,
  maxYear,
}: NumberedActIdentityOptions): EuActIdentity | null => {
  const first = groups["first"];
  const second = groups["second"];
  if (first === undefined || second === undefined) {
    return null;
  }
  const explicitlyNumberFirst = groups["hasNumberFirst"] !== undefined;
  const candidates: EuActIdentity[] = [];
  for (const order of ["year-number", "number-year"] as const) {
    const rawYear = order === "year-number" ? first : second;
    const rawNumber = order === "year-number" ? second : first;
    const isUnambiguousLegacyNumberYear =
      order === "number-year" &&
      rawNumber.length === 4 &&
      rawYear.length === 2 &&
      normalizeYear(rawYear) < 1999;
    // Without an explicit number marker, a sole four-digit component is the year.
    // Legacy regulations also used NNNN/YY before 1999, which is unambiguous.
    // Do not rescue a future year by treating it as an older act's number.
    if (
      !explicitlyNumberFirst &&
      (first.length === 4) !== (second.length === 4) &&
      rawYear.length !== 4 &&
      !isUnambiguousLegacyNumberYear
    ) {
      continue;
    }
    if (rawYear.length !== 2 && rawYear.length !== 4) {
      continue;
    }
    const year = normalizeYear(rawYear);
    const number = Number(rawNumber);
    if (year < 1950 || year > maxYear || number < 1 || number > 9999) {
      continue;
    }
    const era = year >= 2015 ? "from2015" : "before2015";
    // Short years belong to legacy numbering; modern identifiers print four digits.
    if (era === "from2015" && rawYear.length !== 4) {
      continue;
    }
    const expectedOrder = explicitlyNumberFirst
      ? "number-year"
      : ACT_NUMBER_ORDERS[kind][era];
    if (order !== expectedOrder) {
      continue;
    }
    candidates.push(actIdentity(kind, year, number));
  }
  // Two plausible year/number readings are ambiguous, never a guessed identity.
  return candidates.length === 1 ? (candidates.at(0) ?? null) : null;
};

const referenceFrom = (groups: Record<string, string | undefined>) => {
  const rawSection = groups["article"];
  if (rawSection === undefined) {
    return null;
  }
  const matched = /^(?<number>\d+)(?<suffix>[a-zA-Z]?)$/u.exec(rawSection);
  const number = matched?.groups?.["number"];
  if (number === undefined || Number(number) < 1) {
    return null;
  }
  return {
    letter:
      groups["parenthesizedPoint"]?.toLowerCase() ??
      groups["point"]?.toLowerCase() ??
      null,
    openEnded: false,
    point: null,
    section: Number(number),
    sectionSuffix: matched?.groups?.["suffix"]?.toLowerCase() || null,
    sentence: null,
    subsection: groups["parenParagraph"] ?? groups["wordParagraph"] ?? null,
    unit: "article" as const,
  } satisfies ProvisionReference;
};

export type EuCitationSpan = { start: number; end: number };

export type LocatedEuInstrumentReference = EuCitationSpan & {
  act: EuActIdentity;
  source: LocatedEuProvisionCitation["source"];
};

type EuInstrumentRule = {
  source: LocatedEuProvisionCitation["source"];
  pattern: string;
  resolve: (
    groups: Record<string, string | undefined>,
    maxYear: number,
  ) => EuActIdentity | null;
};

const INSTRUMENT_RULES: readonly EuInstrumentRule[] = [
  ...Object.values(EU_ACT_KINDS).flatMap(({ celexLetter }) => {
    const kind = celexLetter === "L" ? "directive" : "regulation";
    return numberedInstrumentSources(kind).map((pattern) => ({
      source: "number" as const,
      pattern,
      resolve: (groups: Record<string, string | undefined>, maxYear: number) =>
        numberedActIdentity({ kind, groups, maxYear }),
    }));
  }),
  ...Object.values(EU_ACT_ALIASES).map((alias) => ({
    source: "alias" as const,
    pattern: String.raw`(?<!\p{L})(?:${alias.patterns.join("|")})(?![\p{L}\p{N}])`,
    resolve: (_groups: Record<string, string | undefined>, maxYear: number) =>
      alias.year <= maxYear
        ? actIdentity(alias.kind, alias.year, alias.number)
        : null,
  })),
  ...Object.values(EU_PRIMARY_WORKS).map((act) => ({
    source: "alias" as const,
    pattern: String.raw`(?<!\p{L})${PRIMARY_ALIASES[act.kind]}(?![\p{L}\p{N}])(?:\s*\((?<edition>2008|2010|2012|2016)\))?`,
    resolve: (groups: Record<string, string | undefined>, maxYear: number) =>
      groups["edition"] === undefined || Number(groups["edition"]) <= maxYear
        ? act
        : null,
  })),
];

const INSTRUMENT_MATCHERS = INSTRUMENT_RULES.map((rule) => ({
  ...rule,
  instrumentPattern: new RegExp(rule.pattern, "giu"),
  citationPatterns: [
    String.raw`${ARTICLE}${PARAGRAPH}${POINT}`,
    HUNGARIAN_REFERENCE,
  ].flatMap((referencePattern) => {
    const instrument = `(?<instrument>${rule.pattern})`;
    const provision = `(?<provision>${referencePattern})`;
    const patterns = [String.raw`${provision}${LINK}${instrument}`];
    if (referencePattern === HUNGARIAN_REFERENCE) {
      patterns.push(String.raw`${instrument}\s+${provision}`);
    }
    return patterns.map((pattern) => new RegExp(pattern, "dgiu"));
  }),
}));

type LocateEuProvisionCitationsOptions = {
  /** ISO decision date; an unknown date admits no future secondary-law year. */
  citedOn?: string | null;
};

const citingYear = ({ citedOn }: LocateEuProvisionCitationsOptions): number => {
  const currentYear = Temporal.Now.plainDateISO("UTC").year;
  return citedOn === null || citedOn === undefined
    ? currentYear
    : Math.min(currentYear, Number(citedOn.slice(0, 4)));
};

const precededByNationalQualifier = (text: string, start: number): boolean =>
  /\b(?:national|domestic)\s+$/iu.test(text.slice(0, start));

/** Explicit instrument mentions for the shared national/EU grammar boundary. */
export const locateEuInstrumentReferences = (
  text: string,
  options: LocateEuProvisionCitationsOptions = {},
): LocatedEuInstrumentReference[] => {
  const maxYear = citingYear(options);
  if (!Number.isInteger(maxYear) || maxYear < 1950) {
    return [];
  }
  const found: LocatedEuInstrumentReference[] = [];
  for (const rule of INSTRUMENT_MATCHERS) {
    for (const match of text.matchAll(rule.instrumentPattern)) {
      const act = rule.resolve(match.groups ?? {}, maxYear);
      if (act !== null && !precededByNationalQualifier(text, match.index)) {
        found.push({
          act,
          source: rule.source,
          start: match.index,
          end: match.index + match[0].length,
        });
      }
    }
  }
  return found
    .toSorted((a, b) => a.start - b.start)
    .filter(
      (entry, index, entries) =>
        !entries
          .slice(0, index)
          .some(
            (other) =>
              other.start === entry.start &&
              other.end === entry.end &&
              other.act.celex === entry.act.celex,
          ),
    );
};

const appliedVersionFrom = (
  match: RegExpExecArray,
  act: EuActIdentity,
): AppliedProvisionVersion => {
  const edition = match.groups?.["edition"];
  if (edition === undefined || act.number !== null) {
    return { type: "not_stated" };
  }
  const letter = { teu: "M", tfeu: "E", charter: "P" } as const;
  return {
    type: "stated_version",
    amendmentWorkIdentifier: `1${edition}${letter[act.kind]}/TXT`,
    evidence: {
      start: match.index,
      end: match.index + match[0].length,
      kind: "stated_version",
    },
  };
};

/** Locate adjacent provision/instrument mentions without requiring hosted act text. */
export const locateEuProvisionCitations = (
  text: string,
  options: LocateEuProvisionCitationsOptions = {},
): LocatedEuProvisionCitation[] => {
  const maxYear = citingYear(options);
  if (!Number.isInteger(maxYear) || maxYear < 1950) {
    return [];
  }
  const citations: LocatedEuProvisionCitation[] = [];
  for (const rule of INSTRUMENT_MATCHERS) {
    for (const pattern of rule.citationPatterns) {
      for (const match of text.matchAll(pattern)) {
        const act = rule.resolve(match.groups ?? {}, maxYear);
        const reference = referenceFrom(match.groups ?? {});
        const instrumentIndices = match.indices?.groups?.["instrument"];
        const provisionIndices = match.indices?.groups?.["provision"];
        if (act === null || reference === null) {
          continue;
        }
        if (instrumentIndices === undefined || provisionIndices === undefined) {
          panic("EU citation matcher did not retain occurrence spans");
        }
        if (precededByNationalQualifier(text, instrumentIndices[0])) {
          continue;
        }
        citations.push({
          act,
          reference,
          source: rule.source,
          appliedVersion: appliedVersionFrom(match, act),
          start: match.index,
          end: match.index + match[0].length,
          instrumentSpan: {
            start: instrumentIndices[0],
            end: instrumentIndices[1],
          },
          provisionSpan: {
            start: provisionIndices[0],
            end: provisionIndices[1],
          },
          jurisdiction: "EU",
        });
      }
    }
  }
  // Two explicit instruments claiming the same printed path are ambiguous.
  return citations
    .filter(
      (entry) =>
        !citations.some(
          (other) =>
            other.act.celex !== entry.act.celex &&
            other.provisionSpan.start < entry.provisionSpan.end &&
            entry.provisionSpan.start < other.provisionSpan.end,
        ),
    )
    .toSorted((a, b) => a.start - b.start)
    .filter(
      (entry, index, entries) =>
        !entries
          .slice(0, index)
          .some(
            (other) =>
              other.start === entry.start &&
              other.end === entry.end &&
              other.act.celex === entry.act.celex,
          ),
    );
};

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
