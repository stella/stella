import { US_ABBREVIATED_COURTS } from "@stll/api-contract/us-court-abbreviations";
import type { UsAbbreviatedCourtId } from "@stll/api-contract/us-court-abbreviations";

/**
 * IndigoBook month abbreviations. A fixed table, not a locale formatter: the
 * convention belongs to the court, not to the reader's locale settings.
 */
export const INDIGOBOOK_MONTHS = [
  "Jan.",
  "Feb.",
  "Mar.",
  "Apr.",
  "May",
  "June",
  "July",
  "Aug.",
  "Sept.",
  "Oct.",
  "Nov.",
  "Dec.",
] as const;

/**
 * The IndigoBook court abbreviation of each abbreviated court. Total over
 * those courts, so listing a court cannot compile without deciding its form.
 */
const US_COURT_INDIGOBOOK_ABBREVIATIONS = {
  scotus: "U.S.",
} as const satisfies Record<UsAbbreviatedCourtId, string>;

const ABBREVIATED_COURT_BY_NAME: ReadonlyMap<string, UsAbbreviatedCourtId> =
  new Map(
    US_ABBREVIATED_COURTS.map(({ canonicalName, id }) => [canonicalName, id]),
  );

/**
 * A USA decision is stored under its court's canonical name, so the name
 * finds the abbreviation; null for a court without a decided one.
 */
export const abbreviatedUsCourt = (court: string): string | null => {
  const id = ABBREVIATED_COURT_BY_NAME.get(court);
  return id === undefined ? null : US_COURT_INDIGOBOOK_ABBREVIATIONS[id];
};

const CIRCUITS = {
  First: "1st",
  Second: "2d",
  Third: "3d",
  Fourth: "4th",
  Fifth: "5th",
  Sixth: "6th",
  Seventh: "7th",
  Eighth: "8th",
  Ninth: "9th",
  Tenth: "10th",
  Eleventh: "11th",
  "D.C.": "D.C.",
  "District of Columbia": "D.C.",
  Federal: "Fed.",
} as const;

/** The Indigo Book, 2nd edition, table T12.1. */
export const STATES = {
  Alabama: "Ala.",
  Alaska: "Alaska",
  Arizona: "Ariz.",
  Arkansas: "Ark.",
  California: "Cal.",
  Colorado: "Colo.",
  Connecticut: "Conn.",
  Delaware: "Del.",
  "District of Columbia": "D.C.",
  Florida: "Fla.",
  Georgia: "Ga.",
  Guam: "Guam",
  Hawaii: "Haw.",
  Idaho: "Idaho",
  Illinois: "Ill.",
  Indiana: "Ind.",
  Iowa: "Iowa",
  Kansas: "Kan.",
  Kentucky: "Ky.",
  Louisiana: "La.",
  Maine: "Me.",
  Maryland: "Md.",
  Massachusetts: "Mass.",
  Michigan: "Mich.",
  Minnesota: "Minn.",
  Mississippi: "Miss.",
  Missouri: "Mo.",
  Montana: "Mont.",
  Nebraska: "Neb.",
  Nevada: "Nev.",
  "New Hampshire": "N.H.",
  "New Jersey": "N.J.",
  "New Mexico": "N.M.",
  "New York": "N.Y.",
  "North Carolina": "N.C.",
  "North Dakota": "N.D.",
  Ohio: "Ohio",
  Oklahoma: "Okla.",
  Oregon: "Or.",
  Pennsylvania: "Pa.",
  "Puerto Rico": "P.R.",
  "Rhode Island": "R.I.",
  "South Carolina": "S.C.",
  "South Dakota": "S.D.",
  Tennessee: "Tenn.",
  Texas: "Tex.",
  Utah: "Utah",
  Vermont: "Vt.",
  Virginia: "Va.",
  Washington: "Wash.",
  "West Virginia": "W. Va.",
  Wisconsin: "Wis.",
  Wyoming: "Wyo.",
} as const;

