import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  normalizeKeepingRaised,
  PROVISION_NUMBER_SOURCE,
  provisionNumberText,
  withoutFootnoteCalls,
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
  /** The day of the act, as its title prints it, folded to ASCII. */
  enacted: string;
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
    enacted: "2 kwietnia 1997",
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
    enacted: "23 kwietnia 1964",
    initials: "kc",
    names: ["kodeks cywilny", "kodeksu cywilnego"],
  }),
  civilProcedure: code(296, 1964, {
    label: "Kodeks postępowania cywilnego",
    enacted: "17 listopada 1964",
    initials: "kpc",
    names: ["kodeks postepowania cywilnego", "kodeksu postepowania cywilnego"],
  }),
  criminalCode: code(553, 1997, {
    label: "Kodeks karny",
    enacted: "6 czerwca 1997",
    initials: "kk",
    names: ["kodeks karny", "kodeksu karnego"],
    otherActWords: ["skarbow", "wykonawcz"],
  }),
  criminalProcedure: code(555, 1997, {
    label: "Kodeks postępowania karnego",
    enacted: "6 czerwca 1997",
    initials: "kpk",
    names: ["kodeks postepowania karnego", "kodeksu postepowania karnego"],
  }),
  labourCode: code(141, 1974, {
    label: "Kodeks pracy",
    enacted: "26 czerwca 1974",
    initials: "kp",
    names: ["kodeks pracy", "kodeksu pracy"],
  }),
  commercialCompanies: code(1037, 2000, {
    label: "Kodeks spółek handlowych",
    enacted: "15 wrzesnia 2000",
    initials: "ksh",
    names: ["kodeks spolek handlowych", "kodeksu spolek handlowych"],
  }),
  administrativeProcedure: code(168, 1960, {
    label: "Kodeks postępowania administracyjnego",
    enacted: "14 czerwca 1960",
    initials: "kpa",
    names: [
      "kodeks postepowania administracyjnego",
      "kodeksu postepowania administracyjnego",
    ],
  }),
  familyCode: code(59, 1964, {
    label: "Kodeks rodzinny i opiekuńczy",
    enacted: "25 lutego 1964",
    initials: "kro",
    names: [
      "kodeks rodzinny i opiekunczy",
      "kodeksu rodzinnego i opiekunczego",
    ],
  }),
} as const satisfies Record<string, PolishCode>;

/** Whitespace runs as one space, so the patterns spell a space literally. */
const oneSpaced = (text: string): string => text.replace(/\s+/gu, " ").trim();

const foldLetter = (letter: string): string => {
  const folded = foldToAscii(letter);
  return folded.length === letter.length ? folded : letter;
};

/** Diacritics folded letter by letter, so an offset holds in both forms. */
const foldInPlace = (text: string): string =>
  Array.from(text, foldLetter).join("");

const GAZETTE_SOURCE = String.raw`(?<![\p{L}\p{N}])(?<gazette>dz\. ?u\.?|dzu|m\. ?p\.)`;

/** A position ends its number: `1237.` closes a sentence, `16.93` does not. */
const POSITION_SOURCE = String.raw`(?<position>\d{1,5})(?![\d/]|\.\d)`;
const ISSUE_SOURCE = String.raw`(?:nr ?\d{1,4}(?!\d),? ?)?`;
/** `2024 r. poz.`, `2024 poz.`, `1964 r. Nr 16, poz.`: a year and its position. */
const YEAR_SOURCE = String.raw`(?:z )?(?<year>\d{4})(?: ?r\.?)?,? ?${ISSUE_SOURCE}poz\.? ?`;

/** `Dz. U. z 1964 r. Nr 16, poz. 93`, `Dz.U. 2024 poz. 1061`. */
const PRINTED_RE = new RegExp(
  String.raw`${GAZETTE_SOURCE} ?${YEAR_SOURCE}${POSITION_SOURCE}`,
  "giu",
);

