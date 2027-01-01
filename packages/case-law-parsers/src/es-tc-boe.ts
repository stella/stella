import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";
import { PROVISION_CITATION_TYPE } from "@stll/api-contract/provision-citation";
import { type CheerioAPI, load } from "@stll/html";
import {
  type AnyNode,
  createText,
  type Element,
  isTag,
  isText,
} from "@stll/html/nodes";
import type {
  Block,
  DocumentAst,
  HeadingLevel,
  ParagraphRole,
  TableCell,
} from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, type Inline } from "@stll/legal-ast/inline";
import type { OpinionHeadingKind } from "@stll/legal-ast/separate-opinion-heading";
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";
import { normalizeWordHyphens } from "@stll/legal-ast/word-hyphens";
import { normalizeUnicode } from "@stll/text-normalize";
import { parsePlainDate } from "@stll/time";

import { readBoeProvisions } from "./es-tc-boe-provisions";
import { BOE_HONORIFICS, boeSentences } from "./es-tc-boe-sentences";
import { isHtmlBlock, renderHtmlWhiteSpace } from "./html-whitespace";
import { PUBLISHER_BREAK, publisherCellText } from "./publisher-cell-text";
import { ownTableRows } from "./shared-inlines";
import { isExcludedHtmlTag } from "./visible-html-text";

// HTML parsing removes or replaces NUL, so a literal U+FFFC stays ordinary text.
const IMAGE_MARKER = "\u0000";
const textRun = (source: string) => {
  if (!source.includes(IMAGE_MARKER)) {
    return {
      plainText: source,
      inlines: [{ type: "text" as const, text: source }],
    };
  }
  const inlines: Inline[] = [];
  for (const [index, text] of source.split(IMAGE_MARKER).entries()) {
    if (index > 0) {
      inlines.push(IMAGE_PLACEHOLDER);
    }
    if (text) {
      inlines.push({ type: "text", text });
    }
  }
  return {
    inlines,
    plainText: source.replaceAll(IMAGE_MARKER, () => IMAGE_PLACEHOLDER.text),
  };
};

const SOURCE_SYSTEM = "es-tc-boe";
const COURT = ECLI_COURT_REGISTRY.ES.TC.name;
const BOE_ID = /\bBOE-[AT]-\d{4}-\d+\b/gu;
const RULING_TYPES = ["sentencia", "auto", "declaración"] as const;
const RULING_ABBREVIATIONS: Record<string, (typeof RULING_TYPES)[number]> = {
  stc: "sentencia",
  atc: "auto",
  dtc: "declaración",
};
const CORRECTION = "corrección de errores";
const OTHER_RULING = "otro";
const CORRECTION_HEADINGS = [
  "Corrección de errores",
  "Corrección de erratas",
] as const;
const softJoined = (text: string) =>
  text.replaceAll(PUBLISHER_BREAK.LINE, () => PUBLISHER_BREAK.SPACE);
const CHAMBER_HEADING =
  /^(?:pleno|sala\s+(?:primera|segunda)|secci[óo]n\s+(?:primera|segunda|tercera|cuarta))\.\s+/iu;
const isCorrectionHeading = (title: string) => {
  const heading = title
    .trimStart()
    .replace(CHAMBER_HEADING, "")
    .toLocaleLowerCase("es");
  return CORRECTION_HEADINGS.some(
    (prefix) =>
      heading.startsWith(prefix.toLocaleLowerCase("es")) &&
      !/^[\p{L}\p{M}\d]/u.test(heading.slice(prefix.length)),
  );
};
// Only an explicit notice relation can identify a correction of a correction.
const CORRECTION_LABEL =
  /^(?:corrige|correcci[óo]n(?:es)?(?:\s+de(?:\s+(?<notice>errores|erratas)(?:\s+en(?:\s+BOE)?|\s+de)?)?)?)\b(?:\s+(?:de\s+)?la\s+(?<nested>corrección\s+de\s+(?:errores|erratas))\b)?\s*:?/iu;
