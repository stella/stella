import { panic } from "better-result";

import { MAGYAR_KOZLONY_WORK_URN_PREFIX } from "./magyar-kozlony-designation";
import {
  isPublicCountry,
  PUBLIC_COUNTRIES,
  type PublicCountry,
} from "./public-country-capability";
import { isPolishActWorkEli } from "./statute-identity";

/**
 * How a country's statute publisher names a Work, which is the identifier
 * the corpus stores it under and an agent passes back as `eli`.
 *
 * - `eli`: `<origin>/eli/<jurisdiction>/<collection>/<year>/<number>`. A
 *   short spelling (`/eli/cz/sb/2012/89`) is read back under the origin.
 * - `magyar_kozlony`: the Magyar Közlöny states no ELIs; the Work is its
 *   act designation folded under a URN prefix
 *   (`urn:hu:magyar-kozlony:2013-evi-v-torveny`), read by
 *   `magyar-kozlony-designation`.
 * - `polish_gazette`: `<origin>/eli/<gazette>/<year>/<position>`, an ELI
 *   with the gazette (`DU`, `MP`) where others name a jurisdiction and a
 *   collection, read by `statute-identity`.
 * - `codified`: each section of a code is a Work under its publisher's own
 *   address, one prefix per code (`/us/usc/t42/s1983`). It carries no act
 *   number or year.
 * - `undeclared`: no statute of the country is public yet.
 *
 * Total over the public country list, so no country reaches the statute
 * readers without saying how its Works are named.
 */
export type StatuteWorkIdentifierForm =
  | { type: "eli"; jurisdiction: string; origin: string }
  | { type: "magyar_kozlony"; prefix: string }
  | { type: "polish_gazette" }
  | { type: "codified"; prefixes: readonly string[] }
  | { type: "undeclared"; reason: string };

const UNDECLARED = {
  type: "undeclared",
  reason: "No statute of this country is public yet.",
} as const satisfies StatuteWorkIdentifierForm;

export const STATUTE_WORK_IDENTIFIERS = {
  AUT: UNDECLARED,
  BRA: UNDECLARED,
  ESP: UNDECLARED,
  COE: UNDECLARED,
  CZE: { type: "eli", jurisdiction: "cz", origin: "https://www.e-sbirka.cz" },
  EU: UNDECLARED,
  GBR: UNDECLARED,
  HUN: { type: "magyar_kozlony", prefix: MAGYAR_KOZLONY_WORK_URN_PREFIX },
  ITA: UNDECLARED,
  POL: { type: "polish_gazette" },
  SVK: { type: "eli", jurisdiction: "sk", origin: "https://www.slov-lex.sk" },
  USA: {
    type: "codified",
    prefixes: ["/us/usc/t", "https://www.ecfr.gov/current/title-"],
  },
} as const satisfies Record<PublicCountry, StatuteWorkIdentifierForm>;

const FORMS: readonly StatuteWorkIdentifierForm[] = Object.values(
  STATUTE_WORK_IDENTIFIERS,
);

/** ELI jurisdiction segment (`cz`) to the publisher origin its Works carry. */
export const STATUTE_ELI_PUBLISHER_ORIGINS: Readonly<Record<string, string>> =
  Object.fromEntries(
    FORMS.flatMap((form) =>
      form.type === "eli" ? [[form.jurisdiction, form.origin] as const] : [],
    ),
  );

/** The URN prefixes Works of publishers without ELIs are named under. */
export const STATUTE_WORK_URN_PREFIXES: readonly string[] = FORMS.flatMap(
  (form) => (form.type === "magyar_kozlony" ? [form.prefix] : []),
);

/**
 * How a stored country code's Works are named. A code outside the public
 * list holds no public statutes, so it is undeclared like a pending one.
 */
export const statuteWorkIdentifierForm = (
  country: string,
): StatuteWorkIdentifierForm => {
  const canonical = country.trim().toUpperCase();
  return isPublicCountry(canonical)
    ? STATUTE_WORK_IDENTIFIERS[canonical]
    : UNDECLARED;
};

const formNames = (
  form: StatuteWorkIdentifierForm,
  identifier: string,
): boolean => {
  switch (form.type) {
    case "eli":
      return identifier.startsWith(`${form.origin}/eli/${form.jurisdiction}/`);
    case "magyar_kozlony":
      return identifier.startsWith(form.prefix);
    case "polish_gazette":
      return isPolishActWorkEli(identifier);
    case "codified":
      return form.prefixes.some((prefix) => identifier.startsWith(prefix));
    case "undeclared":
      return false;
    default:
      form satisfies never;
      return panic("Unknown statute work identifier form");
  }
};

/** The country whose publisher names its Works the way a stored identifier is written, or null. */
export const statuteIdentifierCountry = (
  identifier: string,
): PublicCountry | null =>
  PUBLIC_COUNTRIES.find((country) =>
    formNames(STATUTE_WORK_IDENTIFIERS[country], identifier),
  ) ?? null;
