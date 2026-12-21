/**
 * The addresses the two codified bodies of US federal law are stored under,
 * as a caller passes them back: a United States Code section's USLM
 * identifier (`/us/usc/t42/s1983`) and an eCFR section's or appendix's
 * reader address (`https://www.ecfr.gov/current/title-12/section-1026.18`).
 */

import { panic, Result } from "better-result";

import { usSectionIdentity } from "./us-code-citations";

const USLM_ADDRESS =
  /^\/?us\/usc\/t(?<title>[1-9]\d?a?)\/(?<law>pl\/\d+\/\d+\/)?s(?<section>\d[\da-z\p{Pd}\u2212.]*)(?<other>\/other)?\/?$/iu;
const ECFR_ADDRESS =
  /^(?:https?:\/\/)?(?:www\.)?ecfr\.gov\/current\/title-(?<title>[1-9]\d?)\/(?:section-(?<section>\d[^/?#]*)|(?:part-(?<part>\d[\da-z.-]*)\/)?appendix-(?<appendix>[^/?#]+))\/?$/iu;

// A single stored heading can include dashed parts or a span of sections.
const ECFR_SECTION_HEADING =
  /^\d[\da-z.()\p{Pd}\u2212]*(?: (?:through|[\p{Pd}\u2212]) \d[\da-z.()\p{Pd}\u2212]*)?$/iu;

const uslmSpelling = (text: string): string | undefined => {
  const groups = USLM_ADDRESS.exec(text)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const { title = "", law = "", section = "", other = "" } = groups;
  return `/us/usc/t${title.toLowerCase()}/${law.toLowerCase()}s${section}${other.toLowerCase()}`;
};

const ecfrSpelling = (text: string): string | undefined => {
  const groups = ECFR_ADDRESS.exec(text)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const { title = "", section, part, appendix = "" } = groups;
  const tail = Result.try(() => {
    const decoded = decodeURIComponent(section ?? appendix);
    if (section !== undefined && !ECFR_SECTION_HEADING.test(decoded)) {
      return undefined;
    }
    return encodeURIComponent(decoded);
  }).unwrapOr(undefined);
  if (tail === undefined) {
    return undefined;
  }
  const parent = part === undefined ? "" : `part-${part}/`;
  const path =
    section === undefined ? `${parent}appendix-${tail}` : `section-${tail}`;
  return `https://www.ecfr.gov/current/title-${title}/${path}`;
};

/**
 * The stored address a US statute address names, or undefined for any other
 * text. One section reads to its identity's address. What names no single
 * section (a range the publisher prints under one heading, a title appendix,
 * a number the citation grammar does not read, as in title 41 of the CFR) is
 * stored in the publisher's spelling and keeps it; whether the corpus holds
 * such a work is its own answer to give.
 */
export const readUsStatuteAddress = (text: string): string | undefined => {
  const address = uslmSpelling(text) ?? ecfrSpelling(text);
  if (address === undefined) {
    return undefined;
  }
  const identity = usSectionIdentity(address);
  switch (identity.type) {
    case "section":
      return identity.eli;
    case "shared":
      return `${identity.eli}/other`;
    case "range":
    case "appendix":
      return address;
    case "refused":
      return address.includes("/appendix-") ? undefined : address;
    default:
      identity satisfies never;
      return panic("Unhandled US section identity");
  }
};
