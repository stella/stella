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

import { panic } from "better-result";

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
  start: number;
  end: number;
};

/** Hyphens and dashes a section number is typeset with. */
const DASHES = /[\u2010\u2011\u2012\u2013\u2014\u2212]/gu;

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
  /^(?:0|[1-9]\d{0,3})[a-zA-Z]?\.\d{1,5}[a-zA-Z0-9]*(?:(?:\((?:[a-zA-Z]{1,3}|\d{1,2})\))*-\d{1,4}[a-zA-Z]?)?$/u;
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
  readDesignator({ code: work.code }, work.section, 0)?.end ===
    work.section.length &&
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

/**
 * The sections the Code prints with a dash between two plain numbers that
 * could also be the two ends of an abbreviated range: `1132-3` of title 20 is
 * one section, where `1331-32` of title 28 is sections 1331 to 1332. By title,
 * as the Office of the Law Revision Counsel prints them at Public Law 119-154,
 * transferred and repealed sections included.
 */
const DASHED_LIKE_A_RANGE: ReadonlySet<string> = new Set(
  Object.entries({
    2: "31-2 31-3 60-1 60-2 61-2 130-1 130-2",
    7: "1441-2 2204-5",
    8: "1440-1",
    12: "640-1",
    16: "460-1 470-1 760-1 760-2 760-3 760-4 760-5 760-6 760-7 760-8 760-9",
    20: "1078-9 1130-1 1132-3 1132-4 1132-5 1132-6 1132-7 1221-2 1221-3",
    22: "2151-2 2291-2 2291-3 2291-4 2291-5 2680-1 2680-2 2680-3 2680-4",
    42: "210-1 1962-3 1962-4 5714-21 5714-22 5714-23 5714-24 5714-25 5714-41",
    43: "50-1 270-4 942-3 942-4 942-5 942-6 942-7 942-8 942-9",
    50: "403-4 403-4a 403-4b 403-4c 403-5 403-5a 403-5b 403-5c 403-5d 403-5e 403-6 403-7 403-8 403-9",
  }).flatMap(([title, sections]) =>
    sections.split(" ").map((section) => `${title} ${section}`),
  ),
);

/**
 * What the reader locates in a text, and how it names it. Raised whenever the
 * same text reads differently: index contracts carry it, so keys read under
 * two revisions never share an index (`us-code-citations.corpus.test.ts` pins
 * the output of each).
 */
