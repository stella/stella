/**
 * Citations to the two codified bodies of US federal law: the United States
 * Code (`42 U.S.C. § 1983(a)`) and the Code of Federal Regulations
 * (`12 C.F.R. § 1026.18(c)(1)`).
 *
 * A US code citation names its work outright: the title, the code and the
 * section are the identity of the section, and the section is the unit the
 * corpus holds as a work. What follows the section is the paragraph path
 * inside it (`(a)(1)(A)`), printed with the publisher's own labels and kept
 * as printed, but for a `1` scanned as `l`. A path listed after it (`and (B)`)
 * is completed from the one before, where the markers say which level it
 * replaces.
 *
 * A further number is a section only where the print shows it (`readListed`);
 * one that nothing shows to be a section is counted, never read as one.
 *
 * The reader is anchored on the code token (`U.S.C.`, `C.F.R.`, their spaced,
 * undotted, annotated and spelled-out forms, `Treas. Reg.` and `FAR`), reads
 * the title before it and the sections after it, and accepts nothing it
 * cannot place: a title outside the code's range, a code with no section, a
 * part (`12 C.F.R. pt. 1026`) or an appendix (`50 U.S.C. app.`) is not a
 * section and yields nothing. A bare `§ 1983` names no title and is left to a
 * reader that knows what the decision cited before.
 *
 * The citation forms are the ones US courts use, checked against the forms
 * Free Law Project's reporters-db and eyecite record (BSD 2-Clause; see
 * `us-code-citations.LICENSE`) and against real opinion text.
 */

import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { US_REPORTER_SPELLING_SOURCE } from "@stll/api-contract/us-reporter-citation";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { US_CODE_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";

import {
  continuePathList,
  type PathJoin,
  type PathList,
  readPrintedPath,
  resolvePathList,
  startPathList,
  TEXT_LISTED_PATHS_MAX,
} from "./us-code-path-list";
import { US_CODE_SECTION_LIST } from "./us-code-section-list";
import {
  type Announced,
  farEndOfRange,
  hasSectionForm,
  isPrintedSection,
} from "./us-code-section-range";
import {
  dashedSectionInForce,
  hasValidTemporaryDesignation,
  isRegulationPart,
  TEMPORARY_DESIGNATION,
} from "./us-regulation-dashes";

/** The two codes, keyed as the corpus addresses them. */
export const US_CODES = {
  usc: { canonical: "U.S.C.", maxTitle: 54 },
  cfr: { canonical: "C.F.R.", maxTitle: 50 },
} as const;

export type UsCode = keyof typeof US_CODES;

/** One section of one title of one code: a work in the corpus. */
export type UsCodeWork = {
  code: UsCode;
  title: number;
  /** As the code numbers it, dashes normalised: `1983`, `2000e-2`, `1.401(k)-1`. */
  section: string;
};

/** One cited section, with the paragraph path the citation names in it. */
export type LocatedUsCodeCitation = {
  work: UsCodeWork;
  /**
   * Paragraph labels outermost first, as printed: `["a", "1", "A"]`. An `l`
   * that can only be a scanned `1`, as in `(a)(l)`, is a `1`.
   */
  path: readonly string[];
  /** The citation runs on from here (`et seq.`). */
  openEnded: boolean;
  /**
   * The section at the near end, where this one closes a range of sections:
   * `1981` on the 1983 of `§§ 1981-83`.
   */
  rangeFrom?: string;
  start: number;
  end: number;
};

/** Hyphens and dashes a section number is typeset with. */
const DASHES = /[\p{Pd}\u2212]/gu;

/** A section designator with every dash a plain hyphen. */
const canonicalSection = (code: UsCode, raw: string): string => {
  const dashed = raw.replaceAll(DASHES, () => "-");
  // The Code numbers its sections in lower case (`2000e`, `1395w-4`); the
  // CFR keeps capitals (`1.409A-1`, a temporary rule's `-4T`).
  return code === "usc" ? dashed.toLowerCase() : dashed;
};

const USC_NUMBER = String.raw`[1-9]\d{0,5}`;
const USC_SECTION = new RegExp(
  String.raw`^${USC_NUMBER}[a-z]{0,4}(?:-\d{1,4}[a-z]{0,3}){0,2}$`,
  "u",
);
const CFR_SECTION =
  /^(?:0|[1-9]\d{0,3})[a-zA-Z]?\.\d{1,5}[a-zA-Z0-9]*(?:(?:\((?:[a-zA-Z]{1,3}|\d{1,2})\))*-\d{1,4}[a-zA-Z]?(?:\(T\))?)?$/u;
const SECTION_PATTERNS = {
  usc: USC_SECTION,
  cfr: CFR_SECTION,
} as const satisfies Record<UsCode, RegExp>;

const PATH_LABEL = /^(?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)$/u;

/** Whether a work names a real title and a well-formed section of its code. */
export const isUsCodeWork = (work: UsCodeWork): boolean =>
  Number.isSafeInteger(work.title) &&
  work.title >= 1 &&
  work.title <= US_CODES[work.code].maxTitle &&
  SECTION_PATTERNS[work.code].test(work.section) &&
  hasValidTemporaryDesignation(work.section, work.title) &&
  (work.code !== "usc" || hasSectionForm(work.section)) &&
  // Elsewhere six digits can be a section with a footnote call attached.
  (work.code !== "usc" ||
    !/^\d{6}/u.test(work.section) ||
    work.title === 36 ||
    work.title === 54);

/** `42 U.S.C. 1983`, `12 C.F.R. 1026.18`: the work's canonical identifier. */
export const usCodeWorkIdentifier = (work: UsCodeWork): string =>
  `${String(work.title)} ${US_CODES[work.code].canonical} ${work.section}`;

const WORK_IDENTIFIER =
  /^(?<title>[1-9]\d?) (?<code>U\.S\.C\.|C\.F\.R\.) (?<section>\S+)$/u;

/** A title or section number the reader matched, as a number; null for any other text. */
const wholeNumber = (digits: string | undefined): number | null =>
  parseIntegerToken(digits, { sign: "unsigned" }).unwrapOr(null);

/** The work a canonical identifier names, or null for any other text. */
export const parseUsCodeWorkIdentifier = (raw: string): UsCodeWork | null => {
  const groups = WORK_IDENTIFIER.exec(raw)?.groups;
  const section = groups?.["section"];
  const title = wholeNumber(groups?.["title"]);
  if (groups === undefined || section === undefined || title === null) {
    return null;
  }
  const work: UsCodeWork = {
    code: groups["code"] === "U.S.C." ? "usc" : "cfr",
    title,
    section,
  };
  return isUsCodeWork(work) && usCodeWorkIdentifier(work) === raw ? work : null;
};

/**
 * The work's ELI as the corpus stores it: the Code section's own USLM
 * identifier, and the eCFR's reader address of the regulation's current
 * text.
 */
export const usCodeWorkEli = (work: UsCodeWork): string =>
  work.code === "usc"
    ? `/us/usc/t${String(work.title)}/s${work.section}`
    : `https://www.ecfr.gov/current/title-${String(work.title)}/section-${encodeURIComponent(work.section)}`;

/**
 * Sections the Code prints twice under one number: two enactments both added
 * it. A citation to the number alone does not say which of them it means.
 */
export const US_CODE_CONCURRENT_SECTIONS = [
  "/us/usc/t5/s3598",
  "/us/usc/t5/s5757",
  "/us/usc/t10/s130g",
  "/us/usc/t28/s1932",
  "/us/usc/t38/s1167",
  "/us/usc/t40/s3318",
] as const;

export const isConcurrentUsCodeSection = (work: UsCodeWork): boolean => {
  const eli = usCodeWorkEli(work);
  return US_CODE_CONCURRENT_SECTIONS.some((address) => address === eli);
};

/** A section's own address, and the second one where its number has two. */
export type UsCodeWorkAddresses = readonly [own: string, other?: string];

/**
 * Every address the corpus may store a cited section under: its own, and the
 * second page's where the Code prints two sections under the number.
 */
export const usCodeWorkAddresses = (work: UsCodeWork): UsCodeWorkAddresses => {
  const eli = usCodeWorkEli(work);
  return isConcurrentUsCodeSection(work) ? [eli, `${eli}/other`] : [eli];
};

/**
 * What the reader locates in a text, and how it names it. Raised whenever the
 * same text reads differently: index contracts carry it, so keys read under
 * two revisions never share an index (`us-code-citations.corpus.test.ts` pins
 * the output of each).
 */
export const US_CODE_READER_REVISION = 8;

type UsSectionIdentity =
  | { type: "section"; work: UsCodeWork; eli: string }
  | { type: "shared"; work: UsCodeWork; eli: string }
  | { type: "range" }
  | { type: "appendix" }
  | { type: "refused"; reason: "address" | "title" | "section" };

const USLM_ADDRESS = /^\/us\/usc\/t(?<title>[1-9]\d?)(?<tail>.+)$/u;
const ECFR_ADDRESS =
  /^https:\/\/www\.ecfr\.gov\/current\/title-(?<title>[1-9]\d?)(?<tail>\/.+)$/u;
const USLM_APPENDIX = /^a\/pl\/[1-9]\d*\/[1-9]\d*\/s(?<section>[^/]+)$/u;
const ECFR_APPENDIX =
  /^\/(?:part-\d[\dA-Za-z.-]*\/)?appendix-(?<heading>(?:[\w.!'()*~-]|%[\dA-F]{2})+)$/u;
// A listed name may include a slash (Factor/Fuel), but never a second work.
const isSingleAppendix = (tail: string) => {
  const encoded = ECFR_APPENDIX.exec(tail)?.groups?.["heading"];
  if (encoded === undefined) {
    return false;
  }
  const heading = Result.try(() => decodeURIComponent(encoded)).unwrapOr(
    undefined,
  );
  return (
    heading !== undefined &&
    !/(?:https?:\/\/|\bus\/usc\/t|\bcurrent\/title-)/iu.test(heading) &&
    readUsCodeCitations(heading).citations.length === 0
  );
};
const USLM_SECTION = /^\/s(?<section>[^/]+)(?<other>\/other)?$/u;
const ECFR_SECTION = /^\/section-(?<section>[^/]+)$/u;

/** Resolve one publisher address at a time, including each alias of a grouped document.
 * The second page of a concurrent pair carries /other but cites the same work. */
export const usSectionIdentity = (address: string): UsSectionIdentity => {
  const uslm = USLM_ADDRESS.exec(address);
  const code = uslm === null ? "cfr" : "usc";
  const groups = (uslm ?? ECFR_ADDRESS.exec(address))?.groups;
  const tail = groups?.["tail"];
  const title = wholeNumber(groups?.["title"]);
  if (tail === undefined || title === null) {
    return { type: "refused", reason: "address" };
  }
  if (title > US_CODES[code].maxTitle) {
    return { type: "refused", reason: "title" };
  }
  const appendix = USLM_APPENDIX.exec(tail)?.groups?.["section"];
  if (
    code === "usc"
      ? appendix !== undefined &&
        USC_SECTION.test(canonicalSection(code, appendix))
      : isSingleAppendix(tail)
  ) {
    return { type: "appendix" };
  }
  const parts = (code === "usc" ? USLM_SECTION : ECFR_SECTION).exec(
    tail,
  )?.groups;
  const raw = parts?.["section"];
  if (raw === undefined) {
    return { type: "refused", reason: "address" };
  }
  const section = canonicalSection(code, raw);
  const other = parts?.["other"] !== undefined;
  if (code === "usc" && !other && section.includes("...")) {
    const ends = section.split("...");
    if (ends.length === 2 && ends.every((end) => USC_SECTION.test(end))) {
      return { type: "range" };
    }
  }
  const work = { code, title, section } satisfies UsCodeWork;
  if (!isUsCodeWork(work)) {
    return { type: "refused", reason: "section" };
  }
  return { type: other ? "shared" : "section", work, eli: usCodeWorkEli(work) };
};

// --- Reading --------------------------------------------------------------

// Figure spaces keep offsets while counting a blanked margin with its newline
// as one gap, even in a list or a tightly spaced code token.
const GAP = String.raw`(?:\n\u2007*(?!\u2007)|[^\S\n])`;

// An item printed on its own line holds its number and what separates it from
// the next one. A margin number has the page's own text after it.
const LISTED_SECTION = /^[1-9]\d?(?:\s*(?:[,;&]|(?:and|or|to|through)\b))+$/iu;
const LAST_LISTED_SECTION = /^[1-9]\d?\s*[.;,)]*$/u;

// A page's line numbers stay within two digits; a column of years or of
// section numbers does not.
const blankMargins = (text: string): string => {
  const lines = text.split("\n");
  const run: [number, string, number][] = [];
  let previous = 0;
  let nonblank = 0;
  let list: "closed" | "opened" | "continued" = "closed";
  for (const [index, line] of lines.entries()) {
    const content = line.trim();
    if (!content) {
      continue;
    }
    nonblank += 1;
    if (list !== "closed" && LISTED_SECTION.test(content)) {
      list = "continued";
      continue;
    }
    if (list === "continued" && LAST_LISTED_SECTION.test(content)) {
      list = "closed";
      continue;
    }
    list = content.endsWith("§") ? "opened" : "closed";
    const digits = /^[^\S\r\n]*([1-9]\d?)(?=\s|[|}\]§]|$)/u.exec(line)?.[1];
    if (digits === undefined) {
      continue;
    }
    const number = parseIntegerToken(digits, {
      sign: "unsigned",
    }).unwrapOr(Number.NaN);
    if (number !== previous + 1 && !(number === 1 && previous > 1)) {
      run.length = 0;
    }
    previous = number;
    run.push([index, line, nonblank]);
    // Six consecutive numbers with at most three intervening lines of prose.
    if (run.length < 6) {
      continue;
    }
    const first = run.shift();
    if (first !== undefined && nonblank - first[2] <= 8) {
      for (const [row, original] of [first, ...run]) {
        lines[row] = original.replace(
          /^[^\S\r\n]*\d+[^\S\r\n]*(?:[|}\]]+[^\S\r\n]*)?/u,
          (margin) => "\u2007".repeat(margin.length),
        );
      }
    }
  }
  return lines.join("\n");
};
/**
 * Every dash print sets, by the Unicode class: a scan has an em dash, or a
 * minus sign, for any.
 */
