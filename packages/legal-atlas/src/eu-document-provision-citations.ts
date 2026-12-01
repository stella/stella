import { plainTextOf } from "@stll/legal-ast/document-ast";
import type { DecisionDocumentAst } from "@stll/legal-ast/document-ast";

import {
  inspectEuInstrumentReferences,
  inspectUnprovenEuNumberedProvisions,
} from "./eu-provision-citations.js";
import type {
  EuCitationOptions,
  EuCitationSpan,
  LocatedEuInstrumentReference,
  LocatedEuProvisionCitation,
  UnprovenEuNumberedProvision,
} from "./eu-provision-citations.js";

type Piece = {
  id: string;
  text: string;
  field: number;
  eligible: boolean;
  quoted: EuCitationSpan[];
  position?: number;
};
type Declaration = LocatedEuInstrumentReference & { piece: Piece };
type PrintedNumber = EuCitationSpan & {
  piece: Piece;
  keys: string[];
  owner?: Declaration;
};
export type EuDocumentBindingRefusal =
  | "missing-antecedent"
  | "unproven-homonym"
  | "conflicting-identity"
  | "different-displayed-field"
  | "backward-antecedent"
  | "quoted-occurrence"
  | "quotation-scope-unknown"
  | "unsupported-field"
  | "unsupported-continuation"
  | "invalid-document-identity";
export type EuDocumentProvisionAnalysis = {
  documentId: string;
  revision: string;
  pieceId: string;
  candidate: UnprovenEuNumberedProvision;
} & (
  | { status: "unbound"; reason: EuDocumentBindingRefusal }
  | {
      status: "resolved";
      citation: Omit<LocatedEuProvisionCitation, "source" | "evidenceSpan"> & {
        source: "same-instrument-in-document";
        evidenceSpan: EuCitationSpan;
        evidencePieceId: string;
        evidenceText: string;
      };
    }
);

// A role transition, note, heading, table or image always ends a prose field.
const PROSE_ROLES = new Set([
  "intro",
  "history",
  "argumentation",
  "holding",
  "dissent",
  "closing",
]);
const piecesOf = (ast: DecisionDocumentAst): Piece[] => {
  const pieces: Piece[] = [];
  let field = 0;
  let previousRole: string | undefined;
  for (const block of ast.blocks) {
    const eligible =
      block.type === "paragraph" &&
      block.note === undefined &&
      block.storedType === undefined &&
      block.role !== undefined &&
      PROSE_ROLES.has(block.role);
    if (
      !eligible ||
      block.type !== "paragraph" ||
      previousRole !== block.role
    ) {
      field++;
    }
    previousRole =
      eligible && block.type === "paragraph" ? block.role : undefined;
    if (block.type === "table") {
      for (const [rowIndex, row] of block.rows.entries()) {
        for (const [cellIndex, cell] of row.entries()) {
          pieces.push({
            id: `${block.id}:cell:${String(rowIndex)}:${String(cellIndex)}`,
            text: plainTextOf(cell.inlines),
            field: ++field,
            eligible: false,
            quoted: [],
          });
        }
      }
      // Preserve separately stored table text as veto-only inventory too.
      pieces.push({
        id: `${block.id}:table-text`,
        text: block.plainText,
        field: ++field,
        eligible: false,
        quoted: [],
      });
    } else {
      pieces.push({
        id: block.id,
        text: "inlines" in block ? plainTextOf(block.inlines) : block.plainText,
        field,
        eligible,
        quoted: [],
      });
    }
  }
  // Metadata is never an antecedent, but cannot hide a homonymous number.
  for (const [key, value] of Object.entries(ast.metadata)) {
    for (const [index, text] of (Array.isArray(value)
      ? value
      : [value]
    ).entries()) {
      if (typeof text === "string") {
        pieces.push({
          id: `metadata:${key}:${String(index)}`,
          text,
          field: ++field,
          eligible: false,
          quoted: [],
        });
      }
    }
  }
  return pieces;
};

