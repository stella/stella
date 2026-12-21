/**
 * A citation of one CFR appendix, given alone: the forms courts print
 * (`12 C.F.R. pt. 1026, Supp. I`, `29 C.F.R. pt. 1910, subpt. Z, app. A`,
 * `31 C.F.R. ch. V, app. A`, `14 C.F.R. pt. 91, SFAR No. 108`), the same with
 * the words spelled out, and the publisher's (`12 CFR Appendix A to Part
 * 1002`, `Appendix A to Chapter V, Title 31`). It reads into the target the
 * owner (`cfr-appendix.ts`) composes the identifier and the address from.
 *
 * Only a citation that names an appendix kind is read here; anything else is
 * left to the section reader. One that names a kind but no place the target
 * can be built from is refused, never guessed.
 */

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import {
  CFR_DESIGNATION,
  CFR_DESIGNATION_ITEM,
  CFR_LEVEL,
  type CfrAppendixLabel,
  type CfrAppendixParent,
  type CfrAppendixTarget,
  isCfrAppendixTarget,
  parseCanonical,
} from "./cfr-appendix";

export type CfrAppendixCitationRead =
  | { type: "appendix"; target: CfrAppendixTarget }
  /** It names an appendix, but not one the reader can place. */
  | { type: "unplaced" }
  /** It names no appendix: a section, a part, or other text. */
  | { type: "not_appendix" };

/** The words for each kind, as courts abbreviate them and spelled out. */
const LABEL_WORDS: Readonly<Record<string, CfrAppendixLabel>> = {
  app: "appendix",
  appx: "appendix",
  appendix: "appendix",
  supp: "supplement",
  suppl: "supplement",
  supplement: "supplement",
  tbl: "table",
  table: "table",
  fig: "figure",
  figure: "figure",
  exh: "exhibit",
  exhibit: "exhibit",
  sched: "schedule",
  schedule: "schedule",
  annex: "annex",
  encl: "enclosure",
  enclosure: "enclosure",
  att: "attachment",
  attach: "attachment",
  attachment: "attachment",
  form: "form",
};

/** Plural spellings, each read as its singular. */
const PLURAL_WORDS: Readonly<Record<string, string>> = {
  apps: "app",
  appendixes: "appendix",
  appendices: "appendix",
  supps: "supp",
  supplements: "supplement",
  tbls: "tbl",
  tables: "table",
  figs: "fig",
  figures: "figure",
  exhs: "exh",
  exhibits: "exhibit",
  scheds: "sched",
  schedules: "schedule",
  annexes: "annex",
  encls: "encl",
  enclosures: "enclosure",
  attachments: "attachment",
  forms: "form",
};

type Level = "part" | "subpart" | "chapter" | "subchapter" | "subtitle";

const LEVEL_WORDS: Readonly<Record<string, Level>> = {
  pt: "part",
  part: "part",
  "§": "part",
  subpt: "subpart",
  subpart: "subpart",
  ch: "chapter",
  chap: "chapter",
  chapter: "chapter",
  subch: "subchapter",
  subchap: "subchapter",
  subchapter: "subchapter",
  subtit: "subtitle",
  subtitle: "subtitle",
};

const CODE = String.raw`(?:C\.\s?F\.\s?R\.|CFR|Code\s+of\s+Federal\s+Regulations)`;
const LEADING_TITLE = new RegExp(
  String.raw`^(?<title>[1-9]\d?)\s+${CODE}\s+(?<rest>\S.*)$`,
  "u",
);
const TRAILING_TITLE =
  /^(?<rest>\S.*?),? (?:of )?Title (?<title>[1-9]\d?)(?:\s+(?:of\s+the\s+)?(?:C\.\s?F\.\s?R\.|CFR|Code\s+of\s+Federal\s+Regulations))?\.?$/iu;
const SFAR =
  /^(?:SFAR|Special\s+Federal\s+Aviation\s+Regulation)\s+No\.\s?(?<number>\d{1,3}(?:-\d{1,2})?)$/iu;

/** A word's key: lower case, its trailing period dropped. */
const wordKey = (token: string): string =>
  token.toLowerCase().replace(/\.$/u, "");

type LabelWord = { label: CfrAppendixLabel; plural: boolean };

const labelWord = (token: string): LabelWord | null => {
  const key = wordKey(token);
  const singular = PLURAL_WORDS[key];
  const label = LABEL_WORDS[singular ?? key];
  return label === undefined ? null : { label, plural: singular !== undefined };
};

