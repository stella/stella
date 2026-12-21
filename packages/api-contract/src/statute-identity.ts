import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  PROVISION_NUMBER_SOURCE,
  provisionNumberText,
} from "@stll/legal-ast/provision-numbering";
import {
  foldToAscii,
  normalizeUnicode,
  regExpEscape,
} from "@stll/text-normalize";

/**
 * Polish acts as the two national gazettes number them, and the Work
 * identifier stella stores each under.
 *
 * An act is named by its gazette, the year and its position in that year
 * (`Dz. U. z 1964 r. Nr 16, poz. 93`). The state's ELI resolver spells the
 * same three parts as `https://eli.gov.pl/eli/DU/1964/93`, with the gazette
 * where other publishers put a jurisdiction and a collection. Positions run
 * through the whole year, so the issue number (`Nr 16`, printed until 2011)
 * is never part of the identity. This section is the one owner of that
 * spelling: every reader that turns a citation into a Work, or a Work into a
 * citation, goes through it. It sits with the ELI identity because that
 * pattern reads the same gazette segments.
 */
export const POLISH_GAZETTE_ELI_ORIGIN = "https://eli.gov.pl";

/** Each gazette by its ELI segment, with the abbreviation lawyers print. */
export const POLISH_GAZETTES = {
  DU: { abbreviation: "Dz. U." },
  MP: { abbreviation: "M.P." },
} as const satisfies Record<string, { abbreviation: string }>;

export type PolishGazette = keyof typeof POLISH_GAZETTES;

const isPolishGazette = (segment: string): segment is PolishGazette =>
  Object.hasOwn(POLISH_GAZETTES, segment);

export const POLISH_GAZETTE_SEGMENTS =
  Object.keys(POLISH_GAZETTES).filter(isPolishGazette);

/** `DU|MP`, valid in JavaScript and PostgreSQL patterns alike. */
export const POLISH_GAZETTE_SEGMENT_SOURCE = POLISH_GAZETTE_SEGMENTS.join("|");

export type PolishAct = {
  gazette: PolishGazette;
  year: number;
  position: number;
};

/** Both gazettes began with the restored state. */
const ACT_YEARS = { min: 1918, max: 2100 };
const POSITIONS = { min: 1, max: 99_999 };

const digitsOf = (
  text: string,
  bounds: { min: number; max: number },
): number | null =>
  parseIntegerToken(text, { sign: "unsigned", ...bounds }).unwrapOr(null);

/** A capture the pattern cannot match without; its absence is a defect in it. */
const requiredGroup = (match: RegExpExecArray, name: string): string =>
  match.groups?.[name] ?? panic(`Pattern matched without its ${name}`);

type PolishActParts = { gazette: string; year: string; position: string };

const actOf = (parts: PolishActParts): PolishAct | null => {
  const gazette = parts.gazette.replace(/[^a-z]/giu, "").toUpperCase();
  // `Dz. U.` is the printed form of the segment `DU`.
  const segment = gazette === "DZU" ? "DU" : gazette;
  const year = digitsOf(parts.year, ACT_YEARS);
  const position = digitsOf(parts.position, POSITIONS);
  return isPolishGazette(segment) && year !== null && position !== null
    ? { gazette: segment, year, position }
    : null;
};

/** The Work identifier of an act: `https://eli.gov.pl/eli/DU/1964/93`. */
export const polishActWorkEli = ({
  gazette,
  year,
  position,
}: PolishAct): string =>
  `${POLISH_GAZETTE_ELI_ORIGIN}/eli/${gazette}/${String(year)}/${String(position)}`;

const ADDRESS_RE = new RegExp(
  String.raw`^(?:(?:(?:https?:\/\/)?(?:www\.)?${regExpEscape(new URL(POLISH_GAZETTE_ELI_ORIGIN).host)})?\/?eli\/)?(?<gazette>${POLISH_GAZETTE_SEGMENT_SOURCE})\/(?<year>\d{4})\/(?<position>[1-9]\d{0,4})\/?$`,
  "iu",
);

