// parser-output-unchanged: [cz-nss] Moving the docket-list parser preserves Czech identifier output.
// parser-output-unchanged: [cz-us] Moving the docket-list parser preserves Czech identifier output.
import {
  isMiscellaneousDocketLabel,
  readPrintedDocket,
  US_DOCKET_PREFIX_SOURCE,
} from "./citation-prefix.js";

const DIGIT = /\p{Nd}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const WHITESPACE = /\s/u;
const GROUPING_COMMA = /(?<=\p{Nd}),\p{Nd}{3}(?!\p{Nd})/uy;
const SEMICOLON_SEPARATOR = /;/gu;
const ITEM_SEPARATOR =
  /&|,|(?<![\p{L}\p{M}\p{N}])(?:and|consolidated\s+with)(?![\p{L}\p{M}\p{N}])(?:\s*:)?/giu;
const RANGE_START = /^\s*(?:to|through|thru)\s+(?=\p{Nd})/iu;
const RANGE_END = /(?:(?:^|\s)(?:to|through|thru|\p{Pd})|\/)\s*$/iu;
const INLINE_DOCKET_LABEL = new RegExp(
  String.raw`(?<=\s)(?:\(\s*)?${US_DOCKET_PREFIX_SOURCE}`,
  "giu",
);

const COMPACT_DOCKET =
  /^\p{Nd}+(?:[\p{Pd}/:][\p{L}\p{Nd}]+)+(?:\([^()\s]+\))*$/u;
const ISO_DATE = String.raw`\p{Nd}{4}-\p{Nd}{2}-\p{Nd}{2}`;
const DATE_TOKEN = new RegExp(`^${ISO_DATE}$`, "u");
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const DAY = String.raw`\p{Nd}{1,2}`;
const YEAR = String.raw`\p{Nd}{4}`;
const YEAR_JOIN = String.raw`(?:\s*,\s*|\s+)`;
const TRAILING_DOCKET_REMARK = new RegExp(
  String.raw`[;,]\s*(?:(?<term>(?:${MONTH}\s+)?term${YEAR_JOIN}${YEAR})|(?<date>${ISO_DATE}|(?:filed\s+)?(?:${MONTH}\s+${DAY}${YEAR_JOIN}${YEAR}|${DAY}\s+${MONTH}\s+${YEAR})))$`,
  "iu",
);

const DOCKET_DESIGNATION = String.raw`(?:summary|conference|non[- ]argument|oral argument|argument|regular|special|expedited)\s+calendar`;
const TRAILING_DOCKET_DESIGNATION = new RegExp(
  String.raw`(?:[;,]\s*|(?<=\s))(?:(?<plain>${DOCKET_DESIGNATION})\.?|\(\s*(?<parenthetical>${DOCKET_DESIGNATION})\s*\)\.?)$`,
  "iu",
);

type Span = { start: number; end: number };

const PARENTHETICAL_QUALIFIER = /\([^()]*\)/gu;
const PARENTHETICAL_DOCKET_GROUP = new RegExp(
  String.raw`^\(\s*${US_DOCKET_PREFIX_SOURCE}`,
  "iu",
);

/** The spans of `value` within `range` between separators, empty ones dropped. */
const separatedSpans = (
  value: string,
  range: Span,
  level: "semicolon" | "item",
): Span[] => {
  const spans: Span[] = [];
  let start = range.start;
  const text = value.slice(range.start, range.end);
  const qualifiers = [...text.matchAll(PARENTHETICAL_QUALIFIER)]
    .filter((match) => !PARENTHETICAL_DOCKET_GROUP.test(match[0]))
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
  let qualifierIndex = 0;
  const pattern = level === "semicolon" ? SEMICOLON_SEPARATOR : ITEM_SEPARATOR;
  for (const match of text.matchAll(pattern)) {
    let qualifier = qualifiers.at(qualifierIndex);
    while (qualifier !== undefined && qualifier.end <= match.index) {
      qualifierIndex += 1;
      qualifier = qualifiers.at(qualifierIndex);
    }
    if (qualifier !== undefined && qualifier.start < match.index) {
      continue;
    }
    const separator = match[0];
    const index = range.start + match.index;
    GROUPING_COMMA.lastIndex = index;
    if (
      separator === "," &&
      (GROUPING_COMMA.test(value) || RANGE_START.test(value.slice(index + 1)))
    ) {
      continue;
    }
    if (value.slice(start, index).trim() !== "") {
      spans.push({ start, end: index });
    }
    start = index + separator.length;
  }
  if (value.slice(start, range.end).trim() !== "") {
    spans.push({ start, end: range.end });
  }
  return spans;
};

