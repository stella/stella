// parser-output-unchanged: moves the split of a stored row's own metadata keys in front of every re-parse; a row that re-parsed before gives the same result.
import {
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_FIELD_KEYS,
  type DecisionTextFieldKey,
} from "@stll/api-contract/case-law-text-field";

import {
  absentTextField,
  type DecisionTextFields,
  splitStoredDecisionTextMetadata,
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
  type TextField,
} from "./decision-text";
import type { StoredRawReparseInput } from "./ingestion-types";
import { META_URL_DIAGNOSTICS } from "./metadata-urls";
import { normalizePlainTextInput } from "./plain-text";

/** What the writer keeps in the metadata column beside the publisher's keys. */
type StoredDecisionText = {
  /** The texts the row holds, and why it holds none. */
  textFields: DecisionTextFields;
  /**
   * The texts as stored on a row older than the absence keys. Such a row
   * never says why a text is blank, so its source may read the blank again.
   */
  legacyText: Partial<Record<DecisionTextFieldKey, string>>;
  /** For a source that carries the row's URLs over into its result. */
  urlDiagnostics: unknown;
};

/**
 * A stored row as an adapter re-parses it: `metadata` holds the publisher's
 * keys alone, and what the writer keeps beside them is stated apart. A result
 * takes its texts from `textFields`, so a key left among the metadata would
 * fail the whole re-parse.
 */
export type AdapterStoredRawInput = StoredRawReparseInput & {
  storedText: StoredDecisionText;
};

/** Text that holds markup or entities alone reads as nothing, yet is not blank. */
export const holdsMarkupAlone = (text: string): boolean =>
  text.trim().length > 0 &&
  normalizePlainTextInput(text).match({
    ok: (plain) => plain.length === 0,
    err: () => false,
  });

/**
 * A held text nothing can be read from counts as not read, which the write
 * answers by keeping the held value. Stated as present, it would refuse the
 * decision over a text the re-parse did not deliver.
 */
const readableTextField = (field: TextField): TextField =>
  field.type === TEXT_FIELD_TYPE.PRESENT && holdsMarkupAlone(field.text)
    ? absentTextField(TEXT_ABSENCE_REASON.PARSE_FAILED)
    : field;

const legacyTextOf = (
  metadata: Record<string, unknown>,
): StoredDecisionText["legacyText"] => {
  if (metadata[DECISION_TEXT_ABSENCE_METADATA_KEY] !== undefined) {
    return {};
  }
  return Object.fromEntries(
    DECISION_TEXT_FIELD_KEYS.flatMap((key) => {
      const text = metadata[key];
      return typeof text === "string" && !holdsMarkupAlone(text)
        ? [[key, text] as const]
        : [];
    }),
  );
};

/** The one step between a stored row and any adapter's re-parse of it. */
export const splitStoredRawInput = (
  stored: StoredRawReparseInput,
): AdapterStoredRawInput => {
  const { metadata: split, textFields } = splitStoredDecisionTextMetadata(
    stored.metadata,
  );
  const { [META_URL_DIAGNOSTICS]: urlDiagnostics, ...metadata } = split;
  return {
    ...stored,
    metadata,
    storedText: {
      textFields: {
        abstract: readableTextField(textFields.abstract),
        headnote: readableTextField(textFields.headnote),
        legalSentence: readableTextField(textFields.legalSentence),
        summary: readableTextField(textFields.summary),
      },
      legacyText: legacyTextOf(stored.metadata),
      urlDiagnostics,
    },
  };
};