/**
 * The act an ELI names in any of its spellings: the stored one, without its
 * origin (`/eli/DU/1964/93`, `DU/1964/93`), in lower case or with a trailing
 * slash. The year always comes first, so a position that reads as a year
 * (`DU/2024/1907`) is not in doubt. Null for a path past the act, which
 * names one text of it.
 */
export const readPolishActAddress = (text: string): PolishAct | null => {
  const match = ADDRESS_RE.exec(text.trim());
  return match === null
    ? null
    : actOf({
        gazette: requiredGroup(match, "gazette"),
        year: requiredGroup(match, "year"),
        position: requiredGroup(match, "position"),
      });
};

/** Whether a stored identifier names a Work of a Polish gazette. */
export const isPolishActWorkEli = (eli: string): boolean => {
  const act = readPolishActAddress(eli);
  return act !== null && polishActWorkEli(act) === eli;
};

/**
 * The act as it is cited: `Dz. U. z 1964 r. poz. 93`. The issue number of an
 * act from before 2012 is not in its identifier, so it is not printed.
 */
export const polishActCitation = ({
  gazette,
  year,
  position,
}: PolishAct): string =>
  `${POLISH_GAZETTES[gazette].abbreviation} z ${String(year)} r. poz. ${String(position)}`;

type PolishCode = {
  label: string;
  act: PolishAct;
  /** The initials courts cite the code by: `kpc` for `k.p.c.`. */
  initials: string | null;
  /** The title in the cases a citation puts it in, folded to ASCII. */
  names: readonly string[];
  /** Folded words that make the title another act's (`Kodeks karny skarbowy`). */
  otherActWords: readonly string[];
};

const code = (
  position: number,
  year: number,
  rest: Omit<PolishCode, "act" | "otherActWords"> &
    Partial<Pick<PolishCode, "otherActWords">>,
): PolishCode => ({
  otherActWords: [],
  ...rest,
  act: { gazette: "DU", year, position },
});

/** The codes a reader names by title or initials, each the one in force now. */
export const POLISH_CODES = {
  constitution: code(483, 1997, {
    label: "Konstytucja RP",
    initials: null,
    names: [
      "konstytucja rp",
      "konstytucji rp",
      "konstytucja rzeczypospolitej polskiej",
      "konstytucji rzeczypospolitej polskiej",
    ],
  }),
  civilCode: code(93, 1964, {
    label: "Kodeks cywilny",
    initials: "kc",
    names: ["kodeks cywilny", "kodeksu cywilnego"],
  }),
  civilProcedure: code(296, 1964, {
    label: "Kodeks postępowania cywilnego",
    initials: "kpc",
    names: ["kodeks postepowania cywilnego", "kodeksu postepowania cywilnego"],
  }),
  criminalCode: code(553, 1997, {
    label: "Kodeks karny",
    initials: "kk",
    names: ["kodeks karny", "kodeksu karnego"],
    otherActWords: ["skarbow", "wykonawcz"],
  }),
  criminalProcedure: code(555, 1997, {
    label: "Kodeks postępowania karnego",
    initials: "kpk",
    names: ["kodeks postepowania karnego", "kodeksu postepowania karnego"],
  }),
  labourCode: code(141, 1974, {
    label: "Kodeks pracy",
    initials: "kp",
    names: ["kodeks pracy", "kodeksu pracy"],
  }),
  commercialCompanies: code(1037, 2000, {
    label: "Kodeks spółek handlowych",
    initials: "ksh",
    names: ["kodeks spolek handlowych", "kodeksu spolek handlowych"],
  }),
  administrativeProcedure: code(168, 1960, {
    label: "Kodeks postępowania administracyjnego",
    initials: "kpa",
    names: [
      "kodeks postepowania administracyjnego",
      "kodeksu postepowania administracyjnego",
    ],
  }),
  familyCode: code(59, 1964, {
    label: "Kodeks rodzinny i opiekuńczy",
    initials: "kro",
    names: [
      "kodeks rodzinny i opiekunczy",
      "kodeksu rodzinnego i opiekunczego",
    ],
  }),
} as const satisfies Record<string, PolishCode>;

