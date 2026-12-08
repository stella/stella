// parser-output-unchanged: the non-breaking hyphen is read from its shared owner; the emitted character is the same U+2011.
import { Result, TaggedError } from "better-result";
import { type Element, parseXmlDocument } from "slimdom";

import {
  assertXmlResourceLimits,
  createXmlPackageBudget,
} from "@stll/docx-core/xml/limits";
import { ZipArchive } from "@stll/docx-core/zip";
import type {
  Block,
  DecisionDocumentAst,
  HeadingLevel,
  Inline,
  ParagraphNote,
  ParagraphRole,
  TableCell,
} from "@stll/legal-ast/document-ast";
import type {
  DecisionSection,
  DecisionSectionType,
} from "@stll/legal-ast/document-types";
import {
  normalizeInlineLine,
  stripInlineLinePrefix,
} from "@stll/legal-ast/inline-line";
import { continuesAcrossPageBreak } from "@stll/legal-ast/page-furniture";
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";
import { WORD_NON_BREAKING_HYPHEN } from "@stll/legal-ast/word-hyphens";

import { createWordNoteReader } from "./coe-echr-notes";
import {
  createWordNumbering,
  createWordStyleReader,
  createWordVisibleChildren,
  enabled,
  integer,
  isWordElement,
  readWordInlineText,
  wordAttr,
  wordChild,
  wordChildren,
  wordDescendants,
  type WordVisibleChildren,
} from "./coe-echr-word";

type ParseEchrDecisionInput = {
  docx: Uint8Array;
  itemId: string;
  sourceUrl: string;
  caseNumber: string;
  court: string;
  ecli?: string | null | undefined;
  decisionDate?: string | null | undefined;
  decisionType?: string | null | undefined;
  keywords?: readonly string[] | undefined;
};

class EchrDocxParseError extends TaggedError("EchrDocxParseError")<{
  message: string;
}> {}

const ARCHIVE_LIMITS = {
  maxEntries: 128,
  maxEntryBytes: 16 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
};

const NAMED_HEADINGS = new Map<string, HeadingLevel>([
  ["JuHHead", 1],
  ["JuHArticle", 2],
  ["JuHIRoman", 2],
  ["JuHA", 3],
  ["JuH1", 4],
  ["JuHa0", 5],
  ["JuHi", 6],
  ["JuHalpha", 6],
  ["OpiHHead", 1],
  ["ECHRHeading1", 1],
  ["ECHRHeading2", 2],
  ["ECHRHeading3", 3],
  ["ECHRHeading4", 4],
  ["ECHRHeading5", 5],
  ["ECHRHeading6", 6],
]);
const LEVELS = [1, 2, 3, 4, 5, 6] as const;
const PINPOINT_STYLES = new Set(["ECHRPara", "JuPara", "OpiPara"]);
const PINPOINT_SEQUENCE = /^\s*SEQ\s+level0(?:\s|$)/iu;
const PINPOINT_LABEL = /^(?<number>[1-9]\d{0,7})\s*\.\s+/u;
const DECISION_COVER_TITLE_STYLES = new Set(["DecHTitle", "DecHCase"]);

const SECTION_TYPES = {
  history:
    /^(?:PROCEDURE|PROCÉDURE|(?:AS TO )?THE FACTS|EN FAIT|LES FAITS|RELEVANT LEGAL FRAMEWORK|CADRE JURIDIQUE PERTINENT)$/iu,
  argumentation: /^(?:(?:AS TO )?THE LAW|EN DROIT)$/iu,
  ruling: /^(?:FOR THESE REASONS\b|PAR CES MOTIFS\b)/iu,
  dissent:
    /^(?:(?:JOINT |PARTLY |PARTIALLY |SEPARATE )*(?:DISSENTING|CONCURRING|SEPARATE) OPINION\b|OPINION OF\b|OPINION (?:SÉPARÉE|DISSIDENTE|CONCORDANTE|EN PARTIE|DU JUGE|DE LA JUGE)\b)/iu,
} as const satisfies Record<
  Extract<
    DecisionSectionType,
    "history" | "argumentation" | "ruling" | "dissent"
  >,
  RegExp