const DASH = String.raw`[\p{Pd}\u2212]`;

/** A word that goes on with a list or a range, and is no letters of a section. */
const CONNECTOR = String.raw`(?:through|thru|to|and|or|et)(?![\p{L}])`;
/**
 * The letters of an inserted section are one letter, or one repeated
 * (`1395w`, `2000bb`). Any other word against a number is either a connector
 * (`101through150`), which ends the number, or nothing the reader can place.
 */
const SECTION_LETTERS = String.raw`(?:(?<letter>[a-zA-Z])\k<letter>{0,3})?(?=${CONNECTOR}|(?![\p{L}]))`;

const USC_TOKEN = String.raw`(?:U\.${GAP}{0,2}S\.${GAP}{0,2}C\.(?:${GAP}?[ASU]\.)?(?![\p{L}])|(?<![\p{L}\p{N}])USC[AS]?(?![\p{L}\p{N}])|U\.${GAP}?S\.${GAP}{1,2}Code(?:${GAP}{1,2}(?:Annotated|Service))?|United${GAP}{1,2}States${GAP}{1,2}Code(?:${GAP}{1,2}(?:Annotated|Service))?)`;
const CFR_TOKEN = String.raw`(?:C\.${GAP}{0,2}F\.${GAP}{0,2}R\.(?![\p{L}])|(?<![\p{L}\p{N}])CFR(?![\p{L}\p{N}])|Code${GAP}{1,2}of${GAP}{1,2}Federal${GAP}{1,2}Regulations)`;
const TREASURY_TOKEN = String.raw`(?:Treas(?:ury)?\.?${GAP}{1,2}Regs?\.|Treasury${GAP}{1,2}Regulations?)`;
const FAR_TOKEN = String.raw`(?<![\p{L}\p{N}])FAR(?![\p{L}\p{N}])`;

/** The code tokens; Treasury and FAR rules name their title themselves. */
const CODE_TOKEN = new RegExp(
  String.raw`(?<usc>${USC_TOKEN})|(?<cfr>${CFR_TOKEN})|(?<treasury>${TREASURY_TOKEN})|(?<far>${FAR_TOKEN})`,
  "gu",
);

/** `42 `, `Title 42 `, `21, `: the title immediately before a code token. */
const TITLE_BEFORE = new RegExp(
  String.raw`(?<![\p{L}\p{N}.§$/\-])(?:(?:[Tt]itle|TITLE)${GAP}{1,2})?(?<title>[1-9]\d?)${GAP}{0,2},?${GAP}{1,16}$`,
  "u",
);

const PARAGRAPH_BREAK = /\n[^\S\n]*\n/u;

const sticky = (source: string): RegExp => new RegExp(source, "uy");

/**
 * What may stand between a code and its section without breaking the
 * citation: a star page an opinion's pagination puts there
 * (`28 U.S.C. *5§ 1782`), and the alias a Treasury rule is cited with
 * beside its title (`26 C.F.R. (Treas. Reg.) § 1.170A-14`).
 */
const INTERPOSED = String.raw`(?:${GAP}{0,2}\*\d{1,5}|${GAP}{0,2}\(${TREASURY_TOKEN}\))?`;

/** `§`, `§§` (spaced, or bracketed by an alteration), the section sign after the word. */
const SECTION_SIGN = String.raw`(?:§${GAP}?§|§|\[§§?\])`;

/** What an amount, a term or a measure is counted in. */
const UNIT = String.raw`(?:(?:hour|day|week|month|year|dollar|cent|count|gram|kilogram|kilo|pound|ounce|ton|mile|meter|metre|liter|litre|gallon|acre|unit|dose|tablet|plant)s?|feet|foot|per${GAP}?cent|million|billion|thousand|hundred)(?![\p{L}])`;
/**
 * The rest of an amount after its first digits: ` months`, `,000 dollars`,
 * `-year`, `%`, ` calendar days`, ` (one hundred twenty) months`.
 */
const QUANTITY = String.raw`(?:,\d{3})*(?:${GAP}?%|(?:${GAP}{1,3}\(\p{L}[\p{L}\s\-]{1,60}\))?(?:${GAP}{1,3}|${DASH})(?:(?:calendar|business|working|consecutive|additional|full)${GAP}{1,3})?${UNIT})`;
/**
 * `§`, `§§`, `sec.`, `Section`, `secs.`, the bare `S.` older indexes print,
 * and a word with a sign after it (`Section § 3742`). A number before the sign
 * is the page's (a line's, or one alone on its line where the page turns) or a
 * table's amount (`10 years §§ 841`, `1000 dollars § 841`).
 */
const MARKER = sticky(
  String.raw`${INTERPOSED},?${GAP}{0,16}(?:(?:(?:(?<skipped>\d{1,6})(?:(?<quantity>${QUANTITY})(?:[^\S\n]{1,4}|[^\S\n]{0,2}\n[^\S\n]{0,4})|[^\S\n]{0,16})|(?<=\n)[1-9]\d?\n\s{0,3})(?=§))?${SECTION_SIGN}|[Ss]ec(?:tion)?s?\.?(?![\p{L}])(?:${GAP}{0,2}${SECTION_SIGN})?|S\.)${GAP}{0,16}`,
);
/** No marker at all: `28 U.S.C. 1331`, `12 CFR 1026.18`. */
const MARKER_GAP = sticky(String.raw`${INTERPOSED},?${GAP}{1,3}`);
/** A code that carries no section here: its appendix, a part, a chapter. */
const NOT_A_SECTION = sticky(
  String.raw`,?${GAP}{0,3}(?:[Aa]pp\.|[Pp](?:ar)?ts?\.?(?![\p{L}])|Subpart|[Cc]h\.|[Cc]hapter)${GAP}{0,3}`,
);

