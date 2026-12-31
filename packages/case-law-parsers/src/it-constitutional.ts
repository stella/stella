import { Result, TaggedError } from "better-result";
import {
  type Element,
  Node,
  parseXmlDocument,
  serializeToWellFormedString,
} from "slimdom";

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

// Boundaries belong to structural elements. Inline descendants, including
// their surrounding text nodes, contribute to the same run of prose.
const bodyContent = (body: Element, unwrapFixedWidth = false) => {
  const sections = [];
  const runs: string[] = [];
  let pending = "";
  const flush = () => {
    if (pending.trim()) {
      runs.push(pending);
    }
    pending = "";
  };
  const walk = (node: Node) => {
    if (isText(node)) {
      pending += node.nodeValue ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    if (node.nodeName === "br") {
      pending += "\n";
      return;
    }
    const block = BLOCK_NAMES.has(node.nodeName);
    if (block) {
      flush();
    }
    const start = runs.length;
    for (const child of node.childNodes) {
      walk(child);
    }
    if (block) {
      flush();
      if (runs.length === start) {
        runs.push("");
      }
    }
  };
  for (const child of body.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE || isText(child)) {
      const status = child.textContent?.trim() ? "present" : "empty";
      sections.push({ name: child.nodeName, status } as const);
      walk(child);
    }
  }
  flush();
  const rawFullText = runs.join("\n");
  const decisionUsualWidth = unwrapFixedWidth
    ? usualPrintedWidth(rawFullText.split(/\r?\n/u))
    : DEFAULT_USUAL_WIDTH;
  let hyphenatedLineBreaks = 0;
  let joinedSentenceEndBreaks = 0;
  const finalRuns = unwrapFixedWidth
    ? runs.map((run) => {
        const unwrapped = unwrapFixedWidthRun(run, decisionUsualWidth);
        hyphenatedLineBreaks += unwrapped.hyphenatedLineBreaks;
        joinedSentenceEndBreaks += unwrapped.joinedSentenceEndBreaks;
        return unwrapped.text;
      })
    : runs;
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
        hyphenatedLineBreaks,
        joinedSentenceEndBreaks,
      } = yield* Result.try({
        try: () => bodyContent(body, unwrapFixedWidth),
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
