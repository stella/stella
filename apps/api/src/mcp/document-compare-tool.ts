import { panic, Result } from "better-result";
/**
 * `compare_documents`: the curated tool over the document comparison the REST
 * endpoint serves. It owns no comparison logic — the same generator runs
 * behind both — only the agent-facing contract: a discriminated source, a
 * server-resolved matter and file property, and a bounded result summary.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { TRACKED_CHANGE_DISPOSITIONS } from "@stll/api-contract/document-review";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entityVersions, fields, properties } from "@/api/db/schema";
import {
  createDocumentCompareGenerator,
  DOCUMENT_COMPARE_TARGET_LIMIT,
  hasUnresolvedTrackedChanges,
} from "@/api/handlers/documents/compare";
import type {
  DocumentCompareResponse,
  UnresolvedTrackedChanges,
} from "@/api/handlers/documents/compare";
import type { SafeId } from "@/api/lib/branded-types";
import {
  fileDeliverySchema,
  fileDeliveryTextInput,
} from "@/api/lib/file-delivery/delivery";
import {
  FILE_DELIVERY_LEGACY_PATHS,
  fileDeliveryOutputAliases,
} from "@/api/lib/file-delivery/output-aliases";
import { LIMITS } from "@/api/lib/limits";
import { projectionPayload } from "@/api/lib/projection-totality";
import {
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
  brandPersistedFileComparisonUploadId,
  brandPersistedPropertyId,
} from "@/api/lib/safe-id-boundaries";
import {
  resolveDocumentWriteTarget,
  resolveEntityWorkspace,
} from "@/api/mcp/document-entity-access";
import { runFileComparison } from "@/api/mcp/file-comparison-run";
import type { FileComparisonRunResult } from "@/api/mcp/file-comparison-run";
import { nullAsAbsent, uuidInputSchema } from "@/api/mcp/input-schemas";
import type {
  InternalToolErrorResult,
  InternalToolResult,
  InternalToolUnwordedValidationResult,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  internalFailureResult,
  notFoundResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

const TARGET_LIMIT_TEXT = String(DOCUMENT_COMPARE_TARGET_LIMIT);

const FILE_PROPERTY_DESCRIPTION =
  "DOCX file property (column) to compare. Omit it: the server resolves it, " +
  "and names the candidates when the document holds several.";

const compareSourceSchema = v.variant("type", [
  v.strictObject({
    type: v.pipe(
      v.literal("versions"),
      v.description("Compare one explicit base version with later targets."),
    ),
    document_id: uuidInputSchema("Document entity ID both versions belong to"),
    base_version_id: uuidInputSchema("Version ID the redline compares from"),
    target_version_ids: v.pipe(
      v.array(uuidInputSchema("Version ID the redline compares to")),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(DOCUMENT_COMPARE_TARGET_LIMIT),
      v.description(
        `Version IDs to compare against the base, 1 to ${TARGET_LIMIT_TEXT}; each is compared separately.`,
      ),
    ),
    file_property_id: v.optional(uuidInputSchema(FILE_PROPERTY_DESCRIPTION)),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("previous"),
      v.description(
        "Compare one target version with its immediate predecessor.",
      ),
    ),
    document_id: uuidInputSchema("Document entity ID the version belongs to"),
    target_version_id: uuidInputSchema("Version ID the redline compares to"),
    file_property_id: v.optional(uuidInputSchema(FILE_PROPERTY_DESCRIPTION)),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("uploads"),
      v.description(
        "Compare two .docx files staged by prepare_file_comparison, which " +
          "echoes this whole source back.",
      ),
    ),
    base_upload_id: uuidInputSchema("Upload ID the redline compares from"),
    target_upload_id: uuidInputSchema("Upload ID the redline compares to"),
  }),
]);

const trackedChangesSchema = (side: "base" | "target") =>
  v.pipe(
    v.picklist(TRACKED_CHANGE_DISPOSITIONS),
    v.description(
      `Tracked changes the ${side} version already carries: accept compares its ` +
        "final text, keep leaves them in place, reject compares its original text.",
    ),
  );

const COMPARE_DOWNLOAD_INPUT_SCHEMA = nullAsAbsent(
  v.strictObject({
    source: v.pipe(
      compareSourceSchema,
      v.description("Which two files to compare."),
    ),
    base_tracked_changes: trackedChangesSchema("base"),
    target_tracked_changes: trackedChangesSchema("target"),
    mode: v.optional(
      v.pipe(
        v.picklist(["strict", "best-effort"]),
        v.description(
          "strict refuses a redline it cannot verify; best-effort returns it with the failed checks.",
        ),
      ),
      "strict",
    ),
    granularity: v.optional(
      v.pipe(
        v.picklist(["word", "character"]),
        v.description("Token size a change is marked at: word or character."),
      ),
      "word",
    ),
    include_text: fileDeliveryTextInput.include_text,
  }),
);

const COMPARE_DOCUMENTS_INPUT_SCHEMA = nullAsAbsent(
  v.strictObject({
    ...COMPARE_DOWNLOAD_INPUT_SCHEMA.advertisedSchema.entries,
    output_mode: v.optional(
      v.pipe(
        v.picklist(["download", "preview", "version"]),
        v.description(
          `Deprecated until the ${FILE_DELIVERY_LEGACY_PATHS.compareMode.removeAfter}. download returns the redline, preview returns the change summary, and version saves a derived version of a stored document with document write authority.`,
        ),
      ),
    ),
  }),
);

const verificationSchema = v.variant("status", [
  v.strictObject({ status: v.literal("verified") }),
  v.strictObject({
    status: v.literal("unverified"),
    failures: v.array(
      v.strictObject({
        invariant: v.string(),
        cause: v.string(),
        story: v.string(),
        detail: v.string(),
      }),
    ),
  }),
]);

const compatibilitySchema = v.variant("status", [
  v.strictObject({ status: v.literal("standard-ooxml") }),
  v.strictObject({
    status: v.literal("requires-folio"),
    reasons: v.array(v.string()),
  }),
]);

const unsupportedSchema = v.array(
  v.strictObject({
    reason: v.string(),
    baseStory: v.nullable(v.string()),
    targetStory: v.nullable(v.string()),
  }),
);

const compareErrorSchema = v.strictObject({
  code: v.string(),
  message: v.string(),
  hint: v.string(),
});

const changeSummarySchema = {
  changeCount: v.pipe(v.number(), v.integer()),
  changeCountsByKind: v.record(v.string(), v.pipe(v.number(), v.integer())),
  verification: verificationSchema,
  compatibility: compatibilitySchema,
  unsupported: unsupportedSchema,
  unresolvedTrackedChanges: v.optional(
    v.strictObject({
      base: v.pipe(v.number(), v.integer()),
      target: v.pipe(v.number(), v.integer()),
      message: v.string(),
    }),
  ),
};

const downloadableComparisonSchema = v.strictObject({
  status: v.literal("downloadable"),
  baseVersionId: v.string(),
  targetVersionId: v.string(),
  download: fileDeliverySchema,
  ...changeSummarySchema,
});
const failedComparisonSchema = v.strictObject({
  status: v.literal("failed"),
  baseVersionId: v.string(),
  targetVersionId: v.string(),
  error: compareErrorSchema,
});
const uploadDownloadableComparisonSchema = v.strictObject({
  status: v.literal("upload_downloadable"),
  baseUploadId: v.string(),
  targetUploadId: v.string(),
  download: fileDeliverySchema,
  scanWarnings: v.optional(v.array(v.string())),
  ...changeSummarySchema,
});
const uploadFailedComparisonSchema = v.strictObject({
  status: v.literal("upload_failed"),
  baseUploadId: v.string(),
  targetUploadId: v.string(),
  error: compareErrorSchema,
});
const createdComparisonSchema = v.strictObject({
  status: v.literal("created"),
  baseVersionId: v.string(),
  targetVersionId: v.string(),
  redlineVersionId: v.string(),
  ...fileDeliveryOutputAliases.fileName.entries,
  versionNumber: v.pipe(v.number(), v.integer()),
  openUrl: v.string(),
  download: v.variant("status", [
    fileDeliveryOutputAliases.availableDownload.schema,
    v.strictObject({
      status: v.literal("unavailable"),
      message: v.string(),
      hint: v.string(),
    }),
  ]),
  ...changeSummarySchema,
});
const previewedComparisonSchema = v.strictObject({
  status: v.literal("previewed"),
  baseVersionId: v.string(),
  targetVersionId: v.string(),
  ...changeSummarySchema,
});
const uploadPreviewedComparisonSchema = v.strictObject({
  status: v.literal("upload_previewed"),
  baseUploadId: v.string(),
  targetUploadId: v.string(),
  scanWarnings: v.optional(v.array(v.string())),
  ...changeSummarySchema,
});

const COMPARE_DOWNLOAD_OUTPUT_SCHEMA = v.strictObject({
  results: v.array(
    v.variant("status", [
      downloadableComparisonSchema,
      failedComparisonSchema,
      uploadDownloadableComparisonSchema,
      uploadFailedComparisonSchema,
    ]),
  ),
});

const COMPARE_DOCUMENTS_OUTPUT_SCHEMA = v.strictObject({
  results: v.array(
    v.variant("status", [
      createdComparisonSchema,
      v.strictObject({
        ...downloadableComparisonSchema.entries,
        ...fileDeliveryOutputAliases.fileName.entries,
      }),
      failedComparisonSchema,
      previewedComparisonSchema,
      v.strictObject({
        ...uploadDownloadableComparisonSchema.entries,
        ...fileDeliveryOutputAliases.fileName.entries,
      }),
      uploadFailedComparisonSchema,
      uploadPreviewedComparisonSchema,
    ]),
  ),
});

export type CompareDocumentsOutput = v.InferInput<
  typeof COMPARE_DOCUMENTS_OUTPUT_SCHEMA
>;

export const COMPARE_DOCUMENTS_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  annotations: {
    title: "Compare document versions",
    destructiveHint: false,
    openWorldHint: false,
    readOnlyHint: false,
    idempotentHint: true,
  },
  description:
    "Deprecated DOCX comparison. Use compare_documents_download and save_document. " +
    "Existing callers can still preview changes, download a redline, or save it as a new document version.",
  inputSchema: COMPARE_DOCUMENTS_INPUT_SCHEMA,
  access: "write",
  accountAccess: "sandbox",
  permissions: { type: "all", permissions: { entity: ["update"] } },
  nonDestructiveReason:
    "Comparison creates previews, downloads, or derived versions without replacing a stored version.",
  anonymized: { exposure: "excluded", reason: "write" },
  name: "compare_documents",
  scope: "stella:documents_write",
});

export const COMPARE_DOCUMENTS_OUTPUT_CONTRACT = defineMcpToolOutput(
  COMPARE_DOCUMENTS_OUTPUT_SCHEMA,
);

export const COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  annotations: {
    title: "Download document comparison",
    destructiveHint: false,
    openWorldHint: false,
    readOnlyHint: true,
  },
  description:
    "Create a tracked-changes DOCX redline. source 'versions' compares a stored " +
    `base with up to ${TARGET_LIMIT_TEXT} targets; 'previous' uses its predecessor; ` +
    "'uploads' compares two .docx files from " +
    "open_file_comparison, prepare_file_comparison_from_links or " +
    "prepare_file_comparison. *_tracked_changes controls existing changes; 'accept' " +
    "compares final text. Each successful comparison returns a temporary DOCX download. " +
    "Use read_file_delivery_text for more text pages. To file a redline into a matter, call save_document with its downloadUrl.",
  inputSchema: COMPARE_DOWNLOAD_INPUT_SCHEMA,
  access: "read",
  accountAccess: "sandbox",
  permissions: { type: "all", permissions: { workspace: ["read"] } },
  readClass: "tenant",
  anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
  name: "compare_documents_download",
  scope: "stella:read",
});

export const COMPARE_DOCUMENTS_DOWNLOAD_OUTPUT_CONTRACT = defineMcpToolOutput(
  COMPARE_DOWNLOAD_OUTPUT_SCHEMA,
);

type DocxFileProperty = { propertyId: SafeId<"property">; name: string };

/**
 * DOCX file properties every named version carries. A property that holds a
 * DOCX in one version and something else in another cannot be compared, so
 * the candidate set is the intersection rather than the union.
 */
