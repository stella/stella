/**
 * The provision a United States law citation names. Each section of the Code
 * and of the regulations is a Work of its own, so the citation and the section
 * a caller passes beside it are read together: `42 U.S.C.` with `1983(a)`,
 * `42 U.S.C. § 1983(a)` alone, or both where they agree.
 */

import { panic } from "better-result";

import {
  cfrAppendixEli,
  cfrAppendixIdentifier,
  type CfrAppendixTarget,
} from "@stll/legal-atlas/cfr-appendix";
import { readCfrAppendixCitation } from "@stll/legal-atlas/cfr-appendix-citations";
import {
  formatUsCodeReference,
  US_CODES,
  usCodeAnchor,
  usCodeReference,
  type UsCodeWork,
  type UsCodeWorkAddresses,
  usCodeWorkAddresses,
  usCodeWorkEli,
  usCodeWorkIdentifier,
  usSectionIdentity,
} from "@stll/legal-atlas/us-code-citations";

import {
  readSingleUsProvision,
  type SingleUsProvisionRefusal,
} from "@/api/lib/case-law/us-single-provision";

type UsCitedProvision = {
  /** The section's own anchor, the root of its Work. */
  anchor: string;
  /** The paragraph cited inside it, if any. */
  citedAnchor: string | undefined;
  section: string;
};

type UsLawCitationRead =
  | {
      type: "provision";
      /** Two where the Code prints two sections under the number. */
      elis: UsCodeWorkAddresses;
      provision: UsCitedProvision;
    }
  /** A CFR appendix, a Work cited whole: `section` is its listed identifier. */
  | { type: "appendix"; eli: string; section: string }
  /** The citation names a section; the section passed beside it reads as none. */
  | { type: "unparsed_section"; eli: string }
  /** A title and code with no section. */
  | { type: "no_section" }
  | { type: "unknown"; hint: string };

const ONE_SECTION_HINT =
  "Cite one section with its title and code: 42 U.S.C. § 1983(a) or 12 C.F.R. § 1026.18.";

const REFUSAL_HINTS = {
  no_section: ONE_SECTION_HINT,
  range:
    "The citation names a range. Resolve one section or paragraph at a time.",
  several_provisions:
    "The citation names several provisions. Resolve one at a time.",
  unread_text:
    "Pass the citation alone, without other words or a year: 42 U.S.C. § 1983(a).",
} as const satisfies Record<SingleUsProvisionRefusal, string>;

const APPENDIX_HINT =
  "Cite one CFR appendix with its title and the part, subpart or chapter it belongs to: 12 C.F.R. pt. 1026, Supp. I or 31 C.F.R. ch. V, app. A.";

const MISMATCH_HINT =
  "The citation and the section name different provisions. Pass the same one in both.";

type UsProvisionAddress = { work: UsCodeWork; path: readonly string[] };

const referenceOf = ({ work, path }: UsProvisionAddress) =>
  usCodeReference({ work, path, openEnded: false }) ??
  panic(`No reference for ${usCodeWorkIdentifier(work)}`);

const citedProvision = (address: UsProvisionAddress): UsCitedProvision => {
  const reference = referenceOf(address);
  return {
    anchor: usCodeAnchor(referenceOf({ work: address.work, path: [] })),
    citedAnchor:
      address.path.length === 0 ? undefined : usCodeAnchor(reference),
    section: formatUsCodeReference(reference),
  };
};

const provisionRead = (address: UsProvisionAddress): UsLawCitationRead => ({
  type: "provision",
  elis: usCodeWorkAddresses(address.work),
  provision: citedProvision(address),
});

/** `42 U.S.C.` and `1983(a)` as one citation; a section's own sign is kept. */
const withSection = (code: string, section: string): string =>
  `${code.trim()} ${/^\d/u.test(section) && !code.trim().endsWith("§") ? "§ " : ""}${section}`;

/** A section of each code, to tell a code without one from any other text. */
const PROBE_SECTIONS = ["1", "1.1"] as const;

/**
 * Whether a text is a title and code and nothing more. A second number would
 * be a section the reader declined, which no other section may replace.
 */
const namesCodeAlone = (citation: string): boolean =>
  !/\d\D+\d/u.test(citation) &&
  PROBE_SECTIONS.some(
    (section) =>
      readSingleUsProvision(withSection(citation, section)).type === "single",
  );

const isPathPrefix = (
  prefix: readonly string[],
  path: readonly string[],
): boolean =>
  prefix.length <= path.length &&
  prefix.every((label, index) => path[index] === label);

