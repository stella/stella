export type ContactMarkType = "person" | "organization";

export type ContactMarkContract = {
  type: ContactMarkType;
  name: string | null | undefined;
  locale?: string | undefined;
};

/** Splits text into graphemes; each platform supplies its own segmenter. */
export type GraphemeSegmenter = (text: string) => Iterable<{ segment: string }>;

/** Corner radius on the 24-unit tile: a full circle, or the matter tile's. */
export const CONTACT_MARK_RADIUS = { person: 12, organization: 5 } as const;

/**
 * How much of the text colour fills the tile. The theme's muted ground is too
 * faint for the shape to read on a hovered row.
 */
export const CONTACT_MARK_FILL_OPACITY = 0.1;

/** Native theme variables are normalized to RGB hex when resolved. */
export const contactMarkTileColor = (
  foreground: number | string | undefined,
) =>
  typeof foreground === "string" && /^#[0-9a-f]{6}$/iu.test(foreground)
    ? `${foreground}${Math.round(CONTACT_MARK_FILL_OPACITY * 255)
        .toString(16)
        .padStart(2, "0")}`
    : undefined;

/** Letter size on the 24-unit tile, by how many initials it holds. */
export const CONTACT_MARK_FONT_SIZE = { 1: 13, 2: 10.5 } as const;

const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;
const LETTER = /\p{L}/gu;

/**
 * Legal forms that close an organization's name, compared after lowercasing
 * and dropping dots and commas, so "s.r.o." and "s. r. o." both match.
 */
const LEGAL_FORMS: ReadonlySet<string> = new Set([
  "a s",
  "a/s",
  "ab",
  "ag",
  "aps",
  "as",
  "asa",
  "bv",
  "co",
  "company",
  "corp",
  "corporation",
  "dd",
  "doo",
  "eirl",
  "ev",
  "gmbh",
  "inc",
  "incorporated",
  "kft",
  "kg",
  "ks",
  "limited",
  "llc",
  "llp",
  "lp",
  "ltd",
  "ltda",
  "mbh",
  "nv",
  "ohg",
  "ops",
  "oy",
  "oyj",
  "plc",
  "pte",
  "pty",
  "s r o",
  "s ro",
  "sa",
  "sarl",
  "sas",
  "se",
  "sl",
  "sp k",
  "sp z o o",
  "sp z oo",
  "spa",
  "spol s r o",
  "spol s ro",
  "srl",
  "sro",
  "ug",
  "vos",
  "zrt",
  "zs",
]);
const LEGAL_FORM_MAX_TOKENS = 4;
const TRAILING_CONNECTORS: ReadonlySet<string> = new Set(["&", "+", "and"]);

/** Undotted suffixes after a person's name; dotted ones go by their dot. */
const PERSON_SUFFIXES: ReadonlySet<string> = new Set([
  "csc",
  "dr",
  "drsc",
  "esq",
  "ii",
  "iii",
  "jr",
  "judr",
  "llm",
  "mba",
  "md",
  "mgr",
  "mr",
  "mrs",
  "ms",
  "mudr",
  "phd",
  "prof",
  "sr",
]);

const normalize = (token: string) =>
  token.toLowerCase().replaceAll(/[.,]/gu, "");

/** "JUDr.", "Ph.D." or "Jr.", but not the initials "J." or "A.J.". */
const isDottedTitle = (token: string) =>
  token.endsWith(".") &&
  token.split(".").some((part) => (part.match(LETTER)?.length ?? 0) >= 2);

const withoutLegalForm = (tokens: readonly string[]): readonly string[] => {
  let rest = tokens;
  for (;;) {
    let next: readonly string[] | null = null;
    for (
      let count = Math.min(LEGAL_FORM_MAX_TOKENS, rest.length - 1);
      count >= 1;
      count -= 1
    ) {
      const tail = rest.slice(-count).map(normalize).join(" ");
      if (LEGAL_FORMS.has(tail)) {
        next = rest.slice(0, -count);
        break;
      }
    }
    if (next === null) {
      const last = rest.at(-1);
      if (
        rest.length > 1 &&
        last !== undefined &&
        TRAILING_CONNECTORS.has(normalize(last))
      ) {
        next = rest.slice(0, -1);
      }
    }
    if (next === null) {
      return rest;
    }
    rest = next;
  }
};

const withoutTitles = (tokens: readonly string[]): readonly string[] => {
  const kept = tokens.filter(
    (token) => !isDottedTitle(token) && !PERSON_SUFFIXES.has(normalize(token)),
  );
  return kept.length > 0 ? kept : tokens;
};

const CONNECTOR_MAX_LETTERS = 3;

/** A short word that starts in lowercase: "a", "and", "und", "de". */
const isConnector = (
  token: string,
  letter: string,
  locale: string | undefined,
) =>
  (token.match(LETTER)?.length ?? 0) <= CONNECTOR_MAX_LETTERS &&
  letter !== letter.toLocaleUpperCase(locale);

const firstLetter = (token: string, segment: GraphemeSegmenter) => {
  for (const { segment: grapheme } of segment(token)) {
    if (LETTER_OR_DIGIT.test(grapheme)) {
      return grapheme;
    }
  }
  return null;
};

/**
 * The initials a contact is marked with, or null when the name holds no
 * letter or digit and the type's glyph stands in.
 *
 * A person gets the first and last name ("Maria da Silva Souza" is MS,
 * "JUDr. Tomáš Havelka, Ph.D." is TH). An organization gets its first two words
 * once the legal form is gone ("Padaria Pão Quente Ltda" is PP, "Apple Inc."
 * is A), skipping short lowercase connectors ("a", "and", "de") when the name
 * has other words.
 */
export const contactMarkInitials = ({
  name,
  type,
  locale,
  segment,
}: ContactMarkContract & { segment: GraphemeSegmenter }): string | null => {
  const tokens = (name ?? "").trim().split(/\s+/u).filter(Boolean);
  const named =
    type === "person" ? withoutTitles(tokens) : withoutLegalForm(tokens);
  const words = named.flatMap((token) => {
    const letter = firstLetter(token, segment);
    return letter === null ? [] : [{ letter, token }];
  });
  const weighty =
    type === "person"
      ? words
      : words.filter(
          ({ letter, token }, index) =>
            index === 0 || !isConnector(token, letter, locale),
        );
  const significant = (weighty.length > 0 ? weighty : words).map(
    ({ letter }) => letter,
  );
  const first = significant.at(0);
  if (first === undefined) {
    return null;
  }
  const second =
    significant.length > 1
      ? significant.at(type === "person" ? -1 : 1)
      : undefined;
  return `${first}${second ?? ""}`.toLocaleUpperCase(locale);
};

/** One or two graphemes; a casing expansion ("ß" to "SS") still counts once. */
export const contactMarkFontSize = (
  initials: string,
  segment: GraphemeSegmenter,
) =>
  [...segment(initials)].length > 1
    ? CONTACT_MARK_FONT_SIZE[2]
    : CONTACT_MARK_FONT_SIZE[1];
