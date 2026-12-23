import { statuteActLabel } from "@stll/api-contract/statute-act-number";
import { parsePlainDate } from "@stll/time";
import type { Temporal } from "@stll/time";

import { capitalized } from "./citation-draft";
import type { CitableStatute } from "./citation-source";
import { joinPresent } from "./citation-text";
import { czechDate } from "./decision-citation";

/** A country whose acts go by a kind and a number in its gazette. */
export type GazetteCountry = "CZ" | "SK";

const GAZETTE_COUNTRIES: Readonly<Record<string, GazetteCountry>> = {
  CZ: "CZ",
  CZE: "CZ",
  SK: "SK",
  SVK: "SK",
};

/** `country` in either ISO 3166-1 form; null where acts are named otherwise. */
export const gazetteCountryOf = (country: string): GazetteCountry | null =>
  GAZETTE_COUNTRIES[country.toUpperCase()] ?? null;

/**
 * The genitive a provision puts its act in: "§ 1 zákona". One list for both
 * languages, since the Slovak gazette also holds acts under Czech names.
 */
export const GENITIVES = {
  dekret: "dekretu",
  dodatek: "dodatku",
  dohoda: "dohody",
  "jiný právní akt": "jiného právního aktu",
  "nariadenie vlády": "nariadenia vlády",
  nariadenie: "nariadenia",
  "nařízení vlády": "nařízení vlády",
  nařízení: "nařízení",
  nález: "nálezu",
  oběžník: "oběžníku",
  opatrenie: "opatrenia",
  opatření: "opatření",
  oprava: "opravy",
  "organizační a jednací řád": "organizačního a jednacího řádu",
  oznámenie: "oznámenia",
  oznámení: "oznámení",
  pravidla: "pravidel",
  pravidlá: "pravidiel",
  predpis: "predpisu",
  předpis: "předpisu",
  "redakčné oznámenie": "redakčného oznámenia",
  "redakční sdělení": "redakčního sdělení",
  "rokovací poriadok": "rokovacieho poriadku",
  rozhodnutie: "rozhodnutia",
  rozhodnutí: "rozhodnutí",
  sdělení: "sdělení",
  smernica: "smernice",
  smlouva: "smlouvy",
  směrnice: "směrnice",
  stanovy: "stanov",
  zásady: "zásad",
  usnesení: "usnesení",
  uznesenie: "uznesenia",
  "vládna vyhláška": "vládnej vyhlášky",
  "vládne nariadenie": "vládneho nariadenia",
  "vládne uznesenie": "vládneho uznesenia",
  "vládní nařízení": "vládního nařízení",
  "vládní vyhláška": "vládní vyhlášky",
  vyhláška: "vyhlášky",
  výnos: "výnosu",
  zmluva: "zmluvy",
  zákon: "zákona",
  "zákonné opatrenie": "zákonného opatrenia",
  "zákonné opatření": "zákonného opatření",
  úmluva: "úmluvy",
  "úplné znenie": "úplného znenia",
  "úplné znění": "úplného znění",
  "ústavní dekret": "ústavního dekretu",
  "ústavní zákon": "ústavního zákona",
  "ústavný zákon": "ústavného zákona",
} as const satisfies Record<string, string>;

type GazetteActKind = keyof typeof GENITIVES;

const isGazetteActKind = (word: string): word is GazetteActKind =>
  Object.hasOwn(GENITIVES, word);
/** Longest first: "zákonné opatření" is not a "zákon". */
const KINDS = Object.keys(GENITIVES)
  .filter(isGazetteActKind)
  .toSorted((left, right) => right.length - left.length);
/** A code or a named act: "trestný zákon", "zákonník práce". */
const NAMED_LAW_RE = /^zákonník(?= |$)| zákon(?:ník)?$/u;

/**
 * The kind a record states. Records take it from the heading of the act, so it
 * may carry the issuer or the subject after it ("vyhláška ministra financí");
 * a citation leaves those out. A longer word is another kind. Null where no kind is recognised, which the
 * citation calls by the gazette's neutral word.
 */
const statedKind = (stated: string): GazetteActKind | null =>
  KINDS.find((kind) => stated === kind || stated.startsWith(`${kind} `)) ??
  (NAMED_LAW_RE.test(stated) ? "zákon" : null);