>;
const PARAGRAPH_ROLES = {
  header: undefined,
  history: "history",
  argumentation: "argumentation",
  ruling: "holding",
  dissent: "dissent",
  footer: "closing",
  unknown: undefined,
} as const satisfies Record<DecisionSectionType, ParagraphRole | undefined>;

const sectionTypeOf = (text: string) => {
  const normalized = text.replace(/\s+/gu, " ").trim();
  for (const type of [
    "history",
    "argumentation",
    "ruling",
    "dissent",
  ] as const) {
    if (SECTION_TYPES[type].test(normalized)) {
      return type;
    }
  }
  return undefined;
};

const readParts = async (archive: ZipArchive) => {
  const budget = createXmlPackageBudget();
  const read = async (partPath: string) => {
    const xml = await archive.entry(partPath)?.text();
    if (xml === undefined) {
      return Result.ok(undefined);
    }
    if (/<!DOCTYPE\b/iu.test(xml)) {
      return Result.err(
        new EchrDocxParseError({
          message: "HUDOC Word part has a document type declaration",
        }),
      );
    }
    assertXmlResourceLimits({ xml, partPath, budget });
    return Result.ok(parseXmlDocument(xml));
  };
  const [document, styles, numbering, footnotes, endnotes, settings] =
    await Promise.all([
      read("word/document.xml"),
      read("word/styles.xml"),
      read("word/numbering.xml"),
      read("word/footnotes.xml"),
      read("word/endnotes.xml"),
      read("word/settings.xml"),
    ]);
  return Result.gen(function* () {
    return Result.ok({
      document: yield* document,
      styles: yield* styles,
      numbering: yield* numbering,
      footnotes: yield* footnotes,
      endnotes: yield* endnotes,
      settings: yield* settings,
    });
  });
};

const readDocxInlines = (
  container: Element,
  notes: ReturnType<typeof createWordNoteReader>,
  visibleChildren: WordVisibleChildren,
) => {
  const nestedParagraphs: Element[] = [];
  const read = (node: Element): Inline[] => {
    if (!isWordElement(node)) {
      return visibleChildren(node).flatMap(read);
    }
    const { localName } = node;
    switch (localName) {
      case "p":
        nestedParagraphs.push(node);
        return [];
      case "t":
      case "sym": {
        const text = readWordInlineText(node);
        return text === undefined ? [] : [{ type: "text", text }];
      }
      case "tab":
      case "ptab":
        return [{ type: "text", text: "\t" }];
      case "noBreakHyphen":
        return [{ type: "text", text: WORD_NON_BREAKING_HYPHEN }];
      case "softHyphen":
        return [{ type: "text", text: "\u00ad" }];
      case "br":
        if (wordAttr(node, "type") === "page") {
          notes.pageBreak();
        }
        return [{ type: "line-break" }];
      case "cr":
        return [{ type: "line-break" }];
      case "lastRenderedPageBreak":
        notes.pageBreak();
        return [];
      case "footnoteReference":
        return notes.reference(node, "footnote");
      case "endnoteReference":
        return notes.reference(node, "endnote");
      case "r": {
        const props = wordChild(node, "rPr");
        let children = visibleChildren(node).flatMap(read);
        if (children.length === 0) {
          return [];
        }
        const vert = wordAttr(wordChild(props, "vertAlign"));
        if (vert === "superscript" || vert === "subscript") {
          children = [{ type: vert, children }];
        }
        if (enabled(props, "i")) {
          children = [{ type: "italic", children }];
        }
        if (enabled(props, "b")) {
          children = [{ type: "bold", children }];
        }
        return children;
      }
      default:
        return visibleChildren(node).flatMap(read);
    }
  };
  return {
    inlines: visibleChildren(container).flatMap(read),
    nestedParagraphs,
  };
};