/** Whitespace runs as one space, so the patterns spell a space literally. */
const oneSpaced = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** The comparison form: compatibility-normalised, diacritics folded. */
const foldCitation = (text: string): string =>
  oneSpaced(foldToAscii(normalizeUnicode(text, "NFKC")));

const GAZETTE_SOURCE = String.raw`(?<![\p{L}\p{N}])(?<gazette>dz\. ?u\.?|dzu|m\. ?p\.)`;

/** A position ends its number: `1237.` closes a sentence, `16.93` does not. */
const POSITION_SOURCE = String.raw`(?<position>\d{1,5})(?![\d/]|\.\d)`;
const ISSUE_SOURCE = String.raw`(?:nr ?\d{1,4}(?!\d),? ?)?`;

/** `Dz. U. z 1964 r. Nr 16, poz. 93`, `Dz.U. 2024 poz. 1061`. */
const PRINTED_RE = new RegExp(
  String.raw`${GAZETTE_SOURCE} ?(?:z )?(?<year>\d{4})(?: ?r\.?)?,? ?${ISSUE_SOURCE}poz\.? ?${POSITION_SOURCE}`,
  "giu",
);

/** The databases' dotted form: `Dz.U.2024.1061`, `Dz.U.1964.16.93`. */
const DOTTED_RE = new RegExp(
  String.raw`${GAZETTE_SOURCE} ?(?<year>\d{4})\.(?:\d{1,4}\.)?${POSITION_SOURCE}`,
  "giu",
);

/** What stands between two positions one citation lists. */
const LIST_SEPARATOR_SOURCE = String.raw`(?:[,;] ?(?:(?:i|oraz|a takze|lub|albo) )?| (?:i|oraz|a takze|lub|albo) | ?[-–—] ?)`;

/**
 * The next position of a list. It may restate `poz.` or an issue, or open
 * another year of the same gazette, which then has to restate `poz.`: a bare
 * `2024 r.` is a date, not a position.
 */
const NEXT_POSITION_RE = new RegExp(
  String.raw`${LIST_SEPARATOR_SOURCE}(?:(?:z )?(?<year>\d{4}) ?r\.?,? ?${ISSUE_SOURCE}poz\.? ?|${ISSUE_SOURCE}(?:poz\.? ?)?(?!\d{4} ?r(?![\p{L}])))${POSITION_SOURCE}`,
  "iuy",
);

/** An act a text names, with the code's short title when it was named by one. */
export type PolishActMention = { act: PolishAct; label: string | null };

type LocatedMention = PolishActMention & { offset: number };

/** Every act one citation names, from its first position to the list's end. */
const citedActs = (
  folded: string,
  citation: RegExpExecArray,
): LocatedMention[] => {
  const gazette = requiredGroup(citation, "gazette");
  const mentions: LocatedMention[] = [];
  let year = requiredGroup(citation, "year");
  let match: RegExpExecArray | null = citation;
  while (match !== null) {
    const act = actOf({
      gazette,
      year,
      position: requiredGroup(match, "position"),
    });
    if (act !== null) {
      mentions.push({ offset: match.index, act, label: null });
    }
    NEXT_POSITION_RE.lastIndex = match.index + match[0].length;
    match = NEXT_POSITION_RE.exec(folded);
    // A later position belongs to the year last stated.
    year = match?.groups?.["year"] ?? year;
  }
  return mentions;
};

const gazetteMentions = (folded: string): LocatedMention[] =>
  [PRINTED_RE, DOTTED_RE].flatMap((pattern) =>
    [...folded.matchAll(pattern)].flatMap((citation) =>
      citedActs(folded, citation),
    ),
  );

