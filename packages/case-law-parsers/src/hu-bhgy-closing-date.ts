import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import type { DecisionDocumentAst } from "@stll/legal-ast/document-ast";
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
const DATE_PARTS = new RegExp(DATE, "iu");
const OTHER_EVENT =
  /első\s*fok|másod\s*fok|tárgyalás|közigazgatási|támadott|szület|határid|idézet|határozat|ítélet|végzés|kelte|ideje|dátuma|szerződés|időközben/iu;
const DATE_LABEL =
  /kelte|keltez|helye\s+és\s+ideje|dátum|időpont|szület|határid/iu;
const FOREIGN_SECTION = /^(?:az?\s+)?(?:első|másod)\s*fokú(?:\s|:|$)/iu;
const ANNEX =
  /^(?:(?:melléklet|függelék|záradék)(?:\s|:|$)|(?:(?:ez\s+)?a\s+)?kiadmány(?:\s|:|$))/iu;
const OWN_SECTION = /^(?:indokolás|zárórész):?$/iu;
const isEventLabelLine = (text: string): boolean =>
  text.length <= 180 &&
  (text.endsWith(":") ||
    DATE_LABEL.test(text) ||
    FOREIGN_SECTION.test(text) ||
    (OTHER_EVENT.test(text) && !/[.!?]$/u.test(text)));

const REASONS = [
  "quoted",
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
    | "no-supported-closing",
    number
  >
>;
export type HuDecisionDateCandidate = {
  readonly blockId: string;
  readonly visualLine: number;
  readonly text: string;
  readonly date: string;
  readonly qualification: "qualified" | Rejection;
  readonly quoted: boolean;
  readonly eventLabel: string | null;
};
type Evidence = {
  readonly candidates: readonly HuDecisionDateCandidate[];
  readonly reasonCounts: ReasonCounts;
};
type FallbackEvidence = Evidence & {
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
      readonly reason: "no-supported-closing" | "no-qualified-closing";
    })
  | (FallbackEvidence & {
      readonly type: "ambiguous";
      readonly reason: "distinct-qualified-dates";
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
  readonly quoted: boolean;
  readonly afterAnnex: boolean;
  readonly eventLabel: string | null;
};
const QUOTE_OPENERS = new Map<string, readonly string[]>([
  ["'", ["'"]],
  ['"', ['"']],
  ["„", ["“", "”"]],
  ["“", ["”"]],
  ["«", ["»"]],
  ["‘", ["’"]],
  ["‚", ["‘", "’"]],
]);
const QUOTE_MARK = /["'„“”«»‘’‚]/u;
const advanceQuoteScope = (
  text: string,
  stack: (readonly string[])[],
): void => {
  const characters = [...text];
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
    }
  }
};

/** Read the v34 AST without changing its blocks or assigning new roles. */
const linesOf = (ast: DecisionDocumentAst): readonly Line[] => {
  const lines: Line[] = [];
  const quotes: (readonly string[])[] = [];
  let afterAnnex = false;
  let eventLabel: string | null = null;
  const append = (
    blockId: string,
    text: string,
    table: boolean,
    options: { certification?: boolean; heading?: boolean } = {},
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
      if (
        !quoted &&
        options.heading === true &&
        OWN_SECTION.test(line.replace(/\s+/gu, ""))
      ) {
        eventLabel = null;
      } else if (!quoted && isEventLabelLine(line)) {
        // Unknown labels cannot be reset by a generic Kelt/Keltezés label.
        eventLabel = eventLabel === null ? line : `${eventLabel}\n${line}`;
      }
      lines.push({
        blockId,
        visualLine,
        text: line,
        table,
        quoted,
        afterAnnex,
        eventLabel,
      });
      advanceQuoteScope(line, quotes);
    }
  };
  for (const block of ast.blocks) {
    if (block.type === "paragraph" && block.role === "apparatus") {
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
    });
  }
  return lines;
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
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return parsePlainDate(date) === null ? undefined : date;
};