const readTable = (
  table: Element,
  readParagraph: (element: Element) => ReturnType<typeof normalizeInlineLine>,
  visibleChildren: WordVisibleChildren,
) => {
  const merges = new Map<number, TableCell>();
  const rows = wordChildren(table, "tr").map((row): TableCell[] => {
    const header = enabled(wordChild(row, "trPr"), "tblHeader");
    let column =
      integer(wordAttr(wordChild(wordChild(row, "trPr"), "gridBefore"))) ?? 0;
    return wordChildren(row, "tc").flatMap((source): TableCell[] => {
      const props = wordChild(source, "tcPr");
      const start = column;
      const span = integer(wordAttr(wordChild(props, "gridSpan"))) ?? 1;
      column += span;
      const inlines = visibleParagraphs(source, visibleChildren).flatMap(
        (p, index) => {
          const line = readParagraph(p);
          return index === 0
            ? line.inlines
            : [{ type: "line-break" } as const, ...line.inlines];
        },
      );
      const line = normalizeInlineLine(inlines);
      const merge = wordChild(props, "vMerge");
      const previous = merges.get(start);
      if (
        merge !== undefined &&
        wordAttr(merge) !== "restart" &&
        previous !== undefined &&
        !line.plainText
      ) {
        previous.rowSpan = (previous.rowSpan ?? 1) + 1;
        return [];
      }
      const cell: TableCell = {
        inlines: line.inlines,
        plainText: line.plainText,
        colSpan: span > 1 ? span : undefined,
        header: header ? true : undefined,
      };
      merges.delete(start);
      if (merge !== undefined && wordAttr(merge) === "restart") {
        merges.set(start, cell);
      }
      return [cell];
    });
  });
  const plainText = rows
    .map((row) => row.map((cell) => cell.plainText).join("\t"))
    .join("\n");
  return { rows, plainText };
};

const visibleParagraphs = (
  node: Element,
  visibleChildren: WordVisibleChildren,
): Element[] =>
  visibleChildren(node).flatMap((child) =>
    isWordElement(child) && child.localName === "p"
      ? [child, ...visibleParagraphs(child, visibleChildren)]
      : visibleParagraphs(child, visibleChildren),
  );

const paragraphRoleOf = (
  style: string,
  section: DecisionSectionType,
  number: number | undefined,
): ParagraphRole | undefined => {
  if (style === "JuSigned") {
    return "signature";
  }
  if (style === "JuParaLast") {
    return "closing";
  }
  if (section === "header" && style === "JuPara" && number === undefined) {
    return "intro";
  }
  return PARAGRAPH_ROLES[section];
};

const isRecitalContinuation = (previous: Block | undefined, text: string) =>
  previous?.type === "paragraph" &&
  previous.role === "intro" &&
  previous.plainText.endsWith(",") &&
  continuesAcrossPageBreak(previous.plainText, text);

type WordParts = Extract<
  Awaited<ReturnType<typeof readParts>>,
  { status: "ok" }
>["value"];

type EchrStructureDiagnostic = {
  type: "paragraph-number-conflict";
  literal: number;
  generated: number | string;
};

const createParagraphReader = ({
  numbering: numberingPart,
  readStyle,
  visibleChildren,
  notes,
  diagnostics,
}: {
  numbering: WordParts["numbering"];
  readStyle: ReturnType<typeof createWordStyleReader>;
  notes: ReturnType<typeof createWordNoteReader>;
  diagnostics: EchrStructureDiagnostic[];
  visibleChildren: WordVisibleChildren;
}) => {
  const listMarker = createWordNumbering(numberingPart);
  return (node: Element) => {
    const props = wordChild(node, "pPr");
    const style = wordAttr(wordChild(props, "pStyle")) ?? "";
    const { chain, properties } = readStyle(style);
    const effective = [props, ...properties];
    const pageBreak = effective.find(
      (candidate) => wordChild(candidate, "pageBreakBefore") !== undefined,
    );
    if (enabled(pageBreak, "pageBreakBefore")) {
      notes.pageBreak();
    }
    const numbering = (name: string) =>
      effective
        .map((p) => wordAttr(wordChild(wordChild(p, "numPr"), name)))
        .find((value) => value !== undefined);
    const marker = listMarker({
      id: numbering("numId"),
      depth: integer(wordAttr(wordChild(wordChild(props, "numPr"), "ilvl"))),
      inheritedDepth: integer(numbering("ilvl")),
      styles: chain,
    });
    const { inlines, nestedParagraphs } = readDocxInlines(
      node,
      notes,
      visibleChildren,
    );
    const original = normalizeInlineLine(inlines);
    const literal = integer(
      PINPOINT_LABEL.exec(original.plainText)?.groups?.["number"],
    );
    const generated =
      marker === undefined || marker === ""
        ? undefined
        : (integer(PINPOINT_LABEL.exec(`${marker} `)?.groups?.["number"]) ??
          marker);
    const conflicts =
      literal !== undefined && generated !== undefined && literal !== generated;
    if (conflicts) {
      diagnostics.push({
        type: "paragraph-number-conflict",
        literal,
        generated,
      });
    }
    const line =
      marker && literal === undefined
        ? normalizeInlineLine([
            { type: "text", text: `${marker} ` },
            ...inlines,
          ])
        : original;
    const outline = effective
      .map((p) => wordAttr(wordChild(p, "outlineLvl")))
      .find((value) => value !== undefined);
    const heading =
      NAMED_HEADINGS.get(style) ?? LEVELS.at(integer(outline) ?? LEVELS.length);
    return { line, heading, style, chain, nestedParagraphs, conflicts };
  };
};