/** The base of a section number: `2000e`, `1026.18`, `1.401`. */
const DESIGNATOR_BASES = {
  usc: sticky(String.raw`${USC_NUMBER}${SECTION_LETTERS}`),
  cfr: sticky(
    String.raw`\d{1,4}[a-zA-Z]?\.\d{1,5}(?:(?!${CONNECTOR})[a-zA-Z0-9])*`,
  ),
} as const satisfies Record<UsCode, RegExp>;
/** A shortened far end may open with a zero: `02` in `2201-02`. */
const FAR_END_BASE = sticky(String.raw`0\d{1,3}${SECTION_LETTERS}`);
/** More of a number, after a point. */
const DECIMALS = String.raw`\.\d`;
/** What follows a dash inside a number: nothing, a space, or a turned line. */
const AFTER_DASH = String.raw`(?:${GAP}{0,2}|[^\S\n]{0,3}\n\s{0,60})`;
/** `-2` in `2000e-2`, `-1` in `78j-1`, `- 5` where a line or a scan parts it. */
const USC_CONTINUATION = sticky(
  String.raw`(?<before>${GAP}{0,2})${DASH}(?<after>${AFTER_DASH})(?<tail>\d{1,4}(?!\d)${SECTION_LETTERS})`,
);
/**
 * `-5` in `52.212-5`, `-4T` in a temporary rule, `(k)-1` in `1.401(k)-1`,
 * ` — 5` in `240.10b — 5`, where a scan or a line end parts it.
 */
const CFR_CONTINUATION = sticky(
  String.raw`(?<path>(?:\((?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)\))*)(?<before>${GAP}{0,2})(?<dash>${DASH})(?<after>${AFTER_DASH})(?<tail>\d{1,4}[a-zA-Z]?)(?![\p{L}\p{N}])`,
);
/** A designator does not stop inside a longer number. */
const DESIGNATOR_END = sticky(String.raw`(?![\p{N}]|${DECIMALS})`);
const DECIMALS_AFTER = sticky(DECIMALS);
/** A note's mark between a sentence's point and the next sentence. */
const NOTE_MARK = sticky(String.raw`\.\d\s{1,8}[\p{Lu}\u201c"]`);

const PATH = sticky(String.raw`(?:\((?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)\))+`);
/**
 * What separates the two ends of a range: any dash or `through`, `thru`, `to`,
 * spaced or not, and a section sign of the far end's own. Every range is read
 * from this one pattern; what may stand at its ends is `farEndOfRange`'s.
 */
const RANGE = sticky(
  String.raw`(?<before>${GAP}{0,2})(?:(?<dash>${DASH})|(?<word>through|thru|to))(?<after>${AFTER_DASH})(?<sign>§§?${GAP}{0,2})?`,
);
const LIST = sticky(
  String.raw`${GAP}{0,2}[,;]?${GAP}{0,2}(?:(?:and|or|&)${GAP}{0,2})?(?:§§?${GAP}{0,2})?`,
);
const PATH_LIST = sticky(
  String.raw`${GAP}{0,2}(?:,${GAP}{0,2}(?:(?:and|or)${GAP}{0,2})?|(?:and|or|&)${GAP}{0,2})`,
);
const ET_SEQ = sticky(String.raw`,?${GAP}{0,2}et\.?${GAP}{1,2}seq\.?`);
/**
 * After a listed number: the start of another citation. `42 U.S.C. § 1983,
 * 28 U.S.C. § 1331` lists two titles, and `§ 1291, 1 F.3d 2` ends at the
 * reporter, whose page tells it from a word (`1343, A court`).
 */
const NEXT_CITATION_SOURCE = String.raw`${GAP}{0,3},?${GAP}{0,3}(?:(?:[Tt]itle${GAP}{1,2})?${USC_TOKEN}|${CFR_TOKEN}|(?:${US_REPORTER_SPELLING_SOURCE}),?${GAP}{1,3}(?:at${GAP}{1,3})?[\d_])`;
const NEXT_CITATION = sticky(NEXT_CITATION_SOURCE);
/** Digits that open the next citation (`42 U.S.C.`, `1 F.3d 2`) continue nothing. */
const CITED_AHEAD = String.raw`(?!\d{1,4}${NEXT_CITATION_SOURCE})`;
/** `and 42 U.S.C. § 1983`: what goes on is the next citation. */
const NEXT_CITATION_JOINED = sticky(
  String.raw`${GAP}{0,3}[,;&]?${GAP}{0,3}(?:(?:and|or)${GAP}{1,3})?\d{1,4}${NEXT_CITATION_SOURCE}`,
);
/** `9th`, `1331provides`: a number run into letters no section has. */
const NUMBER_IN_WORD = sticky(String.raw`\d+\p{L}`);
/** A section sign, printed where a list or a range goes on. */
const SIGN = /§/u;
/**
 * After a number that ends where a section's does: punctuation, a connector,
 * a lowercase word or the end. A capital or a digit after it makes the number
 * part of what follows (`100 Stat.`, `2020 WL 12345`, `12 June`).
 */
const ITEM_END = sticky(
  String.raw`(?:\p{P}|${DASH}|${GAP}{0,3}$|\s*\n\s*\n|${GAP}{1,3}(?:\p{Ll}|[^\p{L}\p{N}]))`,
);
/** `1. Background`: a heading's number. */
const HEADING_AFTER = sticky(String.raw`\.${GAP}{1,3}\p{Lu}`);
/** `416.965`: a part, a point and digits, as only regulations number. */
const REGULATION_NUMBER = /^\d{2,4}[a-zA-Z]?\.\d{2}/u;
/** `12-3456`: a docket number's short year and long serial. */
const DOCKET_TAIL = sticky(String.raw`\d{1,2}${DASH}\d{3,}`);
/** What follows the year of an edition of a code. */
const EDITION_AFTER = sticky(
  String.raw`,?${GAP}{0,3}(?:\(?(?:[Ee]d(?:ition|\.|${GAP})|[Ss]upp)|§|[Ss]ec(?:tion|\.))`,
);
/** `10/12/2020`, `1:20-cv-01234`: a date, a docket number with its court. */
const COMPOUND_AFTER = sticky(String.raw`[/:]\d`);
/** `20-cv-1234`: a docket number's year, kind of case and serial. */
const DOCKET_KIND_AFTER = sticky(String.raw`${DASH}\p{L}{1,4}${DASH}\d`);
/** `28 U.S.C.` after a dash: the digits are the next citation's title. */
const TITLE_AFTER = sticky(
  String.raw`${GAP}{1,3}(?:${USC_TOKEN}|${CFR_TOKEN})`,
);
/** `2020-1234`: digits joined to the number before them. */
const GROUP_AFTER = sticky(String.raw`${DASH}(?<digits>\d+)`);
/** `3d ed.`, `2d Circuit`: an ordinal printed as a section is, and its noun. */
const ORDINAL = /^\d?[23]d$/u;
const ORDINAL_NOUN = sticky(
  String.raw`${GAP}{1,3}(?!(?:and|or|et|through|thru|to)(?![\p{L}]))\p{L}`,
);
/**
 * What may go on from a number's end and make it part of something longer.
 * One pattern of alternatives, read by `runOnAt`:
 *
 * - `dash`: a dash of any kind, spaced or not, and what a section's tail may
 *   be: digits, or one or two letters a scan prints for digits (`2000d - l`,
 *   `10b—S`); against the dash, any one letter (`198-c`). A word after a dash
 *   (`§ 1225 — if`, `§ 686(b)(1)—of`) is prose;
 * - `decimal`: a point, a slash or a colon and a digit (`1983.5`, `10/12`,
 *   `102/103`): a longer number's, or after a sign a note's mark or a pair;
 * - `amount`: a group of digits, a percent or a currency sign (`250,000`,
 *   `500 €`);
 * - `unit`: what an amount or a term is counted in (`120 months`, `500-dollar`);
 * - `joined`: a connector, a comma or a semicolon, and a number (`item`);
 * - `worded`: any word, a connector too, or a word after a dash: no section's
 *   tail is one.
 */
const RUN_ON = sticky(
  String.raw`(?<dash>${DASH}(?<letter>\p{L})(?![\p{L}])|${GAP}{0,2}${DASH}${AFTER_DASH}${CITED_AHEAD}(?<tail>\p{N}[\p{L}\p{N}]*|[lIOS]{1,2}(?![\p{L}])))|(?<decimal>[./:]\d)|(?<amount>,\d{3}(?!\d)|${GAP}?[%\p{Sc}])|(?<unit>${QUANTITY})|(?<joined>${GAP}{0,3}(?:[,;&]|(?:and|or|to|through|thru)(?![\p{L}]))${GAP}{0,3}${CITED_AHEAD}(?<item>\d[\p{L}\p{N}]*(?:\.\d[\p{L}\p{N}]*)?))|(?<worded>(?:${GAP}{1,3}\(\p{L}[\p{L}\s\-]{1,60}\))?(?:${GAP}{1,3}|${GAP}{0,2}${DASH}${AFTER_DASH})\p{L})`,
);
const YEAR = /^(?:18|19|20)\d{2}$/u;
const COMMA_ONLY = /^\s*,\s*$/u;
/** `, as amended`: a comma and a word that is no connector. */
const APPOSITION = sticky(
  String.raw`,${GAP}{1,3}(?!(?:and|or)(?![\p{L}]))\p{L}`,
);
const AS_AMENDED = sticky(String.raw`,${GAP}{1,3}as${GAP}{1,3}amended`);
/** `1 § 802`: a number right before a sign is a footnote's or a misprint. */
const SIGN_AFTER = sticky(
  String.raw`[^\S\n]{0,3}\n?[^\S\n]{0,3}(?:§|[Ss]ec(?:tion|\.))`,
);
/**
 * A section of the acquisition regulation: part 1 to 53, then three digits or
 * more. `FAR` abbreviates other rules too, which number differently.
 */
const FAR_SECTION = /^(?:[1-9]|[1-4]\d|5[0-3])\.\d{3}/u;
const FAR_NAME = /Federal\s+Acquisition\s+Regulation/iu;
/** `§ 5 of the Clayton Act`: a section of something else. */
const OF_ANOTHER_WORK = sticky(
  String.raw`${GAP}{1,3}of${GAP}{1,3}(?!this${GAP}{1,3}title)`,
);
/** A listed number followed by a word that is not a connector is prose. */
const PROSE_AFTER = sticky(
  String.raw`${GAP}{1,3}(?!(?:and|or|et|through|thru|to)(?![\p{L}]))\p{Ll}`,
);

const matchAt = (
  pattern: RegExp,
  text: string,
  index: number,
): RegExpExecArray | null => {
  pattern.lastIndex = index;
  return pattern.exec(text);
};

const endOf = (match: RegExpExecArray): number => match.index + match[0].length;

