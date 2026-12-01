import { Result } from "better-result";
import * as v from "valibot";

import { signaturePartyKey } from "@stll/docx-core";
import type { LegalSignatureParty } from "@stll/docx-core";
import {
  FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
  parseFolioDocumentOperationBatch,
} from "@stll/folio-core";
import type { FolioAIEditOperation } from "@stll/folio-react";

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

/** Validate one opaque persisted operation with Folio's shared contract. */
export const parsePersistedDocxOperation = (
  payload: unknown,
): FolioAIEditOperation | null => {
  const parsed = Result.try(() =>
    parseFolioDocumentOperationBatch({
      version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
      operations: [upgradeLegacyPayload(payload)],
    }),
  );
  if (Result.isError(parsed)) {
    return null;
  }
  return parsed.value.operations.at(0) ?? null;
};
