// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: adds the address-as-label rejection reason; text conversion is unchanged.
// parser-output-unchanged: registers typed failure fingerprint fields without changing parsed values or rejection outcomes.
// parser-output-unchanged: typed URL values pass through; plain strings are projected as before
// parser-output-unchanged: Rejecting non-finite runtime numbers leaves publisher JSON metadata unchanged.
// parser-output-unchanged: Extracts the unchanged normalization for the differential rule proof.
import { Result, TaggedError } from "better-result";
import { decodeHTMLStrict } from "entities";
import * as v from "valibot";

import { containsRtfResidueEvidence } from "@stll/case-law-parsers/rtf-reader";
import {
  MetadataUrlDefect,
  type SafeHref,
  toMetadataUrl,
} from "@stll/case-law-parsers/sanitize-url";
import { declareFingerprintFields } from "@stll/errors";
import { normalizeWordHyphens } from "@stll/legal-ast/word-hyphens";

import { isIngestionRecord } from "./internal-helpers";
import {
  metadataUrlChildSchema,
  metadataUrlItemSchema,
  rehydrateMetadataUrls,
} from "./metadata-urls";
import {
  containsPlainTextControlCharacter,
  PLAIN_TEXT_CONTROL_CHARACTER_REASON,
} from "./plain-text-controls";
import {
  containsTagLikeMarkup,
  TAG_LIKE_MARKUP_SOURCE,
} from "./plain-text-markup";

const plainTextBrand = Symbol("PlainText");
const plainTextSchema = v.pipe(v.string(), v.brand(plainTextBrand));
export type PlainText = v.InferOutput<typeof plainTextSchema>;

export type PlainTextMetadataValue =
  | PlainText
  | SafeHref
  | number
  | boolean
  | null
  | undefined
  | readonly PlainTextMetadataValue[]
  | { readonly [key: string]: PlainTextMetadataValue };

export class PlainTextError extends TaggedError("PlainTextError")<{
  message: string;
  reason:
    | "rtf-syntax"
    | typeof PLAIN_TEXT_CONTROL_CHARACTER_REASON
    | "unsupported-metadata"
    | "empty-present-text"
    | "entity-decode-failed"
    | "address-as-label"
    // parser-output-unchanged: a refusal reason for identifiers the write already refused.
    | "unpersistable-identifier";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

// parser-output-unchanged: quoted words survive in labels outside the recorded fixtures.
const TAG = new RegExp(TAG_LIKE_MARKUP_SOURCE, "gu");
export const validatePlainTextControls = (
  text: string | undefined,
): Result<void, PlainTextError> =>
  text !== undefined && containsPlainTextControlCharacter(text)
    ? Result.err(
        new PlainTextError({
          message:
            "Plain text contains a control character from an encoded text layer",
          reason: PLAIN_TEXT_CONTROL_CHARACTER_REASON,
        }),
      )
    : Result.ok(undefined);

const MARKUP_SECTION =
  /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<\?[A-Za-z][\s\S]*?(?:\?>|$)/gu;

export const normalizePlainTextInput = (
  raw: string,
): Result<string, PlainTextError> => {
  let text = raw;
  // Every changed pass consumes an encoding or markup layer, so this terminates.
  for (;;) {
    // Word's hyphen codes are text, read before the controls are refused.
    // A value that is not text at run time fails typed, as decoding would.
    const source = text;
    const read = Result.try({
      try: () => normalizeWordHyphens(source),
      catch: () =>
        new PlainTextError({
          message: "A plain-text field held a value that is not text",
          reason: "entity-decode-failed",
        }),
    });
    if (read.isErr()) {
      return read;
    }
    text = read.value;
    const controls = validatePlainTextControls(text);
    if (controls.isErr()) {
      return controls;
    }
    const encoded = text;
    const decoded = Result.try({
      // An entity can spell one of Word's hyphen codes (`&#30;`).
      try: () => normalizeWordHyphens(decodeHTMLStrict(encoded)),
      catch: () =>
        new PlainTextError({
          message: "HTML entity decoding failed for a plain-text field",
          reason: "entity-decode-failed",
        }),
    });
    if (decoded.isErr()) {
      return decoded;
    }
    if (decoded.value !== encoded) {
      const decodedControls = validatePlainTextControls(decoded.value);
      if (decodedControls.isErr()) {
        return decodedControls;
      }
    }
    const normalized = decoded.value
      .replace(/\r\n?/gu, "\n")
      .replace(/[ \t]+/gu, " ")
      .split("\n")
      .map((line) => line.replace(/^ | $/gu, ""))
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
    // A space keeps neighbouring words apart. Recheck newly exposed markup
    // on the next pass, including tags joined by removing a comment.
    const stripped = containsTagLikeMarkup(normalized)
      ? normalized
          .replace(
            MARKUP_SECTION,
            (_match, cdata: string | undefined) => cdata ?? "",
          )
          .replace(TAG, " ")
      : normalized;
    if (stripped === text) {
      break;
    }
    text = stripped;
  }
  return Result.ok(text);
};

/** Presentation structure is removed; undecodable RTF is rejected, never guessed. */
export const toPlainText = (raw: string): Result<PlainText, PlainTextError> => {
  const normalized = normalizePlainTextInput(raw);
  if (normalized.isErr()) {
    return normalized;
  }
  const text = normalized.value;
  if (containsRtfResidueEvidence(text)) {
    return Result.err(
      new PlainTextError({
        message:
          "RTF syntax requires its source parser before entering a plain-text field",
        reason: "rtf-syntax",
      }),
    );
  }
  // Preserve paragraph breaks, following adapter text normalization.
  return Result.ok(v.parse(plainTextSchema, text));
};

export const toPlainTextMetadata = (
  value: unknown,
  schema?: unknown,
): Result<PlainTextMetadataValue, PlainTextError> => {
  if (schema === "url") {
    if (value === null || value === undefined) {
      return Result.ok(value);
    }
    if (typeof value === "string") {
      const approved = toMetadataUrl(value, "decoded");
      return Result.ok(
        approved instanceof MetadataUrlDefect ? undefined : approved,
      );
    }
  }
  if (typeof value === "string") {
    return toPlainText(value);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return Result.ok(value);
  }
  if (Array.isArray(value)) {
    return Result.all(
      value.map((entry: unknown) =>
        toPlainTextMetadata(entry, metadataUrlItemSchema(schema)),
      ),
    );
  }
  if (
    isIngestionRecord(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return projectPlainMetadataObject(value, schema);
  }
  return Result.err(
    new PlainTextError({
      message: "Plain-text metadata must contain only JSON values",
      reason: "unsupported-metadata",
    }),
  );
};

const projectPlainMetadataObject = (
  value: Record<string, unknown>,
  schema?: unknown,
): Result<Record<string, PlainTextMetadataValue>, PlainTextError> =>
  Result.all(
    Object.entries(value).map(([key, entry]) =>
      toPlainTextMetadata(entry, metadataUrlChildSchema(schema, key)).map(
        (plain) => [key, plain] as const,
      ),
    ),
  ).map((entries) => Object.fromEntries(entries));

/** Static schemas survive copies, clones, and persisted JSON round trips. */
export const toPlainTextMetadataObject = (
  value: Record<string, unknown>,
  schema?: unknown,
): Result<Record<string, PlainTextMetadataValue>, PlainTextError> =>
  projectPlainMetadataObject(
    schema === undefined ? value : rehydrateMetadataUrls(value, schema),
    schema,
  );
