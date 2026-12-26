import { panic, Result } from "better-result";

import {
  DECISION_TEXT_FIELD_KEYS,
  TEXT_ABSENCE_REASONS,
} from "@stll/api-contract/case-law-text-field";
import {
  buildFulltextParagraphBlocks,
  readerAnchorPiecesOf,
  visibleDecisionParts,
} from "@stll/legal-ast/case-law-reader";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { READER_TEXT_FIELDS } from "@stll/legal-ast/reader-text-fields";
import type { ReaderTextField } from "@stll/legal-ast/reader-text-fields";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";
import {
  REFERENCE_BLOB_LIMITS,
  ReferenceCoordinateError,
} from "@stll/legal-atlas/reference-blob";

import { decisionTopMatter } from "./reader-text-pieces.logic";
import type { ReaderTextDecision } from "./reader-text-pieces.logic";

export { ReferenceCoordinateError } from "@stll/legal-atlas/reference-blob";

const refused = (reason: ReferenceCoordinateError["reason"], cause?: unknown) =>
  new ReferenceCoordinateError({
    message: `Reference coordinates unavailable: ${reason}`,
    reason,
    cause,
  });
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const dataRecord = (value: unknown): value is Record<string, unknown> => {
  if (!record(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const own = (value: Record<string, unknown>, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
/** The reader's text, and the kind of reference its coordinates record. */
export type ReferenceReaderInput = ReaderTextDecision & {
  caseNumberType: DecisionPrimaryReferenceType;
};

const readerShape = (value: unknown): value is ReferenceReaderInput => {
  if (
    !record(value) ||
    !record(value["textFields"]) ||
    !DECISION_PRIMARY_REFERENCE_TYPES.some(
      (type) => type === value["caseNumberType"],
    ) ||
    (value["fulltext"] !== null && typeof value["fulltext"] !== "string")
  ) {
    return false;
  }
  for (const key of DECISION_TEXT_FIELD_KEYS) {
    const field = value["textFields"][key];
    if (!record(field)) {
      return false;
    }
    if (field["type"] === "present") {
      if (typeof field["text"] !== "string") {
        return false;
      }
    } else if (
      field["type"] !== "absent" ||
      !TEXT_ABSENCE_REASONS.some((reason) => reason === field["reason"])
    ) {
      return false;
    }
  }
  return true;
};

// A conservative lexical admission budget, not another AST/JSON parser. Counting
// all outside-string commas and array openings bounds aggregate array entries
// before the existing AST owner allocates serialized arrays. The owner retains
// malformed-input fallback semantics; admission does not parse JSON.
const serializedAst = (
  source: string,
  observeCapForTest = false,
): Result<{ source: string; pieceBound: number }, ReferenceCoordinateError> => {
  if (source.length > REFERENCE_BLOB_LIMITS.coordinateUnits) {
    return Result.err(refused("oversized"));
  }
  let entries = 0;
  let depth = 0;
  for (let at = 0; at < source.length; at += 1) {
    const character = source.charAt(at);
    if (character === '"') {
      at += 1;
      while (at < source.length && source.charAt(at) !== '"') {
        at += source.charAt(at) === "\\" ? 2 : 1;
      }
    } else if (character === "[" || character === ",") {
      entries += 1;
      if (!observeCapForTest && entries > REFERENCE_BLOB_LIMITS.pieces) {
        return Result.err(refused("oversized"));
      }
      if (character === "[") {
        depth += 1;
      }
    } else if (character === "{") {
      depth += 1;
    } else if (character === "]" || character === "}") {
      depth -= 1;
    }
    if (depth > REFERENCE_BLOB_LIMITS.depth) {
      return Result.err(refused("oversized"));
    }
  }
  return Result.ok({ source, pieceBound: entries });
};

const boundedReaderValues = (
  reader: ReferenceReaderInput,
): ReferenceCoordinateError | undefined => {
  let nodes = 0;
  let units = 0;
  const ancestors = new Set<object>();
  const walk = (
    value: unknown,
    depth: number,
  ): ReferenceCoordinateError | undefined => {
    nodes += 1;
    if (
      nodes > REFERENCE_BLOB_LIMITS.nodes ||
      depth > REFERENCE_BLOB_LIMITS.depth ||
      units > REFERENCE_BLOB_LIMITS.coordinateUnits
    ) {
      return refused("oversized");
    }
    if (typeof value === "string") {
      units += value.length;
      return units > REFERENCE_BLOB_LIMITS.coordinateUnits
        ? refused("oversized")
        : undefined;
    }
    if (
      value === null ||
      value === undefined ||
      typeof value === "boolean" ||
      typeof value === "number"
    ) {
      return undefined;
    }
    if (typeof value !== "object" || ancestors.has(value)) {
      return refused("invalid_fields");
    }
    ancestors.add(value);
    if (Array.isArray(value)) {
      if (value.length > REFERENCE_BLOB_LIMITS.nodes) {
        return refused("oversized");
      }
      for (let at = 0; at < value.length; at += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(at));
        if (!descriptor || !("value" in descriptor)) {
          return refused("invalid_fields");
        }
        const failed = walk(descriptor.value, depth + 1);
        if (failed) {
          return failed;
        }
      }
    } else {
      if (!dataRecord(value)) {
        return refused("invalid_fields");
      }
      const keys = Object.getOwnPropertyNames(value);
      nodes += keys.length;
      if (nodes > REFERENCE_BLOB_LIMITS.nodes) {
        return refused("oversized");
      }
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
          return refused("invalid_fields");
        }
        units += key.length;
        const failed = walk(descriptor.value, depth + 1);
        if (failed) {
          return failed;
        }
      }
    }
    ancestors.delete(value);
    return undefined;
  };
  for (const value of [
    reader.documentAst,
    reader.textFields,
    reader.fulltext,
  ]) {
    const failed = walk(value, 0);
    if (failed) {
      return failed;
    }
  }
  return undefined;
};

// Admission intentionally reserves a conservative allocation bound, not an exact
// rendered-piece count. Raw AST/serialized entries, fallback paragraphs and all
// publisher fields (including ignored headnote/overridden sources) share this
// reservation. Extreme valid inputs may therefore refuse with oversized even
// when their selected anchored output would fit. Exact selection/counting needs
// a streaming API from the segmentation owner in a separate reader change.
const boundedReaderPieces = (
  reader: ReferenceReaderInput,
  serializedPieceBound: number,
  observationForTest?: { pieces: number },
): ReferenceCoordinateError | undefined => {
  const exceedsCap = (count: number): boolean =>
    observationForTest === undefined && count > REFERENCE_BLOB_LIMITS.pieces;
  const paragraphCount = (text: string): number => {
    let count = 1;
    const boundaries = /\n{2,}/gu;
    while (boundaries.exec(text) !== null) {
      count += 1;
      if (exceedsCap(count)) {
        break;
      }
    }
    return count;
  };
  if (
    reader.fulltext !== null &&
    reader.fulltext.length > REFERENCE_BLOB_LIMITS.coordinateUnits
  ) {
    return refused("oversized");
  }
  // Empty text never enters the production owner's fallback builder.
  const fallbackCount = reader.fulltext ? paragraphCount(reader.fulltext) : 0;
  if (exceedsCap(fallbackCount)) {
    return refused("oversized");
  }
  // Each projected serialized body piece requires an array entry. Reserve the
  // lexical aggregate-entry bound with supplements before parsing or allocation.
  let potentialPieces = fallbackCount + serializedPieceBound;
  if (exceedsCap(potentialPieces)) {
    return refused("oversized");
  }
  if (record(reader.documentAst)) {
    const blocks = own(reader.documentAst, "blocks");
    if (Array.isArray(blocks)) {
      if (exceedsCap(blocks.length)) {
        return refused("oversized");
      }
      for (const block of blocks) {
        if (!record(block)) {
          continue;
        }
        const rows = own(block, "rows");
        if (own(block, "type") === "table" && Array.isArray(rows)) {
          if (exceedsCap(rows.length)) {
            return refused("oversized");
          }
          for (const row of rows) {
            if (Array.isArray(row)) {
              potentialPieces += row.length;
            }
            if (exceedsCap(potentialPieces)) {
              return refused("oversized");
            }
          }
        } else if (own(block, "type") !== "image") {
          potentialPieces += 1;
        }
        if (exceedsCap(potentialPieces)) {
          return refused("oversized");
        }
      }
    }
  }
  for (const key of DECISION_TEXT_FIELD_KEYS) {
    const value = reader.textFields[key];
    if (value.type !== "present" || value.text.length === 0) {
      continue;
    }
    let count = 1;
    // Every explicit break contains a newline; every inferred break ends at
    // an uppercase character. Count both as a conservative allocation bound.
    const boundaries = /[\n\p{Lu}]/gu;
    while (boundaries.exec(value.text) !== null) {
      count += 1;
      if (exceedsCap(count)) {
        break;
      }
    }
    potentialPieces += count;
    if (exceedsCap(potentialPieces)) {
      return refused("oversized");
    }
  }
  if (observationForTest !== undefined) {
    observationForTest.pieces = potentialPieces;
  }
  return undefined;
};

/** Test-only observation of the admission counter; not a package export. */
export const referenceReaderPieceReservationForTest = (
  reader: ReferenceReaderInput,
): Result<number, ReferenceCoordinateError> => {
  let serializedPieceBound = 0;
  if (typeof reader.documentAst === "string") {
    const serialized = serializedAst(reader.documentAst, true);
    if (serialized.isErr()) {
      return Result.err(serialized.error);
    }
    serializedPieceBound = serialized.value.pieceBound;
  }
  const observation = { pieces: 0 };
  const failed = boundedReaderPieces(reader, serializedPieceBound, observation);
  return failed === undefined
    ? Result.ok(observation.pieces)
    : Result.err(failed);
};

/** Shared admission for direct projection and the adapter BEFORE normalization. */
export const admitReferenceReaderInput = (
  input: unknown,
): Result<ReferenceReaderInput, ReferenceCoordinateError> => {
  const attempt = Result.try({
    try: (): Result<ReferenceReaderInput, ReferenceCoordinateError> => {
      if (!dataRecord(input)) {
        return Result.err(refused("invalid_fields"));
      }
      for (const key of [
        "caseNumberType",
        "documentAst",
        "fulltext",
        "textFields",
      ]) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (descriptor && !("value" in descriptor)) {
          return Result.err(refused("invalid_fields"));
        }
      }
      const rawFields = own(input, "textFields");
      if (!record(rawFields)) {
        return Result.err(refused("invalid_fields"));
      }
      const field = (key: string) => {
        const value = own(rawFields, key);
        if (!record(value)) {
          return value;
        }
        const type = own(value, "type");
        if (type === "present") {
          return { type, text: own(value, "text") };
        }
        return { type, reason: own(value, "reason") };
      };
      let documentAst = own(input, "documentAst");
      let serializedPieceBound = 0;
      if (typeof documentAst === "string") {
        const admitted = serializedAst(documentAst);
        if (admitted.isErr()) {
          return Result.err(admitted.error);
        }
        documentAst = admitted.value.source;
        serializedPieceBound = admitted.value.pieceBound;
      }
      const reader = {
        caseNumberType: own(input, "caseNumberType"),
        documentAst,
        fulltext: own(input, "fulltext"),
        textFields: {
          abstract: field("abstract"),
          headnote: field("headnote"),
          legalSentence: field("legalSentence"),
          summary: field("summary"),
        },
      };
      if (!readerShape(reader)) {
        return Result.err(refused("invalid_fields"));
      }
      const valueFailure = boundedReaderValues(reader);
      if (valueFailure) {
        return Result.err(valueFailure);
      }
      const pieceFailure = boundedReaderPieces(reader, serializedPieceBound);
      if (pieceFailure) {
        return Result.err(pieceFailure);
      }
      return Result.ok(reader);
    },
    catch: (cause) => refused("projection_failed", cause),
  });
  return attempt.isErr() ? Result.err(attempt.error) : attempt.value;
};