/** What goes on from a number's end; see `RUN_ON`. */
type RunOn =
  | { type: "dash"; tail: string; end: number }
  | { type: "decimal" }
  | { type: "amount" }
  | { type: "unit" }
  | { type: "joined"; item: string; end: number }
  | { type: "worded" }
  | { type: "none" };

/** Whether a number ending at `index` is an amount's or a term's. */
const readsAsAmount = (text: string, index: number): boolean => {
  const { type } = runOnAt(text, index);
  return type === "amount" || type === "unit";
};

/** The one reading of what could continue a number ending at `index`. */
const runOnAt = (text: string, index: number): RunOn => {
  if (matchAt(NEXT_CITATION_JOINED, text, index) !== null) {
    return { type: "none" };
  }
  const found = matchAt(RUN_ON, text, index);
  const { dash, letter, tail, decimal, amount, unit, joined, item, worded } =
    found?.groups ?? {};
  if (found === null) {
    return { type: "none" };
  }
  const dashTail = letter ?? tail;
  if (dash !== undefined && dashTail !== undefined) {
    return { type: "dash", tail: dashTail, end: endOf(found) };
  }
  if (decimal !== undefined) {
    return { type: "decimal" };
  }
  if (amount !== undefined) {
    return { type: "amount" };
  }
  if (unit !== undefined) {
    return { type: "unit" };
  }
  if (joined !== undefined && item !== undefined) {
    return { type: "joined", item, end: endOf(found) };
  }
  if (worded !== undefined) {
    return { type: "worded" };
  }
  return panic("A run-on matched none of its alternatives");
};

const leadDigits = (section: string): number =>
  /^\d+/u.exec(section)?.[0].length ?? 0;

const leadNumber = (section: string): number =>
  wholeNumber(/^\d+/u.exec(section)?.[0]) ?? 0;

/** `(a)(1)(A)` as its labels. */
const pathLabels = (printed: string): string[] =>
  [...printed.matchAll(/\(([^()]+)\)/gu)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );

/** Where a section number stands. */
type SectionPlace = {
  code: UsCode;
  title: number;
  announced: Announced;
  /** Set for the number after a range's separator. */
  closesRange?: true;
};

/**
 * A section's number as printed, in canonical form; `undecided` where a number
 * stands there that the print does not settle, and `none` where none does.
 */
type PrintedNumber =
  | { type: "section"; value: string; end: number }
  | { type: "undecided" }
  | { type: "none" };

const NO_NUMBER = { type: "none" } as const;
const UNDECIDED = { type: "undecided" } as const;

/** Whether a dash is set off by space on both sides, as one between words is. */
const isSetOff = ({ groups }: RegExpExecArray): boolean =>
  groups?.["before"] !== "" && groups?.["after"] !== "";

/**
 * Whether the point and digits after a section of the Code can only be a
 * note's mark (`§ 1983.2 The`): one digit before a new sentence, after a
 * section the title lists whose number is too long for a regulation's part
 * (`26 U.S.C. § 1.6 The`) and is none of that title's parts (`17 U.S.C.
 * § 240.1 The`), either of which a wrong code can stand before.
 */
const endsAtNoteMark = (
  title: number,
  section: string,
  text: string,
  index: number,
): boolean =>
  matchAt(NOTE_MARK, text, index) !== null &&
  leadDigits(section) >= 3 &&
  US_CODE_SECTION_LIST.names(title, section) &&
  !isRegulationPart(title, section);

/**
 * A section of the Code. A dash and digits after it belong to it where the
 * title lists the whole; a dash set off from the number never does where the
 * digits go on as a sentence.
 */
const readUscDesignator = (
  { title, closesRange }: SectionPlace,
  text: string,
  index: number,
): PrintedNumber => {
  const base =
    matchAt(DESIGNATOR_BASES.usc, text, index) ??
    (closesRange === true ? matchAt(FAR_END_BASE, text, index) : null);
  if (base === null) {
    return NO_NUMBER;
  }
  let value = canonicalSection("usc", base[0]);
  let end = endOf(base);
  for (let parts = 0; parts < 2; parts += 1) {
    const dash = matchAt(USC_CONTINUATION, text, end);
    const tail = dash?.groups?.["tail"];
    if (dash === null || tail === undefined) {
      break;
    }
    const printed = canonicalSection("usc", tail);
    if (
      matchAt(TITLE_AFTER, text, endOf(dash)) !== null ||
      (isSetOff(dash) && readsOn(text, { end: endOf(dash) }))
    ) {
      break;
    }
    if (!US_CODE_SECTION_LIST.names(title, `${value}-${printed}`)) {
      break;
    }
    value = `${value}-${printed}`;
    end = endOf(dash);
  }
  if (matchAt(DECIMALS_AFTER, text, end) !== null) {
    return endsAtNoteMark(title, value, text, end)
      ? { type: "section", value, end }
      : UNDECIDED;
  }
  return matchAt(DESIGNATOR_END, text, end) === null
    ? NO_NUMBER
    : { type: "section", value, end };
};

/** The title of the Treasury's rules. */
const TREASURY_TITLE = 26;

type RegulationNumber = {
  title: number | null;
  section: string;
  text: string;
  end: number;
};

const withTemporaryDesignation = ({
  title,
  section,
  text,
  end,
}: RegulationNumber) => {
  if (text.startsWith(TEMPORARY_DESIGNATION, end)) {
    const temporary = `${section}${TEMPORARY_DESIGNATION}`;
    if (hasValidTemporaryDesignation(temporary, title)) {
      return { value: temporary, end: end + TEMPORARY_DESIGNATION.length };
    }
  }
  return { value: section, end };
};

/**
 * Take the longest listed section before reading paragraphs. A label before
 * the dash belongs to the candidate (`1.401(k)-1`), and a final `(T)` belongs
 * to it only where listed. Never fall back to a shorter number across an
 * unproved dash. A full decimal number can instead start a range.
 */
const readCfrDesignator = (
  place: SectionPlace,
  text: string,
  index: number,
): PrintedNumber => {
  const base = matchAt(DESIGNATOR_BASES.cfr, text, index);
  if (base === null) {
    return NO_NUMBER;
  }
  const end = endOf(base);
  if (matchAt(DECIMALS_AFTER, text, end) !== null) {
    return UNDECIDED;
  }
  if (matchAt(DESIGNATOR_END, text, end) === null) {
    return NO_NUMBER;
  }
  const section = canonicalSection("cfr", base[0]);
  const dash = matchAt(CFR_CONTINUATION, text, end);
  if (dash === null) {
    return { type: "section", value: section, end };
  }
  const { path = "", tail = "" } = dash.groups ?? {};
  const after = endOf(dash);
  if (matchAt(TITLE_AFTER, text, after) !== null) {
    return { type: "section", value: section, end };
  }
  const { value, end: numberEnd } = withTemporaryDesignation({
    title: place.title,
    section: `${section}${path}-${tail}`,
    text,
    end: after,
  });
  const listed = dashedSectionInForce(place.title, value);
  if (matchAt(DECIMALS_AFTER, text, numberEnd) !== null) {
    // `404.1520-404.1530` ends on a number of its own; before a lower part
    // (`240.10b-5.1`) none does.
    const part = section.slice(0, section.indexOf("."));
    const opensNumber =
      listed === "none" &&
      (tail === part ||
        ((place.announced === "several" || tail.length > 2) &&
          !tail.startsWith("0") &&
          leadNumber(tail) > leadNumber(part)));
    return opensNumber ? { type: "section", value: section, end } : UNDECIDED;
  }
  // A dash set off on both sides needs a following path (`240.10b - 5(b)`).
  if (
    listed === "none" ||
    (place.announced === "several" && listed === "range") ||
    (isSetOff(dash) && matchAt(PATH, text, numberEnd) === null)
  ) {
    return UNDECIDED;
  }
  return { type: "section", value, end: numberEnd };
};

/** A section with the path it resolved to. */
type LocatedElement = {
  section: string;
  path: string[];
  openEnded: boolean;
  rangeFrom?: string;
  start: number;
  end: number;
};

type Element = {
  section: string;
  /** The paths printed after the section's number, and this one's place. */
  list: PathList;
  entry: number;
  openEnded: boolean;
  rangeFrom?: string;
  start: number;
  end: number;
};

type ElementRead =
  | { type: "element"; element: Element }
  | Exclude<PrintedNumber, { type: "section" }>;

/** A section number with its path, read at `index`. */
const readElement = (
  place: SectionPlace,
  text: string,
  index: number,
): ElementRead => {
  const { code } = place;
  const designator =
    code === "usc"
      ? readUscDesignator(place, text, index)
      : readCfrDesignator(place, text, index);
  if (designator.type !== "section") {
    return designator;
  }
  const path = matchAt(PATH, text, designator.end);
  return {
    type: "element",
    element: {
      section: designator.value,
      list: startPathList(code, path === null ? [] : pathLabels(path[0])),
      entry: 0,
      openEnded: false,
      start: index,
      end: path === null ? designator.end : endOf(path),
    },
  };
};

/**
 * What follows a section: a further one the print shows to be one, a number
 * or marker it does not, or nothing that continues the citation. `undecided`
 * is a number that leaves open which section came before it: `2000e - 17` may
 * print section 2000e-17, or a range from 2000e.
 */
type Continuation =
  | { type: "element"; element: Element }
  | { type: "unproven" }
  | { type: "undecided" }
  | { type: "none" };

/** Whether a number ending at `index` ends where a section's does. */
const endsItem = (text: string, index: number): boolean =>
  matchAt(ITEM_END, text, index) !== null &&
  matchAt(SIGN_AFTER, text, index) === null;

const endsInPath = (text: string, element: Element): boolean =>
  element.list.printed.length > 0 && text[element.end - 1] === ")";

type PrintedItem = {
  joiner: string;
  element: Element;
  /** Where the item ends: past the far end, where the number opens a range. */
  end: number;
};

/** A number with a section sign before it or a paragraph path after it. */
const carriesSection = (
  text: string,
  { joiner, element, end }: PrintedItem,
): boolean =>
  (SIGN.test(joiner) || endsInPath(text, element)) &&
  matchAt(OF_ANOTHER_WORK, text, end) === null;

const NO_CONTINUATION = { type: "none" } as const;
const UNPROVEN = { type: "unproven" } as const;

