// parser-output-unchanged: read the same ordered lines by index without allocating iterator pairs.
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import type { DecisionDocumentAst } from "@stll/legal-ast/document-ast";
import { collapseSpacedLetters } from "@stll/text-normalize";
import { parsePlainDate } from "@stll/time";

const MONTHS = [
  "január",
  "február",
  "március",
  "április",
  "május",
  "június",
  "július",
  "augusztus",
  "szeptember",
  "október",
  "november",
  "december",
] as const;
const MONTH_NUMBERS = new Map<string, number>(
  MONTHS.map((name, index) => [name, index + 1]),
);
const DATE = String.raw`(?<year>\d{4})\.\s*(?:évi?\s+)?(?:(?<monthName>${MONTHS.join("|")})\s*(?:hó(?:nap)?\s+)?|(?<monthNumber>\d{1,2})\.\s*)(?<day>\d{1,2})(?:\.|-(?:án|én))(?:\s*napján\.?)?,?`;
const CLOSING = new RegExp(
  String.raw`^(?:[\p{L}\d()\-\s]{0,40},|[.…]{2,40},|helység neve)\s*${DATE}$`,
  "iu",
);
const BARE = new RegExp(String.raw`^${DATE}$`, "iu");
const FINALITY = new RegExp(
  String.raw`^Az ítélet a kihirdetés napján azaz\s+${DATE}\s+joger[őõ]s\.?$`,
  "iu",
);
const FINALITY_CONTINUATION =
  /^és a szabadságvesztés kivételével végrehajtható\.?$/iu;
const DATE_PARTS = new RegExp(DATE, "iu");
const OTHER_EVENT =
  /első\s*fok|másod\s*fok|tárgyalás|közigazgatási|támadott|szület|határid|idézet|határozat|ítélet|végzés|kelte|ideje|dátuma|szerződés|időközben/iu;
const DATE_LABEL =
  /kelte|keltez|helye\s+és\s+ideje|dátum|időpont|szület|határid/iu;
const FOREIGN_SECTION = /^(?:az?\s+)?(?:első|másod)\s*fokú(?:\s|:|$)/iu;
const ANNEX =
  /^(?:(?:melléklet|függelék|záradék)(?:\s|:|$)|(?:(?:ez\s+)?a\s+)?kiadmány(?:\s|:|$))/iu;
const OWN_SECTION = /^(?:indokolás|zárórész):?$/iu;
const SUBSTITUTION_NOTE = /^az aláírásban akadályozott.{0,150}helyett is:?$/iu;

const isEventLabelLine = (text: string): boolean =>
  text.length <= 180 &&
  (text.endsWith(":") ||
    DATE_LABEL.test(text) ||
    FOREIGN_SECTION.test(text) ||
    (OTHER_EVENT.test(text) && !/[.!?]$/u.test(text)));

const REPRODUCED_DOCUMENT_LABEL = /dokumentum|okirat|irat|szöveg/iu;

const REASONS = [
  "reproduced-decision-scope",
  "quoted",
  "indented-quotation",
  "judicial-signature-absent",
  "substantive-after-signature",
  "numbered-body",
  "table-context",
  "other-event",
  "unresolved-label",
  "after-annex",
  "signature-tail-absent",
  "continued-body",
] as const;
type Rejection = (typeof REASONS)[number];
type ReasonCounts = Partial<
  Record<
    | Rejection
    | "ambiguous"
    | "contradicts-metadata"
    | "v34-dated"
    | "qualified"
    | "no-supported-closing"
    | "unbalanced-quotation",
    number
  >