const abbreviationsOf = (
  table: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> => new Map(Object.entries(table));

const CIRCUIT_ABBREVIATIONS = abbreviationsOf(CIRCUITS);
const STATE_ABBREVIATIONS = abbreviationsOf(STATES);

const CIRCUIT_COURT_RE =
  /^(?:United States )?Court of Appeals(?: for the|,) (?<circuit>.+) Circuit$/u;
const DISTRICT_COURT_RE =
  /^(?:United States )?District Court, (?<district>(?:[CEMNSW]\.)?D\.|District of) (?<state>.+)$/u;
const HIGH_COURT_RE =
  /^Supreme (?:Judicial )?Court(?: of Appeals)? of (?:the State of )?(?<state>.+)$/u;
const NAMED_HIGH_COURT_RE = /^(?<state>.+) Supreme (?:Judicial )?Court$/u;
const APPEALS_COURT_RE = /^Court of Appeals of (?<state>.+)$/u;

/**
 * Courts whose name does not follow the pattern of their level (table T3).
 * The highest courts of New York, Maryland and the District of Columbia have
 * been called Courts of Appeals; New York's Supreme Court is a trial court.
 */
const NAMED_COURTS = new Map([
  ["Appellate Court of Connecticut", "Conn. App. Ct."],
  ["Appellate Court of Illinois", "Ill. App. Ct."],
  [
    "Appellate Division of the Supreme Court of the State of New York",
    "N.Y. App. Div.",
  ],
  ["California Court of Appeal", "Cal. Ct. App."],
  ["Court of Appeals of Maryland", "Md."],
  ["Court of Appeals of New York", "N.Y."],
  ["Court of Appeals of Texas", "Tex. App."],
  ["Court of Appeals of the District of Columbia", "D.C."],
  ["Court of Criminal Appeals of Texas", "Tex. Crim. App."],
  ["Court of Special Appeals of Maryland", "Md. Ct. Spec. App."],
  ["District Court of Appeal of Florida", "Fla. Dist. Ct. App."],
  ["District Court, District of Columbia", "D.D.C."],
  ["District of Columbia Court of Appeals", "D.C."],
  ["Massachusetts Appeals Court", "Mass. App. Ct."],
  ["New York Court of Appeals", "N.Y."],
  ["New York Supreme Court", "N.Y. Sup. Ct."],
  ["United States District Court for the District of Columbia", "D.D.C."],
  ["Superior Court of Pennsylvania", "Pa. Super. Ct."],
  ["Supreme Court of New York", "N.Y. Sup. Ct."],
  ["Supreme Court of the State of New York", "N.Y. Sup. Ct."],
]);

const stateIn = (pattern: RegExp, court: string): string | undefined =>
  STATE_ABBREVIATIONS.get(pattern.exec(court)?.groups?.["state"] ?? "");

const SINGLE_CAPITALS_RE = /^(?:[A-Z]\.)+$/u;

/** R12.2: "S.D.N.Y." closes up single capitals, "E.D. Pa." does not. */
const districtCourt = (court: string): string | null => {
  const named = DISTRICT_COURT_RE.exec(court)?.groups;
  const state = STATE_ABBREVIATIONS.get(named?.["state"] ?? "");
  const district = named?.["district"]?.replace("District of", "D.");
  if (district === undefined || state === undefined) {
    return null;
  }
  return SINGLE_CAPITALS_RE.test(state)
    ? `${district}${state}`
    : `${district} ${state}`;
};

/**
 * A court as the parenthetical of a citation names it (Indigo Book R12.2,
 * T1.1, T3, T12.1); null for a court these tables do not settle.
 */
export const indigoCourt = (court: string): string | null => {
  const named = abbreviatedUsCourt(court) ?? NAMED_COURTS.get(court);
  if (named !== undefined) {
    return named;
  }
  const circuit = CIRCUIT_ABBREVIATIONS.get(
    CIRCUIT_COURT_RE.exec(court)?.groups?.["circuit"] ?? "",
  );
  if (circuit !== undefined) {
    return `${circuit} Cir.`;
  }
  const appeals = stateIn(APPEALS_COURT_RE, court);
  if (appeals !== undefined) {
    return `${appeals} Ct. App.`;
  }
  return (
    districtCourt(court) ??
    stateIn(HIGH_COURT_RE, court) ??
    stateIn(NAMED_HIGH_COURT_RE, court) ??
    null
  );
};

const SERIES_RE = / ?(?:2d|3d|\dth)$/u;
const COURT_OF_STATE_RE =
  /^(?<state>.+?) (?<level>(?:Dist\. )?Ct\. App\.|App\. (?:Ct|Div)\.|Super\. Ct\.|Sup\. Ct\.)$/u;

/**
 * What of `court` its reporter leaves unsaid; null when it says it all
 * (Indigo Book R12.3.1): "399 Pa. 569 (1960)", "30 Wash. App. 392 (1981)",
 * "572 N.Y.S.2d 672 (App. Div. 1991)".
 */
export const courtBesideReporter = (
  court: string,
  reporter: string,
): string | null => {
  const series = reporter.replace(SERIES_RE, "");
  const lower = COURT_OF_STATE_RE.exec(court)?.groups;
  const level = lower?.["level"];
  const state = lower?.["state"];
  if (level === undefined || state === undefined) {
    return series === court ? null : court;
  }
  if (series === court || series === `${state} App.`) {
    return null;
  }
  return series === `${state} Rptr.` || series === `${state}S.` ? level : court;
};

const STATE_COURT_RE =
  /^(?<state>.+?)(?: (?:Dist\. )?Ct\. App\.| App\. (?:Ct|Div)\.| App\.| Crim\. App\.| Ct\. Spec\. App\.| Super\. Ct\.| Sup\. Ct\.)?$/u;

/** The state whose own court `court` is, as T12.1 abbreviates it. */
export const courtState = (court: string): string | null => {
  const state = STATE_COURT_RE.exec(indigoCourt(court) ?? "")?.groups?.[
    "state"
  ];
  return state !== undefined &&
    [...STATE_ABBREVIATIONS.values()].includes(state)
    ? state
    : null;
};