// The publisher's label may end in BOE, but a document id is indivisible.
const correctionLabel = (source: string) => {
  const [firstId] = source.matchAll(BOE_ID);
  return CORRECTION_LABEL.exec(source.slice(0, firstId?.index));
};
const RULING_NAME = [
  ...RULING_TYPES,
  ...Object.keys(RULING_ABBREVIATIONS),
].join("|");
const SPANISH_MONTHS = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];
// Anchor to sentence start so a cited ruling mid-sentence ("Contra Auto 45...")
// cannot steal the court's own type, docket or date; capture the printed date
// in the same clause so a bare number never borrows a year from another act.
const PRINTED_DATE = String.raw`de\s+(?<day>\d{1,2})\s+de\s+(?<month>\p{L}+)(?:\s+de\s+(?<year>\d{4}))?`;
const PRINTED_DATE_RE = new RegExp(String.raw`\b${PRINTED_DATE}`, "iu");
const OWN_RULING_START = new RegExp(
  String.raw`(?:^|\.\s+|(?:pleno|sala\s+(?:primera|segunda)|secci[óo]n\s+(?:primera|segunda|tercera|cuarta)):\s+)(?<type>${RULING_NAME})\b`,
  "iu",
);
const RULING_CLAUSE_RE = new RegExp(
  String.raw`^(?:(?:(?:núm\.|número)\s*)?(?<joined>\d+\s+y\s+\d+)(?:(?:,\s*|\s+)${PRINTED_DATE})?|(?:(?:núm\.|número)\s*)?(?<number>\d+\/\d{4})\b(?:(?:,\s*|\s+)${PRINTED_DATE})?|(?:(?:núm\.|número)\s*)?(?<bare>\d+)(?:,\s*|\s+)${PRINTED_DATE}|(?<unnumbered>${PRINTED_DATE})$)`,
  "iu",
);
// Case-sensitive split: stops at ". Recurso" / ". Auto" without breaking "No. 205" or "n.º 205".
const SENTENCE_BREAK = /\.\s+\p{Lu}/u;
const FALLBACK_RULING = new RegExp(
  String.raw`\b(?<type>${RULING_TYPES.join("|")})\s+(?:(?:(?:núm\.|número)\s*)?(?<number>\d+\/\d{4})\b(?:(?:,\s*|\s+)${PRINTED_DATE})?|${PRINTED_DATE})`,
  "iu",
);

const parseIsoDate = (
  day: string | undefined,
  month: string | undefined,
  year: string | undefined,
) => {
  if (!day || !month || !year) {
    return null;
  }
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return parsePlainDate(iso) === null ? null : iso;
};

const readDecisionDate = (
  analysis: string,
  clauseGroups: Record<string, string | undefined> | undefined,
) => {
  const numeric =
    /Fecha de disposición:\s*(?<day>\d{2})\/(?<month>\d{2})\/(?<year>\d{4})/iu.exec(
      analysis,
    )?.groups;
  if (numeric) {
    return parseIsoDate(numeric["day"], numeric["month"], numeric["year"]);
  }
  const monthIndex = SPANISH_MONTHS.indexOf(
    clauseGroups?.["month"]?.toLowerCase() ?? "",
  );
  if (monthIndex === -1) {
    return null;
  }
  return parseIsoDate(
    clauseGroups?.["day"],
    String(monthIndex + 1),
    clauseGroups?.["year"],
  );
};

const PUBLICATION_ROLE = {
  correction: "correction",
  decision: "decision",
  conflict: "role-conflict",
} as const;
const publicationRole = ({
  title,
  listingTitle,
}: {
  title: string;
  listingTitle?: string;
}) => {
  const correction = isCorrectionHeading(title);
  if (
    listingTitle !== undefined &&
    isCorrectionHeading(listingTitle) !== correction
  ) {
    return {
      type: PUBLICATION_ROLE.conflict,
      listingTitle,
      detailTitle: title,
    } as const;
  }
  return correction
    ? ({ type: PUBLICATION_ROLE.correction } as const)
    : ({ type: PUBLICATION_ROLE.decision } as const);
};

const matchRulingClause = (title: string) => {
  const ownStart = OWN_RULING_START.exec(title);
  if (ownStart?.groups !== undefined) {
    const type = ownStart.groups["type"]?.toLowerCase();
    const ownClause = (
      title
        .slice(ownStart.index + ownStart[0].length)
        .split(SENTENCE_BREAK, 1)[0] ?? ""
    )
      .trim()
      .replace(/\.$/u, "");
    const clause = RULING_CLAUSE_RE.exec(ownClause)?.groups;
    if (clause !== undefined) {
      return {
        type,
        number: clause["number"],
        bare: clause["bare"],
        dateGroups: clause,
        // "Unnumbered" is proven only when the date is the end of the ruling's own clause.
        allowsProceedingFallback: clause["unnumbered"] !== undefined,
      };
    }
    return {
      type,
      number: undefined,
      bare: undefined,
      dateGroups: PRINTED_DATE_RE.exec(ownClause)?.groups,
      allowsProceedingFallback: false,
    };
  }
  const fallback = FALLBACK_RULING.exec(title)?.groups;
  return {
    type: fallback?.["type"]?.toLowerCase(),
    number: fallback?.["number"],
    bare: undefined,
    dateGroups: fallback,
    allowsProceedingFallback: true,
  };
};