const namePattern = ({ names, otherActWords }: PolishCode): RegExp => {
  const otherAct =
    otherActWords.length === 0 ? "" : `(?! (?:${otherActWords.join("|")}))`;
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${names.join("|")})(?![\p{L}\p{N}])${otherAct}`,
    "giu",
  );
};

const CODES = Object.values<PolishCode>(POLISH_CODES);
const CODE_NAMES = CODES.map((entry) => ({
  entry,
  pattern: namePattern(entry),
}));
const CODE_BY_INITIALS: ReadonlyMap<string, PolishCode> = new Map(
  CODES.flatMap((entry) =>
    entry.initials === null ? [] : [[entry.initials, entry]],
  ),
);

/** `k.p.c.`, `k. p. c.` or `kpc`, in either case. */
const INITIALS_SOURCE = [...CODE_BY_INITIALS.keys()]
  .toSorted((left, right) => right.length - left.length)
  .flatMap((initials) => [
    [...initials].map((letter) => String.raw`${letter}\.`).join(" ?"),
    initials,
  ])
  .join("|");
/** Never the start of longer initials: `k.k.` is not read in `k. k. s.`. */
const INITIALS_END = String.raw`(?![\p{L}\p{N}]| ?\p{L}\.)`;

const WHOLE_INITIALS_RE = new RegExp(
  String.raw`^(?<codes>${INITIALS_SOURCE})[.,;:?!]?$`,
  "iu",
);

const UNIT_NUMBER_SOURCE = String.raw`\d[\p{L}\p{N}^[\]]{0,9}`;
const UNIT_SEPARATOR_SOURCE = String.raw`(?:, ?| (?:i|oraz|lub|albo) | ?[-–—] ?)`;
const UNIT_MARKER_SOURCE = String.raw`(?:§{1,2}|art\.?|ust\.?|pkt\.?|zd\.?)`;

/** A further code the table does not hold makes the list unreadable. */
const NO_UNKNOWN_CODE = String.raw`(?!${UNIT_SEPARATOR_SOURCE}(?:k\. ?\p{L}\.|kks|kkw))`;

/**
 * The initials a provision is cited in: `art. 415 k.c.`, `§ 2 k.p.c.`,
 * `art. 22 § 1 pkt 2 lit. a k.p.`, and every further code listed with them
 * (`art. 5 k.c. i k.p.c.`). Two letters also abbreviate units, currencies and
 * names, so initials standing free in prose name nothing.
 */
const PROVISION_INITIALS_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:art\.?|§{1,2}) ?${UNIT_NUMBER_SOURCE}(?:${UNIT_SEPARATOR_SOURCE}(?:${UNIT_MARKER_SOURCE} ?)?${UNIT_NUMBER_SOURCE}| ?${UNIT_MARKER_SOURCE} ?${UNIT_NUMBER_SOURCE}| lit\.? ?\p{L}{1,2}\)?| zdanie \p{L}{1,12}| i nast\.?){0,8} (?<codes>(?:${INITIALS_SOURCE})${INITIALS_END}(?:${UNIT_SEPARATOR_SOURCE}(?:${INITIALS_SOURCE})${INITIALS_END}){0,8})${NO_UNKNOWN_CODE}`,
  "giu",
);

const INITIALS_RE = new RegExp(INITIALS_SOURCE, "giu");

/**
 * Read with diacritics kept: folded, a price in `KČ` reads as `KC`, the Civil
 * Code.
 */
const initialsMentions = (text: string): LocatedMention[] => {
  const spaced = oneSpaced(normalizeUnicode(text, "NFKC"));
  const whole = WHOLE_INITIALS_RE.exec(spaced);
  const cited =
    whole === null ? [...spaced.matchAll(PROVISION_INITIALS_RE)] : [whole];
  return cited.flatMap((match) =>
    [...requiredGroup(match, "codes").matchAll(INITIALS_RE)].map((initials) => {
      const key = initials[0].replace(/[. ]/gu, "").toLowerCase();
      const { act, label } =
        CODE_BY_INITIALS.get(key) ??
        panic(`No Polish code has initials ${key}`);
      return { offset: match.index + initials.index, act, label };
    }),
  );
};