/** The databases' dotted form: `Dz.U.2024.1061`, `Dz.U.1964.16.93`. */
const DOTTED_RE = new RegExp(
  String.raw`${GAZETTE_SOURCE} ?(?<year>\d{4})\.(?:\d{1,4}\.)?${POSITION_SOURCE}`,
  "giu",
);

/** What stands between two references, or two numbers of one. */
const SEPARATOR_SOURCE = String.raw`(?:[,;] ?(?:(?:i|oraz|a takze|lub|albo) )?| (?:i|oraz|a takze|lub|albo) | ?[-–—] ?)`;
const BARE_RE = new RegExp(
  String.raw`${SEPARATOR_SOURCE}${POSITION_SOURCE}(?=, ?(?:(?<nextPosition>poz)(?!\p{L})|nr ?\d))`,
  "iuy",
);

/** The next position of a list, in the year last stated or in one of its own. */
const NEXT_POSITION_RE = new RegExp(
  String.raw`${SEPARATOR_SOURCE}(?:${YEAR_SOURCE}|${ISSUE_SOURCE}(?:poz\.? ?)?(?!\d+ ?(?:poz|nr|r(?!\p{L}))))${POSITION_SOURCE}`,
  "iuy",
);

/** How a text names an act: by its gazette position or as a code. */
type PolishActNaming = "gazette" | "code";

/** An act a text names, with the code's short title when it was named by one. */
export type PolishActMention = {
  act: PolishAct;
  label: string | null;
  namedBy: readonly PolishActNaming[];
};

type Span = { start: number; end: number };
type LocatedMention = Span & {
  act: PolishAct;
  label: string | null;
  namedBy: PolishActNaming;
};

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
    const start = match.index;
    const end = start + match[0].length;
    const position = requiredGroup(match, "position");
    const act = actOf({ gazette, year, position });
    if (act !== null) {
      mentions.push({ start, end, act, label: null, namedBy: "gazette" });
    }
    BARE_RE.lastIndex = end;
    const bare = BARE_RE.exec(folded);
    if (bare !== null) {
      if (digitsOf(requiredGroup(bare, "position"), ACT_YEARS) === null) {
        match = bare;
        continue;
      }
      if (bare.groups?.["nextPosition"] !== undefined) {
        break;
      }
    }
    NEXT_POSITION_RE.lastIndex = end;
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

/**
 * A code's title, with the code's own date where one is printed: `z dnia 23
 * kwietnia 1964 r. - Kodeks cywilny`, `Konstytucja RP z dnia 2 kwietnia 1997
 * r.`. Another date is an earlier or an amending act's, so it is not read.
 */
const nameSource = ({ enacted, names, otherActWords }: PolishCode): string => {
  const otherAct =
    otherActWords.length === 0 ? "" : `(?! (?:${otherActWords.join("|")}))`;
  const dated = String.raw`z(?: dnia)? ${enacted}(?!\d)(?: ?r\.?(?!\p{L}))?`;
  return String.raw`(?<![\p{L}\p{N}])(?:${dated}[ ,:–—-]{1,4})?(?:${names.join("|")})(?![\p{L}\p{N}])${otherAct}(?: ${dated})?`;
};

const CODES = Object.values<PolishCode>(POLISH_CODES);
const CODE_NAMES = CODES.map((entry) => ({
  entry,
  pattern: new RegExp(nameSource(entry), "giu"),
}));
const CODE_BY_INITIALS: ReadonlyMap<string, PolishCode> = new Map(
  CODES.flatMap((entry) =>
    entry.initials === null ? [] : [[entry.initials, entry]],
  ),
);

const nameMentions = (folded: string): LocatedMention[] =>
  CODE_NAMES.flatMap(({ entry: { act, label }, pattern }) =>
    [...folded.matchAll(pattern)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
      act,
      label,
      namedBy: "code",
    })),
  );