/** A path printed at `index` as a further entry of the section's list. */
const readListedPath = (
  printed: RegExpExecArray,
  last: Element,
  join: PathJoin,
): Continuation =>
  continuePathList(last.list, pathLabels(printed[0]), join) === "none"
    ? UNPROVEN
    : {
        type: "element",
        element: {
          section: last.section,
          list: last.list,
          entry: last.entry + 1,
          openEnded: false,
          start: printed.index,
          end: endOf(printed),
        },
      };

/** The element a coordinated path (`and (d)`) after `last` names, if any. */
const readCoordinated = (text: string, last: Element): Continuation => {
  if (last.list.printed.length === 0) {
    return NO_CONTINUATION;
  }
  const joined = matchAt(PATH_LIST, text, last.end);
  const printed = joined === null ? null : matchAt(PATH, text, endOf(joined));
  return printed === null
    ? NO_CONTINUATION
    : readListedPath(printed, last, "listed");
};

/**
 * `§§ 78n(d) and 78n(e), 1970, as amended`: a number shaped as a year, set off
 * by commas from what is no list, and out of the list's count unless the print
 * says that it dates the act.
 */
const readsAsYear = (
  text: string,
  last: Element,
  { joiner, element: next, end }: PrintedItem,
): boolean =>
  YEAR.test(next.section) &&
  COMMA_ONLY.test(joiner) &&
  (matchAt(AS_AMENDED, text, end) !== null ||
    ((leadDigits(last.section) < 4 ||
      leadNumber(next.section) < leadNumber(last.section)) &&
      matchAt(APPOSITION, text, end) !== null));

/**
 * `; 1. Background`, `, 1. Background`: the number of the heading after a
 * citation. A list's last number comes after `and` (`§§ 1111 and 2. The`) or
 * in order (`§§ 1, 2. The`).
 */
const opensHeading = (
  text: string,
  last: Element,
  { joiner, element: next, end }: PrintedItem,
): boolean =>
  /^\d{1,2}$/u.test(next.section) &&
  (joiner.includes(";") ||
    (COMMA_ONLY.test(joiner) &&
      leadNumber(next.section) < leadNumber(last.section))) &&
  matchAt(HEADING_AFTER, text, end) !== null;

/** `2020-1234` ends on a lower number, so it is one number and no range. */
const opensGroup = (
  text: string,
  { element: next, end }: PrintedItem,
): boolean => {
  const digits = matchAt(GROUP_AFTER, text, end)?.groups?.["digits"];
  return (
    digits !== undefined &&
    (wholeNumber(digits) ?? 0) < leadNumber(next.section)
  );
};

/**
 * Whether a bare number stands in a list as a section does, rather than as
 * part of a date, a docket number, an edition, a term, a heading or a sentence
 * of its own. One that reads on as a sentence must be a section of the title.
 */
const standsAsItem = (
  { code, title }: SectionPlace,
  text: string,
  last: Element,
  item: PrintedItem,
): boolean => {
  const { element: next, end } = item;
  const prose = matchAt(PROSE_AFTER, text, end) !== null;
  return (
    endsItem(text, end) &&
    matchAt(COMPOUND_AFTER, text, end) === null &&
    matchAt(DOCKET_TAIL, text, next.start) === null &&
    matchAt(DOCKET_KIND_AFTER, text, end) === null &&
    !opensGroup(text, item) &&
    !readsAsAmount(text, end) &&
    !(
      ORDINAL.test(next.section) && matchAt(ORDINAL_NOUN, text, end) !== null
    ) &&
    !opensHeading(text, last, item) &&
    !readsAsYear(text, last, item) &&
    !(
      prose &&
      (leadDigits(next.section) < leadDigits(last.section) ||
        (code === "usc" && !US_CODE_SECTION_LIST.names(title, next.section)))
    )
  );
};

/**
 * The section a range from `last` ends on. A regulation's ends on a full
 * number; a second path in the same section is printed with its number
 * (`2254(d)-2254(d)(8)`).
 */
const farEndOf = (
  { code, title }: SectionPlace,
  last: Element,
  tail: Element,
): string | null => {
  if (code === "cfr") {
    return tail.section.includes(".") &&
      leadNumber(tail.section) >= leadNumber(last.section)
      ? tail.section
      : null;
  }
  return tail.section === last.section && tail.list.printed.length > 0
    ? tail.section
    : farEndOfRange({ title, near: last.section, printed: tail.section });
};

/** Both numbers open alike: `2000e` and `2000e-5`, `1910.1200` and `1910.1201`. */
const sharesNumber = (code: UsCode, left: string, right: string): boolean =>
  leadNumber(left) === leadNumber(right) &&
  (code === "cfr" || /^\d+[a-zA-Z-]/u.test(right));

/**
 * `§§ 300gg-91,111-12`: after a dashed section a plain number may be the tail
 * of another one under the same number, which the list then has.
 */
const tailsDashed = (
  { code, title }: SectionPlace,
  last: string,
  next: string,
): boolean => {
  const dash = last.lastIndexOf("-");
  if (dash === -1 || !/^\d+[a-zA-Z]*$/u.test(next)) {
    return false;
  }
  const dashed = `${last.slice(0, dash)}-${next}`;
  return code === "usc"
    ? US_CODE_SECTION_LIST.names(title, dashed)
    : dashedSectionInForce(title, dashed) !== "none";
};

/** Whether a number reads on as prose or a docket number. */
const readsOn = (text: string, number: Pick<Element, "end">): boolean =>
  matchAt(PROSE_AFTER, text, number.end) !== null ||
  matchAt(COMPOUND_AFTER, text, number.end) !== null;

type DashAfter = {
  last: Element;
  range: RegExpExecArray;
  tail: Element;
  far: string | null;
  /** Whether another dash and digits follow the number after the dash. */
  runsOn: boolean;
};

/**
 * Whether the number before the dash after `last` may be no section the text
 * names, so that none is read: one printed number stands there that the title
 * does not list. `2000(e)-17` and `2000-5` can be misprints of 2000e-17 and
 * 2000e-5, `22-1` is a section the title no longer lists, and `39-3-10` after
 * a sign for one section is a state's.
 *
 * Any other section before a dash stands, whatever the far end is: one the
 * title lists (`2201-2`), one read with a dash of its own (`242a-32-33`), and
 * a plain number before two digits or more, which end a range (`2201-02`). A
 * path closes a section's number and a sign opens a new one. A number as long
 * as the one before the dash is no part of it (`3829-3732`), nor is one that
 * reads on after a dash set off from it.
 */
const leavesOpen = (
  { title, announced }: SectionPlace,
  text: string,
  { last, range, tail, far, runsOn }: DashAfter,
): boolean => {
  const { dash, sign } = range.groups ?? {};
  if (dash === undefined || sign !== undefined) {
    return false;
  }
  const shortened = far !== tail.section;
  const [label, ...deeper] = last.list.printed;
  if (label !== undefined) {
    return (
      shortened &&
      deeper.length === 0 &&
      US_CODE_SECTION_LIST.insertsAfter(
        title,
        `${last.section}${label.toLowerCase()}`,
      )
    );
  }
  if (US_CODE_SECTION_LIST.names(title, `${last.section}-${tail.section}`)) {
    return true;
  }
  const unclear =
    far === null
      ? leadDigits(tail.section) < leadDigits(last.section) &&
        !(isSetOff(range) && readsOn(text, tail))
      : shortened && runsOn;
  if (!unclear) {
    return false;
  }
  if (
    US_CODE_SECTION_LIST.insertsLettered(title, last.section, tail.section) ||
    (runsOn && announced === "one")
  ) {
    return true;
  }
  return (
    !US_CODE_SECTION_LIST.names(title, last.section) &&
    !/-\d+[a-z]?$/u.test(last.section) &&
    !(/^\d+$/u.test(last.section) && leadDigits(tail.section) > 1)
  );
};

/**
 * The section on the far side of a range after `last`, if one follows.
 *
 * It is one where it carries a sign or a path, the citation announced several,
 * or it is joined to the near end as one printed number is (`1981-1983`,
 * `1981 through 1988`), and it lies after the near end. `to` also leads to a
 * length or a count (`§§ 2 and 111(a) to 120 months`), so a bare number after
 * it that reads on as a sentence is no section.
 */
const readFarSection = (
  place: SectionPlace,
  text: string,
  last: Element,
): Continuation => {
  const { code } = place;
  const range = matchAt(RANGE, text, last.end);
  if (range === null) {
    return NO_CONTINUATION;
  }
  const opened = readElement(
    { ...place, announced: "one", closesRange: true },
    text,
    endOf(range),
  );
  if (opened.type !== "element") {
    return NO_CONTINUATION;
  }
  const tail = opened.element;
  if (matchAt(NEXT_CITATION, text, tail.end) !== null) {
    return NO_CONTINUATION;
  }
  const { word, sign } = range.groups ?? {};
  if (
    readsAsAmount(text, tail.end) ||
    (word === "to" &&
      sign === undefined &&
      !endsInPath(text, tail) &&
      matchAt(PROSE_AFTER, text, tail.end) !== null)
  ) {
    return UNPROVEN;
  }
  const far = farEndOf(place, last, tail);
  const runsOn = matchAt(GROUP_AFTER, text, tail.end) !== null;
  if (
    code === "usc" &&
    leavesOpen(place, text, { last, range, tail, far, runsOn })
  ) {
    return UNDECIDED;
  }
  // `1331-32-33` ends nowhere.
  if (far === null || (code === "usc" && far !== tail.section && runsOn)) {
    return UNPROVEN;
  }
  const element: Element = {
    ...tail,
    section: far,
    ...(far === last.section ? {} : { rangeFrom: last.section }),
  };
  return provesRange(place, text, { last, range, tail, element })
    ? { type: "element", element }
    : UNPROVEN;
};

type RangeRead = {
  last: Element;
  range: RegExpExecArray;
  tail: Element;
  /** The far end, its section completed where the print shortens it. */
  element: Element;
};

/**
 * Whether the print bears out a range to `element`. A far end printed whole
 * stands where it carries a sign, where the citation announced several or
 * the print joins it as one number, or where both ends open alike. Two ends
 * the list has make a range however the far end is printed, where nothing
 * after it reads on.
 */
