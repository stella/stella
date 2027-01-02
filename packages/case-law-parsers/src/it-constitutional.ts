import { panic, Result, TaggedError } from "better-result";
import {
  type Element,
  Node,
  parseXmlDocument,
  serializeToWellFormedString,
} from "slimdom";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { italianProvisionSpans } from "./it-provision-clauses";
import { ParseXmlError } from "./parse-xml-error";

const invalid = (message: string) =>
  Result.err(new ParseXmlError({ message, cause: undefined }));
const many = (parent: Element, name: string) =>
  parent.children.filter((child) => child.tagName === name);
const one = (parent: Element, name: string) => many(parent, name).at(0);
const textOf = (element: Element) => element.textContent ?? "";

const field = (parent: Element, name: string) => {
  const child = one(parent, name);
  if (!child) {
    return { status: "absent" } as const;
  }
  const text =
    name === "testo" && child.children.length
      ? bodyContent(child).runs.join("\n\n")
      : textOf(child);
  return text.trim() === ""
    ? ({ status: "empty", text } as const)
    : ({ status: "present", text } as const);
};

class InvalidItalianIdentity extends TaggedError("InvalidItalianIdentity")<{
  message: string;
}> {}
const invalidIdentity = (fieldName: string) =>
  Result.err(
    new InvalidItalianIdentity({
      message: `Invalid Italian identity field ${fieldName}`,
    }),
  );
const token = (parent: Element, name: string, pattern: RegExp) => {
  const value = field(parent, name);
  return value.status === "present" && pattern.test(value.text.trim())
    ? Result.ok(value.text.trim())
    : invalidIdentity(name);
};

export const ITALIAN_DECISION_TYPES = {
  S: "sentenza",
  O: "ordinanza",
} as const;
export const ITALIAN_HEADNOTES_STATE = {
  PRESENT: "present",
  PUBLISHER_STATES_NONE: "publisher-states-none",
} as const;
const isDecisionType = (
  type: string,
): type is keyof typeof ITALIAN_DECISION_TYPES =>
  Object.hasOwn(ITALIAN_DECISION_TYPES, type);
export const MASSIMA_NUMBER = /^\d{1,5}$/u;
const header = (head: Element) =>
  Result.gen(function* () {
    const year = yield* token(head, "anno_pronuncia", /^\d{4}$/u);
    if (year < "1956") {
      return invalidIdentity("anno_pronuncia");
    }
    const number = yield* token(head, "numero_pronuncia", /^[1-9]\d{0,3}$/u);
    const type = yield* token(head, "tipologia_pronuncia", /^[A-Z]$/u);
    if (!isDecisionType(type)) {
      return invalidIdentity("tipologia_pronuncia");
    }
    return Result.ok({
      year,
      number,
      type,
      decisionId: `${year}:${number}:${type}`,
      data_decisione: field(head, "data_decisione"),
      data_deposito: field(head, "data_deposito"),
    });
  });

const serialize = (node: Element) =>
  Result.try({
    try: () => serializeToWellFormedString(node),
    catch: (cause) =>
      new ParseXmlError({ message: "Invalid archive fragment", cause }),
  });

const BLOCK_NAMES = new Set([
  "p",
  "paragrafo",
  "paragraph",
  "li",
  "titolo",
  "collegio",
  "epigrafe",
  "testo",
  "fatto",
  "diritto",
  "dispositivo",
  "dissenso",
  "opinione",
]);
const isText = (node: Node) =>
  node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE;

const FIXED_WIDTH_LAST_YEAR = "2000";
const DEFAULT_USUAL_WIDTH = 70;
const MAX_FIXED_WIDTH = 100;
const MIN_WRAP_LINE_CHARS = 45;
const SHORT_LINE_RATIO = 0.78;
const SENTENCE_END_RATIO = 0.88;
const DEEP_INDENT = /^(?:[ ]{3,}|\t)/u;
const TWO_SPACE_INDENT = /^[ ]{2,}\S/u;
const CENTERED_OR_COLUMN_INDENT = /^[ ]{8,}\S/u;
const HYPHENATED_WORD_END = /\p{L}-$/u;
const SENTENCE_END = /[.?!;]$/u;
const CLAUSE_END = /[.;:?!]$/u;
const ABBREVIATION_LINE_END =
  /(?:^|[^\p{L}])(?:prof|dott|avv|on|sig|pres|artt?|nn?|reg|sentt?|ord|cost|cod|lett|cit|pag|pagg|sez|cap|tit|c\.c|c\.p|c\.p\.c|c\.p\.p|d\.p\.r|d\.lgs|d\.l|d\.m|r\.d|r\.d\.l|t\.u|t\.a\.r|u\.s\.l|u\.s\.a|l|v|es)\.+$/iu;
const INITIAL_LINE_END = /(?:^|\s)[A-Z]\.$/u;
const JOINED_SENTENCE_END = /[.;:?]$/u;
const STRUCTURAL_LINE_START =
  /^(?:(?:SENTENZA|ORDINANZA|Sentenza|Ordinanza)\s*$|(?:(?:Presidente|Giudic[ei]|Il\s+(?:Presidente|relatore|redattore|cancelliere|direttore\s+(?:della|di)\s+cancelleria))\s*:)|F\.to\b|Depositat[ao]\s+in\s+[Cc]ancelleria\b|Cos[ìi]\s+deciso\s+in\s+Roma\b|PER\s+QUESTI\s+MOTIVI\b|Ritenuto\s+in\s+fatto\b|RITENUTO\s+IN\s+FATTO\b|Considerato\s+in\s+diritto\b|CONSIDERATO\s+IN\s+DIRITTO\b|LA\s+CORTE\s+COSTITUZIONALE\b|REPUBBLICA\s+ITALIANA\b|IN\s+NOME\s+DEL\s+POPOLO\s+ITALIANO\b)/u;
const CLAUSE_LINE_START =
  /^(?:\d+(?:\.\d+)*(?:[.)°]|-(?:bis|ter|quater|quinquies|sexies|septies|octies|novies|decies)?[.)]?)(?:\s|-|$)|[a-z]\)\s|[IVXLCDM]+\.\s|§\s*|[-–—•]\s|(?:vist[oiae]|udit[oiae]|ritenuto|considerato|ordina|dichiara)\b)/iu;

const usualPrintedWidth = (lines: readonly string[]) => {
  const longLengths = lines
    .map((line) => line.trimEnd().length)
    .filter((length) => length >= MIN_WRAP_LINE_CHARS)
    .toSorted((a, b) => a - b);
  if (!longLengths.length) {
    return DEFAULT_USUAL_WIDTH;
  }
  return (
    longLengths.at(Math.floor((longLengths.length - 1) * 0.75)) ??
    DEFAULT_USUAL_WIDTH
  );
};

const isAbbreviationLineEnd = (prevTrimmedEnd: string) =>
  ABBREVIATION_LINE_END.test(prevTrimmedEnd) ||
  INITIAL_LINE_END.test(prevTrimmedEnd);

const shouldKeepFixedWidthBreak = ({
  prevPrinted,
  prevTrimmedEnd,
  line,
  nextTrimmedStart,
  shortLineCutoff,
  sentenceEndCutoff,
}: {
  prevPrinted: string;
  prevTrimmedEnd: string;
  line: string;
  nextTrimmedStart: string;
  shortLineCutoff: number;
  sentenceEndCutoff: number;
}) => {
  const prevIsAbbrev = isAbbreviationLineEnd(prevTrimmedEnd);
  const prevEndsSentence = SENTENCE_END.test(prevTrimmedEnd) && !prevIsAbbrev;
  const prevEndsClause = CLAUSE_END.test(prevTrimmedEnd) && !prevIsAbbrev;
  return (
    prevTrimmedEnd.trim().length === 0 ||
    nextTrimmedStart.trim().length === 0 ||
    (prevTrimmedEnd.length > MAX_FIXED_WIDTH && prevEndsClause) ||
    (CENTERED_OR_COLUMN_INDENT.test(prevPrinted) &&
      (prevTrimmedEnd.trim().length < shortLineCutoff || prevEndsSentence)) ||
    DEEP_INDENT.test(line) ||
    prevTrimmedEnd.length < shortLineCutoff ||
    prevTrimmedEnd.endsWith(":") ||
    (prevEndsSentence &&
      (prevTrimmedEnd.length < sentenceEndCutoff ||
        TWO_SPACE_INDENT.test(line))) ||
    STRUCTURAL_LINE_START.test(nextTrimmedStart) ||
    (prevEndsClause && CLAUSE_LINE_START.test(nextTrimmedStart))
  );
};

const unwrapFixedWidthRun = (run: string, decisionUsualWidth: number) => {
  const lines = run.split(/\r?\n/u);
  if (lines.length <= 1 || decisionUsualWidth > MAX_FIXED_WIDTH) {
    return {
      text: run,
      hyphenatedLineBreaks: 0,
      joinedSentenceEndBreaks: 0,
    };
  }
  const runUsualWidth = usualPrintedWidth(lines);
  if (runUsualWidth > MAX_FIXED_WIDTH) {
    return {
      text: run,
      hyphenatedLineBreaks: 0,
      joinedSentenceEndBreaks: 0,
    };
  }
  const shortLineCutoff = Math.max(
    MIN_WRAP_LINE_CHARS,
    Math.floor(decisionUsualWidth * SHORT_LINE_RATIO),
  );
  const sentenceEndCutoff = Math.max(
    shortLineCutoff,
    Math.floor(decisionUsualWidth * SENTENCE_END_RATIO),
  );
  const out: string[] = [lines[0] ?? ""];
  let hyphenatedLineBreaks = 0;
  let joinedSentenceEndBreaks = 0;
  for (let i = 1; i < lines.length; i++) {
    // Inspect the last PRINTED line, never the already-joined paragraph text.
    const prevPrinted = lines[i - 1] ?? "";
    const line = lines[i] ?? "";
    const prevTrimmedEnd = prevPrinted.trimEnd();
    const nextTrimmedStart = line.trimStart();
    if (HYPHENATED_WORD_END.test(prevTrimmedEnd) && nextTrimmedStart.length) {
      hyphenatedLineBreaks++;
      out.push(line);
      continue;
    }
    // Deep indentation protects a line from joining to the one before it; it
    // keeps the break after itself only when the line is short (centered
    // heading or right-column signature) or ends a sentence. Already-unwrapped
    // lines over 100 chars keep their break only when they end a clause.
    if (
      shouldKeepFixedWidthBreak({
        prevPrinted,
        prevTrimmedEnd,
        line,
        nextTrimmedStart,
        shortLineCutoff,
        sentenceEndCutoff,
      })
    ) {
      out.push(line);
    } else {
      if (JOINED_SENTENCE_END.test(prevTrimmedEnd)) {
        joinedSentenceEndBreaks++;
      }
      out[out.length - 1] =
        `${(out.at(-1) ?? "").trimEnd()} ${nextTrimmedStart}`;
    }
  }
  return {
    text: out.join("\n"),
    hyphenatedLineBreaks,
    joinedSentenceEndBreaks,
  };
};

