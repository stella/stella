// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: inlines, notes and blocks are appended through pushEach instead of spread into push; same elements, same order.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: decision section and metadata types moved to @stll/legal-ast without behavior changes.
import { panic, Result } from "better-result";
import * as slimdom from "slimdom";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
// parser-output-unchanged: uses DecisionJudgeRole literal directly to decouple from apps/api.
import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
import { ParseXmlError } from "@stll/case-law-parsers/parse-xml-error";
import { pushEach } from "@stll/case-law-parsers/push-each";
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import { inlinesToPlainText } from "@stll/case-law-parsers/shared-inlines";
import type {
  Block,
  DecisionDocumentAst,
  Inline,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
import { parsePlainDate } from "@stll/time";

const AKN = "http://docs.oasis-open.org/legaldocml/ns/akn/3.0";
const UK = "https://caselaw.nationalarchives.gov.uk/akn";
const elements = (root: slimdom.Element | slimdom.Document, name: string) =>
  Array.from(root.getElementsByTagNameNS(AKN, name));
const attributes = (element: slimdom.Element) =>
  Object.fromEntries(
    Array.from(element.attributes)
      .filter(
        ({ namespaceURI }) => namespaceURI !== "http://www.w3.org/2000/xmlns/",
      )
      .map(({ namespaceURI, localName, value }) => [
        `{${namespaceURI ?? ""}}${localName}`,
        value,
      ]),
  );
const matchesReference = (
  element: slimdom.Element,
  reference: string | null,
) => {
  const id = element.getAttribute("eId");
  return id !== null && `#${id}` === reference;
};
const text = (node: slimdom.Node) =>
  (node.textContent ?? "").replace(/\s+/gu, " ").trim();

const fieldsOf = (document: slimdom.Document) => {
  const fields = new Map<
    string,
    { text: string; attributes: Record<string, string> }[]
  >();
  for (const element of document.getElementsByTagNameNS("*", "*")) {
    const field = {
      text: Array.from(element.childNodes)
        .filter(
          (node) =>
            node.nodeType === slimdom.Node.TEXT_NODE ||
            node.nodeType === slimdom.Node.CDATA_SECTION_NODE,
        )
        .map((node) => node.nodeValue ?? "")
        .join("")
        .trim(),
      attributes: attributes(element),
    };
    const label = `{${element.namespaceURI ?? ""}}${element.localName}`;
    const group = fields.get(label);
    if (group === undefined) {
      fields.set(label, [field]);
    } else {
      group.push(field);
    }
  }
  return Object.fromEntries(fields);
};

const isAknElement = (
  node: slimdom.Node,
  localName: string,
): node is slimdom.Element =>
  node instanceof slimdom.Element &&
  node.namespaceURI === AKN &&
  node.localName === localName;

const isAuthorialNote = (node: slimdom.Node): node is slimdom.Element =>
  isAknElement(node, "authorialNote");

const isNonNumContent = (node: slimdom.Node): boolean =>
  !isAknElement(node, "num") && text(node) !== "";

const hasBlockDescendant = (el: slimdom.Node): boolean => {
  for (const child of el.childNodes) {
    if (isAuthorialNote(child)) {
      continue;
    }
    if (isBlockElement(child) || hasBlockDescendant(child)) {
      return true;
    }
  }
  return false;
};

type AttachedAuthorialNote = {
  readonly noteNode: slimdom.Element;
  readonly noteId: string;
  readonly label: string;
};

type OnAuthorialNote = (noteNode: slimdom.Element) => AttachedAuthorialNote;

const inlinesOf = (
  node: slimdom.Node,
  onAuthorialNote?: OnAuthorialNote,
): Inline[] => {
  if (
    node.nodeType === slimdom.Node.TEXT_NODE ||
    node.nodeType === slimdom.Node.CDATA_SECTION_NODE
  ) {
    return [{ type: "text", text: node.nodeValue ?? "" }];
  }
  if (!(node instanceof slimdom.Element)) {
    return [];
  }
  if (node.namespaceURI === AKN && node.localName === "img") {
    return [];
  }
  if (isAuthorialNote(node) && onAuthorialNote !== undefined) {
    const marker = node.getAttribute("marker")?.trim() ?? "";
    const hasNoteText = inlinesToPlainText(inlinesOf(node)).trim() !== "";
    if (!hasNoteText) {
      return marker === ""
        ? []
        : [{ type: "superscript", children: [{ type: "text", text: marker }] }];
    }
    const attached = onAuthorialNote(node);
    if (marker === "") {
      return [];
    }
    return [
      {
        type: "link",
        href: `#${encodeURIComponent(attached.noteId)}`,
        children: [
          { type: "superscript", children: [{ type: "text", text: marker }] },
        ],
      },
    ];
  }
  const children = Array.from(node.childNodes).flatMap((child) =>
    inlinesOf(child, onAuthorialNote),
  );
  switch (node.namespaceURI === AKN ? node.localName : "") {
    case "ref": {
      const href = sanitizeUrl(node.getAttribute("href"));
      return href === undefined ? children : [{ type: "link", href, children }];
    }
    case "b":
      return [{ type: "bold", children }];
    case "i":
      return [{ type: "italic", children }];
    case "br":
      return [{ type: "line-break" }];
    case "num":
      return [...children, { type: "text", text: " " }];
    default:
      return children;
  }
};

const BLOCK_ELEMENTS = new Set([
  "paragraph",
  "p",
  "heading",
  "block",
  "blockList",
  "item",
  "li",
  "list",
  "table",
  "tr",
  "td",
  "th",
]);
const isBlockElement = (node: slimdom.Node) =>
  node instanceof slimdom.Element &&
  node.namespaceURI === AKN &&
  BLOCK_ELEMENTS.has(node.localName);

const isIgnoredSourceElement = (node: slimdom.Node): boolean =>
  isAknElement(node, "img") || isAknElement(node, "meta");

const separatesSourceText = (node: slimdom.Node): boolean =>
  isBlockElement(node) ||
  (node.parentNode !== null && isAknElement(node.parentNode, "judgment"));

const resolveDeferredNotes = (
  node: slimdom.Node,
  deferredNotes: slimdom.Element[] | null,
  carryDeferred: boolean,
): slimdom.Element[] | null => {
  if (!isBlockElement(node)) {
    return deferredNotes;
  }
  return carryDeferred && deferredNotes !== null ? deferredNotes : [];
};

const isStructuralSourceChild = (node: slimdom.Node): boolean =>
  !isAuthorialNote(node) && (isBlockElement(node) || hasBlockDescendant(node));

const formatAuthorialNoteMarker = (
  marker: string,
  parts: readonly string[],
  adjacentNumericNote: boolean,
): string => {
  const previousChar = parts.join("").at(-1) ?? "";
  return /\d/u.test(previousChar) &&
    /^\d+$/u.test(marker) &&
    !adjacentNumericNote
    ? `^${marker}`
    : marker;
};

// Read the source's text nodes directly, independently of inline rendering or AST construction.
// Footnotes (`<authorialNote>`) are deferred to the end of their emitted host block (flushed
// before any structural child block and at block end) so retention matches the AST block order.
const sourceTextOf = (root: slimdom.Node) => {
  const parts: string[] = [];
  let adjacentNumericNote = false;
  const pushText = (value: string): void => {
    if (value === "") {
      return;
    }
    parts.push(value);
    adjacentNumericNote = false;
  };
  const flushNotes = (notes: slimdom.Element[]): void => {
    while (notes.length > 0) {
      const note = notes.shift();
      if (note === undefined) {
        break;
      }
      pushText("\n");
      const noteDeferred: slimdom.Element[] = [];
      for (const noteChild of note.childNodes) {
        visit(noteChild, noteDeferred);
      }
      if (noteDeferred.length > 0) {
        flushNotes(noteDeferred);
      }
      pushText("\n");
    }
  };
  const visit = (
    node: slimdom.Node,
    deferredNotes: slimdom.Element[] | null,
    carryDeferred = false,
  ): void => {
    if (
      node.nodeType === slimdom.Node.TEXT_NODE ||
      node.nodeType === slimdom.Node.CDATA_SECTION_NODE
    ) {
      pushText(node.nodeValue ?? "");
      return;
    }
    if (isIgnoredSourceElement(node)) {
      return;
    }
    if (isAuthorialNote(node) && deferredNotes !== null) {
      const marker = node.getAttribute("marker")?.trim() ?? "";
      if (marker !== "") {
        parts.push(
          formatAuthorialNoteMarker(marker, parts, adjacentNumericNote),
        );
        adjacentNumericNote = /^\d+$/u.test(marker);
      }
      deferredNotes.push(node);
      return;
    }
    const separatesText = separatesSourceText(node);
    if (separatesText) {
      pushText("\n");
    }
    const ownDeferred = resolveDeferredNotes(
      node,
      deferredNotes,
      carryDeferred,
    );
    let labelOnly = isStructuralSourceChild(node) || carryDeferred;
    for (const child of node.childNodes) {
      const isStructuralChild = isStructuralSourceChild(child);
      if (
        isStructuralChild &&
        !labelOnly &&
        ownDeferred !== null &&
        ownDeferred.length > 0
      ) {
        flushNotes(ownDeferred);
      }
      visit(child, ownDeferred, labelOnly);
      if (isStructuralChild) {
        labelOnly = true;
      } else if (isNonNumContent(child)) {
        labelOnly = false;
      }
    }
    if (isAknElement(node, "num")) {
      pushText(" ");
    } else if (separatesText || isAknElement(node, "br")) {
      pushText("\n");
    }
    if (
      isBlockElement(node) &&
      ownDeferred !== null &&
      ownDeferred.length > 0
    ) {
      flushNotes(ownDeferred);
    }
  };
  const rootDeferred: slimdom.Element[] = [];
  visit(root, rootDeferred);
  if (rootDeferred.length > 0) {
    flushNotes(rootDeferred);
  }
  return parts.join("");
};

const createBlockIds = (judgment: slimdom.Element) => {
  const reserved = new Set(
    Array.from(judgment.getElementsByTagNameNS("*", "*")).flatMap((node) => {
      const id = node.getAttribute("eId");
      return id === null ? [] : [id];
    }),
  );
  const used = new Set<string>();
  const occurrences = new Map<string, { suffix: number; ordinal: number }>();
  type AllocateIdOptions = { sourceId: string | undefined; prefix: string };
  return ({ sourceId, prefix }: AllocateIdOptions) => {
    const base = sourceId ?? `${prefix}-${used.size}`;
    const occurrenceKey =
      sourceId === undefined ? `generated:${base}` : `published:${base}`;
    const previous = occurrences.get(occurrenceKey);
    const ordinal = (previous?.ordinal ?? 0) + 1;
    let suffix = (previous?.suffix ?? 0) + 1;
    let id = suffix === 1 ? base : `${base}-${suffix}`;
    while (used.has(id) || (id !== sourceId && reserved.has(id))) {
      suffix++;
      id = `${base}-${suffix}`;
    }
    occurrences.set(occurrenceKey, { suffix, ordinal });
    used.add(id);
    return { id, ordinal };
  };
};

type BlockContext = {
  anchorId: string | undefined;
  number: number | undefined;
  role: ParagraphRole;
};
type NoteCollector = {
  attachedNotes: AttachedAuthorialNote[];
  onAuthorialNote: OnAuthorialNote;
};
type EmitAttachedNotesOptions = {
  blocks: Block[];
  attachedNotes: readonly AttachedAuthorialNote[];
  contextRole: ParagraphRole;
  allocateId: ReturnType<typeof createBlockIds>;
  createNoteCollector: () => NoteCollector;
};

const emitAttachedNotes = ({
  blocks,
  attachedNotes,
  contextRole,
  allocateId,
  createNoteCollector,
}: EmitAttachedNotesOptions): void => {
  for (const { noteNode, noteId, label } of attachedNotes) {
    let firstEmitted = true;
    const pushNoteBlock = (
      source: slimdom.Element,
      noteInlines: Inline[],
      nestedNotes: readonly AttachedAuthorialNote[],
    ) => {
      const notePlainText = inlinesToPlainText(noteInlines).trim();
      if (notePlainText !== "") {
        const blockId = firstEmitted
          ? noteId
          : allocateId({
              sourceId: source.getAttribute("eId") ?? noteId,
              prefix: "fn",
            }).id;
        firstEmitted = false;
        blocks.push({
          type: "paragraph",
          id: blockId,
          anchorId: blockId,
          role: contextRole,
          note: { type: "footnote", label, noteId },
          inlines: noteInlines,
          plainText: notePlainText,
        });
      }
      if (nestedNotes.length > 0) {
        emitAttachedNotes({
          blocks,
          attachedNotes: nestedNotes,
          contextRole,
          allocateId,
          createNoteCollector,
        });
      }
    };
    const walkNote = (el: slimdom.Element): void => {
      if (!hasBlockDescendant(el)) {
        const { attachedNotes: nestedNotes, onAuthorialNote } =
          createNoteCollector();
        pushNoteBlock(el, inlinesOf(el, onAuthorialNote), nestedNotes);
        return;
      }
      let inlineBuf: Inline[] = [];
      let collector = createNoteCollector();
      for (const child of el.childNodes) {
        if (
          child instanceof slimdom.Element &&
          isStructuralSourceChild(child)
        ) {
          if (inlineBuf.length > 0 || collector.attachedNotes.length > 0) {
            pushNoteBlock(el, inlineBuf, collector.attachedNotes);
            inlineBuf = [];
            collector = createNoteCollector();
          }
          walkNote(child);
        } else {
          pushEach(inlineBuf, inlinesOf(child, collector.onAuthorialNote));
        }
      }
      if (inlineBuf.length > 0 || collector.attachedNotes.length > 0) {
        pushNoteBlock(el, inlineBuf, collector.attachedNotes);
      }
    };
    walkNote(noteNode);
  }
};

type BlocksOptions = {
  root: slimdom.Element;
  role: ParagraphRole;
  allocateId: ReturnType<typeof createBlockIds>;
};
const blocksOf = ({ root, role, allocateId }: BlocksOptions) => {
  const blocks: Block[] = [];
  const structuralDescendants = new Map<slimdom.Node, boolean>();
  const inspect = (node: slimdom.Node): boolean => {
    if (isAuthorialNote(node)) {
      structuralDescendants.set(node, false);
      return false;
    }
    let structural = false;
    for (const child of node.childNodes) {
      const nested = inspect(child);
      if (isBlockElement(child) || nested) {
        structural = true;
      }
    }
    structuralDescendants.set(node, structural);
    return structural;
  };
  inspect(root);
  const hasStructure = (node: slimdom.Node) => {
    const structural = structuralDescendants.get(node);
    if (structural === undefined) {
      return panic("LegalDocML node was not inspected");
    }
    return structural;
  };
  let footnoteCounter = 0;
  const createNoteCollector = (): NoteCollector => {
    const attachedNotes: AttachedAuthorialNote[] = [];
    const onAuthorialNote: OnAuthorialNote = (noteNode) => {
      footnoteCounter += 1;
      const label =
        noteNode.getAttribute("marker")?.trim() || String(footnoteCounter);
      const { id: noteId } = allocateId({
        sourceId: noteNode.getAttribute("eId") ?? undefined,
        prefix: "fn",
      });
      const entry = { noteNode, noteId, label } satisfies AttachedAuthorialNote;
      attachedNotes.push(entry);
      return entry;
    };
    return { attachedNotes, onAuthorialNote };
  };
  type EmitBlockOptions = {
    node: slimdom.Element;
    inlines: Inline[];
    context: BlockContext;
    attachedNotes: readonly AttachedAuthorialNote[];
  };
  const emit = ({
    node,
    inlines,
    context,
    attachedNotes,
  }: EmitBlockOptions) => {
    const plainText = inlinesToPlainText(inlines).trim();
    if (plainText === "") {
      emitAttachedNotes({
        blocks,
        attachedNotes,
        contextRole: context.role,
        allocateId,
        createNoteCollector,
      });
      return;
    }
    const { id, ordinal } = allocateId({
      sourceId: context.anchorId,
      prefix: role,
    });
    if (isAknElement(node, "heading")) {
      blocks.push({
        type: "heading",
        id,
        anchorId: id,
        level: 1,
        role: "section-heading",
        inlines,
        plainText,
      });
      emitAttachedNotes({
        blocks,
        attachedNotes,
        contextRole: context.role,
        allocateId,
        createNoteCollector,
      });
      return;
    }
    blocks.push({
      type: "paragraph",
      id,
      anchorId: id,
      role: context.role,
      number: ordinal === 1 ? context.number : undefined,
      inlines,
      plainText,
    });
    emitAttachedNotes({
      blocks,
      attachedNotes,
      contextRole: context.role,
      allocateId,
      createNoteCollector,
    });
  };
  type WalkBlockOptions = {
    node: slimdom.Element;
    inherited: BlockContext;
    prefix: Inline[];
    prefixNotes?: readonly AttachedAuthorialNote[];
  };
  const walk = ({
    node,
    inherited,
    prefix,
    prefixNotes = [],
  }: WalkBlockOptions) => {
    const label = Array.from(node.children)
      .find((child) => child.namespaceURI === AKN && child.localName === "num")
      ?.textContent?.trim();
    const numericLabel =
      label !== undefined && /^\d+\.?$/u.test(label)
        ? parseIntegerToken(label.replace(/\.$/u, ""), {
            sign: "unsigned",
          }).unwrapOr(undefined)
        : undefined;
    const context = {
      anchorId: node.getAttribute("eId") ?? inherited.anchorId,
      number: label === undefined ? inherited.number : numericLabel,
      role: /counsel|solicitor/iu.test(node.getAttribute("name") ?? "")
        ? "counsel"
        : inherited.role,
    } satisfies BlockContext;
    if (!hasStructure(node)) {
      const { attachedNotes, onAuthorialNote } = createNoteCollector();
      emit({
        node,
        inlines: [...prefix, ...inlinesOf(node, onAuthorialNote)],
        context,
        attachedNotes: [...prefixNotes, ...attachedNotes],
      });
      return;
    }
    let pending = prefix;
    let pendingNotes = createNoteCollector();
    pushEach(pendingNotes.attachedNotes, prefixNotes);
    let labelOnly = true;
    for (const child of node.childNodes) {
      if (
        child instanceof slimdom.Element &&
        (isBlockElement(child) || hasStructure(child))
      ) {
        if (!labelOnly) {
          emit({
            node,
            inlines: pending,
            context,
            attachedNotes: pendingNotes.attachedNotes,
          });
          pending = [];
          pendingNotes = createNoteCollector();
        }
        walk({
          node: child,
          inherited: context,
          prefix: pending,
          prefixNotes: pendingNotes.attachedNotes,
        });
        pending = [];
        pendingNotes = createNoteCollector();
        labelOnly = true;
      } else {
        pushEach(pending, inlinesOf(child, pendingNotes.onAuthorialNote));
        if (
          !(
            child instanceof slimdom.Element &&
            child.namespaceURI === AKN &&
            child.localName === "num"
          ) &&
          text(child) !== ""
        ) {
          labelOnly = false;
        }
      }
    }
    emit({
      node,
      inlines: pending,
      context,
      attachedNotes: pendingNotes.attachedNotes,
    });
  };
  walk({
    node: root,
    inherited: { anchorId: undefined, number: undefined, role },
    prefix: [],
  });
  return blocks;
};

/**
 * The work date that dates the decision, named after the document's kind: a
 * court's judgment carries `judgment`, a tribunal's decision `decision`.
 * The other dates (`transform`, `tna-enriched`) are the archive's own.
 */
const DECISION_DATE_NAMES = ["judgment", "decision"] as const;

const judgmentPartRole = (part: slimdom.Element) => {
  if (part.namespaceURI !== AKN) {
    return undefined;
  }
  switch (part.localName) {
    case "header":
      return "front-matter";
    case "judgmentBody":
      return "argumentation";
    case "conclusions":
      return "closing";
    default:
      return undefined;
  }
};

const judgmentBlocksOf = (judgment: slimdom.Element) => {
  const allocateId = createBlockIds(judgment);
  const blocks: Block[] = [];
  const substantive: Block[] = [];
  for (const part of judgment.children) {
    const role = judgmentPartRole(part);
    if (role === undefined) {
      continue;
    }
    const partBlocks = blocksOf({ root: part, role, allocateId });
    pushEach(blocks, partBlocks);
    if (role !== "front-matter") {
      pushEach(substantive, partBlocks);
    }
  }
  return { blocks, substantive };
};

const rejectedJudgment = (message: string) =>
  Result.err(new ParseXmlError({ message, cause: undefined }));

type ParseUkFclInput = { xml: string; documentId: string; sourceUrl: string };

export const parseUkFclDecision = ({
  xml,
  documentId,
  sourceUrl,
}: ParseUkFclInput) => {
  const parsed = Result.try({
    try: () => slimdom.parseXmlDocument(xml),
    catch: (cause) =>
      new ParseXmlError({ message: "Invalid LegalDocML XML", cause }),
  });
  if (Result.isError(parsed)) {
    return parsed;
  }
  const document = parsed.value;
  const judgment = elements(document, "judgment").at(0);
  if (
    document.doctype !== null ||
    document.documentElement?.namespaceURI !== AKN ||
    document.documentElement.localName !== "akomaNtoso" ||
    judgment === undefined ||
    elements(document, "judgment").length !== 1
  ) {
    return rejectedJudgment("Invalid LegalDocML judgment root");
  }
  const decisionType = judgment.getAttribute("name")?.trim();
  const body = elements(judgment, "judgmentBody").at(0);
  const court = Array.from(judgment.getElementsByTagNameNS(UK, "court"))
    .at(0)
    ?.textContent?.trim();
  const caseNumber = Array.from(judgment.getElementsByTagNameNS(UK, "cite"))
    .at(0)
    ?.textContent?.trim();
  const work = elements(judgment, "FRBRWork").at(0);
  const dates = work === undefined ? [] : elements(work, "FRBRdate");
  const decisionDate = DECISION_DATE_NAMES.map((name) =>
    dates
      .find((date) => date.getAttribute("name") === name)
      ?.getAttribute("date"),
  ).find((date) => typeof date === "string");
  if (
    body === undefined ||
    !decisionType ||
    !court ||
    !caseNumber ||
    !decisionDate ||
    parsePlainDate(decisionDate) === null
  ) {
    return rejectedJudgment("Incomplete LegalDocML judgment");
  }
  const caseName =
    (work === undefined
      ? undefined
      : elements(work, "FRBRname").at(0)?.getAttribute("value")) ?? undefined;
  const people = elements(judgment, "TLCPerson");
  const roles = elements(judgment, "TLCRole");
  const header = elements(judgment, "header").at(0);
  const judges =
    header === undefined
      ? []
      : elements(header, "judge")
          .map((judge) => ({
            role: "panel-member" as const satisfies DecisionJudgeRole,
            nameAsPrinted:
              text(judge) ||
              people
                .find((person) =>
                  matchesReference(person, judge.getAttribute("refersTo")),
                )
                ?.getAttribute("showAs") ||
              "",
          }))
          .filter(({ nameAsPrinted }) => nameAsPrinted !== "");
  const { blocks, substantive } = judgmentBlocksOf(judgment);
  const fulltext = substantive.map(({ plainText }) => plainText).join("\n\n");
  const normalized = (value: string) => value.replace(/\s+/gu, " ").trim();
  if (
    substantive.length === 0 ||
    normalized(blocks.map(({ plainText }) => plainText).join("\n")) !==
      normalized(sourceTextOf(judgment))
  ) {
    return rejectedJudgment("Unmapped LegalDocML judgment text");
  }
  const documentAst: DecisionDocumentAst = {
    version: 1,
    source: {
      system: "caselaw.nationalarchives.gov.uk",
      documentId,
      webUrl: sourceUrl,
      printUrl: "",
    },
    metadata: {
      caseNumber,
      court,
      decisionDate,
      ecli: null,
      decisionType,
      keywords: [],
      statutes: [],
    },
    blocks,
  };
  const sections: DecisionSection[] = [
    { index: 0, type: "argumentation", title: null, text: fulltext },
  ];
  return Result.ok({
    documentAst,
    fulltext,
    sections,
    caseNumber,
    court,
    decisionDate,
    caseName,
    decisionType,
    judges,
    metadata: {
      xmlFields: fieldsOf(document),
      parties:
        header === undefined
          ? []
          : elements(header, "party").map((party) => ({
              name: text(party),
              person: attributes(party),
              role:
                roles
                  .find((role) =>
                    matchesReference(role, party.getAttribute("as")),
                  )
                  ?.getAttribute("showAs") ?? undefined,
            })),
      inlineReferences: elements(judgment, "ref").map((ref) => ({
        text: text(ref),
        attributes: attributes(ref),
      })),
      header: header === undefined ? undefined : text(header),
      images: {
        type: "absent",
        reason: "not_collected",
        detail: "Image assets are outside the document text capture",
      },
    },
  });
};