const nameMentions = (folded: string): LocatedMention[] =>
  CODE_NAMES.flatMap(({ entry: { act, label }, pattern }) =>
    [...folded.matchAll(pattern)].map(({ index }) => ({
      offset: index,
      act,
      label,
    })),
  );

const eachActOnce = (mentions: readonly LocatedMention[]) => {
  const acts = new Map<string, PolishActMention>();
  for (const { act, label } of mentions.toSorted(
    (left, right) => left.offset - right.offset,
  )) {
    const key = polishActWorkEli(act);
    if (!acts.has(key)) {
      acts.set(key, { act, label });
    }
  }
  return [...acts.values()];
};

/** Every act a text cites by its gazette, once each, in the order it names them. */
export const readPolishGazetteCitations = (text: string): PolishAct[] =>
  eachActOnce(gazetteMentions(foldCitation(text))).map(({ act }) => act);

/**
 * As `readPolishGazetteCitations`, with the codes named by title, or by
 * initials that are the whole text or cite a provision.
 */
export const readPolishActMentions = (text: string): PolishActMention[] => {
  const folded = foldCitation(text);
  return eachActOnce([
    ...gazetteMentions(folded),
    ...nameMentions(folded),
    ...initialsMentions(text),
  ]);
};

/** `art. 385¹ § 1 k.c.`: the article an entry opens with. */
const ARTICLE_RE = new RegExp(
  String.raw`^art\.? ?(?<number>${PROVISION_NUMBER_SOURCE.raised})(?![\p{L}\p{N}^[])`,
  "iu",
);

/**
 * The article an entry names ahead of its act, as the act prints it
 * (`Art. 385¹`), or null. Read before any compatibility folding: that would
 * turn article 385¹ into article 3851.
 */
export const readPolishArticle = (text: string): string | null => {
  const match = ARTICLE_RE.exec(provisionNumberText(oneSpaced(text), "raised"));
  return match === null
    ? null
    : `Art. ${requiredGroup(match, "number").toLowerCase()}`;
};

/**
 * `…/eli/<country>/<collection>/<year>/<number>`, optionally with a tail, or
 * a Polish gazette's `…/eli/<gazette>/<year>/<position>`; the groups are the
 * collection, the year and the number. Valid in both JavaScript and
 * PostgreSQL, which read act numbers with this same pattern. An EU path
 * (`/eli/reg/2016/679`) names a type where the collection stands, and carries
 * no national act number, so it matches neither form.
 */
export const STATUTE_ELI_IDENTITY_PATTERN = String.raw`\/eli\/(?:[a-z]{2}\/(?![A-Z])|(?=(?:${POLISH_GAZETTE_SEGMENT_SOURCE})\/))([a-z0-9]+|${POLISH_GAZETTE_SEGMENT_SOURCE})\/([0-9]{4})\/([0-9]{1,5})(?:\/|$)`;

const STATUTE_ELI_IDENTITY_RE = new RegExp(STATUTE_ELI_IDENTITY_PATTERN, "u");

export const parseStatuteEliIdentity = (eli: string | null | undefined) => {
  const match =
    eli === null || eli === undefined
      ? null
      : STATUTE_ELI_IDENTITY_RE.exec(eli);
  const ordinal = match?.[3];
  return {
    collection: match?.[1] ?? null,
    number: ordinal === undefined ? null : String(Number(ordinal)),
    year: match?.[2] ?? null,
  };
};

/** The caller validates the year as four digits at its input boundary. */
export const statuteEliYearPattern = (year: string) =>
  STATUTE_ELI_IDENTITY_PATTERN.replace("[0-9]{4}", () => year);
