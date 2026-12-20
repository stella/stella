import {
  PROVISION_CITATION_TYPE,
  type ProvisionCitation,
} from "@stll/api-contract/provision-citation";

import { provisionClauses } from "./provision-clauses";

// The gazette uses BOE-A identifiers for both legislation and judgments.
// Without a verified target they belong to the document reference inventory.
const ARTICLE =
  /\d+(?:\.\d+)*(?:\s+(?:bis|ter|quater|quinquies)\b)?(?:(?:\.\s*|\s+)[a-zñ]\))?/giu;
const RANGE_SEPARATOR = /(?:[-‐‑‒–—−]|\ba\b(?!\)))/iu;
const COORDINATE = String.raw`${ARTICLE.source}(?:\s*${RANGE_SEPARATOR.source}\s*${ARTICLE.source})?`;
const COORDINATES = new RegExp(COORDINATE, "giu");
const ACT =
  /(?:Ley(?:\s+Orgánica)?|Real\s+Decreto(?:-ley|\s+Legislativo)?)\s+\d+\/\d{4}\b/iu;
// This controls work attribution only. The quotation still covers the clause.
const AMBIGUOUS_ACT = /\.\s+\p{Lu}\p{M}*\p{Ll}/u;
const WORK = String.raw`(?:${ACT.source}|Ley\s+Orgánica\s+del\s+Tribunal\s+Constitucional\b(?:\s+\(LOTC\))?|Constitución(?:\s+Española)?\b|C\.\s*E\.|CE\b|LOTC\b|LOPJ\b|LECrim\b|LEC\b)`;
const QUALIFIER =
  /párrafo\s+(?:primero?|segundo|tercero?|cuarto|quinto|sexto|séptimo|octavo|noveno|décimo|último|penúltimo|\d+(?:\.º)?)(?![\p{L}\d])/iu;
// Boundary detection does not depend on recognizing the subdivisions.
const TOKENS = new RegExp(
  String.raw`\b(?<start>(?:arts?\.|artículos?)\s*)(?=\d)|(?:\b|(?<=\d))(?<work>${WORK})`,
  "giu",
);
const LIST = new RegExp(
  String.raw`^(?<articles>${COORDINATE}(?:(?:\s*,\s*|\s*(?:y|e|o)\s*)${COORDINATE})*)(?:\s*,\s*(?<qualifier>${QUALIFIER.source}))?`,
  "iu",
);
const CONNECTOR = /^(?:,?\s+(?:(?:de(?:\s+la)?|del)\s+)?)?$/iu;

const CLAUSE_SPAN = "clause";
const UNVERIFIED = "gap:unverified";
type Mention = { start: number; end: number } & (
  | { type: "act" }
  | {
      type: typeof UNVERIFIED;
      spanKind: typeof CLAUSE_SPAN;
      work: string | null;
    }
  | ({
      work: string | null;
      qualifier?: string;
    } & (
      | { type: "article"; article: string }
      | { type: "range"; from: string; to: string }
    ))
);

// Each coordinate points back to the full printed span. A range records
// only its printed endpoints, since intermediate articles may not exist.
export function readBoeProvisions(content: string) {
  const provisionCitations: ProvisionCitation[] = [];
  const provisionMentions: Mention[] = [];
  type Instrument = { start: number; work: string };
  type PendingCitation =
    | { start: number; coordinates: number; instrument?: Instrument }
    | { start: number; coordinates: null; instrument: Instrument };
  const record = (
    { text: clause, start: offset }: { text: string; start: number },
    pending: PendingCitation,
    nextLead = clause.length,
  ) => {
    const { start, coordinates, instrument } = pending;
    const work = instrument?.work ?? null;
    const end = instrument
      ? instrument.start + instrument.work.length
      : nextLead;
    const unverified = () => {
      // Nested leads overlap. Keep only UTF-16 offsets into the exposed
      // fulltext so replay never materializes a suffix per lead.
      const leadStart = offset + start;
      const clauseEnd = offset + clause.length;
      provisionCitations.push({
        type: PROVISION_CITATION_TYPE.UNVERIFIED,
        leadStart,
        clauseEnd,
      });
      provisionMentions.push({
        type: UNVERIFIED,
        spanKind: CLAUSE_SPAN,
        start: leadStart,
        end: clauseEnd,
        work,
      });
    };
    // Only a fully consumed citation has a precise end. Keep the entire
    // clause for uncertain spans, independently of coordinate recognition.
    const trailing = clause.slice(end, nextLead).trim();
    if (
      (!instrument && nextLead < clause.length) ||
      (trailing && !/^(?:[,.!?]|y|e|o)$/iu.test(trailing))
    ) {
      unverified();
      return;
    }
    const addParsedCitation = () => {
      provisionCitations.push({
        type: PROVISION_CITATION_TYPE.PARSED,
        text: clause.slice(start, end),
      });
      return { start: offset + start, end: offset + end };
    };
    if (coordinates === null) {
      provisionMentions.push({ type: "act", ...addParsedCitation() });
      return;
    }
    const region = clause.slice(coordinates, instrument?.start);
    const parsed = LIST.exec(region);
    const articles = parsed?.groups?.["articles"];
    const qualifier = parsed?.groups?.["qualifier"];
    if (
      parsed === null ||
      !articles ||
      !CONNECTOR.test(region.slice(parsed[0].length))
    ) {
      unverified();
      return;
    }
    const reference = {
      ...addParsedCitation(),
      work,
      ...(qualifier === undefined ? {} : { qualifier }),
    };
    for (const [coordinate] of articles.matchAll(COORDINATES)) {
      const separator = RANGE_SEPARATOR.exec(coordinate);
      provisionMentions.push(
        separator === null
          ? { type: "article", ...reference, article: coordinate }
          : {
              type: "range",
              ...reference,
              from: coordinate.slice(0, separator.index).trimEnd(),
              to: coordinate
                .slice(separator.index + separator[0].length)
                .trimStart(),
            },
      );
    }
  };
  for (const { start, text } of provisionClauses(content)) {
    const separator = text.indexOf(";");
    const clause = {
      start,
      text: (separator === -1 ? text : text.slice(0, separator)).trimEnd(),
    };
    let pending: PendingCitation | undefined;
    for (const token of clause.text.matchAll(TOKENS)) {
      const work = token.groups?.["work"];
      if (work !== undefined) {
        const act = ACT.test(work);
        if (pending && !pending.instrument) {
          const ambiguous =
            act &&
            AMBIGUOUS_ACT.test(
              clause.text.slice(pending.start, token.index + work.length),
            );
          if (!ambiguous) {
            pending.instrument = { start: token.index, work };
            continue;
          }
        }
        if (!act) {
          continue;
        }
      }
      if (pending) {
        record(clause, pending, token.index);
      }
      pending =
        work === undefined
          ? { start: token.index, coordinates: token.index + token[0].length }
          : {
              start: token.index,
              coordinates: null,
              instrument: { start: token.index, work },
            };
    }
    if (pending) {
      record(clause, pending);
    }
  }
  return { provisionCitations, provisionMentions };
}