const sharedDocxFileProperties = async ({
  context,
  entityId,
  versionIds,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  entityId: SafeId<"entity">;
  versionIds: readonly SafeId<"entityVersion">[];
  workspaceId: SafeId<"workspace">;
}): Promise<DocxFileProperty[]> => {
  const rows = await context.scopedDb((tx) =>
    tx
      .select({
        versionId: fields.entityVersionId,
        propertyId: fields.propertyId,
        propertyName: properties.name,
        content: fields.content,
      })
      .from(fields)
      .innerJoin(properties, eq(properties.id, fields.propertyId))
      .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
      .where(
        and(
          inArray(fields.entityVersionId, [...versionIds]),
          eq(fields.workspaceId, workspaceId),
          eq(entityVersions.entityId, entityId),
          isNull(entityVersions.deletedAt),
        ),
      )
      .limit(LIMITS.propertiesCount * versionIds.length),
  );

  const byProperty = new Map<
    SafeId<"property">,
    { name: string; versionIds: Set<string> }
  >();
  for (const row of rows) {
    if (
      row.content.type !== "file" ||
      row.content.mimeType !== DOCX_MIME_TYPE ||
      row.content.encrypted
    ) {
      continue;
    }
    const entry = byProperty.get(row.propertyId) ?? {
      name: row.propertyName,
      versionIds: new Set<string>(),
    };
    entry.versionIds.add(row.versionId);
    byProperty.set(row.propertyId, entry);
  }

  const shared: DocxFileProperty[] = [];
  for (const [propertyId, { name, versionIds: seen }] of byProperty) {
    if (seen.size === versionIds.length) {
      shared.push({ propertyId, name });
    }
  }
  return shared;
};