>;
type HuDecisionDateCandidate = {
  readonly blockId: string;
  readonly visualLine: number;
  readonly text: string;
  readonly date: string;
  readonly qualification: "qualified" | Rejection;
  readonly quoted: boolean;
  readonly eventLabel: string | null;
  readonly reproducedDecisionLabel: string | null;
  readonly judicialSignature: readonly {
    readonly blockId: string;
    readonly visualLine: number;
    readonly text: string;
  }[];
};
type Evidence = {
  readonly candidates: readonly HuDecisionDateCandidate[];
  readonly reasonCounts: ReasonCounts;
};
type FallbackEvidence = Evidence & {
  readonly reproducedDecisionLabel: string | null;
  readonly proposedDate: string | null;
  readonly listedDecisionYear: number | null;
  readonly docketYear: number | null;
};
export type HuDecisionDateResolution =
  | (FallbackEvidence & {
      readonly type: "resolved";
      readonly source: "closing-fallback";
      readonly date: string;
    })
  | (Evidence & {
      readonly type: "resolved";
      readonly source: "v34";
      readonly date: string;
    })
  | (FallbackEvidence & {
      readonly type: "not-resolved";
      readonly reason:
        | "no-supported-closing"
        | "no-qualified-closing"
        | "unbalanced-quotation"
        | "reproduced-decision-scope";
    })
  | (FallbackEvidence & {
      readonly type: "ambiguous";
      readonly reason: "distinct-judicial-dates";
    })
  | (FallbackEvidence & {
      readonly type: "contradicts-metadata";
      readonly reason: "listing-year" | "before-docket-year";
    });

