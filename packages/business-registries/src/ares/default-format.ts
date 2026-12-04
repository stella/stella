import { ARES_COURT_INSTRUMENTAL_TOKEN } from "./court-names.js";

export const ARES_ACTIVE_TRADE_LICENCES_TOKEN =
  "active trade licences" as const;

export const ARES_FILE_REFERENCE_TOKEN = "file reference" as const;

export const ARES_IDENTIFIER_SPACED_TOKEN = "registry number spaced" as const;

const EIGHT_DIGITS_RE = /^\d{8}$/u;

/** Czech practice groups an eight-digit IČO as "ddd dd ddd". Anything else
 *  (already grouped, foreign, malformed) is returned untouched, which also
 *  makes the grouping idempotent. */
export const formatAresIdentifierSpaced = (identifier: string): string =>
  EIGHT_DIGITS_RE.test(identifier)
    ? `${identifier.slice(0, 3)} ${identifier.slice(3, 5)} ${identifier.slice(5)}`
    : identifier;

// FORMA company codes: v.o.s., s.r.o., k.s., a.s., and European company.
export const isAresCommercialCompany = (legalForm: string | null): boolean =>
  legalForm !== null && ["111", "112", "113", "121", "932"].includes(legalForm);

// Registry-language legal wording, shared by the editor and default renderer.
export const ARES_DEFAULT_FORMAT_PARTS: Record<
  "name" | "address" | "identifier" | "registration",
  string
> = {
  name: "**[company name]**",
  address: "se sídlem [address]",
  identifier: `IČO: [${ARES_IDENTIFIER_SPACED_TOKEN}]`,
  registration: `zapsaná v obchodním rejstříku vedeném [${ARES_COURT_INSTRUMENTAL_TOKEN}] pod sp. zn. [${ARES_FILE_REFERENCE_TOKEN}]`,
};

export const ARES_DEFAULT_FORMAT: string = Object.values(
  ARES_DEFAULT_FORMAT_PARTS,
).join(", ");