const provesRange = (
  { code, title, announced }: SectionPlace,
  text: string,
  { last, range, tail, element }: RangeRead,
): boolean => {
  const { word, sign } = range.groups ?? {};
  const joined =
    word === undefined
      ? range.groups?.["before"] === "" && range.groups["after"] === ""
      : word !== "to";
  const ends = endsItem(text, element.end);
  const listedEnds =
    sign === undefined && ends && (joined || !readsOn(text, tail));
  if (element.section !== tail.section) {
    return listedEnds;
  }
  return (
    carriesSection(text, { joiner: range[0], element, end: element.end }) ||
    (ends &&
      (announced === "several" ||
        joined ||
        sharesNumber(code, last.section, element.section))) ||
    (code === "usc" &&
      US_CODE_SECTION_LIST.names(title, last.section) &&
      US_CODE_SECTION_LIST.names(title, element.section) &&
      listedEnds)
  );
};

/**
 * The far end of a range after `last`, if one follows: another section
 * (`1981-1983`), or a path inside the same one, read against the path it
 * continues (`1229a(c)(6)-(7)` ends on `(c)(7)`).
 */
const readRangeEnd = (
  place: SectionPlace,
  text: string,
  last: Element,
): Continuation => {
  const range =
    last.list.printed.length === 0 ? null : matchAt(RANGE, text, last.end);
  const subdivision = range === null ? null : matchAt(PATH, text, endOf(range));
  return subdivision === null
    ? readFarSection(place, text, last)
    : readListedPath(subdivision, last, "range-end");
};

/** A marker that announces more than one section: `§§`, `Sections`, `secs.`. */
const PLURAL_MARKER = new RegExp(
  String.raw`§${GAP}{0,2}§|[Ss]ec(?:tion)?s(?![\p{L}])`,
  "u",
);

const announcedBy = (marker: string): Announced =>
  PLURAL_MARKER.test(marker) ? "several" : "one";

/** A sign inside a list announces what comes after it; without one, nothing changes. */
const announcedIn = (joiner: string, before: Announced): Announced =>
  SIGN.test(joiner) ? announcedBy(joiner) : before;

/**
 * A further listed section after `last`, if the list goes on.
 *
 * Any number may follow a section after a comma: a reporter's volume, a year,
 * a docket number, a heading's. So a number is a further section only where
 * the print shows it: it carries a section sign or a paragraph path of its
 * own, it opens with the number before it (`2000e, 2000e-5`), it has the form
 * only regulations number in (`404.1565 and 416.965`), or the citation
 * announced several sections (`§§`) and the number stands as an item of that
 * list does.
 */
const readListed = (
  place: SectionPlace,
  text: string,
  last: Element,
): Continuation => {
  const list = matchAt(LIST, text, last.end);
  if (list === null || list[0].trim() === "") {
    return NO_CONTINUATION;
  }
  const [joiner] = list;
  // `et seq.` ends what the plural announced: a bare number after it is as
  // often a note's mark or a line's.
  const before = last.openEnded ? "one" : place.announced;
  const here = { ...place, announced: announcedIn(joiner, before) };
  const read = readElement(here, text, endOf(list));
  if (read.type !== "element") {
    return read.type === "undecided" ||
      matchAt(NUMBER_IN_WORD, text, endOf(list)) !== null
      ? UNPROVEN
      : NO_CONTINUATION;
  }
  const next = read.element;
  if (matchAt(NEXT_CITATION, text, next.end) !== null) {
    return NO_CONTINUATION;
  }
  const range = readFarSection(here, text, next);
  const item: PrintedItem = {
    joiner,
    element: next,
    end: range.type === "element" ? range.element.end : next.end,
  };
  // A neighbour's tail is left open unless the item carries its own sign.
  const proven =
    (SIGN.test(joiner) || !tailsDashed(place, last.section, next.section)) &&
    (carriesSection(text, item) ||
      ((here.announced === "several" ||
        sharesNumber(place.code, last.section, next.section) ||
        REGULATION_NUMBER.test(next.section)) &&
        standsAsItem(here, text, last, item)));
  return proven ? { type: "element", element: next } : UNPROVEN;
};

type UsCodeReadingCounts = {
  /** Runs printed by their two ends, sections and paragraphs alike. */
  ranges: number;
  /**
   * Titles and codes cited for something else (a part, a chapter, an
   * appendix, a section sign without a number), each number that is no
   * section of the title it stands under, and each listed path that would
   * nest deeper than the codes do or that is listed past what is followed.
   */
  refused: number;
  /**
   * Numbers and markers after a citation that nothing shows to belong to it,
   * or that leave open which section it names.
   */
  unproven: number;
  /** Listed paths that could stand in two places. */
  undecided: number;
};

/**
 * A number as it is printed, whole: with its letters, points, dashes and
 * paths. `.115` and `-28` after a joiner are ends of a shortened range.
 */
const PRINTED_NUMBER = String.raw`\.?\d[\p{L}\p{N}]*(?:,\d{3}(?!\d))*(?:(?:\([^()\s]{1,5}\)){0,8}(?:\.|${DASH})[\p{L}\p{N}]+(?:,\d{3}(?!\d))*)*(?:\([^()\s]{1,5}\)){0,8}`;
const FIRST_NUMBER = sticky(PRINTED_NUMBER);
/** A number joined to what is before it by what joins a list or a range. */
const JOINED_NUMBER = sticky(
  String.raw`(?:${GAP}{0,3}(?:[,;&§]|${DASH}|et\.?${GAP}{1,2}seq\.?|(?:and|or|to|through|thru)(?![\p{L}]))){1,6}${GAP}{0,3}${PRINTED_NUMBER}`,
);

/**
 * How many numbers a list or a range prints from `index` on, up to the next
 * citation. The reader counts by this what it leaves out, whatever made it stop.
 */
const numbersLeft = (
  text: string,
  index: number,
  opens: "number" | "joiner",
): number => {
  let count = 0;
  let next = matchAt(
    opens === "number" ? FIRST_NUMBER : JOINED_NUMBER,
    text,
    index,
  );
  while (next !== null && matchAt(NEXT_CITATION, text, endOf(next)) === null) {
    count += 1;
    next = matchAt(JOINED_NUMBER, text, endOf(next));
  }
  return count;
};

type SectionsRead = UsCodeReadingCounts & { elements: LocatedElement[] };

const noSection = (
  counts: Partial<Pick<UsCodeReadingCounts, "refused" | "unproven">>,
): SectionsRead => ({
  elements: [],
  ranges: 0,
  refused: 0,
  unproven: 0,
  undecided: 0,
  ...counts,
});

/** A text as the reader scans it. */
type SourceText = {
  text: string;
  /** Whether it spells out the regulation `FAR` abbreviates. */
  namesFar: boolean;
  /** The listed paths read so far. */
  listedPaths: number;
};

/**
 * Whether the first number after a code is its section. A section sign or
 * word says so. Without one the number must have a path, or the print must end
 * it there or go on with a list or a range: a number that reads on as anything
 * else may be an amount, a term or a count. An edition's year
 * (`28 U.S.C. 1940, § 41`) is no section either. `FAR` is a word as well as a
 * code, so its bare number needs the regulation's own form or name.
 */
const opensCitation = (
  { token }: CodeHit,
  { text, namesFar }: SourceText,
  first: Element,
): boolean => {
  if (endsInPath(text, first)) {
    return true;
  }
  if (!endsItem(text, first.end)) {
    return false;
  }
  if (/^\d+(?:\.\d+)?(?:[a-zA-Z]|-)/u.test(first.section)) {
    return true;
  }
  switch (token) {
    case "far":
      return namesFar;
    case "code":
      return !(
        YEAR.test(first.section) &&
        matchAt(EDITION_AFTER, text, first.end) !== null
      );
    default:
      token satisfies never;
      return panic(`Unhandled code token: ${String(token)}`);
  }
};

/** Whether the number read after a code and its sign, if any, is its section. */
const isFirstSection = (
  hit: CodeHit,
  source: SourceText,
  sign: RegExpExecArray | null,
  first: Element,
): boolean => {
  if (hit.token === "far" && !FAR_SECTION.test(first.section)) {
    return false;
  }
  if (sign === null) {
    return opensCitation(hit, source, first);
  }
  // Past an amount, the sign may speak of another title.
  return (
    (sign.groups?.["quantity"] ?? "") === "" ||
    (hit.code === "usc" && US_CODE_SECTION_LIST.names(hit.title, first.section))
  );
};

/**
 * Whether the number before the sign, which is left out, is not the page's own:
 * an amount, or one too long for a line's and a section of the title
 * (`42 U.S.C. 1983 § 1988`).
 */
const skipsNumber = (
  { code, title }: CodeHit,
  { groups }: RegExpExecArray,
): boolean => {
  const { skipped = "", quantity = "" } = groups ?? {};
  return (
    quantity !== "" ||
    (code === "usc" &&
      skipped.length > 2 &&
      US_CODE_SECTION_LIST.names(title, skipped))
  );
};

type NextSection = {
  next: Continuation;
  /** Whether `next` closes a range by its two ends. */
  closesRange: boolean;
};

/** What goes on after `last`. Past `et seq.` only a list does. */
const readNext = (
  place: SectionPlace,
  text: string,
  last: Element,
): NextSection => {
  if (!last.openEnded) {
    const coordinated = readCoordinated(text, last);
    if (coordinated.type !== "none") {
      return { next: coordinated, closesRange: false };
    }
    const far = readRangeEnd(place, text, last);
    if (far.type !== "none") {
      return { next: far, closesRange: far.type === "element" };
    }
  }
  return { next: readListed(place, text, last), closesRange: false };
};

/**
 * What shows a number to be a section: a sign of its own, the plural sign of
 * the list it stands in, or its own path (`signed`); or nothing but the print
 * around it (`bare`).
 */
type Stands = "signed" | "bare";

/** How an element was read: what shows it a section, and its place in a range. */
type ElementReading = { stands: Stands; role: "item" | "range-end" };

const standsBy = (
  text: string,
  joiner: string,
  announced: Announced,
  element: Element,
): Stands =>
  SIGN.test(joiner) || announced === "several" || endsInPath(text, element)
    ? "signed"
    : "bare";

/** Whether the publisher's list has a section with a dash. */
const listsDashed = (
  { code, title }: SectionPlace,
  section: string,
): boolean => {
  switch (code) {
    case "usc":
      return US_CODE_SECTION_LIST.names(title, section);
    case "cfr":
      return dashedSectionInForce(title, section) !== "none";
    default:
      code satisfies never;
      return panic(`Unhandled code: ${String(code)}`);
  }
};