const WORD = /[\p{L}\p{N}]/u;
const OPEN_QUOTES = new Map([
  ["“", "”"],
  ["„", "“"],
  ["«", "»"],
  ["‹", "›"],
  ["‘", "’"],
  ["‚", "‘"],
  ['"', '"'],
  ["'", "'"],
]);
const CLOSE_QUOTES = new Set(OPEN_QUOTES.values());
/** Unknown or unbalanced punctuation refuses the whole inference, not just its tail. */
const markQuotations = (piece: Piece): boolean => {
  const stack: { end: string; start: number }[] = [];
  let opening = -1;
  for (let at = 0; at < piece.text.length; at++) {
    const character = piece.text.at(at) ?? "";
    if (
      at > 0 &&
      at + 1 < piece.text.length &&
      (character === "'" || character === "’") &&
      WORD.test(piece.text.at(at - 1) ?? "") &&
      WORD.test(piece.text.at(at + 1) ?? "")
    ) {
      continue;
    }
    const top = stack.at(-1);
    if (top?.end === character) {
      stack.pop();
      if (stack.length === 0) {
        piece.quoted.push({ start: opening, end: at + 1 });
      }
    } else if (OPEN_QUOTES.has(character)) {
      if (stack.length === 0) {
        opening = at;
      }
      stack.push({ end: OPEN_QUOTES.get(character) ?? "", start: at });
    } else if (CLOSE_QUOTES.has(character)) {
      return false;
    }
  }
  return stack.length === 0;
};
const overlaps = (a: EuCitationSpan, b: EuCitationSpan): boolean =>
  a.start < b.end && b.start < a.end;
const quoted = (piece: Piece, span: EuCitationSpan): boolean => {
  let low = 0;
  let high = piece.quoted.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((piece.quoted.at(mid)?.end ?? Infinity) <= span.start) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const range = piece.quoted.at(low);
  return range !== undefined && overlaps(range, span);
};
const yearOf = (raw: string): number | null => {
  if (raw.length === 4) {
    return Number(raw);
  }
  if (raw.length === 2) {
    return (Number(raw) >= 50 ? 1900 : 2000) + Number(raw);
  }
  return null;
};
const numberKey = (year: number, number: number): string =>
  `${String(year)}:${String(number)}`;
const rawNumbers = (piece: Piece): PrintedNumber[] => {
  const numbers: PrintedNumber[] = [];
  // Deliberately broader than the EU noun grammar: unknown issuers, number-only
  // mentions, alternate slash glyphs and long whitespace all participate.
  const pattern = /(?<!\d)(?<first>\d+)\s*[/⁄∕]\s*(?<second>\d+)(?!\d)/gu;
  for (const match of piece.text.matchAll(pattern)) {
    const first = match.groups?.["first"] ?? "";
    const second = match.groups?.["second"] ?? "";
    const keys = new Set<string>();
    const firstYear = yearOf(first);
    const secondYear = yearOf(second);
    if (firstYear !== null) {
      keys.add(numberKey(firstYear, Number(second)));
    }
    if (secondYear !== null) {
      keys.add(numberKey(secondYear, Number(first)));
    }
    numbers.push({
      piece,
      start: match.index,
      end: match.index + match[0].length,
      keys: [...keys],
    });
  }
  return numbers;
};

const prepareInventory = (pieces: Piece[], parseOptions: EuCitationOptions) => {
  const declarations = new Map<string, Declaration[]>();
  const numbers = new Map<string, PrintedNumber[]>();
  for (const [position, piece] of pieces.entries()) {
    piece.position = position;
    const local: Declaration[] = [];
    for (const mention of inspectEuInstrumentReferences(
      piece.text,
      parseOptions,
    )) {
      if (mention.status === "resolved" && mention.source === "number") {
        const declaration = { ...mention, piece };
        local.push(declaration);
        const existing = declarations.get(mention.act.celex) ?? [];
        existing.push(declaration);
        declarations.set(mention.act.celex, existing);
      }
    }
    let at = 0;
    for (const number of rawNumbers(piece)) {
      while (
        local.at(at) !== undefined &&
        (local.at(at)?.end ?? 0) <= number.start
      ) {
        at++;
      }
      const owner = local.at(at);
      if (
        owner !== undefined &&
        owner.start <= number.start &&
        owner.end >= number.end
      ) {
        number.owner = owner;
      }
      for (const key of number.keys) {
        const existing = numbers.get(key) ?? [];
        existing.push(number);
        numbers.set(key, existing);
      }
    }
  }
  const summaries = new Map<
    string,
    { unproven: PrintedNumber[]; owners: Declaration[] }
  >();
  for (const [key, occurrences] of numbers) {
    summaries.set(key, {
      unproven: occurrences.filter((item) => item.owner === undefined),
      owners: occurrences.flatMap((item) =>
        item.owner === undefined ? [] : [item.owner],
      ),
    });
  }
  return { declarations, summaries };
};

type BindingContext = ReturnType<typeof prepareInventory> & {
  documentId: string;
  revision: string;
  identitiesValid: boolean;
  quotationKnown: boolean;
};