type ResolvedFileProperty =
  | { status: "ok"; filePropertyId: SafeId<"property"> }
  | { status: "error"; response: InternalToolErrorResult };

/**
 * The file property the comparison reads, resolved server-side: an agent has
 * no way to discover a property id from a document id. Several candidates are
 * refused rather than guessed, because a document can hold an agreement and
 * its exhibit side by side and the wrong one is a redline of the wrong file.
 */
const resolveFilePropertyId = async ({
  context,
  entityId,
  explicitFilePropertyId,
  versionIds,
  workspaceId,
  toolName,
}: {
  context: AuthorizedMcpRequestContext;
  entityId: SafeId<"entity">;
  explicitFilePropertyId: string | undefined;
  versionIds: readonly SafeId<"entityVersion">[];
  workspaceId: SafeId<"workspace">;
  toolName: "compare_documents" | "compare_documents_download";
}): Promise<ResolvedFileProperty> => {
  if (explicitFilePropertyId !== undefined) {
    return {
      status: "ok",
      filePropertyId: brandPersistedPropertyId(explicitFilePropertyId),
    };
  }

  const candidates = await sharedDocxFileProperties({
    context,
    entityId,
    versionIds,
    workspaceId,
  });
  const [first, ...others] = candidates;
  const asCandidateIssue = ({
    name,
    propertyId,
  }: (typeof candidates)[number]) => ({
    path: "source.file_property_id",
    message: `${propertyId} is the "${name}" file property`,
    reason: AGENT_INPUT_REFUSAL_REASON.ambiguous,
  });
  if (first !== undefined && others.length === 0) {
    return { status: "ok", filePropertyId: first.propertyId };
  }
  if (first === undefined) {
    return {
      status: "error",
      response: notFoundResult(
        "No DOCX file is stored on every version this comparison reads",
        "Compare versions that all carry the same .docx file property. list_properties shows the document's file properties, and read_document shows which versions hold them.",
      ),
    };
  }
  return {
    status: "error",
    response: structuredErrorResult({
      code: "validation_error",
      message: "This document holds several DOCX file properties",
      hint: `Call ${toolName} again with source.file_property_id set to one of: ${candidates
        .map(({ name, propertyId }) => `${propertyId} (${name})`)
        .join(", ")}.`,
      issues: [asCandidateIssue(first), ...others.map(asCandidateIssue)],
    }),
  };
};