/**
 * Whether the publisher's list has a section printed without a sign: the
 * Code's section, or a regulation's section number in a part in force.
 */
const listsItem = ({ code, title }: SectionPlace, section: string): boolean => {
  switch (code) {
    case "usc":
      return US_CODE_SECTION_LIST.names(title, section);
    case "cfr":
      return section.includes("-")
        ? dashedSectionInForce(title, section) !== "none"
        : REGULATION_NUMBER.test(section) &&
            isRegulationPart(title, section.slice(0, section.indexOf(".")));
    default:
      code satisfies never;
      return panic(`Unhandled code: ${String(code)}`);
  }
};

type JoinedPair = {
  last: string;
  next: Extract<RunOn, { type: "joined" }>;
};

/**
 * Whether a number without a sign and the number a connector joins to it are
 * both sections the list has, the second no amount or term.
 */
const listsPair = (
  place: SectionPlace,
  text: string,
  { last, next }: JoinedPair,
): boolean =>
  listsItem(place, last) &&
  listsItem(place, canonicalSection(place.code, next.item)) &&
  !readsAsAmount(text, next.end);

type RunEnd =
  | { type: "kept" }
  /** The last number goes on as the whole section the list has. */
  | { type: "continued"; end: number }
  /** From `from` on the numbers are no sections for certain. */
  | { type: "dropped"; from: number };

type ReadRun = {
  elements: Element[];
  readings: readonly ElementReading[];
};

/**
 * The one rule for what could continue the last number read. A dash of any
 * kind before a section's tail (`2000d–l`, `1.1502 — 20`) leaves the number
 * open: it stands only as the whole continued form the list has, and is
 * counted otherwise; an amount (`250,000`, `500 €`) leaves it open for good.
 * A number with no sign of its own goes as well before a unit, a word (`500
 * or more`, `1983 and the`) or a connector and a number the reader did not
 * take on, with every bare number before it, unless the list has both
 * numbers (`28 U.S.C. 2201 and 2202`; not `120 to 150 kilograms`). A range's
 * end goes with the range.
 */
const settleRunEnd = (
  place: SectionPlace,
  text: string,
  { elements, readings }: ReadRun,
): RunEnd => {
  const lastAt = elements.length - 1;
  const last = elements[lastAt];
  if (last === undefined) {
    return { type: "kept" };
  }
  let bareFrom = elements.length;
  while (bareFrom > 0 && readings[bareFrom - 1]?.stands === "bare") {
    bareFrom -= 1;
  }
  let goes = bareFrom;
  if (bareFrom === elements.length) {
    goes = readings[lastAt]?.role === "range-end" ? lastAt - 1 : lastAt;
  }
  const runOn: RunOn = last.openEnded
    ? { type: "none" }
    : runOnAt(text, last.end);
  switch (runOn.type) {
    case "dash": {
      const continued = `${last.section}-${canonicalSection(place.code, runOn.tail)}`;
      if (last.list.printed.length > 0 || !listsDashed(place, continued)) {
        return { type: "dropped", from: goes };
      }
      const path = matchAt(PATH, text, runOn.end);
      last.section = continued;
      last.list = startPathList(
        place.code,
        path === null ? [] : pathLabels(path[0]),
      );
      last.end = path === null ? runOn.end : endOf(path);
      // What follows the whole form is read by the same rule.
      const after = settleRunEnd(place, text, { elements, readings });
      return after.type === "kept"
        ? { type: "continued", end: last.end }
        : after;
    }
    case "amount":
      return { type: "dropped", from: goes };
    case "joined":
      // `28 U.S.C. 2201 and 2202`: a pair the list has stands without a sign.
      if (
        bareFrom === elements.length ||
        listsPair(place, text, { last: last.section, next: runOn })
      ) {
        return { type: "kept" };
      }
      return { type: "dropped", from: bareFrom };
    case "decimal":
    case "unit":
    case "worded":
      if (bareFrom < elements.length) {
        return { type: "dropped", from: bareFrom };
      }
      break;
    case "none":
      break;
    default:
      runOn satisfies never;
      return panic(`Unhandled run-on: ${String(runOn)}`);
  }
  return { type: "kept" };
};

type NextReadingOptions = {
  text: string;
  joiner: string;
  announced: Announced;
  element: Element;
  closesRange: boolean;
};

/** A range's far end and a listed path stand as what they follow does. */
const nextReading = (
  previous: ElementReading,
  { text, joiner, announced, element, closesRange }: NextReadingOptions,
): ElementReading => {
  if (closesRange) {
    return { stands: previous.stands, role: "range-end" };
  }
  return {
    stands:
      element.entry > 0
        ? previous.stands
        : standsBy(text, joiner, announced, element),
    role: "item",
  };
};

/**
 * Drops what the run's end leaves open and returns how many numbers are left
 * unproven from there on.
 */
const closeRun = (
  place: SectionPlace,
  text: string,
  run: ReadRun & { left: number },
): number => {
  const end = settleRunEnd(place, text, run);
  switch (end.type) {
    case "kept":
      return run.left;
    case "continued":
      return numbersLeft(text, end.end, "joiner");
    case "dropped": {
      const opening =
        run.elements[end.from] ?? panic("A dropped run has no element");
      run.elements.splice(end.from);
      return numbersLeft(text, opening.start, "number");
    }
    default:
      end satisfies never;
      return panic(`Unhandled run end: ${String(end)}`);
  }
};

/** The sections a code token is followed by, read from `index`. */
const readSections = (hit: CodeHit, source: SourceText): SectionsRead => {
  const { code, end: index } = hit;
  const { text } = source;
  const other = matchAt(NOT_A_SECTION, text, index);
  if (other !== null) {
    return noSection({
      refused: Math.max(1, numbersLeft(text, endOf(other), "number")),
    });
  }
  const sign = matchAt(MARKER, text, index);
  const marker = sign ?? matchAt(MARKER_GAP, text, index);
  if (marker === null) {
    return noSection({ refused: numbersLeft(text, index, "number") });
  }
  const skipped = skipsNumber(hit, marker) ? 1 : 0;
  const numbers = () => numbersLeft(text, endOf(marker), "number");
  const standing: SectionPlace = {
    code,
    title: hit.title,
    announced: announcedBy(marker[0]),
  };
  const opened = readElement(standing, text, endOf(marker));
  if (opened.type === "undecided") {
    return noSection({ unproven: skipped + Math.max(1, numbers()) });
  }
  if (opened.type === "none") {
    // A code with neither a sign nor a number after it is a mention of it.
    return noSection({
      refused: Math.max(sign === null ? 0 : 1, numbers()),
      unproven: skipped,
    });
  }
  const first = opened.element;
  if (!isFirstSection(hit, source, sign, first)) {
    return noSection({ unproven: skipped + Math.max(1, numbers()) });
  }
  const elements: Element[] = [first];
  let reading: ElementReading = {
    stands: sign === null ? standsBy(text, "", "one", first) : "signed",
    role: "item",
  };
  const readings = [reading];
  let last = first;
  let ranges = 0;
  let left = 0;
  let unfollowed = 0;
  for (;;) {
    const seq = matchAt(ET_SEQ, text, last.end);
    if (seq !== null) {
      last.openEnded = true;
      last.end = endOf(seq);
    }
    const { next, closesRange } = readNext(standing, text, last);
    // A range from a range's end (`1-32-33`) is none: what the second dash
    // leaves open is the run end's to settle.
    if (closesRange && reading.role === "range-end") {
      left = numbersLeft(text, last.end, "joiner");
      break;
    }
    ranges += closesRange ? 1 : 0;
    if (next.type !== "element") {
      if (next.type === "undecided") {
        elements.pop();
        readings.pop();
      }
      left = Math.max(
        next.type === "none" ? 0 : 1,
        next.type === "undecided"
          ? numbersLeft(text, last.start, "number")
          : numbersLeft(text, last.end, "joiner"),
      );
      break;
    }
    const joiner = text.slice(last.end, next.element.start);
    // `et seq.` ends what the plural announced.
    standing.announced = announcedIn(
      joiner,
      last.openEnded ? "one" : standing.announced,
    );
    reading = nextReading(reading, {
      text,
      joiner,
      announced: standing.announced,
      element: next.element,
      closesRange,
    });
    last = next.element;
    if (last.entry > 0) {
      source.listedPaths += 1;
      if (source.listedPaths > TEXT_LISTED_PATHS_MAX) {
        last.list.entries = "lost";
      }
    }
    // The rest of a list past its bounds is counted and not kept.
    if (last.entry > 0 && last.list.entries === "lost") {
      unfollowed += 1;
    } else {
      elements.push(last);
      readings.push(reading);
    }
  }
  const unproven =
    skipped + closeRun(standing, text, { elements, readings, left });
  const sections = elements.filter((element) =>
    SECTION_PATTERNS[code].test(element.section),
  );
  const read: SectionsRead = {
    elements: [],
    ranges,
    refused: elements.length - sections.length + unfollowed,
    unproven,
    undecided: 0,
  };
  const places = new Map<PathList, ReturnType<typeof resolvePathList>>();
  for (const { list, entry, ...element } of sections) {
    let resolved = places.get(list);
    if (resolved === undefined) {
      resolved = resolvePathList(list);
      places.set(list, resolved);
    }
    if (resolved === null) {
      // Nothing below the section: the section itself is certain.
      if (entry === 0) {
        read.elements.push({ ...element, path: [] });
      } else {
        read.refused += 1;
      }
      continue;
    }
    const place = resolved[entry] ?? panic("A listed path has no entry");
    switch (place.type) {
      case "placed":
        read.elements.push({ ...element, path: [...place.path] });
        break;
      case "undecided":
        read.undecided += 1;
        break;
      case "refused":
        read.refused += 1;
        break;
      default:
        place satisfies never;
        panic(`Unhandled listed path: ${String(place)}`);
    }
  }
  return read;
};

type CodeHit = {
  code: UsCode;
  /** What names the code: its own abbreviation, or the bare word `FAR`. */
  token: "code" | "far";
  title: number;
  start: number;
  end: number;
};

