// ARES aggregates several source registers. Codes and official names follow
// the `seznamRegistraci` (registrations) object of the ARES 1.4 OpenAPI
// description. These are registry data, not translated UI labels.
export const ARES_SOURCES = [
  "ros",
  "res",
  "vr",
  "rzp",
  "nrpzs",
  "rpsh",
  "rcns",
  "szr",
  "dph",
  "skDph",
  "sd",
  "ir",
  "ceu",
  "rs",
  "red",
  "monitor",
] as const;

/** A source register that ARES aggregates. */
export type AresSource = (typeof ARES_SOURCES)[number];

const ARES_SOURCE_NAMES: Readonly<Record<AresSource, string>> = {
  ros: "Registr osob",
  res: "Registr ekonomických subjektů",
  vr: "Veřejné rejstříky",
  rzp: "Registr živnostenského podnikání",
  nrpzs: "Národní registr poskytovatelů zdravotních služeb",
  rpsh: "Registr politických stran a hnutí",
  rcns: "Registr církví a náboženských společenství",
  szr: "Společný zemědělský registr",
  dph: "Registr plátců daně z přidané hodnoty",
  skDph: "Registr plátců daně z přidané hodnoty (skupinové DPH)",
  sd: "Registr plátců spotřební daně",
  ir: "Insolvenční rejstřík",
  ceu: "Centrální evidence úpadců",
  rs: "Registr škol",
  red: "Registr evidence dotací",
  monitor: "Monitor účetních jednotek státu",
};

/** State of a subject in one source register (ARES code list `StavZdroje`). */
export const ARES_SOURCE_STATES = [
  "AKTIVNI",
  "BUDOUCI",
  "HISTORICKY",
  "LOGICKY_SMAZANY",
  "NEEXISTUJICI",
  "POZASTAVENY",
  "ZANIKLY",
] as const;

export type AresSourceState = (typeof ARES_SOURCE_STATES)[number];

export const isAresSourceState = (value: unknown): value is AresSourceState =>
  ARES_SOURCE_STATES.some((state) => state === value);

/** The `seznamRegistraci` key that holds a source's state. */
export const aresSourceStateKey = (source: AresSource): string =>
  `stavZdroje${source.charAt(0).toUpperCase()}${source.slice(1)}`;

/**
 * Resolve an ARES `primarniZdroj` / `datovyZdroj` code. ARES documents the
 * field as free text, so an unrecognised code resolves to `null` rather
 * than being attributed to a register it may not be.
 */
export const parseAresSource = (
  code: string | undefined,
): AresSource | null => {
  if (code === undefined) {
    return null;
  }
  const normalized = code.trim().toLowerCase();
  return (
    ARES_SOURCES.find((source) => source.toLowerCase() === normalized) ?? null
  );
};

/** Official name of an ARES source register. */
export const getAresSourceName = (source: AresSource): string =>
  ARES_SOURCE_NAMES[source];