type CompareToolInput = v.InferOutput<typeof COMPARE_DOCUMENTS_INPUT_SCHEMA>;

const changeCountsByKind = (
  changes: readonly { kind: string }[],
): Record<string, number> => {
  const counts = new Map<string, number>();
  for (const { kind } of changes) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
};

/** A story is named by its kind; its relationship/note ids mean nothing to a caller. */
const storyLabel = (story: { type: string }): string => story.type;

/** The same label for an unsupported part, which may sit on only one side. */
const optionalStoryLabel = (story: { type: string } | null): string | null =>
  story === null ? null : storyLabel(story);

/**
 * Structural on purpose: a stored-version result and a staged-upload result
 * are summarised by the same code, so the summary depends on the fields
 * a comparison produces rather than on which path produced them.
 */
type ComparisonSummaryInput = Pick<
  Extract<
    DocumentCompareResponse["results"][number],
    { status: "downloadable" }
  >,
  | "changes"
  | "compatibility"
  | "unresolvedTrackedChanges"
  | "unsupported"
  | "verification"
>;

const unresolvedTrackedChangesMessage = ({
  base,
  target,
}: UnresolvedTrackedChanges): string =>
  "Tracked changes that could not be accepted or rejected are still in the " +
  `compared text: ${String(base)} in the base version, ${String(target)} in ` +
  "the target version. Tell the user.";

