import { Result } from "better-result";
import * as v from "valibot";

export const DOCX_REVIEW_OPERATIONS_KEY = "operations";

// The review queues preserve individual body operations only. Never let a
// header target become body text or silently weaken a batch revision policy.
export const docxReviewScopeError = (input: unknown) => {
  // Folio accepts a JSON string envelope too. Keep the original value for
  // its decoder so it can still report normalizations to the model.
  const parsed =
    typeof input === "string"
      ? Result.try((): unknown => JSON.parse(input))
      : Result.ok(input);
  if (
    parsed.isErr() ||
    typeof parsed.value !== "object" ||
    parsed.value === null ||
    Array.isArray(parsed.value) ||
    Object.keys(parsed.value).some((key) => key !== DOCX_REVIEW_OPERATIONS_KEY)
  ) {
    return {
      ok: false,
      error:
        "Review supports only an operations array targeting the document body. Header and footer edits and batch policies are unavailable. Do not retry an unsupported edit against the body.",
    } as const;
  }
  return null;
};

/**
 * Per-surface shape of the folio-agents `suggest_changes` tool. The API
 * registers the tool and builds the prompt from these options; the web
 * client executes the tool with the same options, so schema, parser, and
 * prompt cannot drift. Plain data, so the contract package stays free of a
 * folio dependency; the values are structurally a `FolioSuggestChangesOptions`.
 */

export const DOCX_SUGGESTION_SURFACE = {
  /** File overlay: suggestions queue into the review panel. */
  fileOverlay: "file-overlay",
  /** Template Studio: suggestions become in-document text replacements. */
  templateStudio: "template-studio",
} as const;

export type DocxSuggestionSurface =
  (typeof DOCX_SUGGESTION_SURFACE)[keyof typeof DOCX_SUGGESTION_SURFACE];

/** Operations every surface queues; `formatRange` waits on a review-panel rendering for formatting hunks. */
const FILE_OVERLAY_OPERATION_TYPES = [
  "replaceInBlock",
  "replaceRange",
  "commentOnRange",
  "insertAfterBlock",
  "insertBeforeBlock",
  "replaceBlock",
  "deleteBlock",
  "commentOnBlock",
  "insertSignatureTable",
  "insertTableRow",
  "deleteTableRow",
  "insertTableColumn",
  "deleteTableColumn",
  "mergeTableCells",
  "splitTableCell",
] as const;

/** The Studio renders suggestions as text replacements only. */
const TEMPLATE_STUDIO_OPERATION_TYPES = [
  "replaceInBlock",
  "replaceBlock",
  "deleteBlock",
] as const;

/**
 * Every contract operation type. The headless apply renders nothing, so no
 * review-panel limitation narrows it; `formatRange`, `commentOnBlock`, and
 * `insertSignatureTable` are all valid there.
 */
const AUTO_APPLY_OPERATION_TYPES = [
  "replaceInBlock",
  "replaceRange",
  "commentOnRange",
  "formatRange",
  "insertAfterBlock",
  "insertBeforeBlock",
  "replaceBlock",
  "deleteBlock",
  "commentOnBlock",
  "insertSignatureTable",
  "insertTableRow",
  "deleteTableRow",
  "insertTableColumn",
  "deleteTableColumn",
  "mergeTableCells",
  "splitTableCell",
] as const;

/** Both review surfaces sort and group by `severity` / `area`, so the model must set them. */
export const DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE = {
  [DOCX_SUGGESTION_SURFACE.fileOverlay]: {
    operationTypes: FILE_OVERLAY_OPERATION_TYPES,
    reviewMeta: "required",
    maxOperations: 200,
  },
  [DOCX_SUGGESTION_SURFACE.templateStudio]: {
    operationTypes: TEMPLATE_STUDIO_OPERATION_TYPES,
    reviewMeta: "required",
    maxOperations: 200,
  },
} as const;

/**
 * `suggest_changes` in the file overlay's automatic apply mode. The API
 * executes the batch against a headless reviewer and saves a new document
 * version, so nothing sorts by `severity` / `area` and they stay optional. The
 * API adds the per-request `documentVersion` pin at registration.
 */
export const DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS = {
  operationTypes: AUTO_APPLY_OPERATION_TYPES,
  reviewMeta: "optional",
  maxOperations: 200,
} as const;

export const createDocxEditSnapshotSchema = ({
  chatDocxSnapshotBlockTextMaxChars,
  chatDocxSnapshotBlocksMax,
}: {
  chatDocxSnapshotBlockTextMaxChars: number;
  chatDocxSnapshotBlocksMax: number;
}) => {
  const boundedText = (limit: number) => v.pipe(v.string(), v.maxLength(limit));
  return v.object({
    canApplyEdits: v.exactOptional(v.boolean()),
    blocks: v.pipe(
      v.array(
        v.object({
          id: boundedText(128),
          kind: v.picklist(["heading", "listItem", "paragraph"]),
          text: boundedText(chatDocxSnapshotBlockTextMaxChars),
          displayLabel: v.exactOptional(boundedText(256)),
          styleId: v.exactOptional(boundedText(256)),
          blockContentHash: v.exactOptional(boundedText(128)),
        }),
      ),
      v.maxLength(chatDocxSnapshotBlocksMax),
    ),
  });
};

export type DocxEditSnapshot = v.InferOutput<
  ReturnType<typeof createDocxEditSnapshotSchema>
>;