/** A citation's levels, each named at most once. */
type Levels = ReadonlyMap<Level, string>;

/** The parent the levels name: the narrowest that places an appendix. */
const parentOf = (levels: Levels): CfrAppendixParent | null => {
  const part = levels.get("part");
  const subpart = levels.get("subpart");
  const chapter = levels.get("chapter");
  const subchapter = levels.get("subchapter");
  const subtitle = levels.get("subtitle");
  if (part !== undefined) {
    return subpart === undefined
      ? { level: "part", part }
      : { level: "subpart", subpart, part };
  }
  if (subpart !== undefined) {
    return null;
  }
  if (subchapter !== undefined) {
    return { level: "subchapter", subchapter, chapter: chapter ?? null };
  }
  if (chapter !== undefined) {
    return { level: "chapter", chapter };
  }
  return subtitle === undefined ? null : { level: "subtitle", subtitle };
};

/**
 * The levels a run of `word id` pairs names (`pt. 1910, subpt. Z`, `Subpart
 * B of Part 430`), or null where a token is no level or a level repeats.
 */
const readLevels = (tokens: readonly string[]): Levels | null => {
  const levels = new Map<Level, string>();
  let index = 0;
  while (index < tokens.length) {
    const word = tokens[index] ?? "";
    if (/^(?:of|to|in)$/iu.test(word)) {
      index += 1;
      continue;
    }
    const level = LEVEL_WORDS[wordKey(word)];
    const id = tokens[index + 1];
    if (
      level === undefined ||
      id === undefined ||
      levels.has(level) ||
      // `§ 1026` names the part; `§ 1026.18` is a section.
      (word === "§" && id.includes("."))
    ) {
      return null;
    }
    levels.set(level, id);
    index += 2;
  }
  return levels;
};

type LabelledTargetOptions = {
  title: number;
  word: LabelWord;
  designation: readonly string[];
  levels: Levels | null;
};

const labelledTarget = ({
  title,
  word,
  designation,
  levels,
}: LabelledTargetOptions): CfrAppendixCitationRead => {
  const parent = levels === null ? null : parentOf(levels);
  if (parent === null) {
    return { type: "unplaced" };
  }
  const target: CfrAppendixTarget = {
    kind: "labelled",
    title,
    label: word.label,
    plural: word.plural,
    designation: designation.length === 0 ? null : designation.join(" "),
    parent,
  };
  return isCfrAppendixTarget(target)
    ? { type: "appendix", target }
    : { type: "unplaced" };
};

/** `pt. 91, SFAR No. 108` and `SFAR No. 108 to pt. 91`. */
const sfarTarget = (
  title: number,
  tokens: readonly string[],
): CfrAppendixCitationRead | null => {
  const text = tokens.join(" ");
  const named =
    /(?:^|\s)(?<sfar>(?:SFAR|Special Federal Aviation Regulation) No\.\s?\d{1,3}(?:-\d{1,2})?)(?:\s|$)/iu.exec(
      text,
    );
  const sfar = named?.groups?.["sfar"];
  if (named === null || sfar === undefined) {
    return null;
  }
  const number = SFAR.exec(sfar)?.groups?.["number"];
  const rest =
    `${text.slice(0, named.index)} ${text.slice(named.index + named[0].length)}`
      .trim()
      .split(/\s+/u)
      .filter((token) => token !== "");
  const levels = readLevels(rest);
  const part = levels?.size === 1 ? levels.get("part") : undefined;
  if (number === undefined || part === undefined) {
    return { type: "unplaced" };
  }
  const target: CfrAppendixTarget = { kind: "sfar", title, number, part };
  return isCfrAppendixTarget(target)
    ? { type: "appendix", target }
    : { type: "unplaced" };
};

/**
 * The words of a citation after its title: commas are separators only, and
 * a period that closes the sentence is no part of a designation (`Supp. I.`).
 */
const tokensOf = (text: string): string[] => {
  const tokens = text
    .replaceAll(/§(?=\S)/gu, "§ ")
    .split(/[,\s]+/u)
    .filter((token) => token !== "");
  const last = tokens.at(-1);
  if (
    last !== undefined &&
    last.length > 1 &&
    last.endsWith(".") &&
    labelWord(last) === null &&
    LEVEL_WORDS[wordKey(last)] === undefined &&
    wordKey(last) !== "no"
  ) {
    tokens[tokens.length - 1] = last.slice(0, -1);
  }
  return tokens;
};