/** The code a token names and the title it states or implies. */
const codeHitAt = (text: string, match: RegExpExecArray): CodeHit | null => {
  const groups = match.groups ?? {};
  const end = endOf(match);
  if (groups["treasury"] !== undefined) {
    return {
      code: "cfr",
      token: "code",
      title: TREASURY_TITLE,
      start: match.index,
      end,
    };
  }
  if (groups["far"] !== undefined) {
    return { code: "cfr", token: "far", title: 48, start: match.index, end };
  }
  const code: UsCode = groups["usc"] === undefined ? "cfr" : "usc";
  const before = TITLE_BEFORE.exec(
    text.slice(Math.max(0, match.index - 40), match.index),
  );
  const title = wholeNumber(before?.groups?.["title"]);
  if (
    before === null ||
    title === null ||
    title > US_CODES[code].maxTitle ||
    // A number across a paragraph break is a page number or a footnote
    // mark, not the title (`Court 3\n\n C.F.R. § 1614.106`).
    PARAGRAPH_BREAK.test(before[0])
  ) {
    return null;
  }
  return {
    code,
    token: "code",
    title,
    start: match.index - before[0].length,
    end,
  };
};

/** `section 1983 of title 42, United States Code`: the statutes' own form. */
const PHRASE = new RegExp(
  String.raw`(?<![\p{L}])[Ss]ection${GAP}{1,16}(?<section>${USC_NUMBER}[a-zA-Z]{0,4}(?:${DASH}\d{1,4}[a-zA-Z]{0,3}){0,2})(?<path>(?:\((?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)\))*)${GAP}{1,16}of${GAP}{1,16}(?:(?:[Tt]itle|TITLE)${GAP}{1,16})?(?<title>[1-9]\d?)(?:,|${GAP}{1,16}of${GAP}{1,2}the)?${GAP}{1,16}(?:United${GAP}{1,2}States${GAP}{1,2}Code|U\.${GAP}?S\.${GAP}?C\.)`,
  "gu",
);

const located = (
  code: UsCode,
  title: number,
  element: LocatedElement,
): LocatedUsCodeCitation | null => {
  const work: UsCodeWork = { code, title, section: element.section };
  return isUsCodeWork(work)
    ? {
        work,
        path: element.path,
        openEnded: element.openEnded,
        ...(element.rangeFrom === undefined
          ? {}
          : { rangeFrom: element.rangeFrom }),
        start: element.start,
        end: element.end,
      }
    : null;
};

/** The citations a text states, and what it prints that names no section. */
type UsCodeReading = UsCodeReadingCounts & {
  /** In reading order. Both ends of a range are citations of their own. */
  citations: LocatedUsCodeCitation[];
};

/**
 * Every US Code and CFR section the text cites, in reading order. The first
 * section of a citation spans the whole citation from its title; each
 * further listed section spans its own number. What only the publishers' lists
 * of sections tell apart (a dashed section, a shortened range) is read by
 * them; what they do not settle is counted and names no section.
 */
export const readUsCodeCitations = (input: string): UsCodeReading => {
  const text = blankMargins(input);
  const source = {
    text,
    namesFar: FAR_NAME.test(text),
    listedPaths: 0,
  };
  const citations: LocatedUsCodeCitation[] = [];
  let ranges = 0;
  let refused = 0;
  let unproven = 0;
  let undecided = 0;
  for (const match of text.matchAll(CODE_TOKEN)) {
    // A wrapped title takes precedence. Otherwise the apparent margin
    // directly before the code may itself be the printed title.
    const hit =
      codeHitAt(text, match) ??
      (text[match.index - 1] === "\u2007" ? codeHitAt(input, match) : null);
    if (hit === null) {
      continue;
    }
    const read = readSections(hit, source);
    ranges += read.ranges;
    refused += read.refused;
    unproven += read.unproven;
    undecided += read.undecided;
    const [first, ...rest] = read.elements;
    if (first === undefined) {
      continue;
    }
    for (const element of [{ ...first, start: hit.start }, ...rest]) {
      const citation = located(hit.code, hit.title, element);
      if (citation === null) {
        refused += 1;
      } else {
        citations.push(citation);
      }
    }
  }
  for (const match of text.matchAll(PHRASE)) {
    const section = match.groups?.["section"];
    const title = wholeNumber(match.groups?.["title"]);
    if (section === undefined || title === null) {
      continue;
    }
    const printed = canonicalSection("usc", section);
    if (!isPrintedSection(title, printed)) {
      unproven += 1;
      continue;
    }
    const citation = located("usc", title, {
      section: printed,
      path: [
        ...readPrintedPath("usc", pathLabels(match.groups?.["path"] ?? "")),
      ],
      openEnded: false,
      start: match.index,
      end: endOf(match),
    });
    if (citation === null) {
      refused += 1;
    } else {
      citations.push(citation);
    }
  }
  return {
    citations: citations.toSorted((left, right) => left.start - right.start),
    ranges,
    refused,
    unproven,
    undecided,
  };
};

/** The citations a text links to: the ones its index keys are read from. */
export const locateUsCodeCitations = (text: string): LocatedUsCodeCitation[] =>
  readUsCodeCitations(text).citations;

// --- Identity -------------------------------------------------------------

/** The section a reference carries: its leading number and the rest. */
const SECTION_SPLIT = /^(?<number>0|[1-9]\d*)(?<suffix>\D.*)?$/u;

/**
 * A located citation as the jurisdiction-neutral reference: the section's
 * leading number and the rest of its designator (`1026` + `.18`), and the
 * paragraph path as printed in `subsection` (`(c)(1)`). US citations name
 * no letters, points or sentences of their own.
 */
export const usCodeReference = (
  citation: Pick<LocatedUsCodeCitation, "work" | "path" | "openEnded">,
): ProvisionReference | null => {
  const parts = SECTION_SPLIT.exec(citation.work.section)?.groups;
  const number = wholeNumber(parts?.["number"]);
  if (number === null) {
    return null;
  }
  const suffix = parts?.["suffix"] ?? "";
  return {
    unit: "section",
    section: number,
    sectionSuffix: suffix === "" ? null : suffix,
    subsection:
      citation.path.length === 0
        ? null
        : citation.path.map((label) => `(${label})`).join(""),
    letter: null,
    point: null,
    sentence: null,
    openEnded: citation.openEnded,
  };
};

const sectionOf = (reference: ProvisionReference): string =>
  `${String(reference.section)}${reference.sectionSuffix ?? ""}`;

/** The code whose section numbering a section designator follows. */
const codeOfSection = (section: string): UsCode | null => {
  if (
    CFR_SECTION.test(section) &&
    hasValidTemporaryDesignation(section, null)
  ) {
    return "cfr";
  }
  return USC_SECTION.test(section) ? "usc" : null;
};

/**
 * The anchor a reference lands on in the section's statute text:
 * `s1983/a/1/A`. Relative to the section, as every anchor is relative to
 * its work, and cut on `/` into the provisions it sits under.
 */
export const usCodeAnchor = (reference: ProvisionReference): string =>
  [`s${sectionOf(reference)}`, ...pathLabels(reference.subsection ?? "")].join(
    US_CODE_ANCHORS.segmentSeparator,
  );

export const parseUsCodeAnchor = (raw: string): ProvisionReference | null => {
  const [head, ...labels] = raw.split(US_CODE_ANCHORS.segmentSeparator);
  const section = head?.startsWith("s") === true ? head.slice(1) : null;
  const code = section === null ? null : codeOfSection(section);
  if (
    section === null ||
    code === null ||
    !labels.every((label) => PATH_LABEL.test(label))
  ) {
    return null;
  }
  return usCodeReference({
    work: { code, title: 1, section },
    path: labels,
    openEnded: false,
  });
};

/** A reference read as a US citation would print it, or null if it cannot be one. */
export const normalizeUsCodeReference = (
  reference: ProvisionReference,
): ProvisionReference | null => {
  if (
    reference.unit !== "section" ||
    reference.letter !== null ||
    reference.point !== null ||
    reference.sentence !== null
  ) {
    return null;
  }
  const dashed: ProvisionReference = {
    ...reference,
    sectionSuffix:
      reference.sectionSuffix === null
        ? null
        : reference.sectionSuffix.replaceAll(DASHES, () => "-"),
  };
  const subsection = dashed.subsection;
  if (subsection !== null && !/^(?:\([^()]+\))+$/u.test(subsection)) {
    return null;
  }
  const anchored = parseUsCodeAnchor(usCodeAnchor(dashed));
  return anchored === null
    ? null
    : { ...anchored, openEnded: reference.openEnded };
};

const REFERENCE = new RegExp(
  String.raw`^(?<sign>§§?)?${GAP}*(?<section>(?:0(?=\.)|[1-9])[\p{L}\p{N}.()\p{Pd}\u2212]*?)(?<path>(?:\((?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)\))*)$`,
  "u",
);

/**
 * `§ 1983(a)(1)`, `1026.18(c)`: a section and path without its work. A range
 * (`§§ 1331-32`) names no one section, and with no title nothing tells a
 * dashed section after a plural sign from it.
 */
export const parseUsCodeReference = (
  raw: string,
): ProvisionReference | null => {
  const groups = REFERENCE.exec(raw.trim())?.groups;
  const printed = groups?.["section"];
  const dashed =
    printed === undefined ? null : printed.replaceAll(DASHES, () => "-");
  const code = dashed === null ? null : codeOfSection(dashed);
  if (dashed === null || code === null) {
    return null;
  }
  const path = groups?.["path"] ?? "";
  // The lexical split puts every trailing label in the paragraph path.
  const { value: section, end } =
    code === "cfr"
      ? withTemporaryDesignation({
          title: null,
          section: dashed,
          text: path,
          end: 0,
        })
      : { value: canonicalSection(code, dashed), end: 0 };
  if (
    code === "usc" &&
    groups?.["sign"] === "§§" &&
    !isPrintedSection(1, section)
  ) {
    return null;
  }
  return usCodeReference({
    work: { code, title: 1, section },
    path: pathLabels(path.slice(end)),
    openEnded: false,
  });
};

/** `§ 1983(a)(1)`, `§ 1026.18(c) et seq.`: the reference as US courts print it. */
export const formatUsCodeReference = (reference: ProvisionReference): string =>
  `§ ${sectionOf(reference)}${reference.subsection ?? ""}${reference.openEnded ? " et seq." : ""}`;
