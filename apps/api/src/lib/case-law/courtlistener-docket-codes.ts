/**
 * The words and codes a docket number may be printed with. The lists are closed:
 * a string that prints any other is left unread, so a missing code is a missed
 * twin and never a wrong one.
 *
 * Source: `docket_number` in the `search_docket` table of CourtListener's bulk
 * edition of 2026-06-30, read for pairs of clusters with one text. A code is
 * listed where at least ten pairs print it in that place, a label where pairs
 * print it before a docket number.
 */

const CIVIL = "cv";
const CRIMINAL = "cr";
/** The spellings of one series. The lists below hold the code alone. */
export const SERIES_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ["civ", CIVIL],
  ["civil", CIVIL],
  ["crim", CRIMINAL],
  ["criminal", CRIMINAL],
]);

/** Letters that open a number: "CV-09-0078". "P-123" is a page as often. */
export const OPENING_CODES: ReadonlySet<string> = new Set([
  ...["a", "b", "c", "ca", "cc", "coa", "cr", "cv", "d", "e", "ef", "f"],
  ...["fyc", "g", "h", "lt", "m", "n", "na", "nn", "o", "pm", "s", "sc", "v"],
]);

/** The opening codes that make a docket number also where no copy prints a label. */
export const SELF_EVIDENT_OPENING_CODES: ReadonlySet<string> = new Set([
  ...["a", "c", "cr", "cv", "d", "pm", "s"],
]);

/** Letters between the digits of a number: "2004-CA-01944", "336P08". */
export const INNER_CODES: ReadonlySet<string> = new Set([
  ...["a", "ap", "b", "bg", "c", "ca", "cc", "cp", "cr", "cv", "d", "dc"],
  ...["dp", "k", "ka", "kh", "kk", "kp", "m", "n", "p", "pa", "s", "sa"],
  ...["sc", "t"],
]);

/** Letters that close a number: "06-3107-cv", "92-338-Appeal". */
export const CLOSING_CODES: ReadonlySet<string> = new Set([
  ...["a", "ac", "ag", "ap", "appeal", "b", "bk", "bx", "c", "ca", "coa"],
  ...["cr", "cv", "d", "e", "ft", "i", "ii", "iii", "j", "ka", "kn", "l"],
  ...["mr", "n", "na", "ny", "oa", "pr", "qn", "s", "sct", "w"],
]);

/** Letters that follow a number apart from it: "72 DB 2001", "05-3459-cr (CON)". */
export const FOLLOWING_CODES: ReadonlySet<string> = new Set([
  ...["ac", "ap", "con", "db", "eal", "eda", "em", "ki", "l", "mal", "map"],
  ...["ny", "orig", "qu", "rst", "wal", "wap", "wda", "xap"],
]);

/** The districts of a court that numbers its appeals by district and year: "605 EDA 2018". */
export const DISTRICT_CODES: ReadonlySet<string> = new Set([
  ...["eal", "eda", "em", "mal", "map", "mda", "wal", "wap", "wda"],
]);

/** The opening codes of a number that both copies print without a label: "DA 07-0549", "ED 97011". */
export const UNLABELLED_CODES: ReadonlySet<string> = new Set([
  ...SELF_EVIDENT_OPENING_CODES,
  ...["ca", "da", "ed", "wd"],
]);

/** Letters between spaces inside a number: "2017 CA 0959", "95 C 6610". */
export const SPACED_CODES: ReadonlySet<string> = new Set([
  ...INNER_CODES,
  "cw",
]);

/** The words before "No." that name a series: "Civ. No.", "Criminal No.". */
export const SERIES_LABELS: ReadonlyMap<string, string> = new Map([
  ...SERIES_SPELLINGS,
  [CRIMINAL, CRIMINAL],
]);

type Count = "one" | "many";
/** The words for a court's file that label a number by themselves. */
export const FILE_LABELS: ReadonlyMap<string, Count> = new Map([
  ["appeal", "one"],
  ["case", "one"],
  ["dkt", "one"],
  ["docket", "one"],
  ["appeals", "many"],
  ["cases", "many"],
  ["dkts", "many"],
  ["dockets", "many"],
]);
export const NUMBER_LABELS: ReadonlyMap<string, Count> = new Map([
  ["no", "one"],
  ["number", "one"],
  ["nos", "many"],
  ["numbers", "many"],
]);
/** A word that labels a number only before "No.": "File No. 6837". */
export const FILE_WORD = "file";

/** What stands before "No." where the number is a docket's, its points left out. */
const NUMBERED_FILES = [
  ...["appeal", "appeals", "case", "dkt", "docket"],
  ...["claim", "claims", "file", "index", "ind", "indictment", "petition"],
  ...["gen", "l a", "misc", "record", "s f", "sac", "sci"],
  ...["civ", "civ a", "civil", "civil action", "civil case"],
  ...["cr", "crim", "crim a", "criminal", "criminal action"],
  ...["disciplinary", "disciplinary board", "disciplinary dkt"],
  ...["disciplinary docket", "supreme court disciplinary"],
];

/** Labels whose number is the docket's. */
export const DOCKET_LABELS: ReadonlySet<string> = new Set([
  ...FILE_LABELS.keys(),
  ...NUMBER_LABELS.keys(),
  ...NUMBERED_FILES.flatMap((file) => [`${file} no`, `${file} nos`]),
]);

/**
 * Labels that may stand beside a docket number and prove nothing: a motion or
 * the file of a lower court is not the case.
 */
export const COMPANION_LABELS: ReadonlySet<string> = new Set([
  ...["board file no", "county court case no", "motion no"],
  ...["disciplinary board", "disciplinary docket", "supreme court"],
]);

/** The most words of one label: "county court case no". */
export const LABEL_WORDS_MAX = 4;

/** The punctuation of a docket string that is read. */
export const DOCKET_MARKS: ReadonlySet<string> = new Set(",;.:/()&");