export const US_CODE_READER_REVISION = 6;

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
const ECFR_APPENDIX = /^\/part-\d+\/appendix-(?:[\w.!'()*~-]|%[\dA-F]{2})+$/u;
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
      : ECFR_APPENDIX.test(tail)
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
const DASH = String.raw`[\-\u2010\u2011\u2013]`;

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

/**
 * `§`, `§§`, `sec.`, `Section`, `secs.`, the bare `S.` older indexes print,
 * and a word with a sign after it (`Section § 3742`). A number before the sign
 * is the page's: a line's, or one alone on its line where the page turns.
 */
const MARKER = sticky(
  String.raw`${INTERPOSED},?${GAP}{0,16}(?:(?:(?:\d{1,6}[^\S\n]{0,16}|(?<=\n)[1-9]\d?\n\s{0,3})(?=§))?${SECTION_SIGN}|[Ss]ec(?:tion)?s?\.?(?![\p{L}])(?:${GAP}{0,2}${SECTION_SIGN})?|S\.)${GAP}{0,16}`,
);
/** No marker at all: `28 U.S.C. 1331`, `12 CFR 1026.18`. */
const MARKER_GAP = sticky(String.raw`${INTERPOSED},?${GAP}{1,3}`);
/** A code that carries no section here: its appendix, a part, a chapter. */
const NOT_A_SECTION = sticky(
  String.raw`,?${GAP}{0,3}(?:[Aa]pp\.|[Pp](?:ar)?ts?\.?(?![\p{L}])|Subpart|[Cc]h\.|[Cc]hapter)`,
);

/** The base of a section number: `2000e`, `1026.18`, `1.401`. */
const DESIGNATOR_BASES = {
  usc: sticky(String.raw`${USC_NUMBER}[a-zA-Z]{0,4}`),
  cfr: sticky(String.raw`\d{1,4}[a-zA-Z]?\.\d{1,5}[a-zA-Z0-9]*`),
} as const satisfies Record<UsCode, RegExp>;
/** `-2` in `2000e-2`, `-1` in `78j-1`. */
const USC_CONTINUATION = sticky(
  String.raw`${DASH}(?<digits>\d{1,4})[a-zA-Z]{0,3}`,
);
/** `-5` in `52.212-5`, `(k)-1` in `1.401(k)-1`, `-4T` in a temporary rule. */
const CFR_CONTINUATION = sticky(
  String.raw`(?:\((?:[a-zA-Z]{1,3}|\d{1,2})\))*${DASH}\d{1,4}[a-zA-Z]?(?![\p{N}]|\.\d)`,
);
/** A designator does not stop inside a longer number. */
const DESIGNATOR_END = sticky(String.raw`(?![\p{N}]|\.\d)`);

const PATH = sticky(String.raw`(?:\((?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)\))+`);
const RANGE = sticky(
  String.raw`${GAP}{0,2}(?:[\-\u2010\u2011\u2013\u2014]|through|thru|to)${GAP}{0,2}(?:§§?${GAP}{0,2})?`,
);
const LIST = sticky(
  String.raw`${GAP}{0,2}[,;]?${GAP}{0,2}(?:(?:and|or|&)${GAP}{1,2})?(?:§§?${GAP}{0,2})?`,
);
const PATH_LIST = sticky(
  String.raw`${GAP}{0,2}(?:,${GAP}{0,2}(?:(?:and|or)${GAP}{1,2})?|(?:and|or|&)${GAP}{1,2})`,
);
const ET_SEQ = sticky(String.raw`,?${GAP}{0,2}et\.?${GAP}{1,2}seq\.?`);
/**
 * After a listed number: the start of another citation. `42 U.S.C. § 1983,
 * 28 U.S.C. § 1331` lists two titles, and `§ 1291, 1 F.3d 2` ends at the
 * reporter.
 */
const NEXT_CITATION = sticky(
  String.raw`${GAP}{0,3},?${GAP}{0,3}(?:(?:[Tt]itle${GAP}{1,2})?${USC_TOKEN}|${CFR_TOKEN}|${US_REPORTER_SPELLING_SOURCE})`,
);
/** A section sign, printed where a list or a range goes on. */
const SIGN = /§/u;
/** `1981-1983`, `1981 through 1988`: a range printed as one. */
const JOINED_RANGE = /^[-\u2010\u2011\u2013]$|through|thru/u;
/**
 * After a number that ends where a section's does: punctuation, a connector,
 * a lowercase word or the end. A capital or a digit after it makes the number
 * part of what follows (`100 Stat.`, `2020 WL 12345`, `12 June`).
 */
const ITEM_END = sticky(
  String.raw`(?:\p{P}|${GAP}{0,3}$|\s*\n\s*\n|${GAP}{1,3}(?:\p{Ll}|[^\p{L}\p{N}]))`,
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
/** `2020-1234`: digits joined to the number before them. */
const GROUP_AFTER = sticky(String.raw`${DASH}(?<digits>\d+)`);
/** `3d ed.`, `9th Circuit`: an ordinal and what it counts. */
const ORDINAL = /^\d?(?:1st|2n?d|3r?d|[04-9]th|1[1-3]th)$/u;
const ORDINAL_NOUN = sticky(
  String.raw`${GAP}{1,3}(?!(?:and|or|et|through|thru|to)(?![\p{L}]))\p{L}`,
);
/** `500 dollars`, `19.50 per hour`: a quantity and its unit. */
const UNIT_AFTER = sticky(
  String.raw`(?:%|${GAP}{1,3}(?:per(?:cent)?|dollars?|cents?|(?:second|minute|hour|day|week|month|year|mile|acre|pound|gram|kilogram)s?|feet|foot)(?![\p{L}]))`,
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

const leadDigits = (section: string): number =>
  /^\d+/u.exec(section)?.[0].length ?? 0;

const leadNumber = (section: string): number =>
  wholeNumber(/^\d+/u.exec(section)?.[0]) ?? 0;

/** `(a)(1)(A)` as its labels. */
const pathLabels = (printed: string): string[] =>
  [...printed.matchAll(/\(([^()]+)\)/gu)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );

/** Whether a section in this place may be printed as a bare number. */
type Announced = "one" | "several";

/** Where a designator stands. An identifier read on its own has no citation. */
type DesignatorPlace = {
  code: UsCode;
  cited?: { title: number; announced: Announced } | undefined;
};

type Designator = {
  value: string;
  end: number;
  /** The far end of the abbreviated range this number opens, if it opens one. */
  rangeEnd: { value: string; start: number; end: number } | null;
};

/**
 * The far end of a range printed by its last digits: `32` after `1331` is
 * section 1332. A dash between two plain numbers also prints an inserted
 * section (`1424-2`), so it is a range only where several sections were
 * announced (`§§`), the digits complete the near number to a higher one, and
 * the title prints no such dashed section. After a single `§` it is always one
 * section: the Code no longer prints every section it numbered that way.
 */
const abbreviatedRangeEnd = (
  { title, announced }: { title: number; announced: Announced },
  near: string,
  tail: string,
): string | null => {
  const digits = leadDigits(tail);
  if (
    announced === "one" ||
    !/^\d+$/u.test(near) ||
    digits >= near.length ||
    DASHED_LIKE_A_RANGE.has(`${String(title)} ${near}-${tail}`)
  ) {
    return null;
  }
  const far = `${near.slice(0, near.length - digits)}${tail}`;
  return leadNumber(far) > leadNumber(near) ? far : null;
};

/** A shorter tail usually marks an insertion (`2000e-2`). One-digit bases
 * with letters (`1a-10`) and descending pairs (`8-1`, `300ff-101`) also
 * admit insertions. A second full CFR number always starts a range; the last
 * digits of a higher section may (`abbreviatedRangeEnd`). */
const readDesignator = (
  { code, cited }: DesignatorPlace,
  text: string,
  index: number,
): Designator | null => {
  const base = matchAt(DESIGNATOR_BASES[code], text, index);
  if (base === null) {
    return null;
  }
  let value = base[0];
  let end = endOf(base);
  if (code === "usc") {
    const lead = leadDigits(value);
    for (let parts = 0; parts < 2; parts += 1) {
      const continuation = matchAt(USC_CONTINUATION, text, end);
      const digits = continuation?.groups?.["digits"];
      const inserted =
        digits !== undefined &&
        (digits.length < lead ||
          (digits.length === lead &&
            (lead === 1 || /[a-zA-Z]$/u.test(value)) &&
            digits < value.slice(0, lead)) ||
          (lead === 1 && digits.length <= 2 && /[a-zA-Z]$/u.test(value)));
      if (continuation === null || !inserted) {
        break;
      }
      const tail = canonicalSection(code, continuation[0].slice(1));
      const far =
        cited === undefined ? null : abbreviatedRangeEnd(cited, value, tail);
      const farEnd = endOf(continuation);
      if (far !== null && matchAt(DESIGNATOR_END, text, farEnd) !== null) {
        return {
          value,
          end,
          rangeEnd: { value: far, start: continuation.index + 1, end: farEnd },
        };
      }
      value += continuation[0];
      end = endOf(continuation);
    }
  } else {
    const continuation = matchAt(CFR_CONTINUATION, text, end);
    if (continuation !== null) {
      value += continuation[0];
      end = endOf(continuation);
    }
  }
  return matchAt(DESIGNATOR_END, text, end) === null
    ? null
    : { value, end, rangeEnd: null };
};

/** A section with the path it resolved to. */
type LocatedElement = {
  section: string;
  path: string[];
  openEnded: boolean;
  start: number;
  end: number;
};

type Element = {
  section: string;
  /** The paths printed after the section's number, and this one's place. */
  list: PathList;
  entry: number;
  openEnded: boolean;
  start: number;
  end: number;
  /** The far end of the abbreviated range this section opens, if any. */
  rangeEnd: Element | null;
};

type CitedPlace = Required<DesignatorPlace> & {
  cited: { title: number; announced: Announced };
};

/** A section number with its path, read at `index`. */
const readElement = (
  place: CitedPlace,
  text: string,
  index: number,
): Element | null => {
  const designator = readDesignator(place, text, index);
  if (designator === null) {
    return null;
  }
  const elementOf = (
    { value, end }: Pick<Designator, "value" | "end">,
    start: number,
    rangeEnd: Element | null,
  ): Element => {
    const path = matchAt(PATH, text, end);
    return {
      section: canonicalSection(place.code, value),
      list: startPathList(place.code, path === null ? [] : pathLabels(path[0])),
      entry: 0,
      openEnded: false,
      start,
      end: path === null ? end : endOf(path),
      rangeEnd,
    };
  };
  const { rangeEnd } = designator;
  return elementOf(
    designator,
    index,
    rangeEnd === null ? null : elementOf(rangeEnd, rangeEnd.start, null),
  );
};

/** Where the printed item ends: a range's two ends are one item of a list. */
const itemEndOf = (element: Element): number =>
  element.rangeEnd?.end ?? element.end;

/**
 * Whether a range's far end is a section of the same kind as its near end:
 * `1026.18-1026.20` ends on a CFR section, `2000e-2000e-17` on a number at
 * least as long as the one it started from.
 */
const closesRange = (
  code: UsCode,
  previous: Element,
  next: Element,
): boolean =>
  code === "cfr"
    ? next.section.includes(".")
    : leadDigits(next.section) >= leadDigits(previous.section);

/**
 * What follows a section: a further one the print shows to be one, a number
 * or marker it does not, or nothing that continues the citation.
 */
type Continuation =
  | { type: "element"; element: Element }
  | { type: "unproven" }
  | { type: "none" };

/** Whether a number ending at `index` ends where a section's does. */
const endsItem = (text: string, index: number): boolean =>
  matchAt(ITEM_END, text, index) !== null &&
  matchAt(SIGN_AFTER, text, index) === null;

const endsInPath = (text: string, element: Element): boolean =>
  element.list.printed.length > 0 && text[element.end - 1] === ")";

/** A number with a section sign before it or a paragraph path after it. */
const carriesSection = (
  text: string,
  joiner: string,
  element: Element,
): boolean =>
  (SIGN.test(joiner) || endsInPath(text, element.rangeEnd ?? element)) &&
  matchAt(OF_ANOTHER_WORK, text, itemEndOf(element)) === null;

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
          rangeEnd: null,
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
  joiner: string,
  last: Element,
  next: Element,
): boolean =>
  YEAR.test(next.section) &&
  COMMA_ONLY.test(joiner) &&
  (matchAt(AS_AMENDED, text, itemEndOf(next)) !== null ||
    ((leadDigits(last.section) < 4 ||
      leadNumber(next.section) < leadNumber(last.section)) &&
      matchAt(APPOSITION, text, itemEndOf(next)) !== null));

/**
 * `; 1. Background`, `, 1. Background`: the number of the heading after a
 * citation. A list's last number comes after `and` (`§§ 1111 and 2. The`) or
 * in order (`§§ 1, 2. The`).
 */
const opensHeading = (
  text: string,
  joiner: string,
  last: Element,
  next: Element,
): boolean =>
  /^\d{1,2}$/u.test(next.section) &&
  (joiner.includes(";") ||
    (COMMA_ONLY.test(joiner) &&
      leadNumber(next.section) < leadNumber(last.section))) &&
  matchAt(HEADING_AFTER, text, itemEndOf(next)) !== null;

/** `2020-1234` ends on a lower number, so it is one number and no range. */
const opensGroup = (text: string, next: Element): boolean => {
  if (next.rangeEnd !== null) {
    return false;
  }
  const digits = matchAt(GROUP_AFTER, text, next.end)?.groups?.["digits"];
  return (
    digits !== undefined &&
    (wholeNumber(digits) ?? 0) < leadNumber(next.section)
  );
};

/**
 * Whether a bare number stands in a list as a section does, rather than as
 * part of a date, a docket number, an edition, a quantity, a heading or a
 * sentence of its own.
 */
const standsAsItem = (
  text: string,
  joiner: string,
  last: Element,
  next: Element,
): boolean =>
  endsItem(text, itemEndOf(next)) &&
  matchAt(COMPOUND_AFTER, text, itemEndOf(next)) === null &&
  matchAt(DOCKET_TAIL, text, next.start) === null &&
  matchAt(DOCKET_KIND_AFTER, text, itemEndOf(next)) === null &&
  !opensGroup(text, next) &&
  matchAt(UNIT_AFTER, text, itemEndOf(next)) === null &&
  !(
    ORDINAL.test(next.section) &&
    matchAt(ORDINAL_NOUN, text, itemEndOf(next)) !== null
  ) &&
  !opensHeading(text, joiner, last, next) &&
  !readsAsYear(text, joiner, last, next) &&
  (matchAt(PROSE_AFTER, text, itemEndOf(next)) === null ||
    leadDigits(next.section) >= leadDigits(last.section));

/** Both numbers open alike: `2000e` and `2000e-5`, `1910.1200` and `1910.1201`. */
const sharesNumber = (code: UsCode, left: string, right: string): boolean =>
  leadNumber(left) === leadNumber(right) &&
  (code === "cfr" || /^\d+[a-zA-Z-]/u.test(right));

/**
 * The far end of a range after `last`, if one follows: another section
 * (`1981-1983`), or a path inside the same one, read against the path it
 * continues (`1229a(c)(6)-(7)` ends on `(c)(7)`).
 *
 * The far end is a section where it carries a sign or a path, the citation
 * announced several, or it is joined to the near end as one printed number
 * is (`1981-1983`, `1981 through 1988`), and it lies after the near end.
 */
const readRangeEnd = (
  place: CitedPlace,
  text: string,
  last: Element,
): Continuation => {
  const { code } = place;
  if (last.rangeEnd !== null) {
    return { type: "element", element: last.rangeEnd };
  }
  const range = matchAt(RANGE, text, last.end);
  if (range === null) {
    return NO_CONTINUATION;
  }
  const subdivision =
    last.list.printed.length === 0 ? null : matchAt(PATH, text, endOf(range));
  if (subdivision !== null) {
    return readListedPath(subdivision, last, "range-end");
  }
  const end = readElement(place, text, endOf(range));
  if (end === null) {
    return NO_CONTINUATION;
  }
  const proven =
    closesRange(code, last, end) &&
    leadNumber(end.section) >= leadNumber(last.section) &&
    (carriesSection(text, range[0], end) ||
      (endsItem(text, end.end) &&
        (place.cited.announced === "several" ||
          JOINED_RANGE.test(range[0]) ||
          sharesNumber(code, last.section, end.section))));
  return proven ? { type: "element", element: end } : UNPROVEN;
};

/** A marker that announces more than one section: `§§`, `Sections`, `secs.`. */
const PLURAL_MARKER = new RegExp(
  String.raw`§${GAP}{0,2}§|[Ss]ec(?:tion)?s(?![\p{L}])`,
  "u",
);

const announcedBy = (marker: string): Announced =>
  PLURAL_MARKER.test(marker) ? "several" : "one";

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
  place: CitedPlace,
  text: string,
  last: Element,
): Continuation => {
  const { code, cited } = place;
  const list = matchAt(LIST, text, last.end);
  if (list === null || list[0].trim() === "") {
    return NO_CONTINUATION;
  }
  const next = readElement(
    // A sign before the number announces as much as one before the list.
    announcedBy(list[0]) === "several"
      ? { code, cited: { ...cited, announced: "several" } }
      : place,
    text,
    endOf(list),
  );
  if (next === null || matchAt(NEXT_CITATION, text, itemEndOf(next)) !== null) {
    return NO_CONTINUATION;
  }
  const proven =
    carriesSection(text, list[0], next) ||
    ((cited.announced === "several" ||
      sharesNumber(code, last.section, next.section) ||
      REGULATION_NUMBER.test(next.section)) &&
      standsAsItem(text, list[0], last, next));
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
  /** Numbers and markers after a citation that nothing shows to belong to it. */
  unproven: number;
  /** Listed paths that could stand in two places. */
  undecided: number;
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
 * word says so. Without one the number must be printed as a section is: with
 * a path or an inserted part, or as the end of the citation. An edition's
 * year (`42 U.S.C. 2018 ed.`, `28 U.S.C. 1940, § 41`) is not. `FAR` is a word
 * as well as a code, so its bare number needs the regulation's own form or
 * name.
 */
const opensCitation = (
  { token }: CodeHit,
  { text, namesFar }: SourceText,
  first: Element,
): boolean => {
  if (endsInPath(text, first.rangeEnd ?? first)) {
    return true;
  }
  if (!endsItem(text, itemEndOf(first))) {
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

/** The sections a code token is followed by, read from `index`. */
const readSections = (hit: CodeHit, source: SourceText): SectionsRead => {
  const { code, end: index } = hit;
  const { text } = source;
  if (matchAt(NOT_A_SECTION, text, index) !== null) {
    return noSection({ refused: 1 });
  }
  const sign = matchAt(MARKER, text, index);
  const marker = sign ?? matchAt(MARKER_GAP, text, index);
  if (marker === null) {
    return noSection({});
  }
  let announced = announcedBy(marker[0]);
  const citedPlace = (): CitedPlace => ({
    code,
    cited: { title: hit.title, announced },
  });
  const first = readElement(citedPlace(), text, endOf(marker));
  if (first === null) {
    // A code with neither a sign nor a number after it is a mention of it.
    return noSection({ refused: sign === null ? 0 : 1 });
  }
  if (
    (hit.token === "far" && !FAR_SECTION.test(first.section)) ||
    (sign === null && !opensCitation(hit, source, first))
  ) {
    return noSection({ unproven: 1 });
  }
  const elements: Element[] = [first];
  let last = first;
  let ranges = 0;
  let unproven = 0;
  let unfollowed = 0;
  for (;;) {
    const seq = matchAt(ET_SEQ, text, last.end);
    if (seq !== null) {
      last.openEnded = true;
      last.end = endOf(seq);
      break;
    }
    let next = readCoordinated(text, last);
    if (next.type === "none") {
      next = readRangeEnd(citedPlace(), text, last);
      ranges += next.type === "element" ? 1 : 0;
    }
    if (next.type === "none") {
      next = readListed(citedPlace(), text, last);
    }
    if (next.type !== "element") {
      unproven += next.type === "unproven" ? 1 : 0;
      break;
    }
    if (announcedBy(text.slice(last.end, next.element.start)) === "several") {
      announced = "several";
    }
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
    }
  }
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
  for (const { list, entry, rangeEnd: _rangeEnd, ...element } of sections) {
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
    return { code: "cfr", token: "code", title: 26, start: match.index, end };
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
 * further listed section spans its own number.
 */
export const readUsCodeCitations = (input: string): UsCodeReading => {
  const text = blankMargins(input);
  const source = { text, namesFar: FAR_NAME.test(text), listedPaths: 0 };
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
    const citation = located("usc", title, {
      section: canonicalSection("usc", section),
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
  if (CFR_SECTION.test(section)) {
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
  String.raw`^(?:§§?${GAP}*)?(?<section>(?:0(?=\.)|[1-9])[\p{L}\p{N}.()\-\u2010\u2011\u2013]*?)(?<path>(?:\((?:[a-zA-Z]{1,5}|\d{1,3}[a-zA-Z]?)\))*)$`,
  "u",
);

/** `§ 1983(a)(1)`, `1026.18(c)`: a section and path without its work. */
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
  return usCodeReference({
    work: { code, title: 1, section: canonicalSection(code, dashed) },
    path: pathLabels(groups?.["path"] ?? ""),
    openEnded: false,
  });
};

/** `§ 1983(a)(1)`, `§ 1026.18(c) et seq.`: the reference as US courts print it. */
export const formatUsCodeReference = (reference: ProvisionReference): string =>
  `§ ${sectionOf(reference)}${reference.subsection ?? ""}${reference.openEnded ? " et seq." : ""}`;