const readAfterTitle = (
  title: number,
  rest: string,
): CfrAppendixCitationRead => {
  const published = parseCanonical(title, null, rest.replace(/\.$/u, ""));
  if (published !== null) {
    return { type: "appendix", target: published };
  }
  const tokens = tokensOf(rest);
  const sfar = sfarTarget(title, tokens);
  if (sfar !== null) {
    return sfar;
  }
  const at = tokens.findIndex((token) => labelWord(token) !== null);
  const word = at === -1 ? null : labelWord(tokens[at] ?? "");
  if (word === null) {
    return { type: "not_appendix" };
  }
  const after = tokens.slice(at + 1);
  if (at > 0) {
    // The levels first, the kind and its designation last.
    return labelledTarget({
      title,
      word,
      designation: after,
      levels: readLevels(tokens.slice(0, at)),
    });
  }
  // The kind first: its designation runs to `to`, the levels after it.
  const to = after.findIndex((token) => token.toLowerCase() === "to");
  return labelledTarget({
    title,
    word,
    designation: to === -1 ? after : after.slice(0, to),
    levels: to === -1 ? null : readLevels(after.slice(to + 1)),
  });
};

/** One CFR appendix a citation names alone. */
const readCandidate = (text: string): CfrAppendixCitationRead => {
  const groups =
    LEADING_TITLE.exec(text)?.groups ?? TRAILING_TITLE.exec(text)?.groups;
  const digits = groups?.["title"];
  const rest = groups?.["rest"];
  if (digits === undefined || rest === undefined) {
    return { type: "not_appendix" };
  }
  const title = parseIntegerToken(digits, { sign: "unsigned" });
  return title.isErr()
    ? { type: "not_appendix" }
    : readAfterTitle(title.value, rest);
};

const label = Object.keys({ ...LABEL_WORDS, ...PLURAL_WORDS }).join("|");
const level = Object.keys(LEVEL_WORDS)
  .filter((word) => word !== "§")
  .join("|");
const place = String.raw`(?:(?:${level})\.? |§ ?)${CFR_LEVEL}`;
const places = String.raw`${place}(?:(?:,? | of )${place}){0,4}`;
const sfar = String.raw`(?:SFAR|Special Federal Aviation Regulation) No\. ?\d{1,3}(?:-\d{1,2})?`;
const kind = String.raw`(?:${label})\b\.?`;
const namedFirst = String.raw`(?:${kind}(?: ${CFR_DESIGNATION})?|${sfar}) to ${places}`;
const spans = new RegExp(
  String.raw`\b(?:[1-9]\d? ${CODE} (?:${places},? (?:${sfar}|(?<kind>${kind}))|${namedFirst})|${namedFirst},? (?:of )?Title [1-9]\d?(?: (?:of the )?${CODE})?)(?![\w-])`,
  "giu",
);

// Only a plural label introduces a list. A singular designation ends before
// the conjunction or comma introducing prose or the next citation.
const single = new RegExp(
  String.raw` (?:No\. )?${CFR_DESIGNATION_ITEM}(?: \([A-Z][a-z]{1,15}\))?(?![\w-])`,
  "uy",
);
const multiple = new RegExp(String.raw` ${CFR_DESIGNATION}(?![\w-])`, "uy");

function* appendixSpans(text: string) {
  for (const match of text.matchAll(spans)) {
    let span = match[0];
    const labelText = match.groups?.["kind"];
    if (labelText !== undefined) {
      const designation = labelWord(labelText)?.plural ? multiple : single;
      designation.lastIndex = match.index + span.length;
      span += designation.exec(text)?.[0] ?? "";
    }
    let depth = 0;
    for (const char of span) {
      if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      }
    }
    // A closing parenthesis may enclose the citation or belong to A(1).
    if (depth < 0) {
      span = span.replace(/\.$/u, "").slice(0, depth);
    }
    yield span;
  }
}

const normalized = (text: string) => text.trim().replaceAll(/\s+/gu, " ");

export const readCfrAppendixCitation = (
  citation: string,
): CfrAppendixCitationRead => {
  const text = normalized(citation);
  const read = readCandidate(text);
  if (read.type !== "appendix") {
    return read;
  }
  const span = appendixSpans(text).next().value;
  return span === text || (span !== undefined && `${span}.` === text)
    ? read
    : { type: "unplaced" };
};

export function* locateCfrAppendices(text: string) {
  for (const span of appendixSpans(normalized(text))) {
    const read = readCandidate(span);
    if (read.type === "appendix") {
      yield read.target;
    }
  }
}