/** `k.p.c.`, `k. p. c.` or `kpc`, in either case. */
const INITIALS_SOURCE = [...CODE_BY_INITIALS.keys()]
  .toSorted((left, right) => right.length - left.length)
  .flatMap((initials) => [
    initials
      .split("")
      .map((letter) => String.raw`${letter}\.`)
      .join(" ?"),
    initials,
  ])
  .join("|");
/** Never part of longer initials: `k.k.` is not read in `k. k. s.`. */
const ONE_CODE_SOURCE = String.raw`(?:${INITIALS_SOURCE})(?![\p{L}\p{N}]| ?\p{L}\.)`;
const CODES_SOURCE = String.raw`(?<codes>${ONE_CODE_SOURCE}(?:${SEPARATOR_SOURCE}${ONE_CODE_SOURCE}){0,8})`;

const UNIT_NUMBER_SOURCE = String.raw`\d[\p{L}\p{N}^[\]]{0,9}(?![\p{L}\p{N}]| ?(?:poz|nr|r(?!\p{L})))`;
const UNIT_SEPARATOR_SOURCE = String.raw`(?:${SEPARATOR_SOURCE}| w (?:zw\.|zwiazku) z )`;
const UNIT_MARKER_SOURCE = String.raw`(?:§{1,2}|art\.?|ust\.?|pkt\.?|zd\.?)`;
const PROVISION_MARKER_SOURCE = String.raw`(?<![\p{L}\p{N}])(?:art\.?|§{1,2}) ?`;
/** Which sentence of a provision, folded or not; any other word names none. */
const SENTENCE_SOURCE = String.raw`(?:pierwsze|drugie|trzecie|czwarte|pi[aą]te|sz[oó]ste|si[oó]dme|[oó]sme|dziewi[aą]te|dziesi[aą]te|jedenaste|dwunaste|ostatnie|wst[eę]pne)(?!\p{L})`;
/** What follows a provision's first number: `§ 1 pkt 2 lit. a`, `i 416`. */
const PROVISION_REST_SOURCE = String.raw`(?:${UNIT_SEPARATOR_SOURCE}(?:${UNIT_MARKER_SOURCE} ?)?${UNIT_NUMBER_SOURCE}| ?${UNIT_MARKER_SOURCE} ?${UNIT_NUMBER_SOURCE}| lit\.? ?\p{L}{1,2}(?!\p{L})\)?| zdanie ${SENTENCE_SOURCE}| i nast\.?){0,8}`;
const PROVISION_SOURCE = `${PROVISION_MARKER_SOURCE}${UNIT_NUMBER_SOURCE}${PROVISION_REST_SOURCE}`;
const PROVISION_RE = new RegExp(PROVISION_SOURCE, "giu");

/**
 * Where initials name a code. Two letters also abbreviate units, currencies
 * and names, so they need a provision beside them, or the text to themselves:
 * `art. 415 k.c.`, `k.c. art. 415`, `k.c.`. After a code, the next provision
 * may drop its marker: `art. 5 k.c. i 6 k.p.c.`.
 */
const CODE_CONTEXTS = [
  String.raw`(?:${PROVISION_MARKER_SOURCE}|(?<=${ONE_CODE_SOURCE}${SEPARATOR_SOURCE}))${UNIT_NUMBER_SOURCE}${PROVISION_REST_SOURCE} ${CODES_SOURCE}`,
  String.raw`(?<![\p{L}\p{N}]|\p{L}\. ?)${CODES_SOURCE}(?=,? ?${PROVISION_MARKER_SOURCE}\d)`,
  String.raw`^${CODES_SOURCE}(?=[.,;:?!]?$)`,
].map((source) => new RegExp(source, "giu"));
const INITIALS_RE = new RegExp(INITIALS_SOURCE, "giu");

/**
 * Read with diacritics kept: folded, a price in `KČ` reads as `KC`, the Civil
 * Code.
 */
