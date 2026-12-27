/**
 * A provision as one item of a printed list names it. Numbers stay the
 * digits the text prints, without leading zeros; `compareDigits` orders
 * them.
 */
export type ListReference = {
  section: string;
  sectionSuffix: string | null;
  subsection: string | null;
  letter: string | null;
};

export type ProvisionListItem = ListReference & {
  start: number;
  end: number;
  /** The item closes a range opened by the item before it ("§ 26 až 29"). */
  range: boolean;
  /** The item prints its own section sign ("§ 6"). */
  signed: boolean;
};

type ParsedItem = { reference: ListReference; end: number; signed: boolean };

const MAX_ITEMS = 32;
/** The largest number a bare list item may continue subsections with. */
const MAX_BARE_SUBSECTION = "30";

const DIGITS = /^\d+$/u;

/** Whether `text` is a whole number written in digits ("4", not "4a"). */
export const isDigits = (text: string | null): text is string =>
  text !== null && DIGITS.test(text);

/** Orders two digit strings by value: negative, zero or positive. */
export const compareDigits = (left: string, right: string): number => {
  const [a, b] = [left, right].map((digits) => digits.replace(/^0+/u, ""));
  return (
    (a?.length ?? 0) - (b?.length ?? 0) || (a ?? "").localeCompare(b ?? "")
  );
};

/** The list form of a stored provision reference. */
export const listReference = ({
  section,
  sectionSuffix,
  subsection,
  letter,
}: {
  section: number;
  sectionSuffix: string | null;
  subsection: string | null;
  letter: string | null;
}): ListReference => ({
  section: String(section),
  sectionSuffix,
  subsection,
  letter,
});
/**
 * Subsection and letter labels, Czech and Slovak. An abbreviation is closed
 * by its period or a space and a word form ends with the word, so
 * "odstoupil", "odstavil" or "písma)" are no label.
 */
export const SUBSECTION_LABEL_SOURCE = String.raw`(?:(?:odst|ods)(?:\.|(?=\s))|(?:odstav(?:ec|ce|ci|cem|cích|ců|cům)|odsek(?:u|om|y|ov|och|mi)?)(?!\p{L}))`;
export const LETTER_LABEL_SOURCE = String.raw`(?:(?:písm|pism)(?:\.|(?=\s))|(?:písmen|pismen)(?:o|a|e|u|em|ech|i|om|ách|ami)?(?!\p{L}))`;

const SEPARATOR =
  /\s*(?<comma>[,;])?\s*(?:(?<word>a|i|nebo|či|alebo|resp\.|až)\s+|(?<dash>[–-])\s*)?/uy;
// An ordinal ("2. věty", "2.–3. věty", "2., 3. věty") or a number with a
// slash ("2/2005") is no item; only a period that ends the text may follow.
const SECTION =
  /(?<sign>§+\s*)?(?<number>\d{1,4})(?<suffix>[a-z]{1,2})?(?![\p{L}\p{N}])(?!\.(?!\s*$))(?!\s*\/)/uy;
// Labels match in any case ("ODST. 2"). A letter keeps its printed case, so
// only a lowercase letter, or the Czech two-letter "ch", names a row's letter.
const SUBSECTION = new RegExp(
  String.raw`\s*${SUBSECTION_LABEL_SOURCE}\s*(?<subsection>\d{1,3}[a-z]?)(?![\p{L}\p{N}])`,
  "iuy",
);
// After its label a letter may print without its parenthesis ("písm. a").
const LETTER = new RegExp(
  String.raw`\s*${LETTER_LABEL_SOURCE}\s*(?<letter>ch|[a-zA-Z])(?:\)|(?![\p{L}\p{N}]))`,
  "iuy",
);
const BARE_LETTER = /(?<letter>ch|[a-z])\)/uy;
// "§ 56 (1)", "odst. 1 (a)": a subsection or letter in parentheses.
const ENCLOSED_SUBSECTION = /\s*\((?<subsection>\d{1,3}[a-z]?)\)/uy;
const ENCLOSED_LETTER = /\s*\((?<letter>ch|[a-z])\)/uy;
// A comma may stand before a deeper label of the same item ("odst. 2,
// písm. a)"); before a label of the item's own level it separates items.
const COMMA_SUBSECTION = new RegExp(
  String.raw`\s*,${SUBSECTION.source}`,
  "iuy",
);
const COMMA_LETTER = new RegExp(String.raw`\s*,${LETTER.source}`, "iuy");

const level = ({
  subsection,
  letter,
}: ListReference): "section" | "subsection" | "letter" => {
  if (letter !== null) {
    return "letter";
  }
  return subsection === null ? "section" : "subsection";
};