/**
 * The bounded part of one comparison. The raw `changes` array is left out on
 * purpose: it carries every changed paragraph's text, which is unbounded in
 * the document's size and is the document itself rather than a summary of it.
 */
const comparisonSummary = (comparison: ComparisonSummaryInput) => ({
  changeCount: comparison.changes.length,
  changeCountsByKind: changeCountsByKind(comparison.changes),
  verification:
    comparison.verification.status === "verified"
      ? { status: "verified" as const }
      : {
          status: "unverified" as const,
          failures: comparison.verification.failures.map(
            ({ cause, detail, invariant, story }) => ({
              cause,
              detail,
              invariant,
              story: storyLabel(story),
            }),
          ),
        },
  compatibility:
    comparison.compatibility.status === "standard-ooxml"
      ? { status: "standard-ooxml" as const }
      : {
          status: "requires-folio" as const,
          reasons: [...comparison.compatibility.reasons],
        },
  unsupported: comparison.unsupported.map(
    ({ baseStory, reason, targetStory }) => ({
      reason,
      baseStory: optionalStoryLabel(baseStory),
      targetStory: optionalStoryLabel(targetStory),
    }),
  ),
  ...(hasUnresolvedTrackedChanges(comparison.unresolvedTrackedChanges)
    ? {
        unresolvedTrackedChanges: {
          ...comparison.unresolvedTrackedChanges,
          message: unresolvedTrackedChangesMessage(
            comparison.unresolvedTrackedChanges,
          ),
        },
      }
    : {}),
});

const toToolOutput = (response: DocumentCompareResponse) =>
  projectionPayload(COMPARE_DOCUMENTS_OUTPUT_SCHEMA, {
    results: response.results.map((comparison) => {
      if (comparison.status === "failed") {
        return {
          status: "failed" as const,
          baseVersionId: comparison.baseVersionId,
          targetVersionId: comparison.targetVersionId,
          error: comparison.error,
        };
      }
      if (comparison.status === "previewed") {
        return {
          status: "previewed" as const,
          baseVersionId: comparison.baseVersionId,
          targetVersionId: comparison.targetVersionId,
          ...comparisonSummary(comparison),
        };
      }
      if (comparison.status === "created") {
        const { download, fileName, openUrl, versionNumber } = comparison.file;
        return {
          status: "created" as const,
          baseVersionId: comparison.baseVersionId,
          targetVersionId: comparison.targetVersionId,
          redlineVersionId: comparison.redlineVersionId,
          fileName,
          versionNumber,
          openUrl,
          download,
          ...comparisonSummary(comparison),
        };
      }
      return {
        status: "downloadable" as const,
        baseVersionId: comparison.baseVersionId,
        targetVersionId: comparison.targetVersionId,
        download: comparison.download,
        ...fileDeliveryOutputAliases.fileName.project(comparison.download),
        ...comparisonSummary(comparison),
      };
    }),
  });

