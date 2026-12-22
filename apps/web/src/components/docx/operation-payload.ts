import { Result } from "better-result";
import * as v from "valibot";

import { readReviewReplacements } from "@stll/api-contract/review-replacements";
import { signaturePartyKey } from "@stll/docx-core";
import type { LegalSignatureParty } from "@stll/docx-core";
import {
  FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
  parseFolioDocumentOperationBatch,
} from "@stll/folio-core";
import type { FolioAIEditOperation } from "@stll/folio-react";

import { describeOperationSummary } from "@/components/ai-suggestions/review-operation-labels";
import type {
  ReviewSuggestion,
  ReviewSuggestionPreview,
} from "@/components/ai-suggestions/review-store";
import {
  folioOperationBlockId,
  folioOperationComment,
} from "@/components/ai-suggestions/review-suggestion-builder";

/**
 * An `insertSignatureTable` persisted before a party carried a `signatories`
 * list: one signer per party, so a party with two signers was written twice.
 *
 * Compatibility boundary: pending `docx_suggestions` rows written before the
 * cutover. Remove this once none is left, i.e. when
 * `select count(*) from docx_suggestions where status = 'pending' and
 * op_payload->>'type' = 'insertSignatureTable' and jsonb_path_exists(
 * op_payload, '$.parties[*] ? (!exists(@.signatories))')` returns 0.
 */
const legacySignatureTableSchema = v.looseObject({
  type: v.literal("insertSignatureTable"),
  parties: v.array(
    v.strictObject({
      name: v.string(),
      signatory: v.optional(v.string()),
      title: v.optional(v.string()),
    }),
  ),
});

type LegacySignatureParty = v.InferOutput<
  typeof legacySignatureTableSchema
>["parties"][number];

/** One entry per party, its signers in order, as the current contract reads. */
const upgradeLegacyParties = (
  parties: readonly LegacySignatureParty[],
): LegalSignatureParty[] => {
  const byKey = new Map<string, LegalSignatureParty>();
  for (const { name, signatory, title } of parties) {
    const key = signaturePartyKey(name);
    const party = byKey.get(key) ?? { name, signatories: [] };
    byKey.set(key, party);
    if (signatory === undefined && title === undefined) {
      continue;
    }
    const isRepeat = party.signatories.some(
      (kept) => kept.name === signatory && kept.title === title,
    );
    if (!isRepeat) {
      party.signatories.push({
        ...(signatory !== undefined && { name: signatory }),
        ...(title !== undefined && { title }),
      });
    }
  }
  return [...byKey.values()];
};

const upgradeLegacyPayload = (payload: unknown): unknown => {
  const legacy = v.safeParse(legacySignatureTableSchema, payload);
  return legacy.success
    ? { ...legacy.output, parties: upgradeLegacyParties(legacy.output.parties) }
    : payload;
};

const parseOperations = (operations: readonly unknown[]) => {
  const parsed = Result.try(() =>
    parseFolioDocumentOperationBatch({
      version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
      operations,
    }),
  );
  return Result.isError(parsed) ? null : parsed.value.operations;
};

export const parsePersistedDocxOperation = (
  payload: unknown,
): FolioAIEditOperation | null =>
  parseOperations([upgradeLegacyPayload(payload)])?.at(0) ?? null;

// Remove once no pending docx_suggestions contain precondition.blockTextHash.
// A text-only guard cannot establish content identity. Parse the remaining
// fields solely to recover display data, never an executable operation.
const legacyTextGuard = v.looseObject({
  precondition: v.strictObject({
    blockTextHash: v.pipe(v.string(), v.regex(/^h[0-9a-z]+$/u)),
  }),
});

const readUnverifiedEdit = (payload: unknown) => {
  const legacy = v.safeParse(legacyTextGuard, payload);
  if (!legacy.success) {
    return null;
  }
  const { precondition: _guard, ...display } = legacy.output;
  const operation = parsePersistedDocxOperation(display);
  if (!operation) {
    return null;
  }
  const text = "text" in operation ? operation.text : "";
  return {
    pendingOperation: null,
    unverified: {
      type: operation.type,
      blockId: folioOperationBlockId(operation),
      comment: folioOperationComment(operation)?.text,
      summary: describeOperationSummary(operation),
      // Do not attribute any current paragraph text to the old proposal.
      preview: {
        type: "unverified",
        before: operation.type === "replaceInBlock" ? operation.find : "",
        after: "replace" in operation ? operation.replace : text,
      } satisfies ReviewSuggestionPreview,
    },
  };
};

export const parsePersistedDocxEdit = (
  payload: unknown,
  origin: ReviewSuggestion["origin"],
) => {
  const replacements =
    origin === "review" ? readReviewReplacements(payload) : null;
  if (replacements === null) {
    const pendingOperation = parsePersistedDocxOperation(payload);
    return pendingOperation === null
      ? readUnverifiedEdit(payload)
      : { pendingOperation };
  }

  const reviewBatch = parseOperations(replacements);
  if (reviewBatch === null) {
    return null;
  }
  // The reviewer must still see and be able to dismiss the whole proposal
  // after one of its paragraphs has changed or disappeared.
  const reviewPreviews = replacements.map(
    ({ find, replace }) =>
      ({
        type: "replaceInBlock",
        before: find,
        after: replace,
        contextBefore: "",
        contextAfter: "",
      }) satisfies ReviewSuggestionPreview,
  );
  return { pendingOperation: null, reviewBatch, reviewPreviews };
};