type Line = {
  readonly blockId: string;
  readonly visualLine: number;
  readonly text: string;
  readonly table: boolean;
  readonly numbered: boolean;
  readonly indented: boolean;
  readonly quoted: boolean;
  readonly afterAnnex: boolean;
  readonly eventLabel: string | null;
  readonly reproducedDecisionLabel: string | null;
};
const QUOTE_OPENERS = new Map<string, readonly string[]>([
  ["'", ["'"]],
  ['"', ['"']],
  ["„", ["“", "”"]],
  ["“", ["”"]],
  ["«", ["»"]],
  ["»", ["«"]],
  ["‘", ["’"]],
  ["‚", ["‘", "’"]],
]);
const QUOTE_MARK = /["'„“”«»‘’‚]/u;
const advanceQuoteScope = (
  text: string,
  stack: (readonly string[])[],
): boolean => {
  let unmatched = false;
  const characters = text.split("");
  for (const [index, character] of characters.entries()) {
    // Apostrophes within names/words do not open or close a quotation.
    if (
      (character === "'" || character === "’") &&
      /[\p{L}\p{N}]/u.test(characters[index - 1] ?? "") &&
      /[\p{L}\p{N}]/u.test(characters[index + 1] ?? "")
    ) {
      continue;
    }
    if (stack.at(-1)?.includes(character) === true) {
      stack.pop();
      continue;
    }
    const closes = QUOTE_OPENERS.get(character);
    if (closes !== undefined) {
      stack.push(closes);
    } else if (/[”’]/u.test(character)) {
      unmatched = true;
    }
  }
  return unmatched;
};

/** Read the v34 AST without changing its blocks or assigning new roles. */
const linesOf = (
  ast: DecisionDocumentAst,
  indentedLines: ReadonlySet<string>,
): {
  lines: readonly Line[];
  unclosed: boolean;
  reproducedDecisionLabel: string | null;
} => {
  const lines: Line[] = [];
  const quotes: (readonly string[])[] = [];
  const noteQuotes = new Map<string, (readonly string[])[]>();
  let unmatchedQuote = false;
  let afterAnnex = false;
  let eventLabel: string | null = null;
  let reproducedDecisionLabel: string | null = null;
  const append = (
    blockId: string,
    text: string,
    table: boolean,
    options: {
      certification?: boolean;
      heading?: boolean;
      numbered?: boolean;
    } = {},
  ): void => {
    // An undated v34 closing/signature region belongs to certification or
    // finality; that existing boundary is authoritative too.
    if (options.certification === true) {
      afterAnnex = true;
    }
    for (const [visualLine, raw] of text.split("\n").entries()) {
      const line = raw.trim();
      if (line.length === 0) {
        continue;
      }
      const quoted = quotes.length > 0 || QUOTE_MARK.test(line);
      if (!quoted && !table && ANNEX.test(line)) {
        afterAnnex = true;
      }
      // Reproduced-document ownership survives every nested section heading.
      if (
        !quoted &&
        !SUBSTITUTION_NOTE.test(collapseSpacedLetters(line)) &&
        (line.endsWith(":") || isEventLabelLine(line)) &&
        !FINALITY.test(line) &&
        (OTHER_EVENT.test(line) || REPRODUCED_DOCUMENT_LABEL.test(line))
      ) {
        reproducedDecisionLabel ??= line;
      }
      if (
        !quoted &&
        options.heading === true &&
        OWN_SECTION.test(line.replace(/\s+/gu, ""))
      ) {
        eventLabel = null;
      } else if (
        !quoted &&
        !SUBSTITUTION_NOTE.test(collapseSpacedLetters(line)) &&
        isEventLabelLine(line)
      ) {
        // Unknown labels cannot be reset by a generic Kelt/Keltezés label.
        eventLabel = eventLabel === null ? line : `${eventLabel}\n${line}`;
      }
      lines.push({
        blockId,
        visualLine,
        text: line,
        table,
        numbered: options.numbered === true || /^\[\d+\]/u.test(line),
        indented: indentedLines.has(line),
        quoted,
        afterAnnex,
        eventLabel,
        reproducedDecisionLabel,
      });
      unmatchedQuote = advanceQuoteScope(line, quotes) || unmatchedQuote;
    }
  };
  for (const block of ast.blocks) {
    if (block.type === "paragraph" && block.role === "apparatus") {
      const key = block.note?.noteId ?? block.id;
      const stack = noteQuotes.get(key) ?? [];
      unmatchedQuote =
        advanceQuoteScope(block.plainText, stack) || unmatchedQuote;
      noteQuotes.set(key, stack);
      continue;
    }
    if (block.type === "table") {
      for (const row of block.rows) {
        for (const cell of row) {
          append(block.id, cell.plainText, true);
        }
      }
      continue;
    }
    append(block.id, block.plainText, false, {
      certification:
        block.type === "paragraph" &&
        (block.role === "closing" || block.role === "signature"),
      heading: block.type === "heading",
      numbered: block.type === "paragraph" && block.number !== undefined,
    });
  }
  return {
    lines,
    reproducedDecisionLabel,
    unclosed:
      unmatchedQuote ||
      quotes.length > 0 ||
      [...noteQuotes.values()].some((stack) => stack.length > 0),
  };
};

const calendarDateOf = (text: string): string | undefined => {
  if (!CLOSING.test(text) && !BARE.test(text)) {
    return undefined;
  }
  const groups = DATE_PARTS.exec(text)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const year = groups["year"];
  const named = groups["monthName"];
  const month =
    named === undefined
      ? parseIntegerToken(groups["monthNumber"]).unwrapOr(0)
      : (MONTH_NUMBERS.get(named.toLocaleLowerCase("hu-HU")) ?? 0);
  const day = parseIntegerToken(groups["day"]).unwrapOr(0);
  const date = `${String(year)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return parsePlainDate(date) === null ? undefined : date;
};

const ROLES = [
  "a tanács elnöke",
  "a tanács tagja",
  "tanácselnök",
  "tanácselnöke",
  "előadó bíró",
  "bíró",
  "ülnök",
].join("|");
const NAME = String.raw`(?:(?:[Dd]r\.\s*)?\p{Lu}[\p{L}-]+(?:\s+(?:[Dd]r\.\s*)?\p{Lu}[\p{L}-]+){1,6}|[.…]{2,40})`;
const MARK = String.raw`[sS]\.?\s*[kK]\.?`;
const NAMED = new RegExp(
  String.raw`^(?:${NAME}(?:\s*${MARK})?[,;/\s]*)+$`,
  "u",
);
const ROLE = new RegExp(String.raw`^(?:(?:${ROLES})[,;/\s]*)+$`, "iu");
const SAME_LINE_ROLE = new RegExp(
  String.raw`^(?:${NAME}(?:\s*${MARK})?\s+(?:${ROLES})(?:\s*${MARK})?[,;/\s]*)+$`,
  "u",
);
const signatureText = (line: Line): string =>
  collapseSpacedLetters(line.text).trim();
type JudicialSignature = {
  readonly end: number;
  readonly evidence: readonly Line[];
};

/** A name/mark alone is not a bench: the same or adjacent line states its role. */
const judicialAt = (
  lines: readonly Line[],
  index: number,
): JudicialSignature | undefined => {
  const line = lines[index];
  if (line === undefined) {
    return undefined;
  }
  const text = signatureText(line);
  if (SAME_LINE_ROLE.test(text)) {
    return { end: index, evidence: [line] };
  }
  const next = lines[index + 1];
  if (next === undefined) {
    return undefined;
  }
  const nextText = signatureText(next);
  if (
    (NAMED.test(text) && ROLE.test(nextText)) ||
    (ROLE.test(text) && NAMED.test(nextText))
  ) {
    return { end: index + 1, evidence: [line, next] };
  }
  return undefined;
};
const signatureAfter = (
  lines: readonly Line[],
  index: number,
): JudicialSignature | undefined => {
  const next = lines[index + 1];
  const offset =
    next !== undefined && SUBSTITUTION_NOTE.test(signatureText(next)) ? 2 : 1;
  return judicialAt(lines, index + offset);
};
const matterMarker = (
  line: Line,
): "copy" | "finality" | "annex" | undefined => {
  const text = collapseSpacedLetters(line.text).trim();
  if (/^(?:(?:ez\s+)?a\s+)?kiadmány hiteléül\s*:?$/iu.test(text)) {
    return "copy";
  }
  if (/^záradék\s*:?$/iu.test(text)) {
    return "finality";
  }
  if (/^(?:melléklet|függelék)\s*:?$/iu.test(text)) {
    return "annex";
  }
  return undefined;
};
const COPY_STAFF =
  /^[.…\s-]*(?:kiadó|tisztviselő|írnok|bírósági ügyintéző)\.?$|^[.…]+$/iu;

/** A boundary does not hide later substantive reasoning. Check through EOF. */
const judicialTailToEnd = (
  lines: readonly Line[],
  signature: JudicialSignature,
): boolean => {
  let matter: "copy" | "finality" | "annex" | undefined;
  for (let index = signature.end + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    if (
      line.numbered ||
      line.quoted ||
      /^(?:indokolás|rendelkező rész)\s*:?$/iu.test(line.text)
    ) {
      return false;
    }
    const marker = matterMarker(line);
    if (marker !== undefined) {
      matter = marker;
      continue;
    }
    const nextSignature = judicialAt(lines, index);
    if (nextSignature !== undefined) {
      index = nextSignature.end;
      continue;
    }
    const dated = calendarDateOf(line.text);
    if (dated !== undefined) {
      const following = signatureAfter(lines, index);
      if (following !== undefined) {
        index = following.end;
        continue;
      }
      if (matter !== undefined) {
        continue;
      }
    }
    if (SUBSTITUTION_NOTE.test(signatureText(line))) {
      continue;
    }
    if (matter === "copy" && COPY_STAFF.test(signatureText(line))) {
      continue;
    }
    if (
      matter === "finality" &&
      (FINALITY.test(line.text) || FINALITY_CONTINUATION.test(line.text))
    ) {
      continue;
    }
    return false;
  }
  return true;
};

const candidatesOf = (
  lines: readonly Line[],
): readonly HuDecisionDateCandidate[] => {
  const candidates: HuDecisionDateCandidate[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    const date = calendarDateOf(line.text);
    if (date === undefined) {
      continue;
    }
    // Collect local judicial evidence even for later rejected/annex closings.
    // Distinct dates are adjudicated before any whole-tail preference.
    const signature = signatureAfter(lines, index);
    let qualification: HuDecisionDateCandidate["qualification"];
    if (line.reproducedDecisionLabel !== null) {
      qualification = "reproduced-decision-scope";
    } else if (line.table) {
      qualification = "table-context";
    } else if (line.afterAnnex) {
      qualification = "after-annex";
    } else if (line.quoted) {
      qualification = "quoted";
    } else if (line.indented) {
      qualification = "indented-quotation";
    } else if (line.numbered) {
      qualification = "numbered-body";
    } else if (
      OTHER_EVENT.test(line.text) ||
      (line.eventLabel !== null && OTHER_EVENT.test(line.eventLabel))
    ) {
      qualification = "other-event";
    } else if (line.eventLabel !== null) {
      qualification = "unresolved-label";
    } else if (signature === undefined) {
      qualification = "judicial-signature-absent";
    } else if (!judicialTailToEnd(lines, signature)) {
      qualification = "substantive-after-signature";
    } else {
      qualification = "qualified";
    }
    candidates.push({
      blockId: line.blockId,
      visualLine: line.visualLine,
      text: line.text,
      date,
      qualification,
      quoted: line.quoted,
      eventLabel: line.eventLabel,
      reproducedDecisionLabel: line.reproducedDecisionLabel,
      judicialSignature:
        signature?.evidence.map((value) => ({
          blockId: value.blockId,
          visualLine: value.visualLine,
          text: value.text,
        })) ?? [],
    });
  }
  return candidates;
};

/**
 * The year a Hungarian docket was opened (`B.108/2023/24` → 2023), or null for
 * a docket without one. A decision is never dated before that year.
 */
export const huDocketYearOf = (caseNumber: string): number | null => {
  const docket = DECISION_DOCKET_GRAMMARS.HUN.parse(caseNumber);
  return docket === null
    ? null
    : parseIntegerToken(
        /\/(\d{4})(?:\/|\.?$)/u.exec(docket.formatted)?.[1],
      ).unwrapOr(null);
};

export const readHuClosingDateFallback = ({
  ast,
  indentedLines,
  listedCaseNumber,
  listedDecisionYear,
}: {
  ast: DecisionDocumentAst;
  indentedLines: ReadonlySet<string>;
  listedCaseNumber: string;
  listedDecisionYear: number | undefined;
}): HuDecisionDateResolution => {
  const source = linesOf(ast, indentedLines);
  const candidates = candidatesOf(source.lines);
  const dates = [
    ...new Set(
      candidates
        .filter((value) => value.judicialSignature.length > 0)
        .map((value) => value.date),
    ),
  ];
  const reasonCounts: ReasonCounts = Object.fromEntries(
    ["qualified", ...REASONS].map(
      (qualification) =>
        [
          qualification,
          candidates.filter(
            (candidate) => candidate.qualification === qualification,
          ).length,
        ] as const,
    ),
  );
  const docketYear = huDocketYearOf(listedCaseNumber);
  const evidence: FallbackEvidence = {
    reproducedDecisionLabel: source.reproducedDecisionLabel,
    candidates,
    reasonCounts,
    proposedDate: dates.length === 1 ? (dates.at(0) ?? null) : null,
    listedDecisionYear: listedDecisionYear ?? null,
    docketYear,
  };
  if (source.reproducedDecisionLabel !== null) {
    return {
      ...evidence,
      type: "not-resolved",
      reason: "reproduced-decision-scope",
      reasonCounts: {
        ...reasonCounts,
        "reproduced-decision-scope": Math.max(
          1,
          reasonCounts["reproduced-decision-scope"] ?? 0,
        ),
        ...(source.unclosed ? { "unbalanced-quotation": 1 } : {}),
        ...(dates.length > 1 ? { ambiguous: 1 } : {}),
      },
    };
  }
  if (source.unclosed) {
    return {
      ...evidence,
      type: "not-resolved",
      reason: "unbalanced-quotation",
      reasonCounts: {
        ...reasonCounts,
        "unbalanced-quotation": 1,
        ...(dates.length > 1 ? { ambiguous: 1 } : {}),
      },
    };
  }
  if (dates.length > 1) {
    return {
      ...evidence,
      reasonCounts: { ...reasonCounts, ambiguous: 1 },
      type: "ambiguous",
      reason: "distinct-judicial-dates",
    };
  }
  const date = candidates.find(
    (value) => value.qualification === "qualified",
  )?.date;
  if (date === undefined) {
    return {
      ...evidence,
      reasonCounts: {
        ...reasonCounts,
        "no-supported-closing": candidates.length === 0 ? 1 : 0,
      },
      type: "not-resolved",
      reason:
        candidates.length === 0
          ? "no-supported-closing"
          : "no-qualified-closing",
    };
  }
  const year = parseIntegerToken(date.slice(0, 4)).unwrapOr(0);
  if (listedDecisionYear !== undefined && year !== listedDecisionYear) {
    return {
      ...evidence,
      reasonCounts: { ...reasonCounts, "contradicts-metadata": 1 },
      type: "contradicts-metadata",
      reason: "listing-year",
    };
  }
  if (docketYear !== null && year < docketYear) {
    return {
      ...evidence,
      reasonCounts: { ...reasonCounts, "contradicts-metadata": 1 },
      type: "contradicts-metadata",
      reason: "before-docket-year",
    };
  }
  return { ...evidence, type: "resolved", source: "closing-fallback", date };
};