const compareSelection = (
  source: Exclude<CompareToolInput["source"], { type: "uploads" }>,
): {
  selection:
    | {
        type: "versions";
        baseVersionId: SafeId<"entityVersion">;
        targetVersionIds: SafeId<"entityVersion">[];
      }
    | {
        type: "previous";
        targetVersionId: SafeId<"entityVersion">;
      };
  readVersionIds: SafeId<"entityVersion">[];
} => {
  if (source.type === "previous") {
    const targetVersionId = brandPersistedEntityVersionId(
      source.target_version_id,
    );
    // The predecessor is chosen inside the comparison, so only the target's
    // own file properties are known here.
    return {
      selection: { type: "previous", targetVersionId },
      readVersionIds: [targetVersionId],
    };
  }
  const baseVersionId = brandPersistedEntityVersionId(source.base_version_id);
  const targetVersionIds = source.target_version_ids.map(
    brandPersistedEntityVersionId,
  );
  return {
    selection: { type: "versions", baseVersionId, targetVersionIds },
    readVersionIds: [baseVersionId, ...targetVersionIds],
  };
};

/** One result per staged pair, in the shape the tool's `results` array takes. */
const uploadsResult = (result: FileComparisonRunResult) => {
  switch (result.status) {
    case "upload_failed":
      return projectionPayload(
        COMPARE_DOCUMENTS_OUTPUT_SCHEMA.entries.results.item,
        {
          status: "upload_failed",
          baseUploadId: result.baseUploadId,
          targetUploadId: result.targetUploadId,
          error: result.error,
        },
      );
    case "upload_downloadable":
      return projectionPayload(
        COMPARE_DOCUMENTS_OUTPUT_SCHEMA.entries.results.item,
        {
          status: "upload_downloadable",
          baseUploadId: result.baseUploadId,
          targetUploadId: result.targetUploadId,
          download: result.download,
          ...fileDeliveryOutputAliases.fileName.project(result.download),
          ...(result.scanWarnings.length > 0
            ? { scanWarnings: result.scanWarnings }
            : {}),
          ...comparisonSummary(result.comparison),
        },
      );
    case "upload_previewed":
      return projectionPayload(
        COMPARE_DOCUMENTS_OUTPUT_SCHEMA.entries.results.item,
        {
          status: "upload_previewed",
          baseUploadId: result.baseUploadId,
          targetUploadId: result.targetUploadId,
          ...(result.scanWarnings.length > 0
            ? { scanWarnings: result.scanWarnings }
            : {}),
          ...comparisonSummary(result.comparison),
        },
      );
    default:
      result satisfies never;
      return panic("Unhandled staged comparison result");
  }
};

export type CompareDocumentsDependencies = {
  compare: ReturnType<typeof createDocumentCompareGenerator>;
  runFileComparison: typeof runFileComparison;
};

const DEFAULT_COMPARE_DOCUMENTS_DEPENDENCIES: CompareDocumentsDependencies = {
  compare: createDocumentCompareGenerator(),
  runFileComparison,
};

type CompareToolOptions = {
  args: Record<string, unknown>;
  context: AuthorizedMcpRequestContext;
};

type CompareToolRun = {
  context: AuthorizedMcpRequestContext;
} & (
  | { access: "legacy"; input: CompareToolInput }
  | {
      access: "read";
      input: v.InferOutput<typeof COMPARE_DOWNLOAD_INPUT_SCHEMA> & {
        output_mode?: never;
      };
    }
);