// A correction often repeats the complete title of its target.
type RulingInput = {
  role: ReturnType<typeof publicationRole>;
  title: string;
  text?: string;
  analysis?: string;
};
const readBoeRuling = ({
  role,
  title,
  text = "",
  analysis = "",
}: RulingInput) => {
  if (role.type !== PUBLICATION_ROLE.decision) {
    return {
      role,
      kind:
        role.type === PUBLICATION_ROLE.correction ? CORRECTION : OTHER_RULING,
      docket: null,
      decisionDate: null,
      ecli: null,
    } as const;
  }
  const matched = matchRulingClause(title);
  const decisionDate = readDecisionDate(analysis, matched.dateGroups);
  const bareDocket =
    matched.bare !== undefined && decisionDate !== null
      ? `${matched.bare}/${decisionDate.slice(0, 4)}`
      : null;
  const proceedingDocket = matched.allowsProceedingFallback
    ? (/\bn\.?º\.?\s*(?<number>\d+\/(?:\d{2}|\d{4}))\b/iu.exec(title)?.groups?.[
        "number"
      ] ?? null)
    : null;

  return {
    role,
    kind:
      RULING_TYPES.find((name) => name === matched.type) ??
      (matched.type === undefined
        ? undefined
        : RULING_ABBREVIATIONS[matched.type]) ??
      OTHER_RULING,
    docket: matched.number ?? bareDocket ?? proceedingDocket,
    decisionDate,
    ecli: /^ECLI:ES:TC:\d{4}:[\w.]+(?=\s|$)/u.exec(text)?.[0] ?? null,
  } as const;
};

const HEADING_LEVELS = new Map<string, HeadingLevel>([
  ["h1", 1],
  ["h2", 2],
  ["h3", 3],
  ["h4", 4],
  ["h5", 5],
  ["h6", 6],
]);

const cellSpan = (value: string | undefined) => {
  const size = value === undefined ? 1 : parseIntegerToken(value).unwrapOr(1);
  return size > 1 ? size : undefined;
};

const readRows = ($: CheerioAPI, table: Element) => {
  const rows: TableCell[][] = [];
  for (const tr of ownTableRows($(table)).toArray()) {
    const cells = $(tr).children("th, td").toArray();
    if (cells.length === 0) {
      continue;
    }
    rows.push(
      cells.map((cell) => {
        const content = publisherCellText($(cell), {
          lineEndingTags: [
            "p",
            "div",
            "li",
            "tr",
            "td",
            "th",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
          ],
        });
        const plainText = $(cell).find("pre").length ? content : content.trim();
        return {
          header: cell.name === "th" ? true : undefined,
          colSpan: cellSpan(cell.attribs["colspan"]),
          rowSpan: cellSpan(cell.attribs["rowspan"]),
          ...textRun(plainText),
        } satisfies TableCell;
      }),
    );
  }
  return rows;
};

type VoteAuthors =
  { type: "unknown" } | { type: "corroborated"; names: [string, ...string[]] };

const VOTE_ROLE = {
  dissent: "dissent",
  concurring: "concurring",
  unknown: "unknown",
} as const;
type BoeVoteRole = OpinionHeadingKind | typeof VOTE_ROLE.unknown;
type BoeVote = {
  role: BoeVoteRole;
  byline: string;
  authors: VoteAuthors;
  headingBlockId: string;
  bodyBlockIds: string[];
};

const VOTE_HEADING =
  /^voto\s+particular\b(?:,?\s+(?:concurrente|discrepante)\b)?/iu;
const VOTE_PARAGRAPH_ROLE = {
  dissent: "dissent",
  concurring: "argumentation",
  unknown: undefined,
} as const satisfies Record<BoeVoteRole, ParagraphRole | undefined>;
const voteRole = (text: string): BoeVoteRole | undefined => {
  if (!VOTE_HEADING.test(text)) {
    return undefined;
  }
  const concurring = /(?<!\p{L})concurrente(?!\p{L})/iu.test(text);
  const dissent = /(?<!\p{L})discrepante(?!\p{L})/iu.test(text);
  if (concurring === dissent) {
    return VOTE_ROLE.unknown;
  }
  return concurring ? VOTE_ROLE.concurring : VOTE_ROLE.dissent;
};

