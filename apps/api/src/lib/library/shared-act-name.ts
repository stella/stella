/**
 * Which bearer of a name two acts bore in turn a reference means.
 *
 * A reform keeps the name of the act it replaces (`zákoník o vzorech`), and
 * courts go on applying the older act to older facts for years. A passage
 * taken from a decision therefore uses the name for the act the decision
 * applied. Only the decision's age tells the two apart, and a decision that
 * is not clearly younger than the change tells nothing, so its reference is
 * left open rather than linked to an act it may not mean.
 */
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { parseDecisionDocket } from "@stll/api-contract/decision-docket-grammar";
import { trimDecisionReferenceEdges } from "@stll/api-contract/decision-docket-reference";
import { minOf } from "@stll/collections";
import { SHARED_NAME_TRANSITION_YEARS } from "@stll/legal-atlas/provision-citation-profile";
import type { AdmittedProfile } from "@stll/legal-atlas/provision-citation-profiles";
import { parseProvisionAppliedVersion } from "@stll/legal-atlas/provision-version-grammar";
import { regExpEscape } from "@stll/text-normalize";

/** The source a passage is closed with, and the year it is from. */
export type ClosingSource = { year: number | null };

/** Pieces after a reference that may still belong to the same passage. */
export const PASSAGE_PIECES = 8;
/** A line that introduces what follows: `Z judikatury:`. */
const LABEL_MAX_LENGTH = 60;
const PARENTHESIS_MAX_LENGTH = 220;
/** Characters after a reference that may state the wording it is cited in. */
const WORDING_WINDOW = 160;
/** Past these the words are another reference's, or another sentence's. */
const WORDING_END = /[;§]|\.\s+(?=\p{Lu}\p{Ll})/u;

const WHOLE_PARENTHESIS = new RegExp(
  String.raw`^[([](?<source>[^]{3,${String(PARENTHESIS_MAX_LENGTH)}})[)\]]\.?$`,
  "u",
);
const TRAILING_PARENTHESIS = new RegExp(
  String.raw`[([](?<source>[^()[\]]{3,${String(PARENTHESIS_MAX_LENGTH)}})[)\]]\.?$`,
  "u",
);
/** `12/2015`, `12/15`: a docket or an item of a collection, by its year. */
const NUMBER_OF_YEAR =
  /(?<![\p{L}\p{N}/])\d{1,6}\s?\/\s?(?<year>\d{4}|\d{2})(?![\p{N}/])/gu;
const PRINTED_YEAR = /(?<![\p{N}/])(?<year>(?:19|20)\d{2})(?![\p{N}/])/gu;

const yearsOf = (
  text: string,
  pattern: RegExp,
  readingYear: number,
): number[] => {
  const century = readingYear - (readingYear % 100);
  return [...text.matchAll(pattern)].flatMap(({ groups }) => {
    const printed = groups?.["year"] ?? "";
    const value = parseIntegerToken(printed).unwrapOr(null);
    if (value === null) {
      return [];
    }
    if (printed.length === 4) {
      return value <= readingYear ? [value] : [];
    }
    // Two digits name the latest year that has already begun.
    return [
      century + value <= readingYear ? century + value : century - 100 + value,
    ];
  });
};

/** Words a docket is printed in at most: `6 Cdo 12/2015`. */
const DOCKET_MAX_WORDS = 4;

/** The years of the dockets a text names, in every form a court prints. */
const docketYearsOf = (text: string): number[] => {
  const words = text.split(/[\s,;]+/u);
  return words.flatMap((_, from) =>
    Array.from({ length: DOCKET_MAX_WORDS }, (_unused, more) =>
      words.slice(from, from + more + 1).join(" "),
    ).flatMap((printed) => {
      const year = printed.includes("/")
        ? parseDecisionDocket(trimDecisionReferenceEdges(printed, "."))
            ?.filingYear
        : undefined;
      return year?.type === "known" ? [year.year] : [];
    }),
  );
};

const yearOfDay = (day: string): number =>
  parseIntegerToken(day.slice(0, 4)).unwrapOr(0);

type ReadSourceOptions = {
  text: string;
  profile: AdmittedProfile;
  citedOn: string;
};

/**
 * The docket or the item of a collection a parenthesis names. A decision
 * republished later is as old as its docket, so the earliest year counts.
 */
const readNumberedSource = ({
  text,
  citedOn,
}: Pick<ReadSourceOptions, "citedOn" | "text">): ClosingSource | null => {
  if (text.includes("§")) {
    return null;
  }
  const numbered = [
    ...yearsOf(text, NUMBER_OF_YEAR, yearOfDay(citedOn)),
    ...docketYearsOf(text),
  ];
  return numbered.length === 0 ? null : { year: minOf(numbered) };
};