const sticky = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** Reads an optional subsection and letter after `at`, inheriting the rest. */
const subdivisions = (
  text: string,
  at: number,
  base: ListReference,
): { reference: ListReference; end: number } => {
  let end = at;
  let { subsection, letter } = base;
  const subsectionMatch =
    sticky(SUBSECTION, text, end) ??
    sticky(ENCLOSED_SUBSECTION, text, end) ??
    (subsection === null ? sticky(COMMA_SUBSECTION, text, end) : null);
  if (subsectionMatch?.groups?.["subsection"] !== undefined) {
    subsection = subsectionMatch.groups["subsection"];
    letter = null;
    end += subsectionMatch[0].length;
  }
  const letterMatch =
    sticky(LETTER, text, end) ??
    sticky(ENCLOSED_LETTER, text, end) ??
    (letter === null ? sticky(COMMA_LETTER, text, end) : null);
  if (letterMatch?.groups?.["letter"] !== undefined) {
    letter = letterMatch.groups["letter"];
    end += letterMatch[0].length;
  }
  return { reference: { ...base, subsection, letter }, end };
};

/** One list item at `at`, read against the item before it, or null. */
const listItem = (
  text: string,
  at: number,
  previous: ListReference,
): ParsedItem | null => {
  const section = sticky(SECTION, text, at);
  if (section?.groups !== undefined) {
    const number = (section.groups["number"] ?? "").replace(/^0+(?=\d)/u, "");
    const suffix = section.groups["suffix"] ?? null;
    const end = at + section[0].length;
    const signed = section.groups["sign"] !== undefined;
    if (signed || level(previous) === "section") {
      return {
        ...subdivisions(text, end, {
          section: number,
          sectionSuffix: suffix,
          subsection: null,
          letter: null,
        }),
        signed,
      };
    }
    // A bare number after a subsection continues the subsections
    // ("§ 49 odst. 4 a 5") only when it reads as the next of them: larger,
    // within a subsection count, and not followed by a subsection label of
    // its own. "§ 142 odst. 1 a 145 o. s. ř." names § 145 and "§ 1 odst. 1
    // a 2 odst. 3" names § 2 odst. 3, so the list ends there. After a
    // letter a bare number names nothing certain.
    if (
      level(previous) === "subsection" &&
      suffix === null &&
      isDigits(previous.subsection) &&
      compareDigits(number, previous.subsection) > 0 &&
      compareDigits(number, MAX_BARE_SUBSECTION) <= 0 &&
      sticky(SUBSECTION, text, end) === null &&
      sticky(ENCLOSED_SUBSECTION, text, end) === null
    ) {
      return {
        ...subdivisions(text, end, {
          ...previous,
          subsection: number,
          letter: null,
        }),
        signed: false,
      };
    }
    return null;
  }
  if (sticky(SUBSECTION, text, at) !== null) {
    return {
      ...subdivisions(text, at, { ...previous, letter: null }),
      signed: false,
    };
  }
  if (sticky(LETTER, text, at) !== null) {
    return { ...subdivisions(text, at, previous), signed: false };
  }
  const bare = sticky(BARE_LETTER, text, at);
  if (bare?.groups?.["letter"] !== undefined && level(previous) === "letter") {
    return {
      reference: { ...previous, letter: bare.groups["letter"] },
      end: at + bare[0].length,
      signed: false,
    };
  }
  return null;
};

/**
 * The items that continue a printed provision list after its head, as
 * Czech and Slovak decisions print them: "§ 45 a 46", "§ 49 odst. 4 a 5",
 * "písm. g) a k)", "§ 26 až 29", "ods. 1, ods. 3 písm. b)". An item prints
 * only what changes; it inherits the rest from the item before it. Each
 * item follows a comma, a conjunction or a range dash; anything else ends
 * the list.
 */
export const listContinuationItems = (
  text: string,
  from: number,
  head: ListReference,
): ProvisionListItem[] => {
  const items: ProvisionListItem[] = [];
  let previous = head;
  let at = from;
  while (items.length < MAX_ITEMS) {
    const separator = sticky(SEPARATOR, text, at);
    const groups = separator?.groups;
    if (
      separator === null ||
      groups === undefined ||
      (groups["comma"] === undefined &&
        groups["word"] === undefined &&
        groups["dash"] === undefined)
    ) {
      break;
    }
    const start = at + separator[0].length;
    const item = listItem(text, start, previous);
    if (item === null) {
      break;
    }
    items.push({
      ...item.reference,
      start,
      end: item.end,
      range: groups["word"] === "až" || groups["dash"] !== undefined,
      signed: item.signed,
    });
    previous = item.reference;
    at = item.end;
  }
  return items;
};