const honorifics = new Set([
  "don",
  "doña",
  ...BOE_HONORIFICS.map((word) => word.toLowerCase()),
]);
const nameTokens = (printed: string) => {
  const tokens = normalizeUnicode(printed, "NFC").trim().split(/\s+/u);
  const start = tokens.findIndex((word) => !honorifics.has(word.toLowerCase()));
  return start === -1 ? [] : tokens.slice(start);
};

// Compare complete name slots, never substrings or parties named in the case
// description. A joinder opens a new slot even after that description.
const bylineNames = (byline: string) =>
  byline
    .replace(VOTE_HEADING, "")
    .replace(/\s+/gu, " ")
    .trim()
    .split(/(?:, ?| )(?:(?:al que|a la que|al cual) )?se (?:adhiere|suma)n? /iu)
    .flatMap((clause) => {
      const list = clause
        .split(/ (?:al auto|a la sentencia|en el recurso|respecto de)\b/iu, 1)
        .at(0);
      return list
        ? list
            .replace(/^(?:(?:\p{L}+ )*?que formulan?|del?) /iu, "")
            .split(/, ?| y /iu)
        : [];
    })
    .map((part) =>
      nameTokens(
        part
          .trim()
          .replace(
            /^(?:(?:el|la|los|las) )?(?:magistrad[oa]s?|president[ea]) /iu,
            "",
          )
          .replace(/\.$/u, ""),
      ),
    );

const corroboratedAuthors = (
  byline: string,
  signature: string,
): VoteAuthors => {
  const candidates = bylineNames(byline);
  const names = new Set<string>();
  for (const signer of signature.split(/\.\s*[–—-]\s*/u).slice(1, -1)) {
    const tokens = nameTokens(signer);
    // Initials and surname particles alone cannot identify a signatory.
    if (
      !tokens.some(
        (word) =>
          /^\p{L}{2}/u.test(word) && !/^(?:de|del|la|las|los)$/iu.test(word),
      )
    ) {
      continue;
    }
    const matches = candidates.some(
      (candidate) =>
        candidate.length === tokens.length &&
        candidate.every(
          (word, index) => word.toLowerCase() === tokens[index]?.toLowerCase(),
        ),
    );
    if (matches) {
      names.add(tokens.join(" "));
    }
  }
  const [first, ...others] = names;
  return first === undefined
    ? { type: "unknown" }
    : { type: "corroborated", names: [first, ...others] };
};

const MAX_SIGNATURE_PARAGRAPH_CHARS = 256;
const SIGNATURE_END = /\bFirmado\s+y\s+rubricado\.$/iu;

// Only walk backwards within the current vote, never across a table, heading
// or long reasoning paragraph. Preserve the publisher blocks for display.
const closingSignature = (blocks: readonly Block[], bodyLength: number) => {
  const lines: string[] = [];
  for (let distance = 1; distance <= bodyLength; distance++) {
    const block = blocks.at(-distance);
    if (
      block?.type !== "paragraph" ||
      (distance > 1 && block.plainText.length > MAX_SIGNATURE_PARAGRAPH_CHARS)
    ) {
      break;
    }
    lines.push(block.plainText);
    if (
      /^Madrid\b/iu.test(block.plainText) ||
      block.plainText.length > MAX_SIGNATURE_PARAGRAPH_CHARS
    ) {
      break;
    }
  }
  return lines.toReversed().join(" ");
};