/** As above, or a page of a publication. */
const readSource = ({
  text,
  profile,
  citedOn,
}: ReadSourceOptions): ClosingSource | null => {
  const numbered = readNumberedSource({ text, citedOn });
  if (numbered !== null || text.includes("§")) {
    return numbered;
  }
  const page = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${profile.sharedNameGrammar.pageTerms.map(regExpEscape).join("|")})\s?\d`,
    "iu",
  );
  if (!page.test(text)) {
    return null;
  }
  const printed = yearsOf(text, PRINTED_YEAR, yearOfDay(citedOn));
  return { year: printed.length === 0 ? null : minOf(printed) };
};

/** A piece of a section's text, as the search for a source reads it. */
export type PassagePiece = { text: string; isHeading: boolean };

type ClosingSourceOptions = Omit<ReadSourceOptions, "text"> & {
  /** The text after the reference in its own piece. */
  after: string;
  /** The pieces that follow it in the same section or note. */
  following: readonly PassagePiece[];
};

/** The source that closes the passage a reference stands in, if one does. */
export const closingSourceOf = ({
  after,
  following,
  ...options
}: ClosingSourceOptions): ClosingSource | null => {
  // In a sentence of the book's own, a page is of a work it refers to.
  const inside = TRAILING_PARENTHESIS.exec(after.trim())?.groups?.["source"];
  const own =
    inside === undefined
      ? null
      : readNumberedSource({ text: inside, citedOn: options.citedOn });
  if (own !== null) {
    return own;
  }
  for (const { text, isHeading } of following) {
    const printed = text.trim();
    if (
      isHeading ||
      (printed.length < LABEL_MAX_LENGTH && printed.endsWith(":"))
    ) {
      return null;
    }
    const whole = WHOLE_PARENTHESIS.exec(printed)?.groups?.["source"];
    const source =
      whole === undefined ? null : readSource({ ...options, text: whole });
    if (source !== null) {
      return source;
    }
  }
  return null;
};

type SharedNameOptions = {
  /** The day the name passed to the act it is read for (ISO). */
  since: string;
  /** The text before and after the reference with its act's name. */
  before: string;
  after: string;
  source: ClosingSource | null;
  profile: AdmittedProfile;
};

/**
 * Whether a reference by a shared name is left open. The wording it states
 * comes first, then a word that says the law in force is meant, then the
 * source that closes the passage. Without any, the book speaks for itself.
 */
export const isSharedNameOpen = ({
  since,
  before,
  after,
  source,
  profile,
}: SharedNameOptions): boolean => {
  const wording = parseProvisionAppliedVersion(
    after.slice(0, WORDING_WINDOW).split(WORDING_END, 1).at(0) ?? "",
    profile,
  );
  if (wording.type === "stated_date") {
    // `ve znění účinném do` names the first day it no longer applied, or the last it did.
    return wording.relation === "until"
      ? wording.date <= since
      : wording.date < since;
  }
  const currentLaw = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${profile.sharedNameGrammar.currentLawWords.map(regExpEscape).join("|")})(?:\s+\p{L}+\.?){0,3}[\s([]*$`,
    "iu",
  );
  if (currentLaw.test(before)) {
    return false;
  }
  if (source === null) {
    return false;
  }
  if (source.year === null) {
    return true;
  }
  const settled = `${String(yearOfDay(since) + SHARED_NAME_TRANSITION_YEARS)}${since.slice(4)}`;
  return `${String(source.year)}-01-01` < settled;
};

/** Characters on either side of a reference that may say which wording. */
const OLDER_WORDING_WINDOW = 70;

type OlderWordingOptions = {
  /** The text before the reference, and after it with its act's name. */
  before: string;
  after: string;
  profile: AdmittedProfile;
};

/** Whether words beside a reference say an earlier wording of its act is meant. */
export const meansOlderWording = ({
  before,
  after,
  profile,
}: OlderWordingOptions): boolean => {
  const beside = [
    before.slice(-OLDER_WORDING_WINDOW),
    after.slice(0, OLDER_WORDING_WINDOW),
  ];
  const older = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${[
      ...profile.sharedNameGrammar.olderLawStems,
      ...profile.versionGrammar.dateStatements.map(({ prefix }) => prefix),
      ...profile.versionGrammar.amendmentPrefixes,
    ]
      .map((words) => regExpEscape(words))
      .join("|")})`,
    "iu",
  );
  return beside.some((words) => older.test(words));
};