const inspectCandidate = (
  candidate: UnprovenEuNumberedProvision,
  piece: Piece,
  context: BindingContext,
): EuDocumentProvisionAnalysis => {
  const base = {
    documentId: context.documentId,
    revision: context.revision,
    pieceId: piece.id,
    candidate,
  };
  let reason: EuDocumentBindingRefusal | null = null;
  const key = numberKey(candidate.numbering.year, candidate.numbering.number);
  const matching = context.declarations.get(candidate.numbering.celex) ?? [];
  const summary = context.summaries.get(key);
  // The sole unproven number must be this very candidate. Two bare uses
  // veto each other; neither can become proof for the other.
  const soleBare =
    summary?.unproven.length === 1 ? summary.unproven.at(0) : undefined;
  const otherUnproven =
    soleBare === undefined ||
    soleBare.piece !== piece ||
    soleBare.start < candidate.instrumentSpan.start ||
    soleBare.end > candidate.instrumentSpan.end;
  const competing =
    (!otherUnproven &&
      summary?.owners.some(
        (item) =>
          item.act.kind === candidate.numbering.kind &&
          item.act.celex !== candidate.numbering.celex,
      )) ??
    false;
  const sameField = otherUnproven
    ? []
    : matching.filter(
        (item) =>
          item.piece.field === piece.field &&
          item.piece.eligible &&
          !quoted(item.piece, item),
      );
  const earlier = sameField.filter(
    (item) =>
      (item.piece.position ?? -1) < (piece.position ?? -1) ||
      (item.piece === piece && item.end <= candidate.start),
  );
  const antecedent = earlier.at(-1);
  if (!context.identitiesValid) {
    reason = "invalid-document-identity";
  } else if (!context.quotationKnown) {
    reason = "quotation-scope-unknown";
  } else if (!piece.eligible) {
    reason = "unsupported-field";
  } else if (quoted(piece, candidate)) {
    reason = "quoted-occurrence";
  } else if (
    !/^[\s\u00a0]*(?:[.!?;:]|$)/u.test(piece.text.slice(candidate.end))
  ) {
    reason = "unsupported-continuation";
  } else if (competing) {
    reason = "conflicting-identity";
  } else if (otherUnproven) {
    reason = "unproven-homonym";
  } else if (matching.length === 0) {
    reason = "missing-antecedent";
  } else if (sameField.length === 0) {
    reason = "different-displayed-field";
  } else if (antecedent === undefined) {
    reason = "backward-antecedent";
  }
  if (reason !== null || antecedent === undefined) {
    return {
      ...base,
      status: "unbound",
      reason: reason ?? "missing-antecedent",
    };
  }
  return {
    ...base,
    status: "resolved",
    citation: {
      start: candidate.start,
      end: candidate.end,
      act: candidate.numbering,
      appliedVersion: { type: "not_stated" },
      reference: candidate.reference,
      jurisdiction: "EU",
      source: "same-instrument-in-document",
      instrumentSpan: candidate.instrumentSpan,
      provisionSpan: candidate.provisionSpan,
      evidenceSpan: { start: antecedent.start, end: antecedent.end },
      evidencePieceId: antecedent.piece.id,
      evidenceText: antecedent.piece.text.slice(
        antecedent.start,
        antecedent.end,
      ),
    },
  };
};

/**
 * Dark additive API: inspect the complete canonical decision, never a flattened
 * query or excerpt. Existing direct string APIs and readers are unchanged.
 * Results are local to this call/revision; inherited results never become proof.
 */
export const inspectDocumentEuProvisionCitations = (
  ast: DecisionDocumentAst,
  options: EuCitationOptions & { revision: string },
): EuDocumentProvisionAnalysis[] => {
  const pieces = piecesOf(ast);
  const identitiesValid =
    options.revision.trim() !== "" &&
    ast.source.documentId.trim() !== "" &&
    new Set(ast.blocks.map((block) => block.id)).size === ast.blocks.length &&
    new Set(pieces.map((piece) => piece.id)).size === pieces.length;
  // Evaluate every piece, even after an uncertain quote was encountered.
  const quotationKnown = pieces.map(markQuotations).every(Boolean);
  const parseOptions = {
    citedOn: options.citedOn ?? ast.metadata.decisionDate,
  };
  const inventory = prepareInventory(pieces, parseOptions);
  const results: EuDocumentProvisionAnalysis[] = [];
  for (const piece of pieces) {
    for (const candidate of inspectUnprovenEuNumberedProvisions(
      piece.text,
      parseOptions,
    )) {
      results.push(
        inspectCandidate(candidate, piece, {
          ...inventory,
          documentId: ast.source.documentId,
          revision: options.revision,
          identitiesValid,
          quotationKnown,
        }),
      );
    }
  }
  return results;
};
