import { panic, Result } from "better-result";

import {
  CASE_LAW_JURISDICTIONS,
  CASE_LAW_REGION_BY_JURISDICTION,
  type CaseLawJurisdiction,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { courtCitationGrammarOf } from "@stll/api-contract/court-citation-directory";
import {
  DECISION_DOCKET_GRAMMARS,
  decisionDocketGrammarForJurisdiction,
} from "@stll/api-contract/decision-docket-grammar";
import {
  czechConstitutionalDesignation,
  decisionReporterGrammarForJurisdiction,
} from "@stll/api-contract/decision-reporter-grammar";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import {
  scanRun,
  US_CITATION_WORK_LIMIT,
} from "@stll/case-law-parsers/us-citation-scanner";
import { pushEach } from "@stll/collections";
import {
  createEventLoopSlicer,
  nextMacrotask,
} from "@stll/concurrency/event-loop";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifier,
  isDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import {
  locateDatedAbbreviatedProvisions,
  PROVISION_CITATION_GRAMMARS,
} from "@stll/legal-atlas/provision-citation-grammars";

import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";
import {
  type ExtractedCitation,
  hungarianCitationForm,
  locateDecisionCitations,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { isExtractedTextCut } from "@/api/lib/document-understanding/layers";
import { LIMITS } from "@/api/lib/limits";

/**
 * Names the grammars and rules a text is read with. Raise it whenever a change
 * here or in a grammar can read a stored text differently: a document is then
 * read again at its next index.
 */
export const DOCUMENT_CITATION_GRAMMAR_VERSION = 1;
/** Maximum number of citation occurrences stored for one document. */
export const MAX_DOCUMENT_CITATIONS = 500;
/** Maximum UTF-16 length of a single extracted citation's raw text. */
export const MAX_DOCUMENT_CITATION_CHARS = 500;

type Span = { start: number; end: number; rawText: string };

type DecisionOccurrence = Span & {
  kind: "decision";
  jurisdiction: CaseLawJurisdiction | null;
  identifier: DecisionIdentifier;
  citation: ExtractedCitation;
  key: string;
};

type ProvisionOccurrence = Span & {
  kind: "provision";
  jurisdiction: CaseLawJurisdiction | null;
  reference: ProvisionReference;
  eli: string | null;
  anchor: string | null;
};

export type DocumentCitationOccurrence =
  DecisionOccurrence | ProvisionOccurrence;

export type ExtractDocumentCitationsResult = {
  occurrences: DocumentCitationOccurrence[];
  /** The document may cite more than `occurrences`. */
  truncated: boolean;
};

type AdmittedAbbreviatedJurisdiction = "CZE" | "SVK";
const ADMITTED_ABBREVIATED_JURISDICTIONS: readonly AdmittedAbbreviatedJurisdiction[] =
  ["CZE", "SVK"];
const SELF_IDENTIFYING_ABBREVIATED_PROVISION_JURISDICTIONS: readonly CaseLawJurisdiction[] =
  ["EU", "USA"];
const SELF_IDENTIFYING_DOCKET_JURISDICTIONS: readonly CaseLawJurisdiction[] = [
  "EU",
  "COE",
];

/**
 * Whether `value` is an entry of a collection published in `jurisdiction`.
 * The collections of a constitutional court are typed as reporters by the
 * extractor and stand outside the shared reporter grammars.
 */
const readsCollectionEntry = (
  jurisdiction: CaseLawJurisdiction,
  value: string,
): boolean => {
  const canonical =
    decisionReporterGrammarForJurisdiction(jurisdiction)?.canonicalCitation(
      value,
    ) ?? null;
  if (canonical !== null) {
    return true;
  }
  switch (jurisdiction) {
    case "CZE":
      return czechConstitutionalDesignation(value) !== null;
    case "HUN":
      return hungarianCitationForm(value)?.type === "published";
    case "AUT":
    case "BRA":
    case "COE":
    case "ESP":
    case "EU":
    case "GBR":
    case "ITA":
    case "POL":
    case "SVK":
    case "USA":
      return false;
    default:
      return panic("Unknown jurisdiction", jurisdiction satisfies never);
  }
};

type ExtractOptions = {
  text: string;
  jurisdictions?: readonly string[];
  limit?: number;
  citedOn?: (jurisdiction: AdmittedAbbreviatedJurisdiction) => string;
  windowSize?: number;
  /** Where the text's extraction cuts. */
  textMaxChars?: number;
};

const jurisdictionOf = (
  citation: ExtractedCitation,
  preferred: readonly CaseLawJurisdiction[],
): CaseLawJurisdiction | null => {
  const { identifierType, identifierValue, citedCourtCountry } = citation;
  if (identifierType === DECISION_IDENTIFIER_TYPES.ECLI) {
    const country = identifierValue
      .toUpperCase()
      .replace(/^ECLI:/u, "")
      .split(":")
      .at(0);
    return (
      CASE_LAW_JURISDICTIONS.find(
        (code) => courtCitationGrammarOf(code)?.ecliJurisdiction === country,
      ) ?? null
    );
  }
  if (identifierType === DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER) {
    return "EU";
  }
  if (identifierType === DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION) {
    const matches = Object.values(DECISION_DOCKET_GRAMMARS).filter((grammar) =>
      grammar.parseUnscoped(identifierValue),
    );
    return matches.length === 1 ? (matches[0]?.jurisdiction ?? null) : null;
  }
  if (citedCourtCountry !== null && isCaseLawJurisdiction(citedCourtCountry)) {
    return citedCourtCountry;
  }
  if (identifierType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    const supranational = SELF_IDENTIFYING_DOCKET_JURISDICTIONS.filter((code) =>
      decisionDocketGrammarForJurisdiction(code)?.parseUnscoped(
        identifierValue,
      ),
    );
    if (supranational.length === 1) {
      return supranational[0] ?? null;
    }
    const matches = preferred.filter((code) =>
      decisionDocketGrammarForJurisdiction(code)?.parse(identifierValue),
    );
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }
  if (identifierType !== DECISION_IDENTIFIER_TYPES.REPORTER_CITATION) {
    return null;
  }
  // A collection names its country itself, whatever law the matter is under.
  const publishers = CASE_LAW_JURISDICTIONS.filter((code) =>
    readsCollectionEntry(code, identifierValue),
  );
  return publishers.length === 1 ? (publishers[0] ?? null) : null;
};

/**
 * Standalone docket patterns for configured practice jurisdictions whose
 * unadorned docket forms are accepted by `DECISION_DOCKET_GRAMMARS` but not
 * emitted by the corpus case-law extractor (e.g. Austrian `1 Ob 12/20a`).
 * Scanned only when that jurisdiction is configured for the matter.
 */
const STANDALONE_DOCKET_CANDIDATES: Partial<
  Record<CaseLawJurisdiction, readonly RegExp[]>
> = {
  AUT: [
    /(?<![\p{L}\p{N}])\d{1,3} ?[a-z]{1,4} ?\d{1,5}\/\d{2}[a-z](?![\p{L}\p{N}])/giu,
    /(?<![\p{L}\p{N}])r[aow] ?\d{4}\/\d{2}\/\d{4}(?![\p{L}\p{N}])/giu,
  ],
};

const standaloneDocketsIn = (
  text: string,
  preferred: readonly CaseLawJurisdiction[],
  existing: readonly DecisionOccurrence[],
): DecisionOccurrence[] => {
  const extra: DecisionOccurrence[] = [];
  for (const jurisdiction of preferred) {
    const patterns = STANDALONE_DOCKET_CANDIDATES[jurisdiction];
    const grammar = decisionDocketGrammarForJurisdiction(jurisdiction);
    if (patterns === undefined || grammar === null) {
      continue;
    }
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (
        let match = pattern.exec(text);
        match !== null;
        match = pattern.exec(text)
      ) {
        const start = match.index;
        const rawText = match[0];
        const end = start + rawText.length;
        if (end - start > MAX_DOCUMENT_CITATION_CHARS) {
          continue;
        }
        const overlapsExisting = existing.some(
          (item) => start >= item.start && end <= item.end,
        );
        if (overlapsExisting) {
          continue;
        }
        const parsed = grammar.parse(rawText);
        if (parsed === null) {
          continue;
        }
        const identifier = {
          type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          value: parsed.formatted,
        } as const;
        if (!isDecisionIdentifier(identifier)) {
          continue;
        }
        // Only emit if no other configured jurisdiction also claims this docket.
        const claiming = preferred.filter((code) =>
          decisionDocketGrammarForJurisdiction(code)?.parse(rawText),
        );
        const owner = claiming.length === 1 ? (claiming[0] ?? null) : null;
        const citation: ExtractedCitation = {
          citationText: rawText,
          sectionIndex: null,
          identifierType: identifier.type,
          identifierValue: identifier.value,
          citedCourtCountry: null,
          citedCourtHint: null,
          citedDecisionDate: null,
          citedDecisionTypeHint: null,
          citedSheetNumber: null,
        };
        const { normalizedValue: key } = citationReferenceIdentity({
          ...citation,
          citingJurisdiction: owner ?? undefined,
        });
        extra.push({
          kind: "decision",
          start,
          end,
          rawText,
          jurisdiction: owner,
          identifier,
          citation,
          key,
        });
      }
    }
  }
  return extra;
};

const decisionsIn = (
  text: string,
  preferred: readonly CaseLawJurisdiction[],
  usBudget: { limit: number; spent: number },
): DecisionOccurrence[] => {
  const results = new Map<string, DecisionOccurrence>();
  const located = locateDecisionCitations(text);
  for (const { start, end, citation } of located) {
    if (end - start > MAX_DOCUMENT_CITATION_CHARS) {
      continue;
    }
    const identifier = {
      type: citation.identifierType,
      value: citation.identifierValue,
    };
    if (!isDecisionIdentifier(identifier)) {
      continue;
    }
    const jurisdiction = jurisdictionOf(citation, preferred);
    const { normalizedValue: key } = citationReferenceIdentity({
      ...citation,
      citingJurisdiction: jurisdiction ?? undefined,
    });
    // A docket with a prefix and the bare docket inside it match separate
    // patterns. Keep the wider span, without collapsing later mentions.
    const identity = JSON.stringify([end, identifier.type, key]);
    const previous = results.get(identity);
    if (previous === undefined || previous.start > start) {
      results.set(identity, {
        kind: "decision",
        start,
        end,
        rawText: text.slice(start, end),
        jurisdiction,
        identifier,
        citation,
        key,
      });
    }
  }
  const decisions = [...results.values()];
  pushEach(decisions, standaloneDocketsIn(text, preferred, decisions));
  if (usBudget.spent >= usBudget.limit) {
    return decisions;
  }
  // A short reference such as "Id." needs a trusted opinion scope. Only
  // standalone reporter references identify an authority in unstructured text.
  const run = scanRun([{ type: "text", text }], {
    budget: usBudget,
    identityKey: (identifier) =>
      normalizeDecisionIdentifierIn("USA", identifier),
  });
  if (Result.isError(run)) {
    // A reporter scan can exhaust its work budget on noisy OCR.
    // Keep the independent matches and let the other grammars continue.
    return decisions;
  }
  for (const event of run.value.events) {
    if (
      event.kind !== "token" ||
      event.token.kind !== "full" ||
      event.token.base === null
    ) {
      continue;
    }
    const {
      start,
      end,
      base: { identifier, key },
    } = event.token;
    if (end - start > MAX_DOCUMENT_CITATION_CHARS) {
      continue;
    }
    const rawText = text.slice(start, end);
    decisions.push({
      kind: "decision",
      start,
      end,
      rawText,
      jurisdiction: "USA",
      identifier,
      key,
      citation: {
        citationText: rawText,
        sectionIndex: null,
        identifierType: identifier.type,
        identifierValue: identifier.value,
        citedCourtCountry: null,
        citedCourtHint: null,
        citedDecisionDate: null,
        citedDecisionTypeHint: null,
        citedSheetNumber: null,
      },
    });
  }
  return decisions;
};

type CandidateProvision = ProvisionOccurrence & {
  selfIdentifying: boolean;
  jurisdiction: CaseLawJurisdiction;
  eli: string;
  anchor: string;
};

const provisionsIn = (
  text: string,
  preferred: readonly CaseLawJurisdiction[],
  hasConfiguredJurisdictions: boolean,
  citedOn: (jurisdiction: AdmittedAbbreviatedJurisdiction) => string,
): ProvisionOccurrence[] => {
  const bySpan = new Map<string, CandidateProvision[]>();
  const add = (entry: CandidateProvision) => {
    if (entry.end - entry.start > MAX_DOCUMENT_CITATION_CHARS) {
      return;
    }
    const spanKey = `${String(entry.start)}:${String(entry.end)}`;
    const list = bySpan.get(spanKey);
    if (list === undefined) {
      bySpan.set(spanKey, [entry]);
      return;
    }
    const duplicate = list.some(
      (existing) =>
        existing.jurisdiction === entry.jurisdiction &&
        existing.eli === entry.eli &&
        existing.anchor === entry.anchor,
    );
    if (!duplicate) {
      list.push(entry);
    }
  };

  // 1. Self-identifying provisions: gazette-numbered statutes (all supported
  //    grammars) and supranational / self-identifying grammars (EU, USA).
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
    if (grammar.status !== "supported") {
      continue;
    }
    for (const { act, provisions } of grammar.locateNumberedProvisions(text)) {
      for (const { start, end, reference, anchor } of provisions) {
        add({
          kind: "provision",
          start,
          end,
          rawText: text.slice(start, end),
          reference,
          anchor,
          jurisdiction,
          eli: act.eli,
          selfIdentifying: true,
        });
      }
    }
  }
  for (const jurisdiction of SELF_IDENTIFYING_ABBREVIATED_PROVISION_JURISDICTIONS) {
    const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
    if (grammar.status !== "supported") {
      continue;
    }
    for (const {
      start,
      end,
      reference,
      anchor,
      abbreviation,
    } of grammar.locateAbbreviatedProvisions(text)) {
      add({
        kind: "provision",
        start,
        end,
        rawText: text.slice(start, end),
        reference,
        anchor,
        jurisdiction,
        eli: abbreviation.eli,
        selfIdentifying: true,
      });
    }
  }

  // 2. Practice-jurisdiction-scoped abbreviated provisions: read only by the
  //    matter's practice jurisdictions. When NO practice jurisdiction is
  //    configured at all, detect CZ/SK matches so they are reported as
  //    ambiguous with no link; when other jurisdictions (e.g. DE, AT, PL, US)
  //    are configured, skip CZ/SK abbreviations entirely.
  const preferredNational = ADMITTED_ABBREVIATED_JURISDICTIONS.filter((code) =>
    preferred.includes(code),
  );
  let nationalToScan: readonly AdmittedAbbreviatedJurisdiction[] = [];
  if (preferredNational.length > 0) {
    nationalToScan = preferredNational;
  } else if (!hasConfiguredJurisdictions) {
    nationalToScan = ADMITTED_ABBREVIATED_JURISDICTIONS;
  }
  for (const jurisdiction of nationalToScan) {
    for (const {
      start,
      end,
      reference,
      anchor,
      abbreviation,
    } of locateDatedAbbreviatedProvisions(
      jurisdiction,
      text,
      citedOn(jurisdiction),
    )) {
      add({
        kind: "provision",
        start,
        end,
        rawText: text.slice(start, end),
        reference,
        anchor,
        jurisdiction,
        eli: abbreviation.eli,
        selfIdentifying: false,
      });
    }
  }

  // Enforce span exclusivity: two jurisdictions can never both own one span.
  const matches: ProvisionOccurrence[] = [];
  for (const candidates of bySpan.values()) {
    const selfIdentifying = candidates.filter((c) => c.selfIdentifying);
    const chosen = selfIdentifying.length > 0 ? selfIdentifying : candidates;
    const distinctJurisdictions = new Set(chosen.map((c) => c.jurisdiction));
    const isScopedAmbiguous =
      selfIdentifying.length === 0 && preferredNational.length === 0;
    if (isScopedAmbiguous || distinctJurisdictions.size > 1) {
      const first = chosen.at(0);
      if (first !== undefined) {
        matches.push({
          kind: "provision",
          start: first.start,
          end: first.end,
          rawText: first.rawText,
          reference: first.reference,
          jurisdiction: null,
          eli: null,
          anchor: null,
        });
      }
      continue;
    }
    for (const { selfIdentifying: _flag, ...occurrence } of chosen) {
      matches.push(occurrence);
    }
  }
  return matches;
};