/** A whole citation and the section beside it: the more exact of the two, if they agree. */
const agreedProvision = (
  cited: UsProvisionAddress,
  section: string,
): UsLawCitationRead => {
  const { work } = cited;
  const beside = readSingleUsProvision(
    section.startsWith("(")
      ? `${usCodeWorkIdentifier(work)}${section}`
      : withSection(
          `${String(work.title)} ${US_CODES[work.code].canonical}`,
          section,
        ),
  );
  if (beside.type === "refused") {
    return { type: "unparsed_section", eli: usCodeWorkEli(work) };
  }
  const { citation: named } = beside;
  if (usCodeWorkEli(named.work) === usCodeWorkEli(work)) {
    if (isPathPrefix(cited.path, named.path)) {
      return provisionRead(named);
    }
    if (isPathPrefix(named.path, cited.path)) {
      return provisionRead(cited);
    }
  }
  return { type: "unknown", hint: MISMATCH_HINT };
};

type UsLawCitation = {
  citation: string;
  section: string | undefined;
};

/**
 * Whether what is passed beside an appendix citation names that appendix
 * again, in full (`12 C.F.R. pt. 1026, Supp. I`) or under its title
 * (`Supplement I to Part 1026`). Nothing inside an appendix is cited apart
 * from it, so any other text disagrees.
 */
const namesAppendixAgain = (
  target: CfrAppendixTarget,
  beside: string,
): boolean =>
  beside === cfrAppendixIdentifier(target) ||
  [beside, `${String(target.title)} ${US_CODES.cfr.canonical} ${beside}`].some(
    (text) => {
      const again = readCfrAppendixCitation(text);
      return (
        again.type === "appendix" &&
        cfrAppendixEli(again.target) === cfrAppendixEli(target)
      );
    },
  );

/**
 * A CFR appendix the citation names, alone or with what is passed beside it
 * (`12 C.F.R. pt. 1026` with `Supp. I`); null where it names none.
 */
const readAppendix = (
  citation: string,
  beside: string | undefined,
): UsLawCitationRead | null => {
  const alone = readCfrAppendixCitation(citation);
  const read =
    alone.type === "not_appendix" && beside !== undefined
      ? readCfrAppendixCitation(`${citation.trim()} ${beside}`)
      : alone;
  switch (read.type) {
    case "appendix": {
      const { target } = read;
      if (
        alone.type === "appendix" &&
        beside !== undefined &&
        !namesAppendixAgain(target, beside)
      ) {
        return { type: "unknown", hint: MISMATCH_HINT };
      }
      return {
        type: "appendix",
        eli: cfrAppendixEli(target),
        section: cfrAppendixIdentifier(target),
      };
    }
    case "unplaced":
      return { type: "unknown", hint: APPENDIX_HINT };
    case "not_appendix":
      return null;
    default:
      read satisfies never;
      return panic("Unknown CFR appendix citation read");
  }
};

export const readUsLawCitation = ({
  citation,
  section,
}: UsLawCitation): UsLawCitationRead => {
  const beside = section?.trim();
  const appendix = readAppendix(citation, beside);
  if (appendix !== null) {
    return appendix;
  }
  const whole = readSingleUsProvision(citation);
  if (whole.type === "single") {
    return beside === undefined
      ? provisionRead(whole.citation)
      : agreedProvision(whole.citation, beside);
  }
  if (!namesCodeAlone(citation)) {
    return { type: "unknown", hint: REFUSAL_HINTS[whole.reason] };
  }
  if (beside === undefined) {
    return { type: "no_section" };
  }
  const joined = readSingleUsProvision(withSection(citation, beside));
  return joined.type === "single"
    ? provisionRead(joined.citation)
    : { type: "unknown", hint: REFUSAL_HINTS[joined.reason] };
};

/**
 * The section a document is filed under, for a citation of another number it
 * also holds: sections repealed together are one document, whose text carries
 * its first number only. A paragraph of such a section is not in it.
 */
export const usProvisionFiledUnder = (
  { citedAnchor, section }: UsCitedProvision,
  documentEli: string,
): UsCitedProvision | null => {
  const identity = usSectionIdentity(documentEli);
  if (citedAnchor !== undefined || identity.type !== "section") {
    return null;
  }
  const filed = citedProvision({ work: identity.work, path: [] });
  return { ...filed, section: `${section} (filed under ${filed.section})` };
};