/**
 * The items of `value` within `range` at `separator`: a fragment without a
 * digit is a label and joins the next fragment, and a trailing one joins the
 * previous.
 */
const listItems = (
  value: string,
  range: Span,
  level: "semicolon" | "item",
): Span[] => {
  const items: Span[] = [];
  let labelStart: number | undefined;
  let labelEnd = range.start;
  for (const span of separatedSpans(value, range, level)) {
    const fragment = value.slice(span.start, span.end);
    if (!DIGIT.test(fragment)) {
      const previous = items.at(-1);
      if (
        level === "item" &&
        previous &&
        isMiscellaneousDocketLabel(fragment)
      ) {
        previous.end = span.end;
        continue;
      }
      labelStart ??= span.start;
      labelEnd = span.end;
      continue;
    }
    items.push({ start: labelStart ?? span.start, end: span.end });
    labelStart = undefined;
  }
  const last = items.at(-1);
  if (labelStart !== undefined) {
    if (last === undefined) {
      items.push({ start: labelStart, end: labelEnd });
    } else {
      last.end = labelEnd;
    }
  }
  return items;
};

/**
 * Splits an item at each whitespace-preceded repetition of its own leading
 * label (its leading run of non-digit characters) that a digit-bearing token
 * follows.
 */
const splitAtRepeatedLabel = (item: string): string[] => {
  const firstDigit = item.search(DIGIT);
  const label = firstDigit <= 0 ? "" : item.slice(0, firstDigit).trim();
  if (label === "") {
    return [item];
  }
  const labelEndsInLetter = LETTER_OR_MARK.test(label.at(-1) ?? "");
  const starts = [0];
  let from = 1;
  for (;;) {
    const at = item.indexOf(label, from);
    if (at === -1) {
      break;
    }
    from = at + 1;
    const after = item.slice(at + label.length);
    const token = after.trimStart().split(/\s/u, 1).at(0) ?? "";
    if (
      WHITESPACE.test(item.charAt(at - 1)) &&
      !(labelEndsInLetter && LETTER_OR_MARK.test(after.charAt(0))) &&
      !RANGE_END.test(item.slice(0, at)) &&
      DIGIT.test(token)
    ) {
      starts.push(at);
    }
  }
  return starts.map((start, index) =>
    item.slice(start, starts[index + 1] ?? item.length).trim(),
  );
};

/** A new label or two adjacent docket-shaped tokens delimit successive numbers. */
const splitAtDocketBoundaries = (item: string): string[] => {
  const starts = new Set([0]);
  for (const { index } of item.matchAll(INLINE_DOCKET_LABEL)) {
    const before = item.slice(0, index);
    if (DIGIT.test(before) && !RANGE_END.test(before)) {
      starts.add(index);
    }
  }
  let previousWasDocket = false;
  for (const { 0: token, index } of item.matchAll(/\S+/gu)) {
    const isDocket = COMPACT_DOCKET.test(token) && !DATE_TOKEN.test(token);
    if (previousWasDocket && isDocket) {
      starts.add(index);
    }
    previousWasDocket = isDocket;
  }
  const orderedStarts = [...starts].sort((left, right) => left - right);
  return orderedStarts.map((start, index) =>
    item.slice(start, orderedStarts[index + 1] ?? item.length).trim(),
  );
};