// Both scanners operate on UTF-16 positions. Context on either side keeps
// citations across a boundary intact.
const WINDOW_SIZE = 16_384;
export const CITATION_CONTEXT_CHARS = 1024;

const WORD_CHARACTER = /[\p{L}\p{M}\p{N}]/u;

/**
 * The first cut at or after `index` that splits no word and no number. Half a
 * number reads as another one: `EU:C:2022:9` for `EU:C:2022:97`.
 */
const cutBetweenWords = (text: string, index: number): number => {
  const last = Math.min(text.length, index + MAX_DOCUMENT_CITATION_CHARS);
  let cut = Math.min(text.length, index);
  while (
    cut > 0 &&
    cut < last &&
    WORD_CHARACTER.test(text.charAt(cut - 1)) &&
    WORD_CHARACTER.test(text.charAt(cut))
  ) {
    cut += 1;
  }
  return cut;
};

const occurrenceIdentity = (row: DocumentCitationOccurrence): string =>
  row.kind === "decision"
    ? JSON.stringify(["d", row.start, row.end, row.identifier.type, row.key])
    : JSON.stringify(["p", row.start, row.end, row.eli, row.anchor]);

/** Reads one window after another and stops in between. */
const scanDocumentCitations = function* ({
  text,
  jurisdictions = [],
  limit = MAX_DOCUMENT_CITATIONS,
  citedOn = (jurisdiction) => legalToday(jurisdiction),
  windowSize = WINDOW_SIZE,
  textMaxChars = LIMITS.extractedContentMaxChars,
}: ExtractOptions): Generator<undefined, ExtractDocumentCitationsResult> {
  // Practice settings use ISO alpha-2 regions, the corpus uses its own codes.
  const preferred = CASE_LAW_JURISDICTIONS.filter((code) => {
    const region = CASE_LAW_REGION_BY_JURISDICTION[code];
    return (
      jurisdictions.includes(code) ||
      (region !== null && jurisdictions.includes(region))
    );
  });
  const isCut = isExtractedTextCut({
    charCount: text.length,
    maxChars: textMaxChars,
  });
  // What follows a reference decides how it reads: `1234/20` goes on as
  // `1234/2019`, and a later ECLI names the docket before it. Where a text is
  // cut, that is missing, so its last characters only serve as context.
  const startsBefore = isCut
    ? text.length - CITATION_CONTEXT_CHARS
    : text.length;
  const usBudget = { limit: US_CITATION_WORK_LIMIT, spent: 0 };
  const emitted = new Set<string>();
  const occurrences: DocumentCitationOccurrence[] = [];
  for (let cursor = 0; cursor < text.length; cursor += windowSize) {
    const from = cutBetweenWords(
      text,
      Math.max(0, cursor - CITATION_CONTEXT_CHARS),
    );
    const piece = text.slice(
      from,
      cutBetweenWords(text, cursor + windowSize + CITATION_CONTEXT_CHARS),
    );
    const rows = [
      ...decisionsIn(piece, preferred, usBudget),
      ...provisionsIn(piece, preferred, jurisdictions.length > 0, citedOn),
    ].toSorted(
      (left, right) => left.start - right.start || right.end - left.end,
    );
    for (const row of rows) {
      const start = from + row.start;
      const end = from + row.end;
      // A decision is read once, by the window its start lies in: that one
      // has the text before it, which may name the court. A later window can
      // read the same reference with less before it and more after it, and so
      // as another one. Provisions are taken from it too, since the act may be
      // named only after a list longer than the context.
      if (
        start >= startsBefore ||
        start >= cursor + windowSize ||
        (row.kind === "decision" && start < cursor)
      ) {
        continue;
      }
      const shifted: DocumentCitationOccurrence = { ...row, start, end };
      const identity = occurrenceIdentity(shifted);
      if (emitted.has(identity)) {
        continue;
      }
      emitted.add(identity);
      if (occurrences.length >= limit) {
        occurrences.sort(
          (left, right) => left.start - right.start || right.end - left.end,
        );
        return { occurrences, truncated: true };
      }
      occurrences.push(shifted);
    }
    yield;
  }
  occurrences.sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  return { occurrences, truncated: isCut };
};

export const extractDocumentCitations = (
  options: ExtractOptions,
): ExtractDocumentCitationsResult => {
  const scan = scanDocumentCitations(options);
  let step = scan.next();
  while (step.done !== true) {
    step = scan.next();
  }
  return step.value;
};

/** One for the process: readers with a pause each would add up their slices. */
const giveWay = createEventLoopSlicer();

/**
 * `extractDocumentCitations` for a process that serves requests as well: the
 * longest text stored of a document (`LIMITS.extractedContentMaxChars`) takes
 * up to 0.3 s of CPU time, so other work runs between its windows. Texts handed
 * in together are read one after another.
 */
export const extractDocumentCitationsInSlices = async (
  options: ExtractOptions,
): Promise<ExtractDocumentCitationsResult> => {
  const scan = scanDocumentCitations(options);
  await nextMacrotask();
  for (;;) {
    await giveWay();
    const step = scan.next();
    if (step.done === true) {
      return step.value;
    }
  }
};