const initialsMentions = (text: string): LocatedMention[] =>
  CODE_CONTEXTS.flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap((match) => {
      const codes = requiredGroup(match, "codes");
      // The codes close every context.
      const from = match.index + match[0].length - codes.length;
      return [...codes.matchAll(INITIALS_RE)].map(
        (initials): LocatedMention => {
          const key = initials[0].replace(/[. ]/gu, "").toLowerCase();
          const { act, label } =
            CODE_BY_INITIALS.get(key) ??
            panic(`No Polish code has initials ${key}`);
          const end = from + initials.index + initials[0].length;
          // The provision cited in the first code is read with it.
          const start =
            initials.index === 0 ? match.index : from + initials.index;
          return { start, end, act, label, namedBy: "code" };
        },
      );
    }),
  );

/**
 * All that may stand beside the references read, folded: what joins or
 * introduces a citation, and the notes that close one. Any other word may
 * make the act a different one (`Przepisy wprowadzające Kodeks cywilny`), so
 * the list stays short: a text outside it is searched, not resolved.
 */
const NEUTRAL_SOURCE = [
  "i",
  "oraz",
  "lub",
  "albo",
  "a takze",
  "ustawa",
  "ustawy",
  "zgodnie z",
  "na podstawie",
  "w zwiazku z",
  String.raw`w zw\. z`,
  String.raw`t\. ?j\.`,
  String.raw`ze zm\.`,
  String.raw`z pozn\. zm\.`,
].join("|");
/** What `without` leaves where a reference was read. */
const READ_MARK = "|";
const ACCOUNTED_RE = new RegExp(
  String.raw`^(?:[${READ_MARK} .,;:?!()"„”–—-]|(?<![\p{L}\p{N}])(?:${NEUTRAL_SOURCE})(?![\p{L}\p{N}]))*$`,
  "iu",
);

const BEFORE_ACT_RE = /^[ ,(–—-]{0,3}(?:ustaw\p{L}* )?$/iu;
const AFTER_ACT_RE = /^[ ,)–—-]{0,3}$/u;
const PROVISION_CLOSED_RE = /^ ?(?:$|[.,;:)?!])/u;

type ReadProvisionsOptions = { folded: string; acts: readonly Span[] };

/**
 * The provisions that belong to an act the text names: directly before it, or
 * directly after it with no word following that could be another act
 * (`k.c., art. 3 pzp`). Any other provision cites an act that was not read.
 */
const provisionsOfActs = ({ folded, acts }: ReadProvisionsOptions): Span[] =>
  [...folded.matchAll(PROVISION_RE)]
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }))
    .filter(({ start, end }) =>
      acts.some(
        (act) =>
          (act.start >= end &&
            BEFORE_ACT_RE.test(folded.slice(end, act.start))) ||
          (act.end <= start &&
            AFTER_ACT_RE.test(folded.slice(act.end, start)) &&
            PROVISION_CLOSED_RE.test(folded.slice(end))),
      ),
    );

const without = (text: string, spans: readonly Span[]): string => {
  let rest = text;
  for (const { start, end } of spans) {
    rest = rest.slice(0, start).padEnd(end, READ_MARK) + rest.slice(end);
  }
  return rest;
};

const eachActOnce = (mentions: readonly LocatedMention[]) => {
  const acts = new Map<string, PolishActMention>();
  for (const { act, label, namedBy } of mentions.toSorted(
    (left, right) => left.start - right.start,
  )) {
    const key = polishActWorkEli(act);
    const known = acts.get(key);
    acts.set(key, {
      act,
      label: known === undefined ? label : known.label,
      namedBy: [...new Set([...(known?.namedBy ?? []), namedBy])],
    });
  }
  return [...acts.values()];
};

/**
 * What a text names, every reference in it accounted for.
 *
 * - `none`: no act is named.
 * - `one`: a single act, with only neutral citation words beside it. Only
 *   this selects an act.
 * - `several`: different acts, in the order the text names them.
 * - `unread`: acts are named beside words or numbers that were not read, so
 *   another act may be meant.
 */