const COMPLETE_SLASH_DOCKET =
  /^(?<series>\p{L}{0,3}\p{Nd}{2,4})\p{Pd}\p{Nd}+$/u;

const slashDockets = (item: string): string[] => {
  const slashAt = item.indexOf("/");
  if (slashAt === -1) {
    return [item];
  }
  const left = item.slice(0, slashAt).trimEnd();
  const right = item.slice(slashAt + 1).trimStart();
  const leftNumber = readPrintedDocket(left).number;
  const leftSeries = COMPLETE_SLASH_DOCKET.exec(leftNumber)?.groups?.["series"];
  const rightNumber = readPrintedDocket(right).number;
  const rightSeries =
    COMPLETE_SLASH_DOCKET.exec(rightNumber)?.groups?.["series"];
  const shape = (series: string) =>
    series.replace(/\p{Nd}/gu, "0").replace(/\p{L}/gu, "L");
  return leftSeries !== undefined &&
    rightSeries !== undefined &&
    shape(leftSeries) === shape(rightSeries)
    ? [left, right]
    : [item];
};

export type DocketListItem = ReturnType<typeof readPrintedDocket>;

export type DocketRemark = {
  type: "term" | "date" | "designation";
  value: string;
};

/**
 * Read a printed docket list in source order. Grouping commas stay within a
 * number, and range connectors stay within their written range. Semicolons,
 * list commas, and list connectors separate numbers. Repeated labels and
 * adjacent docket-shaped tokens also supply a boundary. A term or date
 * suffix is kept separately from identifiers.
 */
export const readCaseNumberList = (
  value: string,
): {
  items: DocketListItem[];
  remarks: DocketRemark[];
} => {
  let docket = value.replaceAll(/&amp;/giu, "&").trim();
  const remarks: DocketRemark[] = [];
  for (;;) {
    const designation = TRAILING_DOCKET_DESIGNATION.exec(docket);
    const designationText =
      designation?.groups?.["plain"] ?? designation?.groups?.["parenthetical"];
    if (designation !== null && designationText !== undefined) {
      remarks.push({ type: "designation", value: designationText });
      docket = docket.slice(0, designation.index).trimEnd();
      continue;
    }
    const match = TRAILING_DOCKET_REMARK.exec(docket);
    if (match === null) {
      break;
    }
    const term = match.groups?.["term"];
    const date = match.groups?.["date"];
    if (term !== undefined) {
      remarks.push({ type: "term", value: term });
    } else if (date !== undefined) {
      remarks.push({ type: "date", value: date });
    } else {
      break;
    }
    docket = docket.slice(0, match.index).trimEnd();
  }
  const whole = { start: 0, end: docket.length };
  return {
    items: listItems(docket, whole, "semicolon").flatMap((group) =>
      listItems(docket, group, "item").flatMap(({ start, end }) =>
        splitAtDocketBoundaries(docket.slice(start, end).trim())
          .flatMap(splitAtRepeatedLabel)
          .flatMap(slashDockets)
          .map(readPrintedDocket),
      ),
    ),
    remarks: remarks.reverse(),
  };
};

export const docketIdentifierSpellings = ({
  items,
}: ReturnType<typeof readCaseNumberList>) =>
  items.flatMap(({ original, endpointNumbers }) => [
    original,
    ...(endpointNumbers ?? []),
  ]);

/** Same keys for publisher strings and docket lookups, without reconstructing labels. */
export const normalizeUsDocketKeys = (
  value: string,
  scope: "list" | "reference" = "list",
): string[] => {
  const { items } = readCaseNumberList(value);
  return [
    ...new Set(
      (scope === "reference" ? items.slice(0, 1) : items)
        .flatMap(({ key, endpointNumbers }) => [
          key,
          ...(endpointNumbers?.map(
            (endpoint) => readPrintedDocket(endpoint).key,
          ) ?? []),
        ])
        .filter((key) => key.length > 0),
    ),
  ];
};