const readBody = ($: CheerioAPI, root: Element) => {
  const blocks: Block[] = [];
  const votes: BoeVote[] = [];
  let activeVote: BoeVote | undefined;
  const attachToVote = ({ id, plainText }: Pick<Block, "id" | "plainText">) => {
    if (!activeVote) {
      return;
    }
    activeVote.bodyBlockIds.push(id);
    if (/\brubricado\.$/iu.test(plainText)) {
      const signature = closingSignature(
        blocks,
        activeVote.bodyBlockIds.length,
      );
      if (SIGNATURE_END.test(signature)) {
        activeVote.authors = corroboratedAuthors(activeVote.byline, signature);
        activeVote = undefined;
      }
    }
  };
  let buffer = "";
  let level: HeadingLevel | undefined;
  let voteHeading = false;
  const flush = (preformatted?: string) => {
    const run = preformatted ?? buffer.trim();
    const headingRole = voteHeading ? voteRole(run) : undefined;
    const lines =
      headingRole || preformatted !== undefined ? [run] : run.split("\n");
    for (const [index, line] of lines.entries()) {
      const value = preformatted ?? line.trim();
      if (!value) {
        continue;
      }
      const ordinal = blocks.length + 1;
      const id = `b${ordinal}`;
      const role = index === 0 ? headingRole : undefined;
      const paragraph = { id, ...textRun(value) };
      if (role !== undefined || level !== undefined) {
        blocks.push({
          ...paragraph,
          type: "heading",
          level: level ?? 2,
          role: "section-heading",
          anchorId: positionalBlockAnchor({ kind: "h", ordinal }),
        });
      } else {
        const paragraphRole =
          activeVote && VOTE_PARAGRAPH_ROLE[activeVote.role];
        blocks.push({
          ...paragraph,
          type: "paragraph",
          ...(paragraphRole === undefined ? {} : { role: paragraphRole }),
          anchorId: positionalBlockAnchor({ kind: "p", ordinal }),
        });
      }
      if (role !== undefined) {
        level = undefined;
        activeVote = {
          role,
          byline: paragraph.plainText,
          authors: { type: "unknown" },
          headingBlockId: id,
          bodyBlockIds: [],
        };
        votes.push(activeVote);
      } else {
        attachToVote(paragraph);
      }
    }
    buffer = "";
    voteHeading = false;
    level = undefined;
  };

  // End the text run on both edges of a block, including anonymous text
  // next to a heading. Inline elements stay on the same text run.
  const pending: (AnyNode | null)[] = root.children.toReversed();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node === null) {
      flush();
    } else if (isText(node)) {
      buffer += node.data;
    } else if (isTag(node) && !isExcludedHtmlTag(node.name)) {
      if (node.name === "pre") {
        flush();
        flush(publisherCellText($(node)));
        continue;
      }
      if (node.name === "table") {
        flush();
        buffer = publisherCellText($(node).children("caption"));
        flush();
        const rows = readRows($, node);
        if (rows.length === 0) {
          continue;
        }
        const ordinal = blocks.length + 1;
        const id = `b${ordinal}`;
        const table = {
          id,
          type: "table",
          rows,
          anchorId: positionalBlockAnchor({ kind: "t", ordinal }),
          plainText: rows
            .map((row) => row.map((cell) => cell.plainText).join("\t"))
            .join("\n"),
        } satisfies Block;
        blocks.push(table);
        attachToVote(table);
        continue;
      }
      if (isHtmlBlock(node)) {
        flush();
        // Earlier supplements use the same centred style for section titles
        // and the opening formula. Only the former start a new section.
        const section =
          $(node).hasClass("centro_negrita") ||
          ($(node).hasClass("centro_redonda") &&
            /^(?:[IVXL]+\.|FALLO$)/u.test(publisherCellText($(node)).trim()));
        level = HEADING_LEVELS.get(node.name) ?? (section ? 2 : undefined);
        voteHeading = node.name === "p" && $(node).hasClass("centro_cursiva");
        pending.push(null);
      }
      if (node.children.length === 0) {
        // Preserve hard block boundaries and preformatted text. A publisher
        // line break inside a paragraph is a word boundary in the same span.
        buffer += softJoined(publisherCellText($(node)));
      }
      for (const child of node.children.toReversed()) {
        pending.push(child);
      }
    }
  }
  flush();
  return {
    blocks,
    votes,
    text: blocks.map((block) => block.plainText).join("\n\n"),
  };
};

const LIST_CONJUNCTION = String.raw`\b(?:y|e|así\s+como)\b`;
const LIST_SEPARATOR = String.raw`(?:,(?:\s*${LIST_CONJUNCTION})?|${LIST_CONJUNCTION})`;
const CAPTION_SUFFIX = new RegExp(
  String.raw`(?:[.!?;]|${LIST_SEPARATOR})$`,
  "iu",
);

// Sticky matching consumes a single uninterrupted list. Unknown prose ends
// the run even when a later reference has a complete decision caption.

const CAPTION_DATE = String.raw`(?:,?\s+de\s+\d{1,2}\s+de\s+(?:${SPANISH_MONTHS.join("|")})(?:\s+de\s+\d{4})?)\b`;
const CAPTION_NUMBER = String.raw`(?:(?:números?|núms?\.)\s*)?\d+(?:\/\d+)?\b`;
const CAPTION_KIND = String.raw`(?<kind>sentencias?|autos?|declaración)\b`;
const CAPTION_ARTICLE = String.raw`(?:las?|los|el)`;
const CAPTION_PREFIX = String.raw`(?:(?:de|en|a)(?:\s+${CAPTION_ARTICLE})?|del|al|${CAPTION_ARTICLE})`;
const CAPTION = String.raw`(?:${CAPTION_PREFIX}\s+)?(?:${CAPTION_KIND}(?:\s+${CAPTION_NUMBER})?|(?<docket>${CAPTION_NUMBER}))(?:${CAPTION_DATE})?`;
const COMPLETE_CAPTION = new RegExp(String.raw`\b${CAPTION}`, "giu");