const createBlockVisitor = ({
  paragraphLine,
  pushParagraph,
  pushTable,
  sectionBreak,
  visibleChildren,
}: {
  paragraphLine: ReturnType<typeof createParagraphReader>;
  pushParagraph: (
    node: Element,
    note: ParagraphNote | undefined,
    paragraph: ReturnType<ReturnType<typeof createParagraphReader>>,
  ) => void;
  pushTable: (node: Element, note: ParagraphNote | undefined) => void;
  sectionBreak: () => void;
  visibleChildren: WordVisibleChildren;
}) => {
  const visit = (node: Element, note?: ParagraphNote) => {
    if (isWordElement(node) && node.localName === "p") {
      const paragraph = paragraphLine(node);
      pushParagraph(node, note, paragraph);
      for (const nested of paragraph.nestedParagraphs) {
        visit(nested, note);
      }
      if (wordChild(wordChild(node, "pPr"), "sectPr") !== undefined) {
        sectionBreak();
      }
    } else if (isWordElement(node) && node.localName === "tbl") {
      pushTable(node, note);
    } else {
      for (const child of visibleChildren(node)) {
        visit(child, note);
      }
    }
  };
  return visit;
};

const buildDocument = (
  input: ParseEchrDecisionInput,
  body: Element,
  parts: WordParts,
) => {
  const readStyle = createWordStyleReader(parts.styles);
  const visibleChildren = createWordVisibleChildren(readStyle);
  const notes = createWordNoteReader(parts, body, visibleChildren);
  const diagnostics: EchrStructureDiagnostic[] = [];
  const blocks: Block[] = [];
  const sections: DecisionSection[] = [];
  let section: DecisionSection = {
    index: 0,
    type: "header",
    title: null,
    text: "",
  };
  let sectionLines: string[] = [];
  const closeSection = () => {
    if (sectionLines.length > 0 || section.title !== null) {
      sections.push({ ...section, text: sectionLines.join("\n\n") });
    }
    sectionLines = [];
  };

  const paragraphLine = createParagraphReader({
    numbering: parts.numbering,
    readStyle,
    visibleChildren,
    notes,
    diagnostics,
  });

  const pushParagraph = (
    node: Element,
    note: ParagraphNote | undefined,
    {
      line,
      heading,
      style,
      chain,
      conflicts,
    }: ReturnType<typeof paragraphLine>,
  ) => {
    if (!line.plainText) {
      return;
    }
    const id = `b-${blocks.length + 1}`;
    const kind = note === undefined ? sectionTypeOf(line.plainText) : undefined;
    const coverTitle =
      section.type === "header" && DECISION_COVER_TITLE_STYLES.has(style);
    const layoutLevel = coverTitle ? 2 : heading;
    const level = kind === undefined ? layoutLevel : 1;
    if (level !== undefined && note === undefined) {
      if (level === 1) {
        const type =
          kind ?? (section.type === "header" ? "unknown" : section.type);
        closeSection();
        section = {
          index: sections.length,
          type,
          title: line.plainText,
          text: "",
        };
      } else {
        sectionLines.push(line.plainText);
      }
      blocks.push({
        id,
        anchorId: positionalBlockAnchor({
          kind: "h",
          ordinal: blocks.length + 1,
        }),
        type: "heading",
        level,
        role: coverTitle ? "decision-title" : "section-heading",
        inlines: line.inlines,
        plainText: line.plainText,
      });
      return;
    }
    const hasSequence = wordDescendants(node, "instrText").some((field) =>
      PINPOINT_SEQUENCE.test(field.textContent ?? ""),
    );
    const pin =
      !conflicts &&
      note === undefined &&
      section.type !== "ruling" &&
      (hasSequence || chain.some((styleId) => PINPOINT_STYLES.has(styleId)))
        ? stripInlineLinePrefix(line, PINPOINT_LABEL)
        : undefined;
    const inlineBody = pin?.line ?? line;
    const number = integer(pin?.match?.groups?.["number"]);
    const role =
      note === undefined
        ? paragraphRoleOf(style, section.type, number)
        : undefined;
    const previous = blocks.at(-1);
    if (
      role === "intro" &&
      previous?.type === "paragraph" &&
      isRecitalContinuation(previous, line.plainText)
    ) {
      const merged = normalizeInlineLine([
        ...previous.inlines,
        { type: "line-break" },
        ...line.inlines,
      ]);
      blocks[blocks.length - 1] = {
        ...previous,
        inlines: merged.inlines,
        plainText: merged.plainText,
      };
      sectionLines[sectionLines.length - 1] = merged.plainText;
      return;
    }
    blocks.push({
      id,
      anchorId: positionalBlockAnchor({
        kind: "p",
        ordinal: blocks.length + 1,
      }),
      type: "paragraph",
      note,
      number,
      role,
      inlines: inlineBody.inlines,
      plainText: inlineBody.plainText,
    });
    sectionLines.push(line.plainText);
  };

  const pushTable = (table: Element, note: ParagraphNote | undefined) => {
    const id = `b-${blocks.length + 1}`;
    const { rows, plainText } = readTable(
      table,
      (p) => paragraphLine(p).line,
      visibleChildren,
    );
    if (plainText.trim()) {
      blocks.push({
        id,
        anchorId: positionalBlockAnchor({
          kind: "t",
          ordinal: blocks.length + 1,
        }),
        type: "table",
        rows,
        note,
        plainText,
      });
      sectionLines.push(plainText);
    }
  };

  const visit = createBlockVisitor({
    paragraphLine,
    pushParagraph,
    pushTable,
    sectionBreak: notes.sectionBreak,
    visibleChildren,
  });
  visit(body);
  for (const note of notes.inReferenceOrder) {
    visit(note.source, note.membership);
  }
  const issue = notes.issue();
  if (issue !== undefined) {
    return Result.err(new EchrDocxParseError({ message: issue }));
  }
  closeSection();

  const documentAst: DecisionDocumentAst = {
    version: 1,
    source: {
      system: "hudoc.echr.coe.int",
      documentId: input.itemId,
      webUrl: input.sourceUrl,
      printUrl: "",
    },
    metadata: {
      caseNumber: input.caseNumber,
      ecli: input.ecli ?? null,
      court: input.court,
      decisionDate: input.decisionDate ?? null,
      decisionType: input.decisionType ?? null,
      keywords: [...(input.keywords ?? [])],
      statutes: [],
    },
    blocks,
  };
  return Result.ok({
    documentAst,
    diagnostics: [...diagnostics, ...notes.diagnostics],
    fulltext: sections
      .flatMap(({ title, text }) => [title, text])
      .filter(Boolean)
      .join("\n\n"),
    sections,
  });
};

export const parseEchrDecisionDocx = async (input: ParseEchrDecisionInput) => {
  const opened = await Result.tryPromise({
    try: async () => {
      const archive = await ZipArchive.read(input.docx, {
        limits: ARCHIVE_LIMITS,
      });
      return await readParts(archive);
    },
    catch: () =>
      new EchrDocxParseError({
        message: "HUDOC Word document could not be decoded",
      }),
  });
  if (opened.isErr()) {
    return Result.err(opened.error);
  }
  const parts = opened.value;
  if (parts.isErr()) {
    return Result.err(parts.error);
  }
  const body =
    parts.value.document === undefined
      ? undefined
      : wordDescendants(parts.value.document, "body").at(0);
  if (body === undefined) {
    return Result.err(
      new EchrDocxParseError({ message: "HUDOC Word document has no body" }),
    );
  }
  const parsed = buildDocument(input, body, parts.value);
  if (parsed.isErr()) {
    return parsed;
  }
  if (!parsed.value.fulltext.trim()) {
    return Result.err(
      new EchrDocxParseError({
        message: "HUDOC Word document has no readable text",
      }),
    );
  }
  return parsed;
};