export type ReferenceReaderPiece = ReaderTextPiece & {
  field: ReaderTextField;
  /** Original block id is runtime metadata, not a second stored coordinate id. */
  blockId?: string;
  sourceStart?: number;
  type: "heading" | "paragraph" | "table-cell";
};

const bodyPieces = (blocks: readonly Block[]): ReferenceReaderPiece[] => {
  const pieces: ReferenceReaderPiece[] = [];
  for (const block of blocks) {
    if (block.type === "image") {
      continue;
    }
    const type = block.type === "table" ? "table-cell" : block.type;
    for (const piece of readerAnchorPiecesOf(block)) {
      pieces.push({ ...piece, field: "body", blockId: block.id, type });
    }
  }
  return pieces;
};

const isSupplementField = (
  field: string,
): field is Exclude<ReaderTextField, "body"> =>
  READER_TEXT_FIELDS.some((value) => value !== "body" && value === field);

/**
 * Dark anchored-piece projection for reference-container APIs only. Existing
 * renderer and text-piece consumers retain their own unchanged entry points.
 * This piece-local input cannot carry whole-decision definitions or carry-over:
 * producers MUST NOT use it as whole-decision extraction. A joined body with a
 * reversible offset map belongs to the NEXT PR.
 */
export const projectReferenceReaderPieces = (
  input: unknown,
): Result<ReferenceReaderPiece[], ReferenceCoordinateError> => {
  const admitted = admitReferenceReaderInput(input);
  if (admitted.isErr()) {
    return Result.err(admitted.error);
  }
  const attempt = Result.try({
    try: (): Result<ReferenceReaderPiece[], ReferenceCoordinateError> => {
      const decision = admitted.value;
      const ast = parseDocumentAst(decision.documentAst);
      const { primary, visibleBlocks: visible } = visibleDecisionParts(ast);
      const topMatter = decisionTopMatter({
        blocks: primary,
        textFields: decision.textFields,
      });
      const pieces: ReferenceReaderPiece[] = [];
      for (const source of [topMatter.legalSentence, topMatter.abstract]) {
        if (source === null) {
          continue;
        }
        if (source.type === "blocks") {
          for (const piece of bodyPieces(source.blocks)) {
            pieces.push(piece);
          }
          continue;
        }
        const field = source.pieceId;
        if (!isSupplementField(field)) {
          return panic(`Unknown publisher supplement field: ${field}`);
        }
        for (const block of source.blocks) {
          pieces.push({
            field,
            anchorId: block.anchorId,
            sourceStart: block.start,
            type: block.type,
            text: block.text,
          });
        }
      }
      if (visible.length > 0) {
        for (const piece of bodyPieces(
          visible.filter((block) => !topMatter.liftedBlockIds.has(block.id)),
        )) {
          pieces.push(piece);
        }
      }
      if (visible.every(isCaseNumberLine) && decision.fulltext) {
        for (const piece of bodyPieces(
          buildFulltextParagraphBlocks(decision.fulltext),
        )) {
          pieces.push(piece);
        }
      }
      if (pieces.length > REFERENCE_BLOB_LIMITS.pieces) {
        return Result.err(refused("oversized"));
      }
      return Result.ok(pieces);
    },
    catch: (cause) => refused("projection_failed", cause),
  });
  return attempt.isErr() ? Result.err(attempt.error) : attempt.value;
};