const runComparison = async (
  { input, context, access }: CompareToolRun,
  dependencies: CompareDocumentsDependencies = DEFAULT_COMPARE_DOCUMENTS_DEPENDENCIES,
): Promise<InternalToolResult<CompareDocumentsOutput>> => {
  if (input.source.type === "uploads") {
    if (input.output_mode === "version") {
      return structuredErrorResult({
        code: "validation_error",
        message: "output_mode version is not available for this source",
        hint: "Call compare_documents again with output_mode set to preview or download.",
        issues: [
          {
            path: "output_mode",
            message: "This source accepts preview or download.",
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
      });
    }
    const run = await dependencies.runFileComparison({
      baseTrackedChanges: input.base_tracked_changes,
      baseUploadId: brandPersistedFileComparisonUploadId(
        input.source.base_upload_id,
      ),
      context,
      granularity: input.granularity,
      mode: input.mode,
      includeText: input.include_text,
      outputMode: input.output_mode,
      signal: context.request?.signal ?? AbortSignal.any([]),
      targetTrackedChanges: input.target_tracked_changes,
      targetUploadId: brandPersistedFileComparisonUploadId(
        input.source.target_upload_id,
      ),
    });
    return run.status === "error"
      ? run.response
      : toolDataResult(
          projectionPayload(COMPARE_DOCUMENTS_OUTPUT_SCHEMA, {
            results: [uploadsResult(run.result)],
          }),
        );
  }

  const versionMode = input.output_mode === "version";
  if (
    versionMode &&
    !context.grantedScopes.includes("stella:documents_write")
  ) {
    return structuredErrorResult({
      code: "permission_denied",
      message: "Saving a derived version requires stella:documents_write.",
      hint: "Use compare_documents_download for a temporary redline.",
    });
  }

  const entityId = brandPersistedEntityId(input.source.document_id);
  const target =
    access === "legacy"
      ? await resolveDocumentWriteTarget({ context, entityId })
      : await resolveEntityWorkspace({ context, entityId });
  if (target.status === "error") {
    return target.response;
  }
  if (
    target.status !== "ok" ||
    ("kind" in target && target.kind !== "document")
  ) {
    return notFoundResult("Document not found or not accessible");
  }
  const { workspaceId } = target;

  const { readVersionIds, selection } = compareSelection(input.source);
  const filePropertyId = await resolveFilePropertyId({
    context,
    entityId,
    explicitFilePropertyId: input.source.file_property_id,
    versionIds: readVersionIds,
    workspaceId,
    toolName:
      access === "read"
        ? COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION.name
        : COMPARE_DOCUMENTS_TOOL_DEFINITION.name,
  });
  if (filePropertyId.status === "error") {
    return filePropertyId.response;
  }

  const compared = await Result.gen(() =>
    dependencies.compare({
      safeDb: context.safeDb,
      scopedDb: context.scopedDb,
      workspaceId,
      params: { workspaceId, documentId: entityId },
      body: {
        filePropertyId: filePropertyId.filePropertyId,
        selection,
        baseTrackedChanges: input.base_tracked_changes,
        targetTrackedChanges: input.target_tracked_changes,
        mode: input.mode,
        granularity: input.granularity,
        output: { type: input.output_mode ?? "download" },
        includeText: input.include_text,
      },
      session: { activeOrganizationId: context.organizationId, id: null },
      user: { id: context.userId },
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      // The MCP transport carries the client's request; the chat projection
      // does not dispatch this tool, and the comparison's own deadline bounds
      // the run either way.
      abortSignal: context.request?.signal ?? AbortSignal.any([]),
    }),
  );
  if (Result.isError(compared)) {
    return internalFailureResult(
      compared.error,
      "mcp.handleCompareDocumentsTool.compared_error",
    );
  }

  return toolDataResult(toToolOutput(compared.value));
};

export const handleCompareDocumentsTool = async (
  { args, context }: CompareToolOptions,
  dependencies?: CompareDocumentsDependencies,
) => {
  const parsed = v.safeParse(COMPARE_DOCUMENTS_INPUT_SCHEMA, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  return await runComparison(
    { input: parsed.output, context, access: "legacy" },
    dependencies,
  );
};

export const handleCompareDocumentsDownloadTool = async (
  { args, context }: CompareToolOptions,
  dependencies?: CompareDocumentsDependencies,
): Promise<
  | InternalToolResult<v.InferInput<typeof COMPARE_DOWNLOAD_OUTPUT_SCHEMA>>
  | InternalToolUnwordedValidationResult
> => {
  const parsed = v.safeParse(COMPARE_DOWNLOAD_INPUT_SCHEMA, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const response = await runComparison(
    { input: parsed.output, context, access: "read" },
    dependencies,
  );
  if (response.status !== "success") {
    return response;
  }
  const results = response.data.results.map((result) => {
    if (result.status === "failed" || result.status === "upload_failed") {
      return result;
    }
    if (
      result.status === "downloadable" ||
      result.status === "upload_downloadable"
    ) {
      const { fileName: _legacyName, ...canonical } = result;
      return canonical;
    }
    return panic("Download comparison returned a legacy comparison result");
  });
  return toolDataResult(
    projectionPayload(COMPARE_DOWNLOAD_OUTPUT_SCHEMA, { results }),
  );
};

/** The handler's extra dependency argument is optional, so it still is one. */
handleCompareDocumentsTool satisfies TypedMcpToolHandler<CompareDocumentsOutput>;
