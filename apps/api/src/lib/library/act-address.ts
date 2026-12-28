import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { statuteGazetteAbbreviation } from "@stll/api-contract/statute-gazette";
import { EU_PRIMARY_WORKS } from "@stll/legal-atlas/eu-provision-citations";
import { locateGazetteCitations } from "@stll/legal-atlas/provision-citation-grammars";
import type {
  AdmittedProvisionJurisdiction,
  WorkIdentifier,
} from "@stll/legal-atlas/provision-citation-profile";

import type { ScopeWork } from "./provision-act-context";

/**
 * The two addresses of a cited act and the way between them. The library
 * stores an act without a host (`eli/cz/sb/2000/1`), so a citation matches
 * whichever form a caller holds; the corpus stores the publisher's own address
 * (`https://…/eli/cz/sb/2000/1`). A lookup in either goes through here.
 */

const hostlessEli = (raw: string): string =>
  raw
    .trim()
    .replace(/^https?:\/\/[^/]+/iu, "")
    .replace(/^\/+/u, "");

export type NationalAct = {
  jurisdiction: AdmittedProvisionJurisdiction;
  /** How a citation prints the act (`zák. č. 1/2000 Sb.`). */
  suffix: string;
  /** The address the corpus stores the act under. */
  corpusEli: string;
  work: ScopeWork;
};

/** The act a printed number names, or null where its collection is unknown. */
export const nationalActOf = (
  { number, year, collection }: WorkIdentifier,
  jurisdiction: AdmittedProvisionJurisdiction,
): NationalAct | null => {
  const suffix = `zák. č. ${String(number)}/${String(year)} ${collection}`;
  const corpusEli = locateGazetteCitations(suffix).at(0)?.eli;
  return corpusEli === undefined
    ? null
    : { jurisdiction, suffix, corpusEli, work: { number, year } };
};

/** The national act an ELI names, or null for one no admitted profile reads. */
export const nationalActFromEli = (eli: string): NationalAct | null => {
  const { country, collection, year, number } =
    /^eli\/(?<country>cz|sk)\/(?<collection>[a-z]+)\/(?<year>\d{4})\/(?<number>\d+)$/u.exec(
      hostlessEli(eli),
    )?.groups ?? {};
  const parsedNumber = parseIntegerToken(number, { sign: "unsigned" });
  const parsedYear = parseIntegerToken(year, { sign: "unsigned" });
  if (collection === undefined || parsedNumber.isErr() || parsedYear.isErr()) {
    return null;
  }
  const work = { number: parsedNumber.value, year: parsedYear.value };
  // The publisher files the older Zbierka under `zz` too; `zb` is what a
  // person types from the act's printed abbreviation.
  const abbreviation = statuteGazetteAbbreviation(
    collection === "zb" ? "zz" : collection,
    work.year,
  );
  return abbreviation === null
    ? null
    : nationalActOf(
        { ...work, collection: abbreviation },
        country === "cz" ? "CZE" : "SVK",
      );
};

/**
 * The address the library stores an act under, from any form of it: the
 * publisher's URL, a leading-slash path or a stored address.
 */
export const normalizeLibraryEli = (raw: string): string =>
  hostlessEli(nationalActFromEli(raw)?.corpusEli ?? raw);

const EU_ELI_ORIGIN = new URL(EU_PRIMARY_WORKS.teu.eli).origin;

export type CorpusActAddress = { country: string; eli: string };

/**
 * Where the corpus stores the act a library address names, or null for an act
 * of a jurisdiction whose publisher address is not known.
 */
export const corpusActAddress = (eli: string): CorpusActAddress | null => {
  const national = nationalActFromEli(eli);
  if (national !== null) {
    return { country: national.jurisdiction, eli: national.corpusEli };
  }
  const path = hostlessEli(eli);
  return /^eli\/(?:reg|dir|treaty)\//u.test(path)
    ? { country: "EU", eli: `${EU_ELI_ORIGIN}/${path}` }
    : null;
};