/** The words of a citation in the language of the gazette. */
const WORDS = {
  CZ: { inForceOn: "ve znění účinném k", separator: ", ", unnamed: "předpis" },
  SK: { inForceOn: "v znení účinnom k", separator: " ", unnamed: "predpis" },
} as const satisfies Record<
  GazetteCountry,
  {
    inForceOn: string;
    /** Between the number and the name, and before the wording cited. */
    separator: string;
    /** Stands in for the kind of an act whose record states none. */
    unnamed: GazetteActKind;
  }
>;

type GazetteAct = {
  /** The day whose wording is cited; null cites the act without a day. */
  asOf: Temporal.PlainDate | null;
  /** What the act is, in the nominative. */
  kind: GazetteActKind | null;
  name: string | null;
  /** "89/2012 Sb." */
  number: string | null;
  provision: string | null;
};

/**
 * "§ 2913 zákona č. 89/2012 Sb., občanský zákoník, ve znění účinném k
 * 1. 1. 2024"; Slovak sets no commas: "§ 13 zákona č. 311/2001 Z. z. Zákonník
 * práce v znení účinnom k 30. 6. 2004".
 */
export const formatGazetteAct = (
  { asOf, kind, name, number, provision }: GazetteAct,
  country: GazetteCountry,
): string => {
  const { inForceOn, separator, unnamed } = WORDS[country];
  const nominative = kind ?? unnamed;
  const numbered = number === null ? null : `č. ${number}`;
  const act =
    provision === null
      ? joinPresent([capitalized(nominative), numbered], " ")
      : joinPresent([provision, GENITIVES[nominative], numbered], " ");
  return joinPresent(
    [act, name, asOf === null ? null : `${inForceOn} ${czechDate(asOf)}`],
    separator,
  );
};

type NationalStatuteInput = Pick<
  CitableStatute,
  "country" | "eli" | "title"
> & {
  /** The publisher's kind of act, in its own language. */
  documentType: string | null;
  /** The provision a quotation sits in; null outside any provision. */
  provision: string | null;
  /** The day the consolidation quoted came into force, ISO 8601. */
  versionValidFrom: string | null;
};

/** The number a Czech title opens with, its gazette included. */
const PRINTED_NUMBER_RE = /^\d+\/\d{4} [^,]+(?=, )/u;
const JOINED_NAME_RE = /^(?:jímž|kterou|kterým|ktorou|ktorým|o) /u;
/** Older titles close as a sentence; an abbreviation keeps its period. */
const CLOSING_PERIOD_RE = /(?<=\p{L}{4})\.$/u;

/** The name without the kind some titles repeat: "Zákon, kterým se mění". */
const withoutKind = (name: string, kind: string): string => {
  if (!name.toLowerCase().startsWith(kind)) {
    return name;
  }
  const rest = name.slice(kind.length).replace(/^,? /u, "");
  return JOINED_NAME_RE.test(rest) ? rest : name;
};

const gazetteActOf = ({
  documentType,
  eli,
  provision,
  title,
  versionValidFrom,
}: NationalStatuteInput): GazetteAct => {
  const label = statuteActLabel({ eli, title });
  const stated = documentType?.trim().toLowerCase() ?? "";
  const name = label.name?.replace(CLOSING_PERIOD_RE, "") ?? null;
  return {
    asOf: versionValidFrom === null ? null : parsePlainDate(versionValidFrom),
    kind: statedKind(stated),
    name: name === null || stated === "" ? name : withoutKind(name, stated),
    number: PRINTED_NUMBER_RE.exec(title)?.[0] ?? label.number,
    provision,
  };
};

/**
 * A citation of a statute passage in the form of the act's own country. Czech
 * and Slovak acts have one here; elsewhere the pieces the document states about
 * itself are named in turn, without a jurisdiction's connective words, and the
 * consolidation is dated in ISO 8601 so that "as at" is clear in every locale.
 */
export const formatNationalStatute = (act: NationalStatuteInput): string => {
  const { country, eli, provision, title, versionValidFrom } = act;
  const gazetteCountry = gazetteCountryOf(country);
  if (gazetteCountry !== null) {
    return formatGazetteAct(gazetteActOf(act), gazetteCountry);
  }
  const identity = [provision, title, eli]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "")
    .join(", ");

  return versionValidFrom === null || versionValidFrom.trim() === ""
    ? identity
    : `${identity} (${versionValidFrom})`;
};