const ROLES = [
  "a tanács elnöke",
  "a tanács tagja",
  "tanácselnök",
  "előadó bíró",
  "bíró",
].join("|");
const CONTINUATION_ROLES = `${ROLES}|előadó`;
const NAME = String.raw`(?:[Dd]r\.\s*)?\p{Lu}[\p{L}-]+(?:\s+(?:[Dd]r\.\s*)?\p{Lu}[\p{L}-]+){1,6}`;
const SIGNED = new RegExp(
  String.raw`^(?:${NAME}\s+s\.?\s*k\.(?:\s+(?:${CONTINUATION_ROLES}))?[,;/\s]*)+$`,
  "u",
);
const NAMED_ROLE = new RegExp(String.raw`^${NAME}\s+(?:${ROLES})$`, "u");
const ROLE = new RegExp(
  String.raw`^(?:(?:${CONTINUATION_ROLES})[,;/\s]*)+$`,
  "iu",
);

/** A tail must contain positive bench signature evidence; EOF is not evidence. */
const signatureTailOf = (lines: readonly Line[]): "qualified" | Rejection => {
  let signatures = 0;
  for (const line of lines) {
    if (line.afterAnnex) {
      break;
    }
    if (line.quoted || line.eventLabel !== null) {
      return "continued-body";
    }
    if (!line.table && calendarDateOf(line.text) !== undefined) {
      continue;
    }
    if (SIGNED.test(line.text) || NAMED_ROLE.test(line.text)) {
      signatures += 1;
      continue;
    }
    if (signatures > 0 && ROLE.test(line.text)) {
      continue;
    }
    return "continued-body";
  }
  return signatures > 0 ? "qualified" : "signature-tail-absent";
};

const candidatesOf = (
  lines: readonly Line[],
): readonly HuDecisionDateCandidate[] => {
  const candidates: HuDecisionDateCandidate[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.table) {
      continue;
    }
    const date = calendarDateOf(line.text);
    if (date === undefined) {
      continue;
    }
    let qualification: HuDecisionDateCandidate["qualification"];
    if (line.afterAnnex) {
      qualification = "after-annex";
    } else if (line.quoted) {
      qualification = "quoted";
    } else if (
      OTHER_EVENT.test(line.text) ||
      (line.eventLabel !== null && OTHER_EVENT.test(line.eventLabel))
    ) {
      qualification = "other-event";
    } else if (line.eventLabel !== null) {
      qualification = "unresolved-label";
    } else {
      qualification = signatureTailOf(lines.slice(index + 1));
    }
    candidates.push({
      blockId: line.blockId,
      visualLine: line.visualLine,
      text: line.text,
      date,
      qualification,
      quoted: line.quoted,
      eventLabel: line.eventLabel,
    });
  }
  return candidates;
};

export const readHuClosingDateFallback = ({
  ast,
  listedCaseNumber,
  listedDecisionYear,
}: {
  ast: DecisionDocumentAst;
  listedCaseNumber: string;
  listedDecisionYear: number | undefined;
}): HuDecisionDateResolution => {
  const candidates = candidatesOf(linesOf(ast));
  const dates = [
    ...new Set(
      candidates
        .filter((value) => value.qualification === "qualified")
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
  const docket = DECISION_DOCKET_GRAMMARS.HUN.parse(listedCaseNumber);
  const docketYear =
    docket === null
      ? null
      : parseIntegerToken(
          /\/(\d{4})(?:\/|\.?$)/u.exec(docket.formatted)?.[1],
        ).unwrapOr(null);
  const evidence: FallbackEvidence = {
    candidates,
    reasonCounts,
    proposedDate: dates.length === 1 ? (dates.at(0) ?? null) : null,
    listedDecisionYear: listedDecisionYear ?? null,
    docketYear,
  };
  if (dates.length > 1) {
    return {
      ...evidence,
      reasonCounts: { ...reasonCounts, ambiguous: 1 },
      type: "ambiguous",
      reason: "distinct-qualified-dates",
    };
  }
  const date = dates.at(0);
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