type ItalianRunOrigin =
  | "collegio-title"
  | "collegio"
  | "epigrafe-title"
  | "epigrafe"
  | "fatto"
  | "diritto"
  | "testo"
  | "dispositivo";

export type ItalianStructuredBlock =
  | {
      kind: "heading";
      level: 1 | 2;
      role: "decision-title" | "section-heading";
      text: string;
    }
  | {
      kind: "paragraph";
      role?:
        | "opening-formula"
        | "panel"
        | "intro"
        | "history"
        | "argumentation"
        | "holding"
        | "closing"
        | "signature"
        | undefined;
      pointNumber?: string | undefined;
      /** One-based printed occurrence when the number recurs within the part. */
      printedOccurrence?: number;
      listDepth?: 1 | 2 | 3 | 4 | undefined;
      text: string;
    };

const OPENING_FORMULA_LINE = /^ha\s+pronunciato\s+la\s+seguente$/iu;
const STANDALONE_FATTO_HEADING =
  /^(?:Ritenuto(?:(?:\s*,\s*|\s+)in\s+fatto)?|Rilevato(?:\s*,\s*|\s+)in\s+fatto|Cenn[io]\s+del\s+fatto)\s*[:.;]?$/iu;
const STANDALONE_DIRITTO_HEADING =
  /^Considerato(?:(?:\s*,\s*|\s+)in\s+diritto)?\s*[:.;]?$/iu;
const STANDALONE_EXPLICIT_BODY_HEADING =
  /^(?:(?:Ritenuto|Rilevato)(?:\s*,\s*|\s+)in\s+fatto|Considerato(?:\s*,\s*|\s+)in\s+diritto|Cenn[io]\s+del\s+fatto)\s*[:.;]?$/iu;
const STANDALONE_PER_QUESTI_MOTIVI = /^per\s+questi\s+motivi\s*[:.;]?$/iu;
const STANDALONE_PQM_HEADING =
  /^(?:per\s+questi\s+motivi|P\.?\s*Q\.?\s*M\.?)\s*[:.;]?$/iu;
const STANDALONE_DISPOSITIVO_HEADING =
  /^(?:per\s+questi\s+motivi|la\s+corte\s+costituzionale)\s*[:.;]?$/iu;
