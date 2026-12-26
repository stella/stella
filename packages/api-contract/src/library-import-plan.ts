import * as v from "valibot";

const sources = [
  "docx_properties",
  "epub_opf",
  "pdf_info",
  "front_matter",
  "title_page",
  "citation_scan",
  "filename",
] as const;
export type LibraryMetadataSource = (typeof sources)[number];
const metadataSource = v.picklist(sources);
const levels = ["high", "medium", "low"] as const;
export type LibraryMetadataConfidence = (typeof levels)[number];
const confidence = v.picklist(levels);

type LibraryImportGroupingMode =
  "one_book" | "separate_books" | "attach_existing_edition";

export type LibraryImportWarning =
  | { kind: "duplicate_number"; number: number; message: string }
  | { kind: "duplicate_file"; existingWorkTitle: string; message: string }
  | { kind: "missing_number"; number: number; message: string };

export type LibraryImportPlannedPart = {
  fileIndex: number;
  logicalPartId: string;
  ordinal: number;
  filename: string;
  partLabel: string;
  volumeLabel: string | null;
  sequenceNumber: number | null;
  warnings: LibraryImportWarning[];
};

export type LibraryImportSuggestedTarget =
  | { kind: "new_work" }
  | {
      kind: "new_edition";
      workId: string;
      workTitle: string;
      reason: string;
      confidence: LibraryMetadataConfidence;
    }
  | {
      kind: "append_parts";
      workId: string;
      workTitle: string;
      editionId: string;
      editionLabel: string | null;
      reason: string;
      confidence: LibraryMetadataConfidence;
    };

export type LibraryImportGroupProposal = {
  groupId: string;
  suggestedTitle: string;
  titleSource: LibraryMetadataSource;
  authors: string[];
  /** Null when no file states one. */
  editionLabel: string | null;
  publicationYear: number | null;
  publisher: string | null;
  isbn: string | null;
  language: string | null;
  jurisdiction: string | null;
  primaryActEli: string | null;
  /** The day of the law the book says it describes. */
  editorialCutoffDate: string | null;
  suggestedTarget: LibraryImportSuggestedTarget;
  parts: LibraryImportPlannedPart[];
  warnings: LibraryImportWarning[];
};

export type LibraryImportPlan = {
  recommendedMode: LibraryImportGroupingMode;
  totalFiles: number;
  groups: LibraryImportGroupProposal[];
};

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

const plan = v.object({
  recommendedMode: v.picklist([
    "one_book",
    "separate_books",
    "attach_existing_edition",
  ]),
  totalFiles: v.number(),
  groups: v.array(group),
});

export const libraryImportPlanSchema: v.GenericSchema<
  unknown,
  LibraryImportPlan
> = plan;

type PreviewWarning = {
  kind:
    | LibraryImportWarning["kind"]
    | (string & v.Brand<"UnrecognizedWarningKind">);
  message: LibraryImportWarning["message"];
};
type PreviewPart = Omit<LibraryImportPlannedPart, "warnings"> & {
  warnings: PreviewWarning[];
};
type PreviewGroup = Omit<
  LibraryImportGroupProposal,
  "suggestedTarget" | "titleSource" | "parts" | "warnings"
> & {
  titleSource:
    LibraryMetadataSource | (string & v.Brand<"UnrecognizedMetadataSource">);
  parts: PreviewPart[];
  warnings: PreviewWarning[];
};
type PreviewPlan = Omit<LibraryImportPlan, "groups"> & {
  groups: PreviewGroup[];
};

// Older previews omit suggestedTarget. Dry-run has always exposed only the
// warning kind and message, including kinds introduced by newer servers.
const warnings = warning.options;
const inspectWarningSchema = v.object({
  kind: v.union([
    v.picklist(warnings.map((variant) => variant.entries.kind.literal)),
    v.pipe(v.string(), v.brand("UnrecognizedWarningKind")),
  ]),
  message: warnings[0].entries.message,
});
const inspectGroupProposalSchema = v.object({
  ...v.omit(group, ["suggestedTarget"]).entries,
  titleSource: v.union([
    metadataSource,
    v.pipe(v.string(), v.brand("UnrecognizedMetadataSource")),
  ]),
  parts: v.array(
    v.object({
      ...part.entries,
      warnings: v.array(inspectWarningSchema),
    }),
  ),
  warnings: v.array(inspectWarningSchema),
});

export const libraryPreviewPlanSchema: v.GenericSchema<unknown, PreviewPlan> =
  v.object({ ...plan.entries, groups: v.array(inspectGroupProposalSchema) });
