import { parseIntegerToken } from "@stll/agent-input/numeric-token";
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
  text: string | undefined,
  bounds: { min: number; max: number },
): number | null =>
  text === undefined
    ? null
    : parseIntegerToken(text, { sign: "unsigned", ...bounds }).unwrapOr(null);

type PolishActParts = {
  gazette: string | undefined;
  year: string | undefined;
  position: string | undefined;
};

const actOf = (parts: PolishActParts): PolishAct | null => {
  const gazette = parts.gazette?.replace(/[^a-z]/giu, "").toUpperCase() ?? "";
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
  const groups = ADDRESS_RE.exec(text.trim())?.groups;
  return groups === undefined
    ? null
    : actOf({
        gazette: groups["gazette"],
        year: groups["year"],
        position: groups["position"],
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

/**
 * The comparison form: compatibility-normalised, diacritics folded, runs of
 * whitespace one space, so the patterns spell a space literally.
 */
const foldCitation = (text: string): string =>
  foldToAscii(normalizeUnicode(text, "NFKC")).replace(/\s+/gu, " ").trim();

const GAZETTE_SOURCE = String.raw`(?<![\p{L}\p{N}])(?<gazette>dz\. ?u\.?|dzu|m\. ?p\.)`;

/**
 * `Dz. U. z 1964 r. Nr 16, poz. 93`, `Dz.U. 2024 poz. 1061`. Several
 * positions under one year (`poz. 1061 i 1237`) are several acts.
 */
const PRINTED_RE = new RegExp(
  String.raw`${GAZETTE_SOURCE} ?(?:z )?(?<year>\d{4})(?: ?r\.?)?,?(?: ?nr ?\d{1,4},?)? ?poz\.? ?(?<positions>\d{1,5}(?:(?:, ?| i | oraz )\d{1,5}(?![\d./]| r[. ]))*)(?![\d/])`,
  "giu",
);

/** The databases' dotted form: `Dz.U.2024.1061`, `Dz.U.1964.16.93`. */
const DOTTED_RE = new RegExp(
  String.raw`${GAZETTE_SOURCE} ?(?<year>\d{4})\.(?:\d{1,4}\.)?(?<positions>\d{1,5})(?![\d/])`,
  "giu",
);

/** An act a text names, with the code's short title when it was named by one. */
export type PolishActMention = { act: PolishAct; label: string | null };

type LocatedMention = PolishActMention & { offset: number };

const gazetteMentions = (folded: string): LocatedMention[] =>
  [PRINTED_RE, DOTTED_RE].flatMap((pattern) =>
    [...folded.matchAll(pattern)].flatMap((match) =>
      [...(match.groups?.["positions"] ?? "").matchAll(/\d+/gu)].flatMap(
        ([position], index) => {
          const act = actOf({
            gazette: match.groups?.["gazette"],
            year: match.groups?.["year"],
            position,
          });
          return act === null
            ? []
            : [{ offset: match.index + index, act, label: null }];
        },
      ),
    ),
  );

/**
 * `k.p.c.` or `kpc`, never the start or the end of longer initials: `k.k.`
 * is not in `k.k.s.`, and `k. p.` is not in `k. p. c.`.
 */
const initialsPattern = (initials: string): RegExp => {
  const dotted = [...initials]
    .map((letter) => String.raw`${letter}\.`)
    .join(" ?");
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}]\.?)(?:${dotted}|${initials}|${initials.toUpperCase()})(?![\p{L}\p{N}]| ?\p{L}\.)`,
    "gu",
  );
};

const namePattern = ({ names, otherActWords }: PolishCode): RegExp => {
  const otherAct =
    otherActWords.length === 0 ? "" : `(?! (?:${otherActWords.join("|")}))`;
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${names.join("|")})(?![\p{L}\p{N}])${otherAct}`,
    "giu",
  );
};

const CODE_PATTERNS = Object.values<PolishCode>(POLISH_CODES).map((entry) => ({
  entry,
  patterns: [
    namePattern(entry),
    ...(entry.initials === null ? [] : [initialsPattern(entry.initials)]),
  ],
}));

const codeMentions = (folded: string): LocatedMention[] =>
  CODE_PATTERNS.flatMap(({ entry: { act, label }, patterns }) =>
    patterns.flatMap((pattern) =>
      [...folded.matchAll(pattern)].map(({ index }) => ({
        offset: index,
        act,
        label,
      })),
    ),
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

/** As `readPolishGazetteCitations`, with the codes named by title or initials. */
export const readPolishActMentions = (text: string): PolishActMention[] => {
  const folded = foldCitation(text);
  return eachActOnce([...gazetteMentions(folded), ...codeMentions(folded)]);
};

const SUPERSCRIPT_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/**
 * `art. 385¹ § 1 k.c.`: the article an entry opens with. A raised number is
 * typed as printed, or as `385^1` or `385[1]` where the keyboard has none.
 */
const ARTICLE_RE = new RegExp(
  String.raw`^\s*art\.?\s?(?<number>\d{1,5})(?:(?<raised>[${SUPERSCRIPT_DIGITS}]{1,2})|\^(?<caret>\d{1,2})|\[(?<bracketed>\d{1,2})\])?(?<suffix>[a-z]{0,3})(?![\p{L}\p{N}^\[${SUPERSCRIPT_DIGITS}])`,
  "iu",
);

const raised = (digits: string): string =>
  digits.replace(/\d/gu, (digit) => SUPERSCRIPT_DIGITS.charAt(Number(digit)));

/**
 * The article an entry names ahead of its act, as the act prints it
 * (`Art. 385¹`), or null. Read before any compatibility folding: that would
 * turn article 385¹ into article 3851.
 */
export const readPolishArticle = (text: string): string | null => {
  const groups = ARTICLE_RE.exec(text)?.groups;
  if (groups === undefined) {
    return null;
  }
  const { number, suffix } = groups;
  const index =
    groups["raised"] ?? raised(groups["caret"] ?? groups["bracketed"] ?? "");
  return `Art. ${number ?? ""}${index}${suffix?.toLowerCase() ?? ""}`;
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
