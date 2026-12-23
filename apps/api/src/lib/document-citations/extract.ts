import { Result } from "better-result";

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
  scanRun,
  US_CITATION_WORK_LIMIT,
} from "@stll/case-law-parsers/us-citation-scanner";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifier,
  isDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { PROVISION_CITATION_GRAMMARS } from "@stll/legal-atlas/provision-citation-grammars";

import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";
import {
  type ExtractedCitation,
  locateDecisionCitations,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";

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
  jurisdiction: CaseLawJurisdiction;
  reference: ProvisionReference;
  eli: string;
  anchor: string;
};

export type DocumentCitationOccurrence =
  DecisionOccurrence | ProvisionOccurrence;

type ExtractOptions = {
  text: string;
  jurisdictions?: readonly string[];
  limit?: number;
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
  if (citedCourtCountry !== null && isCaseLawJurisdiction(citedCourtCountry)) {
    return citedCourtCountry;
  }
  if (identifierType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
    const matches = preferred.filter((code) =>
      decisionDocketGrammarForJurisdiction(code)?.parse(identifierValue),
    );
    if (matches.length > 0) {
      return matches.length === 1 ? (matches[0] ?? null) : null;
    }
    const unscoped = Object.values(DECISION_DOCKET_GRAMMARS).filter((grammar) =>
      grammar.parseUnscoped(identifierValue),
    );
    return unscoped.length === 1 ? (unscoped[0]?.jurisdiction ?? null) : null;
  }
  return preferred.length === 1 ? (preferred[0] ?? null) : null;
};

const decisionsIn = (
  text: string,
  preferred: readonly CaseLawJurisdiction[],
): DecisionOccurrence[] => {
  const results = new Map<string, DecisionOccurrence>();
  const located = locateDecisionCitations(text);
  for (const { start, end, citation } of located) {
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
  // A short reference such as "Id." needs a trusted opinion scope. Only
  // standalone reporter references identify an authority in unstructured text.
  const run = scanRun([{ type: "text", text }], {
    budget: { limit: US_CITATION_WORK_LIMIT, spent: 0 },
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

const provisionsIn = (
  text: string,
  preferred: readonly CaseLawJurisdiction[],
): ProvisionOccurrence[] => {
  const matches: ProvisionOccurrence[] = [];
  const seen = new Set<string>();
  const add = (entry: ProvisionOccurrence) => {
    const identity = JSON.stringify([
      entry.start,
      entry.end,
      entry.eli,
      entry.anchor,
    ]);
    if (!seen.has(identity)) {
      matches.push(entry);
      seen.add(identity);
    }
  };
  const jurisdictions = new Set([...preferred, ...CASE_LAW_JURISDICTIONS]);
  for (const jurisdiction of jurisdictions) {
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
      });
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
        });
      }
    }
  }
  return matches;
};

// Both scanners operate on UTF-16 positions. Context on either side keeps
// citations across a boundary intact. Only the window owning the start emits it.
const WINDOW_SIZE = 16_384;
const CONTEXT = 1024;

export const extractDocumentCitations = ({
  text,
  jurisdictions = [],
  limit = Number.POSITIVE_INFINITY,
}: ExtractOptions): DocumentCitationOccurrence[] => {
  // Practice settings use ISO alpha-2 regions, the corpus uses its own codes.
  const preferred = CASE_LAW_JURISDICTIONS.filter((code) => {
    const region = CASE_LAW_REGION_BY_JURISDICTION[code];
    return (
      jurisdictions.includes(code) ||
      (region !== null && jurisdictions.includes(region))
    );
  });
  const occurrences: DocumentCitationOccurrence[] = [];
  for (
    let cursor = 0;
    cursor < text.length && occurrences.length < limit;
    cursor += WINDOW_SIZE
  ) {
    const from = Math.max(0, cursor - CONTEXT);
    const piece = text.slice(from, cursor + WINDOW_SIZE + CONTEXT);
    const rows = [
      ...decisionsIn(piece, preferred),
      ...provisionsIn(piece, preferred),
    ].toSorted(
      (left, right) => left.start - right.start || right.end - left.end,
    );
    for (const row of rows) {
      const start = from + row.start;
      if (start < cursor || start >= cursor + WINDOW_SIZE) {
        continue;
      }
      occurrences.push({ ...row, start, end: from + row.end });
      if (occurrences.length >= limit) {
        break;
      }
    }
  }
  return occurrences;
};