// Match the printed caption independently of the link boundary. A link on
// just the article or the court act still belongs after the docket and date.
const placeCaptionLinks = ({
  marked,
  marker,
}: {
  marked: string;
  marker: string;
}) => {
  const parts = marked.split(marker);
  if (parts.length === 1) {
    return marked;
  }
  let text = "";
  const links: { at: number; ids: string }[] = [];
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 0) {
      text += part;
    } else {
      links.push({ at: text.length, ids: part });
    }
  }
  const captions = text.matchAll(COMPLETE_CAPTION);
  let caption = captions.next().value;
  let start = 0;
  const output: string[] = [];
  for (const { at, ids } of links) {
    while (caption && caption.index + caption[0].length < at) {
      caption = captions.next().value;
    }
    const end =
      caption && caption.index < at ? caption.index + caption[0].length : at;
    output.push(text.slice(start, end), " ", ids, " ");
    start = end;
  }
  output.push(text.slice(start));
  return output.join("");
};

// Links are list tokens in their printed position. Reading a clone preserves
// the displayed captions and uses the same soft breaks as the decision.
const correctionText = ($: CheerioAPI, node: Element) => {
  const copy = $(node).clone();
  if (node.name === "li") {
    copy.children("ul, ol").remove();
  }
  const original = publisherCellText(copy);
  let marker = "\uE000";
  while (original.includes(marker)) {
    marker += marker;
  }
  for (const anchor of copy.find("a[href]").toArray()) {
    const link = $(anchor);
    const targets = link.attr("href")?.match(BOE_ID);
    if (targets) {
      const caption = softJoined(publisherCellText(link)).trim();
      const printed = new Set(caption.match(BOE_ID));
      const missing = targets.filter((id) => !printed.has(id));
      if (!missing.length) {
        continue;
      }
      // Preserve incidental markers in the caption and keep the href
      // inside its sentence even when punctuation is part of the link.
      const end = CAPTION_SUFFIX.exec(caption)?.index ?? caption.length;
      // A boundary space can belong to the anchor itself (including a
      // trailing soft break), so isolate the inserted reference on both sides.
      link.text(
        ` ${caption.slice(0, end)} ${marker}${missing.join(", ")}${marker} ${caption.slice(end)} `,
      );
    }
  }
  const marked = copy
    .toArray()
    .map((root) => readBody($, root).text)
    .join("\n\n");
  return placeCaptionLinks({ marked, marker });
};

const correctionItem = (separator: string) =>
  new RegExp(
    String.raw`(?:^|\s*${separator}\s*)(?:${CAPTION}\s*)?(?:\(\s*(?:Ref\.\s*)?(?<wrapped>${BOE_ID.source})\s*\)|(?:Ref\.\s*)?(?<bare>${BOE_ID.source}))`,
    "giyu",
  );
const CORRECTION_ITEM = correctionItem(LIST_SEPARATOR);
const LATER_ITEM = correctionItem(String.raw`(?:,(?:\s*\b[ye]\b)?|\b[ye]\b)`);
const HISTORICAL_SUPPLEMENT = "BOE-T-";
const CORRECTION_DIRECTION = {
  forward: "corrects",
  reverse: "correctedBy",
  later: "later-panel",
} as const;
type CorrectionDirection =
  (typeof CORRECTION_DIRECTION)[keyof typeof CORRECTION_DIRECTION];