const STANDALONE_ALLEGATO_HEADING = /^Allegato\s*[:.;]?$/iu;
const ALLEGATO_START =
  /^(?:Allegato(?:\b|Ordinanza\b)|Ordinanza\s+(?:letta|emessa)\s+all['’]udienza\b)/iu;
const STANDALONE_ORDINANZA_TITLE = /^ORDINANZA\s*[:.;]?$/u;
const ORDER_FATTO_START =
  /^Ritenuto(?:(?:\s*[:,-]\s*|\s+)che\b|(?:\s*,\s*|\s+)in\s+fatto\b|\s*[:.;]?$)/iu;
const ORDER_DIRITTO_START =
  /^Considerato(?:(?:\s*[:,-]\s*|\s+)che\b|(?:\s*,\s*|\s+)in\s+diritto\b|\s*[:.;]?$)/iu;
const ANY_RITENUTO_START = /^Ritenut[oaei]\b/iu;
const ANY_CONSIDERATO_START = /^Considerat[oaei]\b/iu;
const ANY_RILEVATO_START = /^Rilevat[oaei]\b/iu;
const INLINE_FATTO_START = /^Ritenuto(?:\s*,\s*|\s+)in\s+fatto\b/iu;
const INLINE_DIRITTO_START = /^Considerato(?:\s*,\s*|\s+)in\s+diritto\b/iu;
const TRAILING_DIRITTO_HEADING =
  /Considerato(?:\s*,\s*|\s+)in\s+diritto\s*[:.;]?$/iu;
const PREV_LINE_END_MARK = /[.;:!?»"”\])]$/u;
const DASH_TOP_POINT_PREFIX =
  /^(\d{1,3})\.[ \t\u00a0]*(?:[-–\u2014\u2012]|&#8210;)[ \t\u00a0]*(?=\S)/u;
const LOWERCASE_AFTER_DASH =
  /^\d{1,3}(?:\.[ \t\u00a0]*\d{1,3})*\.?[ \t\u00a0]*(?:[-–\u2014\u2012]|&#8210;)[ \t\u00a0]*[a-zà-öø-ÿ]/u;
const CLOSING_LINE_START =
  /^(?:\\[ \t]+)?(?:Cos(?:[ìíi';"]|i['’`]|l['’]|¨¬)|Casi['’]?)(?:,[ \t]+|[ \t]+)d[eo]ciso\b/iu;
const INLINE_CLOSING_FORMULA =
  /\bCos[ìíi][ \t]+d[eo]ciso[ \t]+in[ \t]+Roma\b/iu;
const POST_SIGNATURE_NOTICE_START = /^(?:Avvertenza[ \t]*:|[-_*]{3,}[ \t]*$)/iu;
const TRAILING_FTO_MARK = /F\.to\s*:?$/iu;
const SIGNATURE_LINE_START =
  /^(?:F\.to\b|Depositat[ao]\s+in\s+[Cc]ancelleria\b|(?:Il\s+)?(?:Presidente|Redattore|Relatore|Cancelliere|Direttore\s+(?:della|di)\s+cancelleria)\s*:)/iu;
const DASH_POINT_DOT =
  /^([1-9]\d?(?:\.[ \t\u00a0]*[1-9]\d?)*)\.[ \t\u00a0]*(?:[-–\u2014\u2012]|&#8210;)[ \t\u00a0]*(?=\S)/u;
const DASH_SUBPOINT_NODOT =
  /^([1-9]\d?(?:\.[ \t\u00a0]*[1-9]\d?)+)[ \t\u00a0]+(?:[-–\u2014\u2012]|&#8210;)[ \t\u00a0]*(?=\S)/u;
const BROKEN_DASH_PAREN =
  /^([1-9]\d?(?:\.[ \t\u00a0]*[1-9]\d?)*)\.[ \t\u00a0]*\([ \t\u00a0]+(?=[A-ZÀ-ÖØ-Þ«"“'‘])/u;
const BROKEN_DASH_ENTITY =
  /^([1-9]\d?(?:\.[ \t\u00a0]*[1-9]\d?)*)\.[ \t\u00a0]*(?:&#9472;|¨D)[ \t\u00a0]*(?=\S)/u;
const BROKEN_DASH_DOCKET =
  /^([1-9]\d?(?:\.[ \t\u00a0]*[1-9]\d?)*)\.[ \t\u00a0]*\((?:Reg\.|R\.\s*(?:ric|ord|confl)\.)[^)]+\)[ \t\u00a0]*(?:[-–\u2014][ \t\u00a0]*)?(?=\S)/iu;
const SPACE_POINT_PREFIX =
  /^([1-9]\d?(?:\.[ \t\u00a0]*[1-9]\d?)*)\.[ \t\u00a0]+(?=[A-ZÀ-ÖØ-Þ])/u;
const OPENING_QUOTE_CHAR = /^[«"“'‘]/u;

const normalizePointNumber = (raw: string): string =>
  raw.replace(/[ \t\u00a0]+/gu, "");

const matchDashPoint = (trimmed: string): string | null => {
  const m = DASH_POINT_DOT.exec(trimmed) ?? DASH_SUBPOINT_NODOT.exec(trimmed);
  return m?.[1] ? normalizePointNumber(m[1]) : null;
};

const matchBrokenDashPoint = (trimmed: string): string | null => {
  const m =
    BROKEN_DASH_PAREN.exec(trimmed) ??
    BROKEN_DASH_ENTITY.exec(trimmed) ??
    BROKEN_DASH_DOCKET.exec(trimmed);
  return m?.[1] ? normalizePointNumber(m[1]) : null;
};

const matchSpacePoint = (trimmed: string): string | null => {
  const m = SPACE_POINT_PREFIX.exec(trimmed);
  return m?.[1] ? normalizePointNumber(m[1]) : null;
};

const closesPriorQuote = (trimmed: string): boolean => {
  const firstOpenGuil = trimmed.indexOf("«");
  const firstCloseGuil = trimmed.indexOf("»");
  if (
    firstCloseGuil !== -1 &&
    (firstOpenGuil === -1 || firstCloseGuil < firstOpenGuil)
  ) {
    return true;
  }
  const firstOpenCurly = trimmed.indexOf("“");
  const firstCloseCurly = trimmed.indexOf("”");
  if (
    firstCloseCurly !== -1 &&
    (firstOpenCurly === -1 || firstCloseCurly < firstOpenCurly)
  ) {
    return true;
  }
  let straightCount = 0;
  for (const ch of trimmed) {
    if (ch === '"') {
      straightCount++;
    }
  }
  return straightCount % 2 === 1 && !trimmed.startsWith('"');
};

const topPointNumber = (pointNumber: string): number => {
  const dot = pointNumber.indexOf(".");
  return parseIntegerToken(
    dot === -1 ? pointNumber : pointNumber.slice(0, dot),
  ).unwrapOr(0);
};

const pointDepth = (pointNumber: string): 1 | 2 | 3 | 4 => {
  let dots = 0;
  for (const char of pointNumber) {
    if (char === ".") {
      dots++;
    }
  }
  if (dots === 0) {
    return 1;
  }
  if (dots === 1) {
    return 2;
  }
  if (dots === 2) {
    return 3;
  }
  return 4;
};

type QuoteState = { guillemet: number; curly: number; straight: boolean };

const emptyQuotes = (): QuoteState => ({
  guillemet: 0,
  curly: 0,
  straight: false,
});

const updateQuoteDepth = (text: string, current: QuoteState): QuoteState => {
  let { guillemet, curly, straight } = current;
  for (const char of text) {
    if (char === "«") {
      guillemet++;
    } else if (char === "»") {
      guillemet = Math.max(0, guillemet - 1);
    } else if (char === "“") {
      curly++;
    } else if (char === "”") {
      curly = Math.max(0, curly - 1);
    } else if (char === '"') {
      straight = !straight;
    }
  }
  return { guillemet, curly, straight };
};

type OrderSplitMarkers = {
  firstFattoIdx: number;
  firstAnyRitenutoIdx: number;
  lastAnyRitenutoIdx: number;
  firstDirittoIdx: number;
  firstAnyConsideratoIdx: number;
  firstAnyRilevatoIdx: number;
};

const recordOrderSplitMarker = (
  markers: OrderSplitMarkers,
  bodyIndex: number,
  trimmed: string,
) => {
  if (ANY_RITENUTO_START.test(trimmed)) {
    if (markers.firstAnyRitenutoIdx === -1) {
      markers.firstAnyRitenutoIdx = bodyIndex;
    }
    markers.lastAnyRitenutoIdx = bodyIndex;
    if (ORDER_FATTO_START.test(trimmed) && markers.firstFattoIdx === -1) {
      markers.firstFattoIdx = bodyIndex;
    }
  } else if (ANY_CONSIDERATO_START.test(trimmed)) {
    if (markers.firstAnyConsideratoIdx === -1) {
      markers.firstAnyConsideratoIdx = bodyIndex;
    }
    if (ORDER_DIRITTO_START.test(trimmed) && markers.firstDirittoIdx === -1) {
      markers.firstDirittoIdx = bodyIndex;
    }
  } else if (
    ANY_RILEVATO_START.test(trimmed) &&
    markers.firstAnyRilevatoIdx === -1
  ) {
    markers.firstAnyRilevatoIdx = bodyIndex;
  }
};

const findUnambiguousOrderSplit = (
  taggedRuns: readonly { text: string; origin: ItalianRunOrigin }[],
): { fattoStart: number; dirittoStart: number } | null => {
  if (
    taggedRuns.some(
      ({ origin, text }) =>
        (origin === "fatto" || origin === "diritto") && text.trim().length > 0,
    )
  ) {
    return null;
  }
  const hasDispositivoRun = taggedRuns.some(
    ({ origin, text }) => origin === "dispositivo" && text.trim().length > 0,
  );
  let bodyIndex = 0;
  const markers: OrderSplitMarkers = {
    firstFattoIdx: -1,
    firstAnyRitenutoIdx: -1,
    lastAnyRitenutoIdx: -1,
    firstDirittoIdx: -1,
    firstAnyConsideratoIdx: -1,
    firstAnyRilevatoIdx: -1,
  };
  let lastOrigin: ItalianRunOrigin | undefined;
  let prevTrimmed = "";
  let quotes = emptyQuotes();

  for (const { text: runText, origin } of taggedRuns) {
    if (origin !== lastOrigin) {
      quotes = emptyQuotes();
      lastOrigin = origin;
    }
    if (origin !== "epigrafe" && origin !== "testo") {
      continue;
    }
    for (const rawLine of runText.split(/\r?\n/u)) {
      const trimmed = rawLine.trim();
      if (!trimmed.length) {
        continue;
      }
      if (!hasDispositivoRun && STANDALONE_PER_QUESTI_MOTIVI.test(trimmed)) {
        break;
      }
      if (origin === "epigrafe" && OPENING_FORMULA_LINE.test(trimmed)) {
        prevTrimmed = trimmed;
        continue;
      }
      const prevEndedParagraph =
        bodyIndex === 0 || PREV_LINE_END_MARK.test(prevTrimmed);
      let unquoted =
        isUnquotedState(quotes) && !OPENING_QUOTE_CHAR.test(trimmed);
      if (
        !unquoted &&
        !OPENING_QUOTE_CHAR.test(trimmed) &&
        prevEndedParagraph &&
        markers.firstFattoIdx !== -1 &&
        ORDER_DIRITTO_START.test(trimmed) &&
        !closesPriorQuote(trimmed)
      ) {
        quotes = emptyQuotes();
        unquoted = true;
      }
      if (unquoted && prevEndedParagraph) {
        recordOrderSplitMarker(markers, bodyIndex, trimmed);
      }
      quotes = updateQuoteDepth(trimmed, quotes);
      prevTrimmed = trimmed;
      bodyIndex++;
    }
  }

  if (
    markers.firstFattoIdx !== -1 &&
    markers.firstDirittoIdx !== -1 &&
    markers.firstFattoIdx < markers.firstDirittoIdx &&
    markers.firstAnyRitenutoIdx === markers.firstFattoIdx &&
    markers.lastAnyRitenutoIdx < markers.firstDirittoIdx &&
    markers.firstAnyConsideratoIdx === markers.firstDirittoIdx &&
    (markers.firstAnyRilevatoIdx === -1 ||
      markers.firstAnyRilevatoIdx > markers.firstDirittoIdx)
  ) {
    return {
      fattoStart: markers.firstFattoIdx,
      dirittoStart: markers.firstDirittoIdx,
    };
  }
  return null;
};

type DispositivoState = "holding" | "post-closing" | "signature" | "attachment";

const pushDispositivoLine = (
  blocks: InternalBlock[],
  state: DispositivoState,
  rawLine: string,
  trimmed: string,
): DispositivoState => {
  if (STANDALONE_PQM_HEADING.test(trimmed)) {
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return "holding";
  }
  if (STANDALONE_DISPOSITIVO_HEADING.test(trimmed)) {
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return state === "attachment" ? "attachment" : "holding";
  }
  if (STANDALONE_ALLEGATO_HEADING.test(trimmed)) {
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return "attachment";
  }
  if (ALLEGATO_START.test(trimmed)) {
    blocks.push({
      kind: "paragraph",
      role: undefined,
      text: rawLine,
    });
    return "attachment";
  }
  if (CLOSING_LINE_START.test(trimmed)) {
    blocks.push({ kind: "paragraph", role: "closing", text: rawLine });
    return TRAILING_FTO_MARK.test(trimmed) ? "signature" : "post-closing";
  }
  if (
    (state === "signature" || state === "post-closing") &&
    POST_SIGNATURE_NOTICE_START.test(trimmed)
  ) {
    blocks.push({ kind: "paragraph", role: undefined, text: rawLine });
    return "post-closing";
  }
  if (SIGNATURE_LINE_START.test(trimmed)) {
    blocks.push({ kind: "paragraph", role: "signature", text: rawLine });
    return "signature";
  }
  if (state === "attachment") {
    if (STANDALONE_ORDINANZA_TITLE.test(trimmed)) {
      blocks.push({
        kind: "heading",
        level: 2,
        role: "section-heading",
        text: rawLine,
      });
      return "attachment";
    }
    blocks.push({ kind: "paragraph", role: undefined, text: rawLine });
    return "attachment";
  }
  if (state === "post-closing") {
    blocks.push({ kind: "paragraph", role: undefined, text: rawLine });
    return "post-closing";
  }
  blocks.push({
    kind: "paragraph",
    role: state,
    text: rawLine,
  });
  if (state === "holding" && INLINE_CLOSING_FORMULA.test(trimmed)) {
    return TRAILING_FTO_MARK.test(trimmed) ? "signature" : "post-closing";
  }
  return state;
};

type InternalBlock =
  | Extract<ItalianStructuredBlock, { kind: "heading" }>
  | (Extract<ItalianStructuredBlock, { kind: "paragraph" }> & {
      pointStyle?: "dash" | "space" | undefined;
    });

type BodyTracker = {
  quotes: QuoteState;
  activePart: "history" | "argumentation" | undefined;
  maxTopDashPoint: number;
  maxTopPoint: number;
  prevEndedSentence: boolean;
  partDoubtful: boolean;
  pointDoubtful: boolean;
  hasDirittoMarker: boolean;
  hasXmlBodySections: boolean;
};

const resetBodyTracker = (
  tracker: BodyTracker,
  part: "history" | "argumentation" | undefined,
) => {
  tracker.activePart = part;
  tracker.maxTopDashPoint = 0;
  tracker.maxTopPoint = 0;
  tracker.prevEndedSentence = true;
  tracker.partDoubtful = false;
  tracker.pointDoubtful = false;
  tracker.quotes = emptyQuotes();
};

const updatePartProgress = ({
  tracker,
  role,
  trimmed,
  dashPoint,
}: {
  tracker: BodyTracker;
  role: "history" | "argumentation";
  trimmed: string;
  dashPoint: string | null;
}) => {
  const dashTopMatch = DASH_TOP_POINT_PREFIX.exec(trimmed);
  if (dashTopMatch?.[1]) {
    const topNum = parseIntegerToken(dashTopMatch[1]).unwrapOr(0);
    const unexplainedRestart =
      topNum === 1 &&
      (tracker.maxTopDashPoint >= 2 ||
        (tracker.maxTopDashPoint === 1 &&
          role === "history" &&
          !tracker.hasDirittoMarker));
    if (unexplainedRestart) {
      if (tracker.hasDirittoMarker || role === "argumentation") {
        tracker.pointDoubtful = true;
      } else {
        tracker.partDoubtful = true;
      }
    } else if (topNum > tracker.maxTopDashPoint) {
      tracker.maxTopDashPoint = topNum;
    }
    return;
  }
  if (dashPoint !== null) {
    const topNum = topPointNumber(dashPoint);
    if (topNum > tracker.maxTopDashPoint) {
      tracker.maxTopDashPoint = topNum;
    }
  }
};

const isUnquotedState = (quotes: QuoteState): boolean =>
  quotes.guillemet === 0 && quotes.curly === 0 && !quotes.straight;

const markTrailingDirittoHeadingIfUnquoted = (
  tracker: BodyTracker,
  effectiveRole: "intro" | "history" | "argumentation" | undefined,
  trimmed: string,
) => {
  if (effectiveRole !== "history" || tracker.hasDirittoMarker) {
    return;
  }
  const trailingMatch = TRAILING_DIRITTO_HEADING.exec(trimmed);
  if (!trailingMatch) {
    return;
  }
  const quotesAtHeading = updateQuoteDepth(
    trimmed.slice(0, trailingMatch.index),
    emptyQuotes(),
  );
  if (isUnquotedState(quotesAtHeading)) {
    tracker.partDoubtful = true;
  }
};

const pushTrackedBodyParagraph = ({
  blocks,
  tracker,
  role,
  rawLine,
  trimmed,
}: {
  blocks: InternalBlock[];
  tracker: BodyTracker;
  role: "intro" | "history" | "argumentation" | undefined;
  rawLine: string;
  trimmed: string;
}) => {
  const startsQuoted = OPENING_QUOTE_CHAR.test(trimmed);
  const unquoted = isUnquotedState(tracker.quotes) && !startsQuoted;
  let effectiveRole = role;
  const isDashContinuation =
    !tracker.prevEndedSentence && LOWERCASE_AFTER_DASH.test(trimmed);
  const dashPoint =
    !startsQuoted && !isDashContinuation ? matchDashPoint(trimmed) : null;

  if (role === "history" || role === "argumentation") {
    if (role !== tracker.activePart) {
      tracker.activePart = role;
      tracker.maxTopDashPoint = 0;
      tracker.maxTopPoint = 0;
      tracker.prevEndedSentence = true;
      tracker.partDoubtful = false;
      tracker.pointDoubtful = false;
    }
    if (unquoted && !tracker.partDoubtful && !tracker.pointDoubtful) {
      updatePartProgress({ tracker, role, trimmed, dashPoint });
    }
    if (tracker.partDoubtful) {
      effectiveRole = undefined;
    }
  }

  blocks.push({
    kind: "paragraph",
    role: effectiveRole,
    text: rawLine,
  });
  markTrailingDirittoHeadingIfUnquoted(tracker, effectiveRole, trimmed);
  tracker.quotes = updateQuoteDepth(trimmed, tracker.quotes);
  tracker.prevEndedSentence = PREV_LINE_END_MARK.test(trimmed);
};

const LIST_INTRO_END =
  /(?:seguenti\s+conseguenze|informazioni|quanto\s+segue)\s*:$/iu;
const COURT_COLON_LEAD_RE =
  /\b(?:Ritenuto|Considerato|Rilevato|Osservato|Premesso)\s+che\s*:$/iu;
const STATUTE_CONTEXT_RE =
  /\b(?:art(?:icolo|\.)|comma|commi|testo|recita|dispone|prevede|stabilisce)\b/iu;
const STATUTE_SELF_REF_RE =
  /\b(?:di\s+cui\s+al\s+comma|del\s+presente\s+(?:articolo|comma)|sono\s+abrogati|è\s+sostituit[ao]\s+dall[ao]\s+seguente)\b/iu;
const SHORT_COURT_FORMULA_RE =
  /^(?:La\s+questione|Le\s+questioni|Il\s+ricorso|I\s+ricorsi)\b/iu;

type PointCandidateKind = "dash" | "broken-dash" | "space-sub" | "space-top";

type ScoredCandidate = {
  blockIndex: number;
  pointNumber: string;
  tuple: readonly number[];
  kind: PointCandidateKind;
  score: number;
};

const parsePointTuple = (pointNumber: string): readonly number[] =>
  pointNumber.split(".").map((part) => parseIntegerToken(part).unwrapOr(0));

const compareTuples = (a: readonly number[], b: readonly number[]): number => {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return a.length - b.length;
};

const transitionBonus = (
  prev: readonly number[],
  curr: readonly number[],
  currKind: PointCandidateKind,
): number | null => {
  const cmp = compareTuples(curr, prev);
  if (cmp < 0) {
    return null;
  }
  if (cmp === 0) {
    return currKind === "dash" || currKind === "broken-dash" ? 1 : null;
  }
  const p0 = prev[0] ?? 0;
  const c0 = curr[0] ?? 0;
  // Exact next top-level point (e.g. 1 -> 2, 1.3 -> 2, 2.1.2 -> 3)
  if (curr.length === 1 && c0 === p0 + 1) {
    return 5;
  }
  // Exact first child sub-point (e.g. 2 -> 2.1, 3.1 -> 3.1.1)
  if (
    curr.length === prev.length + 1 &&
    prev.every((v, idx) => curr[idx] === v) &&
    curr[curr.length - 1] === 1
  ) {
    return 5;
  }
  // Exact sibling or ancestor-pop increment (e.g. 2.1 -> 2.2, 2.1.3 -> 2.2)
  if (curr.length <= prev.length && curr.length >= 2) {
    const prefixMatch = curr
      .slice(0, -1)
      .every((v, idx) => (prev[idx] ?? 0) === v);
    const lastPrev = prev[curr.length - 1] ?? 0;
    const lastCurr = curr[curr.length - 1] ?? 0;
    if (prefixMatch && lastCurr === lastPrev + 1) {
      return 5;
    }
    if (prefixMatch && lastCurr === lastPrev + 2) {
      return -1;
    }
  }
  // Allow rare skip-by-1 at top level (e.g. 1 -> 3) or opening child at .2
  if (curr.length === 1 && c0 === p0 + 2) {
    return -1;
  }
  if (
    curr.length === prev.length + 1 &&
    prev.every((v, idx) => curr[idx] === v) &&
    curr[curr.length - 1] === 2
  ) {
    return -1;
  }
  // Allow jump from e.g. 2 -> 2.1.1 or 1.2 -> 2.1
  if (curr.length >= 2 && c0 === p0 + 1 && curr[curr.length - 1] === 1) {
    return 1;
  }
  // Allow rare larger forward jump (e.g. missing numbers in original XML, such as 1993:243:S 1 -> 7)
  if (c0 >= p0 && c0 <= p0 + 6) {
    return -2;
  }
  return null;
};

const startBonus = (
  tuple: readonly number[],
  expectedContinuationTop = 0,
  kind: PointCandidateKind = "space-top",
): number | null => {
  const first = tuple[0] ?? 0;
  if (first === 1 && (tuple.length === 1 || tuple[1] === 1)) {
    return 5;
  }
  if (
    expectedContinuationTop > 0 &&
    first === expectedContinuationTop + 1 &&
    (tuple.length === 1 || tuple[1] === 1)
  ) {
    return 5;
  }
  if (first === 2 && tuple.length === 1) {
    return 1;
  }
  if (first >= 3 && first <= 5 && tuple.length === 1) {
    return -4;
  }
  if (kind === "dash" || kind === "broken-dash") {
    return -4;
  }
  return null;
};

const classifyCandidate = (
  trimmed: string,
  prevEndedSentence: boolean,
): {
  pointNumber: string;
  kind: PointCandidateKind;
  lowercaseAfterDash: boolean;
} | null => {
  if (OPENING_QUOTE_CHAR.test(trimmed)) {
    return null;
  }
  const lowercaseAfterDash = LOWERCASE_AFTER_DASH.test(trimmed);
  if (lowercaseAfterDash && !prevEndedSentence) {
    return null;
  }
  const dash = matchDashPoint(trimmed);
  if (dash !== null) {
    return { pointNumber: dash, kind: "dash", lowercaseAfterDash };
  }
  const broken = matchBrokenDashPoint(trimmed);
  if (broken !== null) {
    return { pointNumber: broken, kind: "broken-dash", lowercaseAfterDash };
  }
  const space = matchSpacePoint(trimmed);
  if (space !== null) {
    return {
      pointNumber: space,
      kind: space.includes(".") ? "space-sub" : "space-top",
      lowercaseAfterDash: false,
    };
  }
  return null;
};

const computeOptimalPredecessors = (
  candidates: readonly ScoredCandidate[],
  expectedContinuationTop: number,
): { bestEnds: number[]; dpPrevs: number[][] } => {
  const n = candidates.length;
  const dpScore = Array.from({ length: n }, () => Number.NEGATIVE_INFINITY);
  const dpPrevs: number[][] = Array.from({ length: n }, () => []);

  for (let i = 0; i < n; i++) {
    const curr = candidates[i];
    if (!curr) {
      continue;
    }
    const sb = startBonus(curr.tuple, expectedContinuationTop, curr.kind);
    if (sb !== null) {
      dpScore[i] = curr.score + sb;
      dpPrevs[i] = [-1];
    }
    for (let j = 0; j < i; j++) {
      const prevScore = dpScore[j] ?? Number.NEGATIVE_INFINITY;
      const prevCand = candidates[j];
      if (!prevCand || !Number.isFinite(prevScore)) {
        continue;
      }
      const tb = transitionBonus(prevCand.tuple, curr.tuple, curr.kind);
      if (tb === null) {
        continue;
      }
      const nextScore = prevScore + curr.score + tb;
      const curBest = dpScore[i] ?? Number.NEGATIVE_INFINITY;
      if (nextScore > curBest) {
        dpScore[i] = nextScore;
        dpPrevs[i] = [j];
      } else if (nextScore === curBest && Number.isFinite(curBest)) {
        dpPrevs[i]?.push(j);
      }
    }
  }

  let bestScore = 0;
  let bestEnds: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = dpScore[i] ?? Number.NEGATIVE_INFINITY;
    if (s > bestScore) {
      bestScore = s;
      bestEnds = [i];
    } else if (s === bestScore && bestScore > 0) {
      bestEnds.push(i);
    }
  }
  return { bestEnds, dpPrevs };
};

const collectReachableNodes = (
  bestEnds: readonly number[],
  dpPrevs: readonly (readonly number[])[],
): number[] => {
  const reachable = new Set<number>();
  const stack = [...bestEnds];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined || cur === -1 || reachable.has(cur)) {
      continue;
    }
    reachable.add(cur);
    for (const p of dpPrevs[cur] ?? []) {
      if (p !== -1) {
        stack.push(p);
      }
    }
  }
  return [...reachable].toSorted((a, b) => a - b);
};

const selectBestSequence = (
  candidates: readonly ScoredCandidate[],
  expectedContinuationTop = 0,
): Map<number, string> => {
  if (candidates.length === 0) {
    return new Map();
  }
  const { bestEnds, dpPrevs } = computeOptimalPredecessors(
    candidates,
    expectedContinuationTop,
  );
  if (bestEnds.length === 0) {
    return new Map();
  }

  const sortedNodes = collectReachableNodes(bestEnds, dpPrevs);
  const waysTo = new Map<number, bigint>();
  for (const node of sortedNodes) {
    let w = 0n;
    for (const p of dpPrevs[node] ?? []) {
      w += p === -1 ? 1n : (waysTo.get(p) ?? 0n);
    }
    waysTo.set(node, w);
  }
  const totalPaths = bestEnds.reduce(
    (acc, e) => acc + (waysTo.get(e) ?? 0n),
    0n,
  );
  const waysFrom = new Map<number, bigint>();
  for (const e of bestEnds) {
    waysFrom.set(e, 1n);
  }
  for (const node of sortedNodes.toReversed()) {
    const w = waysFrom.get(node) ?? 0n;
    for (const p of dpPrevs[node] ?? []) {
      if (p !== -1) {
        waysFrom.set(p, (waysFrom.get(p) ?? 0n) + w);
      }
    }
  }

  const chosen = new Map<number, string>();
  for (const node of sortedNodes) {
    if ((waysTo.get(node) ?? 0n) * (waysFrom.get(node) ?? 0n) === totalPaths) {
      const cand = candidates[node];
      if (cand) {
        chosen.set(cand.blockIndex, cand.pointNumber);
      }
    }
  }
  return chosen;
};

type RawPointCandidate = {
  blockIndex: number;
  role: "history" | "argumentation";
  pointNumber: string;
  kind: PointCandidateKind;
  lowercaseAfterDash: boolean;
  trimmed: string;
  prevTrimmed: string;
  openQuote: boolean;
};

const baseScoreForCandidate = (
  c: RawPointCandidate,
  hasPartDashStyle: boolean,
  dashNumbers: ReadonlySet<string>,
): number => {
  if (c.kind === "dash") {
    return 6;
  }
  if (c.kind === "broken-dash") {
    return 5;
  }
  if (c.kind === "space-sub") {
    return 4;
  }
  if (!hasPartDashStyle) {
    return 5;
  }
  const fillsGapUnquoted =
    !dashNumbers.has(c.pointNumber) &&
    !(c.prevTrimmed.length > 1 && c.prevTrimmed.endsWith(":")) &&
    !(c.openQuote && closesPriorQuote(c.trimmed));
  return fillsGapUnquoted ? 5 : -10;
};

const scoreSingleCandidate = (
  c: RawPointCandidate,
  hasPartDashStyle: boolean,
  dashNumbers: ReadonlySet<string>,
): number => {
  let score = baseScoreForCandidate(c, hasPartDashStyle, dashNumbers);
  if (c.openQuote) {
    score -= 3;
    if (closesPriorQuote(c.trimmed)) {
      score -= 5;
    }
    if (c.prevTrimmed.endsWith(":")) {
      score -= 3;
    }
  }
  if (c.prevTrimmed.length > 1 && c.prevTrimmed.endsWith(":")) {
    score -= 3;
  } else if (
    c.kind === "space-top" &&
    c.openQuote &&
    STATUTE_CONTEXT_RE.test(c.prevTrimmed)
  ) {
    score -= 1;
  }
  if (c.trimmed.length >= 80) {
    score += 1;
  } else if (
    c.trimmed.length < 35 &&
    !SHORT_COURT_FORMULA_RE.test(
      c.trimmed.replace(
        /^\d+(?:\.\d+)*\.?\s*(?:[-–\u2014\u2012(]|&#8210;|&#9472;|¨D)?\s*/u,
        "",
      ),
    )
  ) {
    score -= 2;
  }
  return score;
};

// A stray opening sign in a damaged transcription is not enough to
// discard the rest of the judgment. Look for its matching close in the
// same part, including across paragraphs and nested quotations.
const closingGuillemets = (blocks: readonly InternalBlock[]) => {
  const closers = new Set<number>();
  let depth = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (
      !block ||
      block.kind !== "paragraph" ||
      (block.role !== "history" && block.role !== "argumentation")
    ) {
      depth = 0;
      continue;
    }
    if (block.role !== blocks[i + 1]?.role) {
      depth = 0;
    }
    for (let j = block.text.length - 1; j >= 0; j--) {
      if (block.text[j] === "»") {
        depth++;
      }
      if (block.text[j] === "«" && depth > 0) {
        depth--;
      }
    }
    if (depth > 0) {
      closers.add(i);
    }
  }
  return closers;
};

const outsideEmbeddedLists = (
  partCands: readonly RawPointCandidate[],
  dashNumbers: ReadonlySet<string>,
) => {
  const candidates: RawPointCandidate[] = [];
  let inListAfterIntro = false;
  let inPlainList = false;
  let inLowercaseColonList = false;
  for (const c of partCands) {
    if (
      c.trimmed.length < 32 &&
      c.trimmed.endsWith(":") &&
      (c.kind !== "dash" ||
        /\b(?:Sul(?:le)?|Nel|In via)\s+(?:merito|pregiudizial[ei]):$/iu.test(
          c.trimmed,
        ))
    ) {
      continue;
    }
    if (c.lowercaseAfterDash) {
      if (
        !c.pointNumber.includes(".") &&
        c.prevTrimmed.length > 1 &&
        c.prevTrimmed.endsWith(":") &&
        !COURT_COLON_LEAD_RE.test(c.prevTrimmed)
      ) {
        inLowercaseColonList = true;
      }
      if (inLowercaseColonList) {
        continue;
      }
    } else {
      inLowercaseColonList = false;
    }
    if (
      c.kind === "space-top" &&
      c.pointNumber === "1" &&
      dashNumbers.has("1")
    ) {
      inPlainList = true;
    } else if (c.kind !== "space-top") {
      inPlainList = false;
    }
    if (inPlainList) {
      continue;
    }
    if (LIST_INTRO_END.test(c.prevTrimmed)) {
      inListAfterIntro = true;
    } else if (
      inListAfterIntro &&
      (c.pointNumber === "1" || c.pointNumber.startsWith("1."))
    ) {
      inListAfterIntro = false;
    }
    if (inListAfterIntro && !c.pointNumber.includes(".")) {
      continue;
    }
    if (
      STATUTE_SELF_REF_RE.test(c.trimmed) &&
      c.kind === "space-top" &&
      c.openQuote
    ) {
      continue;
    }
    candidates.push(c);
  }
  return candidates;
};

const markJoinedReasons = (blocks: InternalBlock[]) => {
  // Some early transcriptions join the reasons heading to the last fact.
  // Require a numbered restart before interpreting the following untagged run.
  let joinedReasons = false;
  for (const [i, block] of blocks.entries()) {
    if (block.kind !== "paragraph" || block.role !== undefined) {
      joinedReasons = false;
      continue;
    }
    const previous = blocks[i - 1];
    if (
      previous?.kind === "paragraph" &&
      previous.role === "history" &&
      /[.]\s*(?:Considerato,?\s+in\s+diritto|Motivi\s+della\s+decisione)\s*[:.]?$/iu.test(
        previous.text.trim(),
      ) &&
      matchDashPoint(block.text.trim()) === "1"
    ) {
      joinedReasons = true;
    }
    if (joinedReasons) {
      blocks[i] = { ...block, role: "argumentation" };
    }
  }
};

const finalizeStructuredBlocks = (
  blocks: readonly InternalBlock[],
): ItalianStructuredBlock[] => {
  const rawCands: RawPointCandidate[] = [];
  let standaloneQuote = false;
  const closers = closingGuillemets(blocks);
  const repeated = new Map<number, number>();
  let quotes = emptyQuotes();
  let prevTrimmed = "";
  let prevEndedSentence = true;
  let activePart: "history" | "argumentation" | undefined;

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx];
    if (!block) {
      continue;
    }
    if (block.kind === "heading") {
      standaloneQuote = false;
      quotes = emptyQuotes();
      prevTrimmed = "";
      prevEndedSentence = true;
      continue;
    }
    const trimmed = block.text.trim();
    if (block.role === "history" || block.role === "argumentation") {
      if (block.role !== activePart) {
        standaloneQuote = false;
        activePart = block.role;
        quotes = emptyQuotes();
        prevTrimmed = "";
        prevEndedSentence = true;
      }
      const matched = classifyCandidate(
        trimmed,
        prevEndedSentence || prevTrimmed.endsWith(","),
      );
      const insideQuotation = quotes.guillemet > 0 && closers.has(idx);
      if (
        matched !== null &&
        !(
          insideQuotation &&
          (standaloneQuote || matched.kind.startsWith("space"))
        )
      ) {
        rawCands.push({
          blockIndex: idx,
          role: block.role,
          pointNumber: matched.pointNumber,
          kind: matched.kind,
          lowercaseAfterDash: matched.lowercaseAfterDash,
          trimmed,
          prevTrimmed,
          openQuote: !isUnquotedState(quotes),
        });
      }
      quotes = updateQuoteDepth(trimmed, quotes);
      standaloneQuote =
        quotes.guillemet > 0 &&
        (standaloneQuote || trimmed.startsWith("«") || trimmed.endsWith("«"));
      prevTrimmed = trimmed;
      prevEndedSentence = PREV_LINE_END_MARK.test(trimmed);
    } else {
      quotes = emptyQuotes();
      prevTrimmed = "";
      prevEndedSentence = true;
    }
  }

  const scorePart = (
    role: "history" | "argumentation",
    expectedContinuationTop = 0,
  ): Map<number, string> => {
    const partCands = rawCands.filter((c) => c.role === role);
    const dashNumbers = new Set(
      partCands
        .filter((c) => c.kind === "dash" || c.kind === "broken-dash")
        .map((c) => c.pointNumber),
    );
    const hasPartDashStyle = partCands.some(
      (c) =>
        (c.kind === "dash" || c.kind === "broken-dash") &&
        !(c.trimmed.length < 32 && c.trimmed.endsWith(":")) &&
        !LIST_INTRO_END.test(c.prevTrimmed),
    );
    const scored: ScoredCandidate[] = [];
    for (const c of outsideEmbeddedLists(partCands, dashNumbers)) {
      const score = scoreSingleCandidate(c, hasPartDashStyle, dashNumbers);
      if (
        score > 0 ||
        ((c.kind === "dash" || c.kind === "broken-dash") &&
          !(c.openQuote && c.prevTrimmed.endsWith(":")))
      ) {
        scored.push({
          blockIndex: c.blockIndex,
          pointNumber: c.pointNumber,
          tuple: parsePointTuple(c.pointNumber),
          kind: c.kind,
          score,
        });
      }
    }
    // Number the printed occurrences before choosing the sequence. A single surviving
    // paragraph cannot claim an ambiguous reference to this part.
    const printed = new Map<string, number[]>();
    for (const c of scored) {
      const prior = printed.get(c.pointNumber);
      if (prior === undefined) {
        printed.set(c.pointNumber, [c.blockIndex]);
      } else {
        prior.push(c.blockIndex);
      }
    }
    for (const indices of printed.values()) {
      if (indices.length > 1) {
        for (const [ordinal, index] of indices.entries()) {
          repeated.set(index, ordinal + 1);
        }
      }
    }
    const selected = selectBestSequence(scored, expectedContinuationTop);
    // A restart in an explicitly marked part or a skipped numeral does not
    // erase the printed dash points on either side of it.
    for (const c of scored) {
      if (c.kind === "dash" && c.score > 0) {
        selected.set(c.blockIndex, c.pointNumber);
      }
    }
    return selected;
  };

  const chosenHistory = scorePart("history");
  let lastHistoryTop = 0;
  for (const pt of chosenHistory.values()) {
    const top = topPointNumber(pt);
    if (top > lastHistoryTop) {
      lastHistoryTop = top;
    }
  }
  const chosenArg = scorePart("argumentation", lastHistoryTop);

  return blocks.map((block, idx): ItalianStructuredBlock => {
    if (block.kind === "heading") {
      return block;
    }
    let pointNumber: string | undefined;
    if (block.role === "history") {
      pointNumber = chosenHistory.get(idx);
    } else if (block.role === "argumentation") {
      pointNumber = chosenArg.get(idx);
    }
    if (pointNumber === undefined) {
      return {
        kind: "paragraph",
        role: block.role,
        text: block.text,
      };
    }
    const printedOccurrence = repeated.get(idx);
    return {
      kind: "paragraph",
      role: block.role,
      pointNumber,
      ...(printedOccurrence === undefined ? {} : { printedOccurrence }),
      listDepth: pointDepth(pointNumber),
      text: block.text,
    };
  });
};

const pushTestoLine = ({
  blocks,
  tracker,
  testoState,
  hasXmlBodySections,
  decisionType,
  hasDirittoMarker,
  rawLine,
  trimmed,
}: {
  blocks: InternalBlock[];
  tracker: BodyTracker;
  testoState: "history" | "argumentation" | undefined;
  hasXmlBodySections: boolean;
  decisionType: "S" | "O";
  hasDirittoMarker: boolean;
  rawLine: string;
  trimmed: string;
}): "history" | "argumentation" | undefined => {
  if (STANDALONE_FATTO_HEADING.test(trimmed)) {
    resetBodyTracker(tracker, "history");
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return "history";
  }
  if (STANDALONE_DIRITTO_HEADING.test(trimmed)) {
    resetBodyTracker(tracker, "argumentation");
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return "argumentation";
  }
  let nextState = testoState;
  const unquoted =
    tracker.quotes.guillemet === 0 &&
    tracker.quotes.curly === 0 &&
    !tracker.quotes.straight &&
    !OPENING_QUOTE_CHAR.test(trimmed);
  if (!hasXmlBodySections && unquoted && INLINE_DIRITTO_START.test(trimmed)) {
    nextState = "argumentation";
    resetBodyTracker(tracker, "argumentation");
  } else if (
    !hasXmlBodySections &&
    decisionType === "O" &&
    !hasDirittoMarker &&
    nextState === "history" &&
    tracker.prevEndedSentence &&
    !OPENING_QUOTE_CHAR.test(trimmed) &&
    (unquoted || !closesPriorQuote(trimmed)) &&
    ORDER_DIRITTO_START.test(trimmed)
  ) {
    nextState = "argumentation";
    resetBodyTracker(tracker, "argumentation");
  } else if (
    !hasXmlBodySections &&
    unquoted &&
    nextState === undefined &&
    INLINE_FATTO_START.test(trimmed)
  ) {
    nextState = "history";
    resetBodyTracker(tracker, "history");
  }
  pushTrackedBodyParagraph({
    blocks,
    tracker,
    role: nextState,
    rawLine,
    trimmed,
  });
  return nextState;
};

const pushEpigrafeBodyLine = ({
  blocks,
  tracker,
  epigrafeState,
  hasXmlBodySections,
  decisionType,
  hasDirittoMarker,
  rawLine,
  trimmed,
}: {
  blocks: InternalBlock[];
  tracker: BodyTracker;
  epigrafeState: "intro" | "history" | "argumentation" | undefined;
  hasXmlBodySections: boolean;
  decisionType: "S" | "O";
  hasDirittoMarker: boolean;
  rawLine: string;
  trimmed: string;
}): "intro" | "history" | "argumentation" | undefined => {
  if (!hasXmlBodySections && STANDALONE_FATTO_HEADING.test(trimmed)) {
    resetBodyTracker(tracker, "history");
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return "history";
  }
  if (!hasXmlBodySections && STANDALONE_DIRITTO_HEADING.test(trimmed)) {
    resetBodyTracker(tracker, "argumentation");
    blocks.push({
      kind: "heading",
      level: 2,
      role: "section-heading",
      text: rawLine,
    });
    return "argumentation";
  }
  let nextState = epigrafeState;
  const unquoted =
    isUnquotedState(tracker.quotes) && !OPENING_QUOTE_CHAR.test(trimmed);
  if (!hasXmlBodySections && INLINE_DIRITTO_START.test(trimmed)) {
    nextState = "argumentation";
    resetBodyTracker(tracker, "argumentation");
  } else if (
    !hasXmlBodySections &&
    decisionType === "O" &&
    !hasDirittoMarker &&
    nextState === "history" &&
    tracker.prevEndedSentence &&
    !OPENING_QUOTE_CHAR.test(trimmed) &&
    (unquoted || !closesPriorQuote(trimmed)) &&
    ORDER_DIRITTO_START.test(trimmed)
  ) {
    nextState = "argumentation";
    resetBodyTracker(tracker, "argumentation");
  } else if (
    !hasXmlBodySections &&
    nextState === "intro" &&
    INLINE_FATTO_START.test(trimmed)
  ) {
    nextState = "history";
    resetBodyTracker(tracker, "history");
  }
  pushTrackedBodyParagraph({
    blocks,
    tracker,
    role: nextState,
    rawLine,
    trimmed,
  });
  return nextState;
};

const buildStructuredBlocks = (
  taggedRuns: readonly { text: string; origin: ItalianRunOrigin }[],
  decisionType: "S" | "O",
): ItalianStructuredBlock[] => {
  const blocks: InternalBlock[] = [];
  const hasXmlBodySections = taggedRuns.some(
    ({ origin, text }) =>
      (origin === "fatto" || origin === "diritto") && text.trim().length > 0,
  );
  const hasStandaloneBodyHeading = taggedRuns.some(
    ({ origin, text }) =>
      (origin === "epigrafe" || origin === "testo") &&
      text
        .split(/\r?\n/u)
        .some((line) => STANDALONE_EXPLICIT_BODY_HEADING.test(line.trim())),
  );
  const orderSplit =
    !hasXmlBodySections && !hasStandaloneBodyHeading
      ? findUnambiguousOrderSplit(taggedRuns)
      : null;
  const useOrderWordingSplit =
    orderSplit !== null ||
    (decisionType === "O" && !hasXmlBodySections && !hasStandaloneBodyHeading);
  const hasDirittoMarker = taggedRuns.some(
    ({ origin, text }) =>
      (origin === "diritto" && text.trim().length > 0) ||
      ((origin === "epigrafe" || origin === "testo") &&
        text
          .split(/\r?\n/u)
          .some((line) => STANDALONE_DIRITTO_HEADING.test(line.trim()))),
  );
  const hasDispositivoRun = taggedRuns.some(
    ({ origin, text }) => origin === "dispositivo" && text.trim().length > 0,
  );
  let inInlineDispositivo = false;
  let orderBodyIndex = 0;
  let epigrafeState: "intro" | "history" | "argumentation" | undefined =
    "intro";
  let testoState: "history" | "argumentation" | undefined;
  let dispositivoState: DispositivoState = "holding";
  let lastOrigin: ItalianRunOrigin | undefined;
  const tracker: BodyTracker = {
    quotes: emptyQuotes(),
    activePart: undefined,
    maxTopDashPoint: 0,
    maxTopPoint: 0,
    prevEndedSentence: true,
    partDoubtful: false,
    pointDoubtful: false,
    hasDirittoMarker,
    hasXmlBodySections,
  };

  const orderBodyRole = (
    origin: "epigrafe" | "testo",
  ): "intro" | "history" | "argumentation" | undefined => {
    const idx = orderBodyIndex++;
    if (orderSplit === null || idx < orderSplit.fattoStart) {
      return origin === "epigrafe" ? "intro" : undefined;
    }
    if (idx < orderSplit.dirittoStart) {
      return "history";
    }
    return "argumentation";
  };

  const pushBodyParagraph = (
    role: "intro" | "history" | "argumentation" | undefined,
    rawLine: string,
    trimmed: string,
  ) => pushTrackedBodyParagraph({ blocks, tracker, role, rawLine, trimmed });

  for (const { text: runText, origin } of taggedRuns) {
    if (origin !== lastOrigin) {
      tracker.quotes = emptyQuotes();
      lastOrigin = origin;
    }
    for (const rawLine of runText.split(/\r?\n/u)) {
      const trimmed = rawLine.trim();
      if (!trimmed.length) {
        continue;
      }
      switch (origin) {
        case "collegio-title":
        case "epigrafe-title":
          blocks.push({
            kind: "heading",
            level: 1,
            role: "decision-title",
            text: rawLine,
          });
          break;
        case "collegio":
          blocks.push({ kind: "paragraph", role: "panel", text: rawLine });
          break;
        case "epigrafe":
          if (
            !hasDispositivoRun &&
            (inInlineDispositivo || STANDALONE_PER_QUESTI_MOTIVI.test(trimmed))
          ) {
            inInlineDispositivo = true;
            dispositivoState = pushDispositivoLine(
              blocks,
              dispositivoState,
              rawLine,
              trimmed,
            );
          } else if (OPENING_FORMULA_LINE.test(trimmed)) {
            blocks.push({
              kind: "paragraph",
              role: "opening-formula",
              text: rawLine,
            });
          } else if (useOrderWordingSplit) {
            pushBodyParagraph(orderBodyRole("epigrafe"), rawLine, trimmed);
          } else {
            epigrafeState = pushEpigrafeBodyLine({
              blocks,
              tracker,
              epigrafeState,
              hasXmlBodySections,
              decisionType,
              hasDirittoMarker,
              rawLine,
              trimmed,
            });
          }
          break;
        case "fatto":
          testoState = "history";
          if (STANDALONE_FATTO_HEADING.test(trimmed)) {
            resetBodyTracker(tracker, "history");
            blocks.push({
              kind: "heading",
              level: 2,
              role: "section-heading",
              text: rawLine,
            });
          } else {
            pushBodyParagraph("history", rawLine, trimmed);
          }
          break;
        case "diritto":
          testoState = "argumentation";
          if (STANDALONE_DIRITTO_HEADING.test(trimmed)) {
            resetBodyTracker(tracker, "argumentation");
            blocks.push({
              kind: "heading",
              level: 2,
              role: "section-heading",
              text: rawLine,
            });
          } else {
            pushBodyParagraph("argumentation", rawLine, trimmed);
          }
          break;
        case "testo":
          if (
            !hasDispositivoRun &&
            (inInlineDispositivo || STANDALONE_PER_QUESTI_MOTIVI.test(trimmed))
          ) {
            inInlineDispositivo = true;
            dispositivoState = pushDispositivoLine(
              blocks,
              dispositivoState,
              rawLine,
              trimmed,
            );
          } else if (useOrderWordingSplit) {
            pushBodyParagraph(orderBodyRole("testo"), rawLine, trimmed);
          } else {
            testoState = pushTestoLine({
              blocks,
              tracker,
              testoState,
              hasXmlBodySections,
              decisionType,
              hasDirittoMarker,
              rawLine,
              trimmed,
            });
          }
          break;
        case "dispositivo":
          dispositivoState = pushDispositivoLine(
            blocks,
            dispositivoState,
            rawLine,
            trimmed,
          );
          break;
        default: {
          origin satisfies never;
          panic("Unhandled Italian section origin");
        }
      }
    }
  }
  markJoinedReasons(blocks);
  return finalizeStructuredBlocks(blocks);
};

// Boundaries belong to structural elements. Inline descendants, including
// their surrounding text nodes, contribute to the same run of prose.
const bodyContent = (
  body: Element,
  {
    unwrapFixedWidth = false,
    decisionType = "S",
  }: { unwrapFixedWidth?: boolean; decisionType?: "S" | "O" } = {},
) => {
  const sections = [];
  const runs: { text: string; origin: ItalianRunOrigin }[] = [];
  let pending = "";
  let pendingOrigin: ItalianRunOrigin = "testo";
  const flush = () => {
    if (pending.trim()) {
      runs.push({ text: pending, origin: pendingOrigin });
    }
    pending = "";
  };
  const originFor = (
    name: string,
    parentOrigin: ItalianRunOrigin,
  ): ItalianRunOrigin => {
    if (name === "collegio") {
      return "collegio";
    }
    if (name === "epigrafe") {
      return "epigrafe";
    }
    if (name === "fatto") {
      return "fatto";
    }
    if (name === "diritto") {
      return "diritto";
    }
    if (name === "dispositivo") {
      return "dispositivo";
    }
    if (name === "testo") {
      return "testo";
    }
    if (name === "titolo") {
      if (parentOrigin === "collegio") {
        return "collegio-title";
      }
      if (parentOrigin === "epigrafe") {
        return "epigrafe-title";
      }
    }
    return parentOrigin;
  };
  const walk = (node: Node, currentOrigin: ItalianRunOrigin) => {
    if (isText(node)) {
      pendingOrigin = currentOrigin;
      pending += node.nodeValue ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    if (node.nodeName === "br") {
      pendingOrigin = currentOrigin;
      pending += "\n";
      return;
    }
    const nextOrigin = originFor(node.nodeName, currentOrigin);
    const block = BLOCK_NAMES.has(node.nodeName);
    if (block) {
      flush();
    }
    const start = runs.length;
    for (const child of node.childNodes) {
      walk(child, nextOrigin);
    }
    if (block) {
      flush();
      if (runs.length === start) {
        runs.push({ text: "", origin: nextOrigin });
      }
    }
  };
  for (const child of body.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE || isText(child)) {
      const status = child.textContent?.trim() ? "present" : "empty";
      sections.push({ name: child.nodeName, status } as const);
      walk(child, originFor(child.nodeName, "testo"));
    }
  }
  flush();
  const rawFullText = runs.map((r) => r.text).join("\n");
  const decisionUsualWidth = unwrapFixedWidth
    ? usualPrintedWidth(rawFullText.split(/\r?\n/u))
    : DEFAULT_USUAL_WIDTH;
  let hyphenatedLineBreaks = 0;
  let joinedSentenceEndBreaks = 0;
  const finalTaggedRuns = unwrapFixedWidth
    ? runs.map((run) => {
        const unwrapped = unwrapFixedWidthRun(run.text, decisionUsualWidth);
        hyphenatedLineBreaks += unwrapped.hyphenatedLineBreaks;
        joinedSentenceEndBreaks += unwrapped.joinedSentenceEndBreaks;
        return { text: unwrapped.text, origin: run.origin };
      })
    : runs;
  const finalRuns = finalTaggedRuns.map((r) => r.text);
  const fullText = finalRuns.join("\n");
  return {
    sections,
    runs: finalRuns,
    rawFullText,
    fullText,
    hyphenatedLineBreaks,
    joinedSentenceEndBreaks,
    paragraphs: fullText
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0),
    structuredBlocks: buildStructuredBlocks(finalTaggedRuns, decisionType),
  };
};

const UNVERIFIED = "gap:unverified";
// Each unverified quotation is text.slice(leadStart, clauseEnd) in the
// exposed record. Storing overlapping suffixes would duplicate whole clauses.
export const italianProvisionCitations = (text: string) =>
  ({
    provisionCitationStatus: UNVERIFIED,
    provisionCitations: Array.from(italianProvisionSpans(text)),
  }) as const;

const bestEffortDecisionId = (head: Element | undefined) => {
  if (!head) {
    return "unknown";
  }
  const year = one(head, "anno_pronuncia")?.textContent?.trim();
  const number = one(head, "numero_pronuncia")?.textContent?.trim();
  const kind = one(head, "tipologia_pronuncia")?.textContent?.trim();
  return year && number && kind ? `${year}:${number}:${kind}` : "unknown";
};

const parseYear = (
  xml: string,
  rootName: string,
  archive: "Pronunce" | "Massime",
) =>
  Result.gen(function* () {
    if (/<!DOCTYPE/iu.test(xml)) {
      return invalid("Unexpected document type");
    }
    const document = yield* Result.try({
      try: () => parseXmlDocument(xml),
      catch: (cause) =>
        new ParseXmlError({
          message: "Invalid constitutional archive XML",
          cause,
        }),
    });
    const root = document.documentElement;
    if (!root || root.tagName !== rootName || !root.children.length) {
      return invalid(`Expected nonempty ${rootName}`);
    }
    const entries = [];
    for (const entry of root.children) {
      const heads = many(entry, "pronuncia_testata");
      const head = heads.at(0);
      if (entry.tagName !== "pronuncia" || !head) {
        return invalid("Invalid archive member");
      }
      if (heads.length > 1) {
        return invalid(
          `Stopping Italian source: repeated single field "pronuncia/pronuncia_testata" in ${archive} archive for decision ${bestEffortDecisionId(head)}`,
        );
      }
      const seen = new Set<string>();
      for (const child of head.children) {
        if (seen.has(child.tagName)) {
          return invalid(
            `Stopping Italian source: repeated single field "pronuncia/pronuncia_testata/${child.tagName}" in ${archive} archive for decision ${bestEffortDecisionId(head)}`,
          );
        }
        seen.add(child.tagName);
      }
      entries.push({ entry, head, identity: yield* header(head) });
    }
    return Result.ok(entries);
  });

const ALLOWED_DECISION_TEXT_PATHS = new Set([
  "pronuncia/pronuncia_testata/anno_pronuncia",
  "pronuncia/pronuncia_testata/numero_pronuncia",
  "pronuncia/pronuncia_testata/ecli",
  "pronuncia/pronuncia_testata/tipologia_pronuncia",
  "pronuncia/pronuncia_testata/presidente",
  "pronuncia/pronuncia_testata/relatore_pronuncia",
  "pronuncia/pronuncia_testata/redattore_pronuncia",
  "pronuncia/pronuncia_testata/data_decisione",
  "pronuncia/pronuncia_testata/data_deposito",
]);

const CITATION_LEAF_FIELDS = [
  "codice",
  "descrizione",
  "numero",
  "data",
  "articolo",
  "specificazione_articolo",
  "comma",
  "specificazione_comma",
] as const;

const ALLOWED_MASSIME_TEXT_PATHS = new Set([
  "pronuncia/pronuncia_testata/anno_pronuncia",
  "pronuncia/pronuncia_testata/numero_pronuncia",
  "pronuncia/pronuncia_testata/tipologia_pronuncia",
  "pronuncia/pronuncia_testata/data_decisione",
  "pronuncia/pronuncia_testata/data_deposito",
  "pronuncia/pronuncia_testata/tipologia_giudizio",
  "pronuncia/massime/massima/numero",
  "pronuncia/massime/massima/titolo",
  "pronuncia/massime/massima/testo",
  ...CITATION_LEAF_FIELDS.map(
    (leaf) => `pronuncia/massime/massima/parametri/parametro/${leaf}`,
  ),
  ...CITATION_LEAF_FIELDS.map(
    (leaf) => `pronuncia/massime/massima/norme/norma/${leaf}`,
  ),
]);

// Paths observed more than once under the same parent across all 6 archives
// (22,468 decisions, 46,759 headnotes). Every other path has maxPerParent = 1.
const REPEATABLE_DECISION_PATHS = new Set<string>();
const REPEATABLE_MASSIME_PATHS = new Set([
  "pronuncia/massime/massima",
  "pronuncia/massime/massima/parametri/parametro",
  "pronuncia/massime/massima/norme/norma",
]);

const isElement = (node: Node): node is Element =>
  node.nodeType === Node.ELEMENT_NODE;

const validateArchivePaths = ({
  node,
  path,
  decisionId,
  archive,
  allowed,
  repeatable,
  allowSubtreePrefixes = [],
}: {
  node: Element;
  path: string;
  decisionId: string;
  archive: "Pronunce" | "Massime";
  allowed: ReadonlySet<string>;
  repeatable: ReadonlySet<string>;
  allowSubtreePrefixes?: readonly string[];
}): Result<void, ParseXmlError> => {
  if (
    allowSubtreePrefixes.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    )
  ) {
    return Result.ok(undefined);
  }
  const seenChildren = new Set<string>();
  for (const child of node.childNodes) {
    if (isText(child) && (child.nodeValue ?? "").trim().length > 0) {
      if (!allowed.has(path)) {
        return invalid(
          `Stopping Italian source: unknown text field "${path}" in ${archive} archive for decision ${decisionId}`,
        );
      }
      continue;
    }
    if (!isElement(child)) {
      continue;
    }
    const childPath = `${path}/${child.nodeName}`;
    if (seenChildren.has(childPath) && !repeatable.has(childPath)) {
      return invalid(
        `Stopping Italian source: repeated single field "${childPath}" in ${archive} archive for decision ${decisionId}`,
      );
    }
    seenChildren.add(childPath);
    const nested = validateArchivePaths({
      node: child,
      path: childPath,
      decisionId,
      archive,
      allowed,
      repeatable,
      allowSubtreePrefixes,
    });
    if (nested.isErr()) {
      return nested;
    }
  }
  return Result.ok(undefined);
};

export const parseItalianDecisions = (xml: string) =>
  Result.gen(function* () {
    const entries = yield* parseYear(xml, "elenco_pronunce", "Pronunce");
    const records = [];
    const mappings = new Set<string>();
    const ids = new Set<string>();
    for (const { entry, head, identity } of entries) {
      yield* validateArchivePaths({
        node: entry,
        path: "pronuncia",
        decisionId: identity.decisionId,
        archive: "Pronunce",
        allowed: ALLOWED_DECISION_TEXT_PATHS,
        repeatable: REPEATABLE_DECISION_PATHS,
        allowSubtreePrefixes: ["pronuncia/pronuncia_testo"],
      });
      const body = one(entry, "pronuncia_testo");
      if (
        !body ||
        many(entry, "pronuncia_testo").length !== 1 ||
        ids.has(identity.decisionId)
      ) {
        return invalid("Missing or repeated decision");
      }
      ids.add(identity.decisionId);
      const stated = field(head, "ecli");
      const expected = `ECLI:IT:COST:${identity.year}:${identity.number}`;
      const ecli = (() => {
        if (stated.status !== "present") {
          return stated;
        }
        if (stated.text.trim() !== expected) {
          return { status: "conflict", text: stated.text } as const;
        }
        return {
          status: "verified",
          text: stated.text,
          value: expected,
        } as const;
      })();
      if (ecli.status === "verified") {
        if (mappings.has(ecli.value)) {
          return invalid("Ambiguous ECLI across decision types");
        }
        mappings.add(ecli.value);
      }
      const unwrapFixedWidth = identity.year <= FIXED_WIDTH_LAST_YEAR;
      const {
        sections,
        rawFullText,
        fullText,
        paragraphs,
        structuredBlocks,
        hyphenatedLineBreaks,
        joinedSentenceEndBreaks,
      } = yield* Result.try({
        try: () =>
          bodyContent(body, { unwrapFixedWidth, decisionType: identity.type }),
        catch: (cause) =>
          new ParseXmlError({ message: "Invalid decision body", cause }),
      });
      if (
        unwrapFixedWidth &&
        fullText.replace(/\s+/gu, "") !== rawFullText.replace(/\s+/gu, "")
      ) {
        return invalid("Fixed-width unwrap altered non-whitespace text");
      }
      const missing = ["collegio", "epigrafe", "testo", "dispositivo"].filter(
        (name) => !one(body, name),
      );

      records.push({
        ...identity,
        ecli,
        presidente: field(head, "presidente"),
        relatore_pronuncia: field(head, "relatore_pronuncia"),
        redattore_pronuncia: field(head, "redattore_pronuncia"),
        sections,
        missing,
        fullText,
        paragraphs,
        structuredBlocks,
        hyphenatedLineBreaks,
        joinedSentenceEndBreaks,
        sourceXml: yield* serialize(entry),
      });
    }
    return Result.ok(records);
  });

const citations = (item: Element, group: string, tag: string) =>
  Result.gen(function* () {
    const containers = many(item, group);
    if (!containers.length) {
      return Result.ok({ status: "absent" } as const);
    }
    const entries = containers.flatMap((container) => many(container, tag));
    if (!entries.length) {
      return invalid(`Empty ${group}`);
    }
    const references = [];
    for (const ref of entries) {
      references.push({
        codice: field(ref, "codice"),
        descrizione: field(ref, "descrizione"),
        numero: field(ref, "numero"),
        data: field(ref, "data"),
        articolo: field(ref, "articolo"),
        specificazione_articolo: field(ref, "specificazione_articolo"),
        comma: field(ref, "comma"),
        specificazione_comma: field(ref, "specificazione_comma"),
        status: UNVERIFIED,
        original: yield* serialize(ref),
      } as const);
    }
    return Result.ok({ status: "present", entries: references } as const);
  });

export const parseItalianMassime = (xml: string) =>
  Result.gen(function* () {
    const entries = yield* parseYear(
      xml,
      "corte_costituzionale_archiviomassime",
      "Massime",
    );
    const records = [];
    const headers = [];
    let emptyGroupCount = 0;
    const byDecision = new Map<string, Set<string>>();
    for (const { entry, head, identity } of entries) {
      yield* validateArchivePaths({
        node: entry,
        path: "pronuncia",
        decisionId: identity.decisionId,
        archive: "Massime",
        allowed: ALLOWED_MASSIME_TEXT_PATHS,
        repeatable: REPEATABLE_MASSIME_PATHS,
        allowSubtreePrefixes: [
          "pronuncia/massime/massima/titolo",
          "pronuncia/massime/massima/testo",
        ],
      });
      const groups = many(entry, "massime");
      if (!groups.length) {
        return invalid("Missing massime group");
      }
      if (
        groups.some(
          (group) =>
            group.children.some((child) => child.tagName !== "massima") ||
            group.childNodes.some(
              (child) => isText(child) && (child.nodeValue ?? "").trim() !== "",
            ),
        )
      ) {
        return invalid("Unexpected massime child");
      }
      const items = groups.flatMap((group) => many(group, "massima"));
      const headnotesState = items.length
        ? ITALIAN_HEADNOTES_STATE.PRESENT
        : ITALIAN_HEADNOTES_STATE.PUBLISHER_STATES_NONE;
      if (!items.length) {
        emptyGroupCount++;
      }
      // Preserve the publisher group intact. Its header and serialized
      // XML belong to the group, regardless of how many children it has.
      const headerIndex = headers.length;
      headers.push({
        fields: {
          ...identity,
          tipologia_giudizio: field(head, "tipologia_giudizio"),
          headnotesState,
        },
        sourceXml: yield* serialize(entry),
      });
      const ids = byDecision.get(identity.decisionId) ?? new Set<string>();
      byDecision.set(identity.decisionId, ids);
      for (const item of items) {
        const massimaId = yield* token(item, "numero", MASSIMA_NUMBER);
        if (ids.has(massimaId)) {
          return invalid("Repeated massima");
        }
        ids.add(massimaId);
        const testo = field(item, "testo");
        records.push({
          headerIndex,
          massimaId,
          titolo: field(item, "titolo"),
          testo,
          parametri: yield* citations(item, "parametri", "parametro"),
          norme: yield* citations(item, "norme", "norma"),
        });
      }
    }
    return Result.ok({ headers, records, emptyGroupCount });
  });
