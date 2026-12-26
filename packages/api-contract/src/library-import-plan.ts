import * as v from "valibot";

export const metadataSource = v.picklist([
  "docx_properties",
  "epub_opf",
  "pdf_info",
  "front_matter",
  "title_page",
  "citation_scan",
  "filename",
]);
export type LibraryMetadataSource = v.InferOutput<typeof metadataSource>;
const confidence = v.picklist(["high", "medium", "low"]);
export type LibraryMetadataConfidence = v.InferOutput<typeof confidence>;

const numbered = { number: v.number(), message: v.string() };
const warning = v.variant("kind", [
  v.object({ kind: v.literal("duplicate_number"), ...numbered }),
  v.object({ kind: v.literal("missing_number"), ...numbered }),
  v.object({
    kind: v.literal("duplicate_file"),
    existingWorkTitle: v.string(),
    message: v.string(),
  }),
]);
export type LibraryImportWarning = v.InferOutput<typeof warning>;

const part = v.object({
  fileIndex: v.number(),
  logicalPartId: v.string(),
  ordinal: v.number(),
  filename: v.string(),
  partLabel: v.string(),
  volumeLabel: v.nullable(v.string()),
  sequenceNumber: v.nullable(v.number()),
  warnings: v.array(warning),
});
export type LibraryImportPlannedPart = v.InferOutput<typeof part>;

const match = {
  workId: v.string(),
  workTitle: v.string(),
  reason: v.string(),
  confidence,
};
const target = v.variant("kind", [
  v.object({ kind: v.literal("new_work") }),
  v.object({ kind: v.literal("new_edition"), ...match }),
  v.object({
    kind: v.literal("append_parts"),
    ...match,
    editionId: v.string(),
    editionLabel: v.nullable(v.string()),
  }),
]);
export type LibraryImportSuggestedTarget = v.InferOutput<typeof target>;

const group = v.object({
  groupId: v.string(),
  suggestedTitle: v.string(),
  titleSource: metadataSource,
  authors: v.array(v.string()),
  editionLabel: v.nullable(v.string()),
  publicationYear: v.nullable(v.number()),
  editorialCutoffDate: v.nullable(v.string()),
  publisher: v.nullable(v.string()),
  isbn: v.nullable(v.string()),
  language: v.nullable(v.string()),
  jurisdiction: v.nullable(v.string()),
  primaryActEli: v.nullable(v.string()),
  suggestedTarget: target,
  parts: v.array(part),
  warnings: v.array(warning),
});
export type LibraryImportGroupProposal = v.InferOutput<typeof group>;

export const libraryImportPlanSchema = v.object({
  recommendedMode: v.picklist([
    "one_book",
    "separate_books",
    "attach_existing_edition",
  ]),
  totalFiles: v.number(),
  groups: v.array(group),
});
export type LibraryImportPlan = v.InferOutput<typeof libraryImportPlanSchema>;