// The synthetic href token can precede the same reference printed outside
// the link. Collapse only identical whole ids in the matching copy.
const REPEATED_BOE_ID = new RegExp(
  String.raw`(${BOE_ID.source})\s+(?:\(\s*(?:Ref\.\s*)?\1\b\s*\)|(?:Ref\.\s*)?\1\b)`,
  "giu",
);
const addCorrectionClause = (
  target: Set<string>,
  source: string,
  direction: CorrectionDirection,
) => {
  const trimmed = source.trimStart();
  const label = correctionLabel(trimmed);
  if (!label) {
    return;
  }
  const reverse = direction !== CORRECTION_DIRECTION.forward;
  if (reverse && !label.groups?.["notice"]) {
    return;
  }
  const remainder = trimmed
    .slice(label[0].length)
    .trimStart()
    .replaceAll(REPEATED_BOE_ID, "$1");
  let decisionInScope = false;
  const later = direction === CORRECTION_DIRECTION.later;
  let noticeInScope = later;
  for (const item of remainder.matchAll(later ? LATER_ITEM : CORRECTION_ITEM)) {
    const wrapped = item.groups?.["wrapped"];
    const id = wrapped ?? item.groups?.["bare"];
    if (!id) {
      break;
    }
    // A bare BOE-A id cannot distinguish a judgment from legislation.
    if (
      item.index !== 0 &&
      (wrapped === undefined ||
        item.groups?.["kind"] !== undefined ||
        item.groups?.["docket"] !== undefined)
    ) {
      noticeInScope = false;
    }
    const explicitNotice =
      noticeInScope ||
      (item.index === 0 && (reverse || label.groups?.["nested"] !== undefined));
    decisionInScope =
      item.groups?.["kind"] !== undefined ||
      (decisionInScope && item.groups?.["docket"] !== undefined);
    if (
      decisionInScope ||
      explicitNotice ||
      id.startsWith(HISTORICAL_SUPPLEMENT)
    ) {
      target.add(id);
    }
  }
};

const addCorrectionRun = (
  target: Set<string>,
  source: string,
  direction: CorrectionDirection,
) => {
  for (const clause of source.split(";")) {
    addCorrectionClause(target, clause, direction);
  }
};

const addCorrectionSentences = (
  target: Set<string>,
  source: string,
  direction: CorrectionDirection,
) => {
  for (const sentence of boeSentences(source)) {
    addCorrectionRun(target, sentence.text, direction);
  }
};

const TARGET_CONFLICT = "target-conflict";
type TargetComparison = {
  id: string;
  listingTitle: string | undefined;
  detailTargets: ReadonlySet<string>;
};
const resolveTargets = ({
  id,
  listingTitle,
  detailTargets,
}: TargetComparison) => {
  const listingTargets = new Set<string>();
  if (listingTitle !== undefined) {
    addCorrectionRun(
      listingTargets,
      listingTitle,
      CORRECTION_DIRECTION.forward,
    );
    listingTargets.delete(id);
  }
  const listingBoeIds = [...listingTargets];
  const detailBoeIds = [...detailTargets];
  if (detailTargets.size === 0) {
    return { correctsBoeIds: listingBoeIds };
  }
  if (
    listingTargets.size === 0 ||
    (listingTargets.size === detailTargets.size &&
      listingBoeIds.every((target) => detailTargets.has(target)))
  ) {
    return { correctsBoeIds: detailBoeIds };
  }
  return {
    correctsBoeIds: [],
    targetConflict: {
      type: TARGET_CONFLICT,
      listingBoeIds,
      detailBoeIds,
    } as const,
  };
};

// A PDF-only publication has a single heading and no analysis rows.
export const readBoeListing = ({
  id,
  title,
}: {
  id: string;
  title: string;
}) => {
  const role = publicationRole({ title });
  const corrects = new Set<string>();
  if (role.type === PUBLICATION_ROLE.correction) {
    addCorrectionRun(corrects, title, CORRECTION_DIRECTION.forward);
  }
  corrects.delete(id);
  const references = new Set(title.match(BOE_ID));
  references.delete(id);
  return {
    ...readBoeRuling({ role, title }),
    correctsBoeIds: [...corrects],
    referencedBoeIds: [...references],
  };
};