export type PolishActReading =
  | { type: "none" }
  | { type: "one"; mention: PolishActMention }
  | { type: "several"; mentions: readonly PolishActMention[] }
  | { type: "unread"; mentions: readonly PolishActMention[] };

/** Longer than any act's title that is cited whole. */
const TITLE_WINDOW_CHARS = 400;
/** `ustawa z dnia 7 lipca 1994 r. - Prawo budowlane (t.j. `, up to the end. */
const DATED_TITLE_RE =
  /(?<![\p{L}\p{N}])ustaw\p{L}{0,3} z(?: dnia)? \d{1,2} \p{L}{4,12} (?<enacted>\d{4})(?: ?r\.?(?!\p{L}))?[ ,:–—-]{1,4}(?<title>\p{L}[\p{L} -]{0,300})(?:\((?:t\. ?j\. ?)?)?$/iu;
/** Polish coordinating words, folded: a closed class, so listed whole. */
const CONJUNCTION_SOURCE =
  "a|albo|ale|ani|badz|czy|i|jak|lecz|lub|natomiast|ni|oraz|rowniez|takze|tez|tudziez|wraz|wzglednie|zas";
/**
 * What can join a second act to the first. Many titles hold such a word
 * themselves (`o prawie autorskim i prawach pokrewnych`); they are searched,
 * as no list of act names tells the two apart.
 */
const TITLE_JOIN_RE = new RegExp(
  String.raw`(?<!\p{L})(?:${CONJUNCTION_SOURCE}|${NEUTRAL_SOURCE})(?!\p{L})|(?<!\p{L})-|-(?!\p{L})`,
  "iu",
);

/**
 * A dated title directly before a gazette position is part of that citation:
 * the position names the act, whatever the title says. A title that may join
 * another act, name a code, or be later than the position's year, is left unread.
 */
const withTitles = (
  folded: string,
  mentions: readonly LocatedMention[],
): LocatedMention[] =>
  mentions.map((mention) => {
    const from = Math.max(0, mention.start - TITLE_WINDOW_CHARS);
    const title = DATED_TITLE_RE.exec(folded.slice(from, mention.start));
    if (title === null) {
      return mention;
    }
    const enacted = digitsOf(requiredGroup(title, "enacted"), {
      min: 0,
      max: mention.act.year,
    });
    if (
      enacted === null ||
      TITLE_JOIN_RE.test(requiredGroup(title, "title")) ||
      nameMentions(title[0]).length > 0
    ) {
      return mention;
    }
    return { ...mention, start: from + title.index };
  });

/** The one reading of Polish act references search and identifiers share. */
export const readPolishActs = (raw: string): PolishActReading => {
  const text = oneSpaced(normalizeUnicode(withoutFootnoteCalls(raw), "NFKC"));
  const folded = foldInPlace(text);
  const located = [
    ...withTitles(folded, gazetteMentions(folded)),
    ...nameMentions(folded),
    ...initialsMentions(text),
  ];
  const mentions = eachActOnce(located);
  const [mention, ...others] = mentions;
  if (mention === undefined) {
    return { type: "none" };
  }
  const read = [...located, ...provisionsOfActs({ folded, acts: located })];
  if (!ACCOUNTED_RE.test(without(folded, read))) {
    return { type: "unread", mentions };
  }
  return others.length > 0
    ? { type: "several", mentions }
    : { type: "one", mention };
};

/** `art. 385¹ § 1 k.c.`, `k.c. art. 385¹`: the first article an entry names. */
const ARTICLE_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])art\.? ?(?<number>${PROVISION_NUMBER_SOURCE.raised})(?![\p{L}\p{N}^[])`,
  "iu",
);

/**
 * The article an entry names beside its act, as the act prints it
 * (`Art. 385¹`), or null. Raised digits are kept apart from compatibility
 * folding, which would turn article 385¹ into article 3851.
 */
export const readPolishArticle = (text: string): string | null => {
  const match = ARTICLE_RE.exec(
    provisionNumberText(oneSpaced(normalizeKeepingRaised(text)), "raised"),
  );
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