export const parseEsTcBoeDetail = (
  html: string,
  listing?: { listingTitle: string },
) => {
  // The HTML5 tree builder consumes the first newline of a pre and folds
  // CRLF. Use the HTML tokenizer that preserves source whitespace for these pages.
  const $ = load(
    html,
    /<pre[\s>]/iu.test(html) ? { xml: { xmlMode: false } } : undefined,
  );
  const titleNode = $(".documento-tit").get(0);
  if (!titleNode) {
    return null;
  }
  const title = softJoined(publisherCellText($(titleNode))).trim();
  const id = $(".metadatos dd")
    .toArray()
    .map((node) => publisherCellText($(node)).trim())
    .find((value) => value.match(BOE_ID)?.at(0) === value);
  const body = $("#textoxslt");
  const root = body.get(0);
  if (!id || !title || !root || body.length !== 1) {
    return null;
  }
  const role = publicationRole({ title, ...listing });
  // Rendering preformatted blocks replaces their children, including anchors.
  const links = $(
    ".documento-tit a[href], #analisis a[href], #textoxslt a[href]",
  )
    .toArray()
    .map((node) => $(node).attr("href"))
    .join(" ");
  // Materialize image descriptions before the shared whitespace walk so
  // prose, captions and table cells all retain the same reading order.
  for (const image of body.find("img").toArray()) {
    const descriptions = [image.attribs["alt"], image.attribs["title"]]
      .filter((value) => value?.trim())
      .join(" ");
    $(image).replaceWith(createText(descriptions || IMAGE_MARKER));
  }
  // The prose renderer inserts a newline at block edges. Keep pre text
  // independently so that inserted boundary never becomes printed content.
  const preformatted = body
    .find("pre")
    .toArray()
    .map((node) => ({
      node,
      text: publisherCellText($(node)),
    }));
  renderHtmlWhiteSpace(root);
  const correctionBody =
    role.type === PUBLICATION_ROLE.correction
      ? correctionText($, root)
      : undefined;
  for (const { node, text } of preformatted) {
    $(node).empty().append(createText(text));
  }
  const { blocks, votes, text: printed } = readBody($, root);
  const text = normalizeWordHyphens(printed);
  if (!text) {
    return null;
  }

  const analysis = publisherCellText($("#analisis"), {
    lineEndingTags: ["li"],
  });
  const content = [title, text, analysis].join("\n");
  const references =
    [content, links, listing?.listingTitle].join("\n").match(BOE_ID) ?? [];
  const ruling = readBoeRuling({ role, title, text, analysis });
  const { provisionCitations, provisionMentions } = readBoeProvisions(text);
  // A single correction may list several decisions under one heading.
  // BOE repeats later references under both its date and subject tabs.
  const corrects = new Set<string>();
  const correctedBy = new Set<string>();
  if (correctionBody !== undefined) {
    addCorrectionRun(
      corrects,
      correctionText($, titleNode),
      CORRECTION_DIRECTION.forward,
    );
    addCorrectionSentences(
      corrects,
      correctionBody,
      CORRECTION_DIRECTION.forward,
    );
  }
  const ordinaryDirection =
    role.type === PUBLICATION_ROLE.correction
      ? CORRECTION_DIRECTION.forward
      : CORRECTION_DIRECTION.reverse;
  for (const node of $("#analisis li").toArray()) {
    const row = $(node);
    const isLater = row.closest(".refpost-wrapper, .refpost-panel").length > 0;
    // The later-publications panel establishes direction independently of the headings.
    if (!isLater && role.type === PUBLICATION_ROLE.conflict) {
      continue;
    }
    const direction = isLater ? CORRECTION_DIRECTION.later : ordinaryDirection;
    const target =
      direction === CORRECTION_DIRECTION.forward ? corrects : correctedBy;
    const rowText = correctionText($, node).trim();
    addCorrectionSentences(target, rowText, direction);
    if (correctionLabel(rowText)?.[0] === rowText) {
      for (const child of row.children("ul, ol").children("li").toArray()) {
        addCorrectionSentences(
          target,
          `${rowText} ${correctionText($, child)}`,
          direction,
        );
      }
    }
  }
  corrects.delete(id);
  correctedBy.delete(id);
  const documentAst = {
    version: 1,
    source: {
      system: SOURCE_SYSTEM,
      documentId: id,
      webUrl: `https://www.boe.es/diario_boe/txt.php?id=${id}`,
      printUrl: "",
    },
    metadata: {
      court: COURT,
      caseNumber: ruling.docket,
      decisionDate: ruling.decisionDate,
      decisionType: ruling.kind,
      ecli: ruling.ecli,
      keywords: [],
      statutes: provisionCitations.flatMap((citation) =>
        citation.type === PROVISION_CITATION_TYPE.PARSED ? [citation.text] : [],
      ),
    },
    blocks,
  } satisfies DocumentAst;
  return {
    id,
    title,
    text,
    documentAst,
    votes,
    ...ruling,
    ...resolveTargets({
      id,
      listingTitle:
        role.type === PUBLICATION_ROLE.correction
          ? listing?.listingTitle
          : undefined,
      detailTargets: corrects,
    }),
    correctedByBoeIds: [...correctedBy],
    referencedBoeIds: [
      ...new Set(references.filter((reference) => reference !== id)),
    ],
    provisionCitations,
    provisionMentions,
  };
};
