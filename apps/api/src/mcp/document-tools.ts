import { panic, Result } from "better-result";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_REFUSAL_REASON,
} from "@stll/agent-input";
import { DOCUMENT_VERSION_UPLOAD_TRANSPORT } from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import { DOCUMENT_VERSION_ANNOTATION_LIMITS } from "@stll/api-contract/limits";
import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { resultTx, safeDbFromScoped } from "@/api/db/safe-db";
import {
  DEFAULT_DOCUMENT_PROCESSING_MODE,
  entities,
  entityVersions,
  properties,
} from "@/api/db/schema";
import type {
  FieldContent,
  PropertyContentType,
} from "@/api/db/schema-validators";
import {
  readChatFile,
  saveChatFileToMatter,
} from "@/api/handlers/chat/file-documents/save-to-matter";
import {
  decodeCitationCursor,
  listEntityCitationsHandler,
} from "@/api/handlers/entities/citations/list";
import { createEntitiesHandler } from "@/api/handlers/entities/create";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import { readEntityByIdHandler } from "@/api/handlers/entities/get";
import { moveEntityHandler } from "@/api/handlers/entities/move";
import { renameEntityHandler } from "@/api/handlers/entities/rename-operation";
import { loadEntityVersionDocxText } from "@/api/handlers/entities/version-diff-sources";
import { deleteEntityVersionHandler } from "@/api/handlers/entities/versions/delete";
import { updateVersionDescriptionHandler } from "@/api/handlers/entities/versions/description/update";
import { updateVersionLabelHandler } from "@/api/handlers/entities/versions/label/update";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DELETED_TRUE_PROJECTION,
  LIST_DOCUMENTS_PROJECTION,
  LIST_PROPERTIES_PROJECTION,
  READ_DOCUMENT_DEFAULT_PROJECTION,
  READ_DOCUMENT_DIFF_PROJECTION,
  READ_DOCUMENT_PROJECTION,
  READ_DOCUMENT_VERSION_PROJECTION,
  SAVE_DOCUMENT_CREATE_PROJECTION,
  SAVE_DOCUMENT_PROJECTION,
  SAVE_DOCUMENT_UPDATE_PROJECTION,
  SAVE_DOCUMENT_VERSION_PROJECTION,
  SET_FIELD_VALUE_PROJECTION,
} from "@/api/lib/chat/projections";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import type { LinkedDocumentCitation } from "@/api/lib/document-citations/read-links";
import { selectCurrentExtractedContent } from "@/api/lib/document-content-provenance";
import {
  DOCUMENT_PROCESSING_FAILURE_CODE,
  DOCUMENT_PROCESSING_KIND,
  DOCUMENT_PROCESSING_REQUIRED_STATUS,
} from "@/api/lib/document-processing-contract";
import { isDocumentProcessingRetryScheduled } from "@/api/lib/document-processing-queue-policy";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import {
  createEntityFromBufferOnce,
  SameBytesFiledError,
} from "@/api/lib/entities/create-from-buffer";
import { confirmedUnsavedTextSchema } from "@/api/lib/entities/ending-text";
import {
  entityListCursorCondition,
  entityListTimestampCursorExpr,
} from "@/api/lib/entities/list-cursor";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { EntityVersionTargetErrorCode } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { versionForRead } from "@/api/lib/entity-versions/shown-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FIELD_VALUE_WRITE_PERMISSIONS,
  writeFieldValue,
} from "@/api/lib/fields/write-field";
import type { FieldWriteContent } from "@/api/lib/fields/write-field";
import { chatFileIdFromAddress } from "@/api/lib/file-delivery/chat-file-address";
import { fileDeliverySaveInput } from "@/api/lib/file-delivery/delivery";
import {
  FileDeliverySourceTooLarge,
  FileDeliverySourceUnavailable,
  readOwnedFileDelivery,
} from "@/api/lib/file-delivery/owned-source";
import { scanUploadForHandler } from "@/api/lib/file-scan/scan-upload-handler";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  detectFileEncryption,
  ENCRYPTED_CONTENT_MESSAGE,
  uploadFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { shouldGeneratePdfDerivative } from "@/api/lib/files/pdf-derivative-policy";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
  brandPersistedFieldId,
  brandPersistedPropertyId,
} from "@/api/lib/safe-id-boundaries";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { resolveExtractionMimeType } from "@/api/lib/search/extract-content";
import { canExtractMimeType } from "@/api/lib/search/extractable-mime-types";
import {
  formatPages,
  loadMissingTextPages,
} from "@/api/lib/search/missing-text";
import { unreadPagesMarkOf } from "@/api/lib/search/unread-pages";
import { buildLineDiffSegments } from "@/api/lib/text-diff";
import {
  COMPARE_DOCUMENTS_DOWNLOAD_OUTPUT_CONTRACT,
  COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION,
  COMPARE_DOCUMENTS_OUTPUT_CONTRACT,
  COMPARE_DOCUMENTS_TOOL_DEFINITION,
  handleCompareDocumentsDownloadTool,
  handleCompareDocumentsTool,
} from "@/api/mcp/document-compare-tool";
import {
  documentEntityNotAvailable,
  LISTABLE_ENTITY_KINDS,
  resolveDocumentWriteTarget,
  resolveEntityWorkspace,
} from "@/api/mcp/document-entity-access";
import {
  DOCUMENT_UPLOAD_APP_RESOURCE_URI,
  OPEN_DOCUMENT_VERSION_UPLOAD_INPUT_SCHEMA,
  UPLOAD_DOCUMENT_VERSION_INPUT_SCHEMA,
  UPLOAD_DOCUMENT_VERSION_OUTPUT_SCHEMA,
  uploadRemoteDocumentVersion,
} from "@/api/mcp/document-file-upload";
import { shownVersionGoneResult } from "@/api/mcp/document-version-text";
import {
  hasEffectiveAuthority,
  mcpMemberAuthority,
} from "@/api/mcp/effective-authority";
import {
  handlePrepareFileComparisonFromLinksTool,
  PREPARE_FILE_COMPARISON_FROM_LINKS_OUTPUT_CONTRACT,
  PREPARE_FILE_COMPARISON_FROM_LINKS_TOOL_DEFINITION,
} from "@/api/mcp/file-comparison-links-tool";
import {
  handleOpenFileComparisonTool,
  OPEN_FILE_COMPARISON_OUTPUT_CONTRACT,
  OPEN_FILE_COMPARISON_TOOL_DEFINITION,
} from "@/api/mcp/file-comparison-picker-tool";
import {
  handlePrepareFileComparisonTool,
  PREPARE_FILE_COMPARISON_OUTPUT_CONTRACT,
  PREPARE_FILE_COMPARISON_TOOL_DEFINITION,
} from "@/api/mcp/file-comparison-prepare-tool";
import {
  handleReadFileDeliveryText,
  READ_FILE_DELIVERY_TEXT_OUTPUT_CONTRACT,
  READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION,
} from "@/api/mcp/file-delivery-text-tool";
import {
  cursorInput,
  nullAsAbsent,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import { getMcpResourceModeConfig } from "@/api/mcp/resource-policy-contract";
import { runTextFieldSpecs } from "@/api/mcp/text-field-spec";
import type {
  InternalToolErrorResult,
  InternalToolResult,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  DEFAULT_LIST_LIMIT,
  ensureActiveWorkspace,
  ensureWorkspaceAccess,
  errorResult,
  internalFailureResult,
  invalidCursorResult,
  isToolErrorResult,
  MAX_LIST_LIMIT,
  notFoundResult,
  structuredEgressPlan,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { selectOperationByPresence } from "@/api/mcp/write-tool-authority";

import {
  DOCUMENT_LIST_TEXT_FIELD_PATH,
  documentListTextFieldSpecs,
  PROPERTY_LIST_TEXT_FIELD_PATH,
  propertyListTextFieldSpecs,
  READ_DOCUMENT_TEXT_FIELD_PATHS,
  readDocumentDefaultTextFieldSpecs,
  readDocumentDiffTextFieldSpecs,
  readDocumentVersionDetailTextFieldSpecs,
  redactFieldContents,
} from "./document-tools-text-fields";

const PROPERTY_WRITE_METHODS = {
  file: "unsupported",
  // Neither is settable through set_field_value: money needs a currency
  // alongside the amount and a person needs resolving to a workspace member.
  money: "unsupported",
  person: "unsupported",
  // A record comes from its data source or its AI column, never typed in.
  record: "unsupported",
  text: "set_field_value",
  "single-select": "set_field_value",
  "multi-select": "set_field_value",
  date: "set_field_value",
  int: "set_field_value",
} as const satisfies Record<
  PropertyContentType,
  "set_field_value" | "unsupported"
>;

const UPLOAD_DOCUMENT_VERSION_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  _meta: {
    "openai/fileParams": ["file"],
  },
  annotations: {
    title: "Upload document version",
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
    readOnlyHint: false,
  },
  description:
    "Upload an attached host file as a new version of an existing document. " +
    "Pass document_id and file. Use open_document_version_upload only when the " +
    "host cannot supply MCP file parameters. The upload uses stella's standard " +
    "presigned, checksum-verified, scanned, and audited file-version pipeline.",
  inputSchema: UPLOAD_DOCUMENT_VERSION_INPUT_SCHEMA,
  access: "write",
  accountAccess: "sandbox",
  permissions: { type: "all", permissions: { entity: ["update"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  name: DOCUMENT_VERSION_UPLOAD_TRANSPORT.toolName,
  scope: "stella:documents_write",
});

const OPEN_DOCUMENT_VERSION_UPLOAD_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  _meta: {
    ui: {
      resourceUri: DOCUMENT_UPLOAD_APP_RESOURCE_URI,
      visibility: ["model", "app"],
    },
  },
  annotations: {
    title: "Open document version upload",
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
    readOnlyHint: false,
  },
  description:
    "Open a portable file picker for uploading a new version of an existing " +
    "document. Use only when upload_document_version cannot receive a host file " +
    "reference; do not use when the host already supplied an attached file.",
  inputSchema: OPEN_DOCUMENT_VERSION_UPLOAD_INPUT_SCHEMA,
  nonDestructiveReason:
    "Validates document access and returns upload panel metadata without modifying any document or version.",
  access: "write",
  accountAccess: "sandbox",
  permissions: { type: "all", permissions: { entity: ["update"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  name: DOCUMENT_VERSION_UPLOAD_TRANSPORT.pickerToolName,
  scope: "stella:documents_write",
});

const OPEN_DOCUMENT_VERSION_UPLOAD_OUTPUT_SCHEMA = v.strictObject({
  documentId: v.string(),
  matterId: v.string(),
  nextStep: v.string(),
});

// The list cursor is [createdAt, entityId]; the query resolves the (createdAt,
// id) boundary via the keyset condition. A malformed cursor is rejected here so
// it never reaches SQL.
const decodeEntityPageCursor = (
  cursor: string,
): { createdAt: string; id: SafeId<"entity"> } | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 2) {
    return null;
  }
  const [createdAt, id] = parts;
  if (typeof createdAt !== "string" || typeof id !== "string") {
    return null;
  }
  return { createdAt, id: brandPersistedEntityId(id) };
};

const listDocumentsArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      matter_id: uuidInputSchema("Matter ID to list documents in."),
      mode: v.optional(
        v.pipe(
          v.picklist(["flat", "children"]),
          v.description(
            "Defaults to 'children' with parent_id, else 'flat'; 'flat' with parent_id is rejected.",
          ),
        ),
      ),
      parent_id: v.optional(
        uuidInputSchema(
          "Folder entity ID whose direct children to list. Only valid in " +
            "children mode; supplying it selects children mode when mode is " +
            "omitted and is rejected together with mode 'flat'.",
        ),
      ),
      limit: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIMITS.mcpListPageSizeMin),
          v.maxValue(MAX_LIST_LIMIT),
          v.description("Max entities to return"),
        ),
      ),
      cursor: cursorInput({
        description: "nextCursor from the previous page",
      }),
    }),
    // parent_id scopes to a folder's children, so it is meaningless in flat mode
    // (which enumerates the whole matter). Reject the explicit contradiction; an
    // omitted mode with parent_id resolves to children (see handler default).
    v.forward(
      v.partialCheck(
        [["mode"], ["parent_id"]],
        ({ mode, parent_id }) => mode !== "flat" || parent_id === undefined,
        "parent_id requires mode 'children'",
      ),
      ["parent_id"],
    ),
  ),
);

// In children mode the parent filter narrows to one folder's direct children
// (or the matter root when parent_id is absent); flat mode ignores parent_id
// and enumerates the whole matter.
const documentsParentCondition = ({
  mode,
  parentId,
}: {
  mode: "flat" | "children";
  parentId: SafeId<"entity"> | undefined;
}) => {
  if (parentId !== undefined) {
    return eq(entities.parentId, parentId);
  }
  if (mode === "children") {
    return sql`${entities.parentId} is null`;
  }
  return undefined;
};

const handleListDocumentsTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_DOCUMENTS_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(context, {
    workspace: ["read"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listDocumentsArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (!workspaceId) {
    return notFoundResult("Matter not found or not accessible");
  }

  const parentId =
    parsed.output.parent_id === undefined
      ? undefined
      : brandPersistedEntityId(parsed.output.parent_id);
  // parent_id implies children mode: passing a folder to enumerate its children
  // is the only reason to send it, and flat + parent_id is rejected upstream.
  const mode =
    parsed.output.mode ?? (parentId !== undefined ? "children" : "flat");

  let boundary: { createdAt: string; id: SafeId<"entity"> } | null = null;
  if (parsed.output.cursor !== undefined) {
    boundary = decodeEntityPageCursor(parsed.output.cursor);
    if (boundary === null) {
      return invalidCursorResult({ cursor: parsed.output.cursor });
    }
  }

  const limit = normalizeTenantPageLimit(
    parsed.output.limit ?? DEFAULT_LIST_LIMIT,
  );

  const parentCondition = documentsParentCondition({ mode, parentId });

  const rows = await context.scopedDb((tx) =>
    tx
      .select({
        createdAt: entityListTimestampCursorExpr(sql`${entities.createdAt}`),
        id: entities.id,
        name: entities.name,
        kind: entities.kind,
        parentId: entities.parentId,
      })
      .from(entities)
      .where(
        and(
          eq(entities.workspaceId, workspaceId),
          inArray(entities.kind, [...LISTABLE_ENTITY_KINDS]),
          parentCondition,
          entityListCursorCondition(boundary),
        ),
      )
      .orderBy(asc(entities.createdAt), asc(entities.id))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.createdAt, item.id]),
  });

  const documents = page.items.map(({ createdAt: _createdAt, ...doc }) => doc);

  const payload = projectionPayload(LIST_DOCUMENTS_PROJECTION, {
    documents,
    nextCursor: page.nextCursor,
  });
  const textFields = runTextFieldSpecs(
    documentListTextFieldSpecs(workspaceId),
    payload,
  );

  return structuredEgressPlan({ payload, textFields });
};

// Version-history cursor is [versionNumber, versionId]; keyset paginates
// newest-first.
const decodeVersionsPageCursor = (
  cursor: string,
): { versionNumber: number; id: SafeId<"entityVersion"> } | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 2) {
    return null;
  }
  const [versionNumber, id] = parts;
  if (
    typeof versionNumber !== "number" ||
    !Number.isInteger(versionNumber) ||
    typeof id !== "string"
  ) {
    return null;
  }
  return { versionNumber, id: brandPersistedEntityVersionId(id) };
};

const readDocumentArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      document_id: uuidInputSchema("Document ID"),
      version_id: v.optional(
        uuidInputSchema(
          "Return this version's metadata and field values instead of the current version",
        ),
      ),
      compare_with_version_id: v.optional(
        uuidInputSchema(
          "With version_id, return a plain-text line diff of this version (base) against version_id (target)",
        ),
      ),
      include_versions: v.optional(
        v.pipe(
          v.boolean(),
          v.description("Also return the document's version history"),
        ),
      ),
      versions_cursor: cursorInput({
        description:
          "Cursor from a previous call for the next page of version history",
      }),
      citations_cursor: cursorInput({
        description:
          "Cursor from a previous call for the next page of legal citations",
      }),
    }),
    // A diff needs both endpoints: compare_with_version_id (base) is only
    // meaningful alongside version_id (target).
    v.forward(
      v.partialCheck(
        [["version_id"], ["compare_with_version_id"]],
        ({ version_id, compare_with_version_id }) =>
          compare_with_version_id === undefined || version_id !== undefined,
        "compare_with_version_id requires version_id (the target version)",
      ),
      ["compare_with_version_id"],
    ),
  ),
);

/**
 * One version-history entry. `label` and `description` are tenant-authored, so
 * both must be redacted through `readDocumentDefaultTextFieldSpecs` on the
 * anonymized surface; typing them concretely (rather than `unknown[]` at the
 * call site) is what makes that omission visible.
 */
type VersionHistoryEntry = {
  id: SafeId<"entityVersion">;
  versionNumber: number;
  stamp: string | null;
  label: string | null;
  description: string | null;
  createdAt: string;
};

type VersionHistoryPage = {
  versions: VersionHistoryEntry[];
  nextCursor: string | null;
};

const loadVersionHistory = async ({
  context,
  workspaceId,
  entityId,
  cursor,
}: {
  context: AuthorizedMcpRequestContext;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  cursor: string | undefined;
}): Promise<VersionHistoryPage | ReturnType<typeof errorResult>> => {
  let boundary: { versionNumber: number; id: SafeId<"entityVersion"> } | null =
    null;
  if (cursor !== undefined) {
    boundary = decodeVersionsPageCursor(cursor);
    if (boundary === null) {
      return invalidCursorResult({ cursor });
    }
  }

  const limit = normalizeTenantPageLimit(LIMITS.versionsPageSizeDefault);
  const keyset = boundary
    ? or(
        lt(entityVersions.versionNumber, boundary.versionNumber),
        and(
          eq(entityVersions.versionNumber, boundary.versionNumber),
          lt(entityVersions.id, boundary.id),
        ),
      )
    : undefined;

  const rows = await context.scopedDb((tx) =>
    tx
      .select({
        id: entityVersions.id,
        versionNumber: entityVersions.versionNumber,
        stamp: entityVersions.stamp,
        label: entityVersions.label,
        description: entityVersions.description,
        createdAt: entityVersions.createdAt,
      })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.entityId, entityId),
          eq(entityVersions.workspaceId, workspaceId),
          isNull(entityVersions.deletedAt),
          keyset,
        ),
      )
      .orderBy(desc(entityVersions.versionNumber), desc(entityVersions.id))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) =>
      encodePaginationCursor([item.versionNumber, item.id]),
  });

  return {
    versions: page.items.map((version) => ({
      id: version.id,
      versionNumber: version.versionNumber,
      stamp: version.stamp,
      label: version.label,
      description: version.description,
      createdAt: version.createdAt.toISOString(),
    })),
    nextCursor: page.nextCursor,
  };
};

/**
 * A field's content as `read_document` returns it. The previews and conversion
 * states of a file serve the web interface and repeat parts of the document,
 * so no caller receives them. What the file was called on upload belongs to the
 * version history, which lists it.
 */
export const documentFieldContent = (content: FieldContent) => {
  if (content.type !== "file") {
    return content;
  }
  const {
    pdfDerivative: _pdfDerivative,
    placeholder: _placeholder,
    thumbnailDerivative: _thumbnailDerivative,
    thumbnailFileId: _thumbnailFileId,
    uploadedFileName: _uploadedFileName,
    ...file
  } = content;
  return file;
};

type CurrentDocumentForState = {
  currentVersionCreatedAt: Date;
  currentVersionId: SafeId<"entityVersion">;
  processingFileFieldId: SafeId<"field"> | null;
  fields: {
    content: FieldContent;
    id: SafeId<"field">;
    propertyId: SafeId<"property">;
  }[];
};

type DocumentProcessingRemediation =
  | {
      type: "action";
      tool: typeof MCP_CAPABILITY_EXECUTORS.write;
      arguments: {
        capability: "entities.ocr.create";
        input: {
          params: {
            matterId: SafeId<"workspace">;
            entityId: SafeId<"entity">;
          };
          body: { fieldId: SafeId<"field"> };
        };
      };
    }
  | {
      type: "escalation";
      requiredScope: "stella:matters_write";
      requiredPermission: "entity:update";
      instruction: string;
    };

/** Where the recognition of a partial text's missing pages stands. */
type PartialRecognition =
  | { status: "pending" }
  | {
      status: "failed";
      retryable: boolean;
      remediation: DocumentProcessingRemediation;
    }
  | { status: "not_started"; remediation: DocumentProcessingRemediation };

type DocumentContentState =
  | { status: "not_applicable" }
  | {
      status: "ready";
      source: "direct_docx" | "extracted_text";
      sourceVersionId: SafeId<"entityVersion">;
      updatedAt: string;
      /** Pages recognition found no text on. */
      pagesWithoutText?: string;
    }
  | {
      status: "partial";
      source: "extracted_text";
      sourceVersionId: SafeId<"entityVersion">;
      updatedAt: string;
      /** Pages the text lacks. */
      unreadPages: string;
      recognition: PartialRecognition;
    }
  | {
      status: "pending";
      processingKind: typeof DOCUMENT_PROCESSING_KIND;
      runId: SafeId<"documentProcessingRun"> | null;
      sourceVersionId: SafeId<"entityVersion">;
    }
  | {
      status: typeof DOCUMENT_PROCESSING_REQUIRED_STATUS;
      sourceVersionId: SafeId<"entityVersion">;
      remediation: DocumentProcessingRemediation;
    }
  | {
      status: "failed";
      processingKind: typeof DOCUMENT_PROCESSING_KIND;
      runId: SafeId<"documentProcessingRun">;
      sourceVersionId: SafeId<"entityVersion">;
      errorCode: typeof DOCUMENT_PROCESSING_FAILURE_CODE;
      /** Whether another attempt is scheduled. */
      retryable: boolean;
    }
  | {
      status: "unsupported";
      sourceVersionId: SafeId<"entityVersion">;
      reason: string;
    };

type DocumentSearchIndexState =
  | { status: "not_applicable" }
  | {
      status: "ready";
      sourceVersionId: SafeId<"entityVersion">;
      updatedAt: string;
    }
  | { status: "pending"; sourceVersionId: SafeId<"entityVersion"> }
  | {
      status: "failed";
      runId: SafeId<"documentProcessingRun">;
      sourceVersionId: SafeId<"entityVersion">;
      errorCode: "search_index_failed";
      /** Whether another attempt is scheduled. */
      retryable: boolean;
    }
  | {
      status: "unsupported";
      sourceVersionId: SafeId<"entityVersion">;
      reason: string;
    };

type DocumentProcessingStates = {
  contentState: DocumentContentState;
  searchIndexState: DocumentSearchIndexState;
};

// Runs for one immutable source are unique by processing kind and processor
// version. This spans far more revisions than a document version can
// realistically survive while keeping the state read bounded.
const DOCUMENT_PROCESSING_RUNS_PER_SOURCE_MAX = 1000;

const loadDocumentProcessingStates = async ({
  context,
  current,
  entityId,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  current: CurrentDocumentForState;
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
}): Promise<DocumentProcessingStates> => {
  const sourceField =
    current.processingFileFieldId === null
      ? null
      : (current.fields.find(
          ({ id }) => id === current.processingFileFieldId,
        ) ?? panic("Extraction source field is not current"));
  if (sourceField !== null && sourceField.content.type !== "file") {
    panic("Extraction source field does not contain a file");
  }
  const sourceFile =
    sourceField?.content.type === "file" ? sourceField.content : null;
  const sourceFieldId = sourceField?.id ?? null;
  if (!sourceFile) {
    const searchDocument = await context.scopedDb(
      async (tx) =>
        await tx.query.searchDocuments.findFirst({
          where: {
            entityId: { eq: entityId },
            organizationId: { eq: context.organizationId },
            workspaceId: { eq: workspaceId },
          },
          columns: { updatedAt: true },
        }),
    );
    return {
      contentState: { status: "not_applicable" },
      searchIndexState:
        searchDocument &&
        searchDocument.updatedAt >= current.currentVersionCreatedAt
          ? {
              status: "ready",
              sourceVersionId: current.currentVersionId,
              updatedAt: searchDocument.updatedAt.toISOString(),
            }
          : {
              status: "pending",
              sourceVersionId: current.currentVersionId,
            },
    };
  }

  const [extracted, runs, searchDocument, settings, latestVersion] =
    await context.scopedDb(
      async (tx) =>
        await Promise.all([
          tx.query.extractedContent.findFirst({
            where: {
              entityId: { eq: entityId },
              organizationId: { eq: context.organizationId },
              workspaceId: { eq: workspaceId },
            },
            columns: {
              unreadPages: true,
              unreadPagesExtractedAt: true,
              unreadPagesReaderVersion: true,
              charCount: true,
              extractedAt: true,
              ocrRunId: true,
              sourceEntityVersionId: true,
              sourceFieldId: true,
              sourceFileId: true,
              sourceSha256Hex: true,
            },
          }),
          tx.query.documentProcessingRuns.findMany({
            where: {
              entityId: { eq: entityId },
              entityVersionId: { eq: current.currentVersionId },
              fieldId: {
                eq:
                  sourceFieldId ??
                  panic("Processing source file requires a field"),
              },
              organizationId: { eq: context.organizationId },
              sourceFileId: { eq: sourceFile.id },
              sourceSha256Hex: { eq: sourceFile.sha256Hex },
              workspaceId: { eq: workspaceId },
            },
            columns: {
              attemptCount: true,
              errorCode: true,
              fieldId: true,
              finishedAt: true,
              id: true,
              kind: true,
              nextAttemptAt: true,
              sourceFileId: true,
              sourceSha256Hex: true,
              status: true,
            },
            orderBy: { createdAt: "desc" },
            limit: DOCUMENT_PROCESSING_RUNS_PER_SOURCE_MAX,
          }),
          tx.query.searchDocuments.findFirst({
            where: {
              entityId: { eq: entityId },
              organizationId: { eq: context.organizationId },
              workspaceId: { eq: workspaceId },
            },
            columns: { updatedAt: true },
          }),
          tx.query.organizationSettings.findFirst({
            where: { organizationId: { eq: context.organizationId } },
            columns: { documentProcessingMode: true },
          }),
          // Provenance fence: include tombstones so a rollback cannot make a
          // withdrawn version's legacy extraction appear current again.
          tx.query.entityVersions.findFirst({
            where: {
              entityId: { eq: entityId },
              workspaceId: { eq: workspaceId },
            },
            columns: { id: true },
            orderBy: { versionNumber: "desc", id: "desc" },
          }),
        ]),
    );

  const currentExtracted = selectCurrentExtractedContent({
    extracted,
    allowLegacy: latestVersion?.id === current.currentVersionId,
    currentVersionCreatedAt: current.currentVersionCreatedAt,
    currentVersionId: current.currentVersionId,
    fields: current.fields,
  });
  const missingPages = currentExtracted
    ? await context.scopedDb(
        async (tx) =>
          await loadMissingTextPages({
            entityVersionId: current.currentVersionId,
            extracted: currentExtracted,
            tx,
            workspaceId,
          }),
      )
    : { unread: [], withoutResult: [] };
  // Keep this defensive check even though the database query applies the same
  // source identity fence; test doubles and future query refactors must not let
  // a superseded file influence current state.
  const sourceRuns = runs.filter(
    (run) =>
      run.sourceFileId === sourceFile.id &&
      run.fieldId === sourceFieldId &&
      run.sourceSha256Hex === sourceFile.sha256Hex,
  );
  const nativeRun = sourceRuns.find((run) => run.kind === "native-extraction");
  const ocrRun = sourceRuns.find((run) => run.kind === "ocr");
  const ocrTerminalCancellation =
    ocrRun?.status === "cancelled" &&
    (ocrRun.errorCode === "policy_disabled" ||
      ocrRun.errorCode === "workspace_unavailable");
  // `sourceRuns` preserves the query's newest-first order. Terminal OCR
  // cancellations did not invalidate the preceding native index.
  const latestIndexRun = sourceRuns.find(
    (run) =>
      !(
        run.kind === "ocr" &&
        run.status === "cancelled" &&
        (run.errorCode === "policy_disabled" ||
          run.errorCode === "workspace_unavailable")
      ),
  );
  const searchFailure =
    latestIndexRun?.status === "failed" &&
    latestIndexRun.errorCode === "search_index_failed"
      ? latestIndexRun
      : undefined;
  // A later optional OCR attempt can fail before producing a replacement
  // projection. In that case the successful native projection and its index
  // remain valid for this exact source file.
  const completedIndexRun = sourceRuns.find(
    (run) => run.status === "succeeded",
  );
  const extractionMimeType = resolveExtractionMimeType({
    fileName: sourceFile.fileName,
    mimeType: sourceFile.mimeType,
  });
  const extractionCanBecomeAvailable =
    canExtractMimeType(extractionMimeType) ||
    sourceFile.pdfFileId !== null ||
    shouldGeneratePdfDerivative({
      encrypted: sourceFile.encrypted,
      mimeType: sourceFile.mimeType,
    });
  // Manual OCR deliberately bypasses the organization's automatic-processing
  // policy. Only the advanced MCP transport can invoke the generic capability;
  // internal chat deliberately receives an escalation instead.
  const canQueueManualOcr =
    context.request !== undefined &&
    new URL(context.request.url).pathname ===
      getMcpResourceModeConfig("advanced").httpPath &&
    hasEffectiveAuthority(context, {
      entity: ["update"],
    }) &&
    context.grantedScopes.includes("stella:matters_write");

  const recognitionRemediation = (): DocumentProcessingRemediation =>
    canQueueManualOcr
      ? {
          type: "action",
          tool: MCP_CAPABILITY_EXECUTORS.write,
          arguments: {
            capability: "entities.ocr.create",
            input: {
              // The remediation is handed to an agent to call verbatim, so
              // it speaks the public name the capability advertises.
              params: { matterId: workspaceId, entityId },
              body: {
                fieldId:
                  sourceFieldId ??
                  panic("OCR remediation requires a source field"),
              },
            },
          },
        }
      : {
          type: "escalation",
          requiredScope: "stella:matters_write",
          requiredPermission: "entity:update",
          instruction:
            "Ask a matter editor to start document processing for this field.",
        };

  const resolvePartialRecognition = (): PartialRecognition => {
    if (ocrRun?.status === "queued" || ocrRun?.status === "running") {
      return { status: "pending" };
    }
    return ocrRun?.status === "failed" &&
      ocrRun.errorCode !== "search_index_failed"
      ? {
          status: "failed",
          retryable: isDocumentProcessingRetryScheduled(ocrRun),
          remediation: recognitionRemediation(),
        }
      : { status: "not_started", remediation: recognitionRemediation() };
  };

  const resolveContentState = (): DocumentContentState => {
    if (
      !sourceFile.encrypted &&
      sourceFile.mimeType === DOCX_MIME_TYPE &&
      currentExtracted === null &&
      nativeRun?.status === "failed" &&
      nativeRun.errorCode !== "search_index_failed"
    ) {
      return {
        status: "failed",
        processingKind: DOCUMENT_PROCESSING_KIND,
        runId: nativeRun.id,
        sourceVersionId: current.currentVersionId,
        errorCode: DOCUMENT_PROCESSING_FAILURE_CODE,
        retryable: isDocumentProcessingRetryScheduled(nativeRun),
      };
    }
    if (!sourceFile.encrypted && sourceFile.mimeType === DOCX_MIME_TYPE) {
      return {
        status: "ready",
        source: "direct_docx",
        sourceVersionId: current.currentVersionId,
        updatedAt: current.currentVersionCreatedAt.toISOString(),
      };
    }
    if (currentExtracted && currentExtracted.charCount > 0) {
      const base = {
        source: "extracted_text",
        sourceVersionId: current.currentVersionId,
        updatedAt: currentExtracted.extractedAt.toISOString(),
      } as const;
      return missingPages.unread.length > 0
        ? {
            ...base,
            status: "partial",
            unreadPages: formatPages(missingPages.unread),
            recognition: resolvePartialRecognition(),
          }
        : {
            ...base,
            status: "ready",
            ...(missingPages.withoutResult.length > 0
              ? { pagesWithoutText: formatPages(missingPages.withoutResult) }
              : {}),
          };
    }
    if (
      ocrRun?.status === "failed" &&
      ocrRun.errorCode !== "search_index_failed"
    ) {
      return {
        status: "failed",
        processingKind: DOCUMENT_PROCESSING_KIND,
        runId: ocrRun.id,
        sourceVersionId: current.currentVersionId,
        errorCode: DOCUMENT_PROCESSING_FAILURE_CODE,
        retryable: isDocumentProcessingRetryScheduled(ocrRun),
      };
    }
    if (ocrRun?.status === "queued" || ocrRun?.status === "running") {
      return {
        status: "pending",
        processingKind: DOCUMENT_PROCESSING_KIND,
        runId: ocrRun.id,
        sourceVersionId: current.currentVersionId,
      };
    }
    if (
      ocrRun?.status === "cancelled" &&
      ocrRun.errorCode === "workspace_unavailable"
    ) {
      return {
        status: "unsupported",
        sourceVersionId: current.currentVersionId,
        reason:
          "Document processing is unavailable while the matter is not active.",
      };
    }
    if (
      currentExtracted?.charCount === 0 &&
      // A file of empty pages has nothing to recognize.
      unreadPagesMarkOf(currentExtracted)?.pages.length !== 0 &&
      (ocrRun === undefined || ocrTerminalCancellation) &&
      extractionMimeType === PDF_MIME_TYPE &&
      (settings?.documentProcessingMode ?? DEFAULT_DOCUMENT_PROCESSING_MODE) ===
        "off"
    ) {
      return {
        status: DOCUMENT_PROCESSING_REQUIRED_STATUS,
        sourceVersionId: current.currentVersionId,
        remediation: recognitionRemediation(),
      };
    }
    if (currentExtracted) {
      return {
        status: "ready",
        source: "extracted_text",
        sourceVersionId: current.currentVersionId,
        updatedAt: currentExtracted.extractedAt.toISOString(),
      };
    }
    if (nativeRun?.status === "failed") {
      return {
        status: "failed",
        processingKind: DOCUMENT_PROCESSING_KIND,
        runId: nativeRun.id,
        sourceVersionId: current.currentVersionId,
        errorCode: DOCUMENT_PROCESSING_FAILURE_CODE,
        retryable: isDocumentProcessingRetryScheduled(nativeRun),
      };
    }
    if (sourceFile.encrypted) {
      return {
        status: "unsupported",
        sourceVersionId: current.currentVersionId,
        reason: ENCRYPTED_CONTENT_MESSAGE,
      };
    }
    if (!extractionCanBecomeAvailable) {
      return {
        status: "unsupported",
        sourceVersionId: current.currentVersionId,
        reason: `Content extraction is not supported for ${sourceFile.mimeType}.`,
      };
    }
    return {
      status: "pending",
      processingKind: DOCUMENT_PROCESSING_KIND,
      runId:
        nativeRun?.status === "queued" || nativeRun?.status === "running"
          ? nativeRun.id
          : null,
      sourceVersionId: current.currentVersionId,
    };
  };

  const resolveSearchIndexState = (): DocumentSearchIndexState => {
    if (searchFailure) {
      return {
        status: "failed",
        runId: searchFailure.id,
        sourceVersionId: current.currentVersionId,
        errorCode: "search_index_failed",
        retryable: isDocumentProcessingRetryScheduled(searchFailure),
      };
    }
    const sourceRunCompleted = completedIndexRun !== undefined;
    const freshUntrackedProjection =
      latestIndexRun === undefined &&
      searchDocument !== undefined &&
      searchDocument.updatedAt >= current.currentVersionCreatedAt;
    if (searchDocument && (sourceRunCompleted || freshUntrackedProjection)) {
      return {
        status: "ready",
        sourceVersionId: current.currentVersionId,
        updatedAt: (
          completedIndexRun?.finishedAt ?? searchDocument.updatedAt
        ).toISOString(),
      };
    }
    return {
      status: "pending",
      sourceVersionId: current.currentVersionId,
    };
  };

  const contentState = resolveContentState();
  const searchIndexState = resolveSearchIndexState();
  return { contentState, searchIndexState };
};

const loadPagedDocumentCitations = async ({
  context,
  workspaceId,
  entityId,
  cursor,
}: {
  context: AuthorizedMcpRequestContext;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  cursor: string;
}) => {
  if (decodeCitationCursor(cursor) === null) {
    return invalidCursorResult({ cursor });
  }
  const citationsPage = await Result.gen(() =>
    listEntityCitationsHandler({
      safeDb: context.safeDb,
      workspaceId,
      entityId,
      cursor,
    }),
  );
  if (Result.isError(citationsPage)) {
    if (
      HandlerError.is(citationsPage.error) &&
      citationsPage.error.code === "invalid_cursor"
    ) {
      return invalidCursorResult({ cursor });
    }
    return internalFailureResult(
      citationsPage.error,
      "mcp.handleReadDocumentTool.citationsPage_error",
    );
  }
  return {
    items: citationsPage.value.items,
    hasMore: citationsPage.value.hasMore,
    nextCursor: citationsPage.value.nextCursor,
    citationsStatus: citationsPage.value.citationsStatus,
  };
};

const projectMcpDocumentCitations = (
  citations: readonly LinkedDocumentCitation[],
) =>
  citations.map(
    ({
      kind,
      rawText,
      start,
      end,
      page,
      resolution,
      decisionId,
      eli,
      readerPath,
    }) => ({
      kind,
      rawText,
      start,
      end,
      page,
      resolution,
      decisionId,
      eli,
      readerPath,
    }),
  );

type ReadDocumentVersion = v.InferInput<
  typeof READ_DOCUMENT_VERSION_PROJECTION
>;

type LoadLiveVersionOptions = {
  context: AuthorizedMcpRequestContext;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
};

const loadLiveVersion = async ({
  context,
  workspaceId,
  entityId,
  versionId,
}: LoadLiveVersionOptions) =>
  // Read the version metadata and its fields in one tombstone-checked query.
  // Loading the fields separately (keyed only by entityVersionId) after the
  // version's `deletedAt IS NULL` check left a TOCTOU window: a tombstone
  // landing between the two reads would still hand a withdrawn version's
  // field content back through the tool.
  await context.scopedDb((tx) =>
    tx.query.entityVersions.findFirst({
      where: {
        id: { eq: versionId },
        entityId: { eq: entityId },
        workspaceId: { eq: workspaceId },
        deletedAt: { isNull: true },
      },
      columns: {
        id: true,
        versionNumber: true,
        stamp: true,
        label: true,
        description: true,
        createdAt: true,
      },
      with: {
        // SAFETY: one version's fields, bounded by LIMITS.propertiesCount via
        // the unique (propertyId, entityVersionId) index.
        fields: { columns: { id: true, propertyId: true, content: true } },
      },
    }),
  );

const readSpecificDocumentVersion = async ({
  ownerName,
  notFound,
  ...version
}: LoadLiveVersionOptions & {
  ownerName: string;
  notFound: () => ReturnType<typeof notFoundResult>;
}) => {
  const { entityId, workspaceId } = version;
  const versionRow = await loadLiveVersion(version);
  if (!versionRow) {
    return notFound();
  }
  const { fields: versionFields, ...versionMeta } = versionRow;

  const payload = projectionPayload(READ_DOCUMENT_VERSION_PROJECTION, {
    documentId: entityId,
    name: ownerName,
    version: {
      ...versionMeta,
      createdAt: versionRow.createdAt.toISOString(),
      fields: versionFields.map((field) => ({
        ...field,
        content: documentFieldContent(field.content),
      })),
    },
  });
  const textFields = runTextFieldSpecs(
    readDocumentVersionDetailTextFieldSpecs(workspaceId),
    payload,
  );
  return structuredEgressPlan<ReadDocumentVersion, typeof payload>({
    payload,
    textFields,
    redactInAnonymized: () => redactFieldContents(payload.version.fields),
  });
};

const compareDocumentVersions = async ({
  baseVersionId,
  context,
  entityId,
  ownerName,
  versionId: targetVersionId,
  workspaceId,
}: LoadLiveVersionOptions & {
  baseVersionId: SafeId<"entityVersion">;
  ownerName: string;
}) => {
  const document = {
    safeDb: context.safeDb,
    workspaceId,
    organizationId: context.organizationId,
    entityId,
  };
  const baseResult = await Result.gen(() =>
    loadEntityVersionDocxText({ ...document, versionId: baseVersionId }),
  );
  if (Result.isError(baseResult)) {
    return internalFailureResult(
      baseResult.error,
      "mcp.handleReadDocumentTool.baseResult_error",
    );
  }
  const targetResult = await Result.gen(() =>
    loadEntityVersionDocxText({ ...document, versionId: targetVersionId }),
  );
  if (Result.isError(targetResult)) {
    return internalFailureResult(
      targetResult.error,
      "mcp.handleReadDocumentTool.targetResult_error",
    );
  }

  const segments = buildLineDiffSegments(baseResult.value, targetResult.value);
  const payload = projectionPayload(READ_DOCUMENT_DIFF_PROJECTION, {
    documentId: entityId,
    name: ownerName,
    diff: { baseVersionId, targetVersionId, segments },
  });
  const textFields = runTextFieldSpecs(
    readDocumentDiffTextFieldSpecs(workspaceId),
    payload,
  );
  return structuredEgressPlan<
    v.InferInput<typeof READ_DOCUMENT_DIFF_PROJECTION>,
    typeof payload
  >({ payload, textFields });
};

const readCurrentVersion = async ({
  context,
  entityId,
  includeCitations,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  entityId: SafeId<"entity">;
  includeCitations: boolean;
  workspaceId: SafeId<"workspace">;
}) => {
  const read = await Result.gen(() =>
    readEntityByIdHandler({
      safeDb: context.safeDb,
      workspaceId,
      entityId,
      includeCitations,
    }),
  );
  return read.map((current) => {
    context.onCurrentVersionRead?.({
      entityId,
      versionId: current.currentVersionId,
      versionNumber: current.currentVersionNumber,
    });
    return current;
  });
};

const handleReadDocumentTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_DOCUMENT_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(context, {
    workspace: ["read"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(readDocumentArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const entityId = brandPersistedEntityId(parsed.output.document_id);
  const owner = await resolveEntityWorkspace({ context, entityId });
  if (owner.status !== "ok") {
    return documentEntityNotAvailable(owner);
  }
  const { workspaceId } = owner;

  // Version comparison: plain-text line diff of two versions' DOCX content.
  if (parsed.output.compare_with_version_id !== undefined) {
    // The schema's partialCheck guarantees version_id is present whenever
    // compare_with_version_id is; a missing target here is an invariant break.
    const targetVersion =
      parsed.output.version_id ??
      panic("compare_with_version_id passed schema check without version_id");
    return await compareDocumentVersions({
      context,
      workspaceId,
      entityId,
      ownerName: owner.name,
      baseVersionId: brandPersistedEntityVersionId(
        parsed.output.compare_with_version_id,
      ),
      versionId: brandPersistedEntityVersionId(targetVersion),
    });
  }

  // Specific version metadata + field values.
  const asked = versionForRead({
    entityId,
    namedVersionId: parsed.output.version_id,
    shownVersion: context.shownVersion,
  });
  if (asked.type === "named") {
    return await readSpecificDocumentVersion({
      context,
      workspaceId,
      entityId,
      ownerName: owner.name,
      versionId: brandPersistedEntityVersionId(asked.versionId),
      notFound: () => notFoundResult("Version not found"),
    });
  }

  // The version list of a document shown in an earlier version comes with
  // that version's fields; every other read of it is the version alone.
  let shownFields:
    | NonNullable<Awaited<ReturnType<typeof loadLiveVersion>>>["fields"]
    | undefined;
  if (asked.type === "shown") {
    if (asked.version.type === "unavailable") {
      return shownVersionGoneResult();
    }
    const { versionId } = asked.version;
    if (parsed.output.include_versions !== true) {
      return await readSpecificDocumentVersion({
        context,
        workspaceId,
        entityId,
        ownerName: owner.name,
        versionId,
        notFound: shownVersionGoneResult,
      });
    }
    const shown = await loadLiveVersion({
      context,
      workspaceId,
      entityId,
      versionId,
    });
    if (shown === undefined) {
      return shownVersionGoneResult();
    }
    shownFields = shown.fields;
  }

  // Default: current version metadata + field values.
  const currentResult = await readCurrentVersion({
    context,
    workspaceId,
    entityId,
    includeCitations: parsed.output.citations_cursor === undefined,
  });
  if (Result.isError(currentResult)) {
    return internalFailureResult(
      currentResult.error,
      "mcp.handleReadDocumentTool.currentResult_error",
    );
  }
  const current = currentResult.value;
  const processingStates = await loadDocumentProcessingStates({
    context,
    current,
    entityId,
    workspaceId,
  });

  let versionHistory: VersionHistoryPage | undefined;
  if (parsed.output.include_versions === true) {
    const history = await loadVersionHistory({
      context,
      workspaceId,
      entityId,
      cursor: parsed.output.versions_cursor,
    });
    if (isToolErrorResult(history)) {
      return history;
    }
    versionHistory = history;
  }

  const pagedCitations =
    parsed.output.citations_cursor === undefined
      ? undefined
      : await loadPagedDocumentCitations({
          context,
          workspaceId,
          entityId,
          cursor: parsed.output.citations_cursor,
        });
  if (pagedCitations !== undefined && isToolErrorResult(pagedCitations)) {
    return pagedCitations;
  }

  const effectiveCitations = pagedCitations?.items ?? current.citations;
  const effectiveCitationsStatus =
    pagedCitations !== undefined
      ? pagedCitations.citationsStatus
      : current.citationsStatus;
  const effectiveHasMoreCitations =
    pagedCitations?.hasMore ?? current.hasMoreCitations;
  const effectiveNextCitationsCursor =
    pagedCitations?.nextCursor ?? current.nextCitationsCursor;

  const payload = projectionPayload(READ_DOCUMENT_DEFAULT_PROJECTION, {
    documentId: current.entityId,
    kind: current.kind,
    name: current.name,
    fields: (shownFields ?? current.fields).map((field) => ({
      ...field,
      content: documentFieldContent(field.content),
    })),
    // Citations are read from the current version's text only.
    ...(effectiveCitationsStatus === undefined || shownFields !== undefined
      ? {}
      : { citationsStatus: effectiveCitationsStatus }),
    ...(effectiveCitations && shownFields === undefined
      ? {
          citations: projectMcpDocumentCitations(effectiveCitations),
          hasMoreCitations: effectiveHasMoreCitations,
          nextCitationsCursor: effectiveNextCitationsCursor,
        }
      : {}),
    contentState: processingStates.contentState,
    searchIndexState: processingStates.searchIndexState,
    ...(versionHistory
      ? {
          versions: versionHistory.versions,
          nextVersionsCursor: versionHistory.nextCursor,
        }
      : {}),
  });

  // Version history carries tenant-authored label/description; payload.versions
  // holds the same entry references runTextFieldSpecs reads from, so the
  // write-back anonymizes the served payload in place, matching the
  // specific-version branch above.
  const textFields = runTextFieldSpecs(
    readDocumentDefaultTextFieldSpecs(workspaceId),
    payload,
  );

  return structuredEgressPlan({
    payload,
    textFields,
    redactInAnonymized: () => redactFieldContents(payload.fields),
  });
};

const saveDocumentArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      ...fileDeliverySaveInput,
      document_id: v.optional(
        uuidInputSchema("Document ID to update; omit to create"),
      ),
      matter_id: v.optional(
        uuidInputSchema(
          "Matter ID to create the entity in; required when creating.",
        ),
      ),
      name: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(LIMITS.entityNameMaxLength),
          v.description(
            "Display name: required when creating, or the new name when renaming",
          ),
        ),
      ),
      parent_id: v.optional(
        uuidInputSchema(
          "Folder entity ID: to place the new entity inside when creating, or to " +
            "move the document into when updating",
        ),
      ),
      kind: v.optional(
        v.pipe(
          v.picklist(["document", "folder"]),
          v.description(
            "Entity kind to create; defaults to 'document'. Only valid when creating.",
          ),
        ),
      ),
      move_to_root: v.optional(
        v.pipe(
          v.boolean(),
          v.description(
            "Move the document to the matter root (no parent folder). Only valid when updating.",
          ),
        ),
      ),
      version_id: v.optional(
        uuidInputSchema(
          "Version ID to annotate; required when setting label or description. Only valid when updating.",
        ),
      ),
      label: v.optional(
        v.pipe(
          v.nullable(
            v.pipe(
              v.string(),
              v.minLength(LIMITS.mcpNonEmptyMin),
              v.maxLength(DOCUMENT_VERSION_ANNOTATION_LIMITS.labelMaxLength),
            ),
          ),
          v.description(
            "New label for version_id; pass null to clear, empty string is not allowed, omit to leave unchanged",
          ),
        ),
      ),
      description: v.optional(
        v.pipe(
          v.nullable(
            v.pipe(
              v.string(),
              v.minLength(LIMITS.mcpNonEmptyMin),
              v.maxLength(
                DOCUMENT_VERSION_ANNOTATION_LIMITS.descriptionMaxLength,
              ),
            ),
          ),
          v.description(
            "New description for version_id; pass null to clear, empty string is not allowed, omit to leave unchanged",
          ),
        ),
      ),
    }),
    // Creating (no document_id) requires matter_id and name.
    v.forward(
      v.partialCheck(
        [["document_id"], ["matter_id"]],
        ({ document_id, matter_id }) =>
          document_id !== undefined || matter_id !== undefined,
        "matter_id is required to create a document",
      ),
      ["matter_id"],
    ),
    v.forward(
      v.partialCheck(
        [["document_id"], ["name"], ["download_url"]],
        ({ document_id, name, download_url }) =>
          document_id !== undefined ||
          name !== undefined ||
          download_url !== undefined,
        "name is required to create an empty document",
      ),
      ["name"],
    ),
    v.forward(
      v.partialCheck(
        [["kind"], ["download_url"]],
        ({ kind, download_url }) =>
          download_url === undefined || kind !== "folder",
        "download_url files a document, not a folder. Omit kind or use document.",
      ),
      ["download_url"],
    ),
    // A delivered file saved onto document_id is that document's new version
    // and nothing else, so no part of the call can apply without the rest.
    v.forward(
      v.partialCheck(
        [
          ["document_id"],
          ["download_url"],
          ["name"],
          ["parent_id"],
          ["move_to_root"],
          ["version_id"],
          ["label"],
          ["description"],
        ],
        (input) =>
          input.document_id === undefined ||
          input.download_url === undefined ||
          (input.name === undefined &&
            input.parent_id === undefined &&
            input.move_to_root === undefined &&
            input.version_id === undefined &&
            input.label === undefined &&
            input.description === undefined),
        "download_url with document_id saves the file as that document's new version only; rename, move or annotate in a separate call.",
      ),
      ["download_url"],
    ),
    // matter_id and kind describe the entity to create; neither applies to an
    // update.
    v.forward(
      v.partialCheck(
        [["document_id"], ["matter_id"]],
        ({ document_id, matter_id }) =>
          document_id === undefined || matter_id === undefined,
        "matter_id applies only when creating; omit it when updating a document",
      ),
      ["matter_id"],
    ),
    v.forward(
      v.partialCheck(
        [["document_id"], ["kind"]],
        ({ document_id, kind }) =>
          document_id === undefined || kind === undefined,
        "kind applies only when creating a document",
      ),
      ["kind"],
    ),
    // move_to_root, version_id, label, and description are all update-only edits.
    v.partialCheck(
      [
        ["document_id"],
        ["move_to_root"],
        ["version_id"],
        ["label"],
        ["description"],
      ],
      ({ document_id, move_to_root, version_id, label, description }) =>
        document_id !== undefined ||
        (move_to_root === undefined &&
          version_id === undefined &&
          label === undefined &&
          description === undefined),
      "move_to_root, version_id, label, and description apply to an existing document; pass document_id",
    ),
    // An update must request at least one mutation; an empty update is a no-op the
    // caller almost certainly did not intend.
    v.partialCheck(
      [
        ["document_id"],
        ["download_url"],
        ["name"],
        ["parent_id"],
        ["move_to_root"],
        ["version_id"],
        ["label"],
        ["description"],
      ],
      (input) => {
        if (
          input.document_id === undefined ||
          input.download_url !== undefined
        ) {
          return true;
        }
        const wantsRename = input.name !== undefined;
        const wantsMove =
          input.parent_id !== undefined || input.move_to_root === true;
        const wantsVersionEdit =
          input.version_id !== undefined &&
          (input.label !== undefined || input.description !== undefined);
        return wantsRename || wantsMove || wantsVersionEdit;
      },
      "Provide at least one change: download_url, name, parent_id/move_to_root, or version_id with label/description",
    ),
    // parent_id (move into folder) and move_to_root (move to matter root) are
    // opposite moves; accepting both is ambiguous.
    v.forward(
      v.partialCheck(
        [["parent_id"], ["move_to_root"]],
        ({ parent_id, move_to_root }) =>
          parent_id === undefined || move_to_root !== true,
        "Provide either parent_id or move_to_root, not both",
      ),
      ["move_to_root"],
    ),
    // label/description annotate a specific version, so they require version_id.
    v.forward(
      v.partialCheck(
        [["version_id"], ["label"], ["description"]],
        ({ version_id, label, description }) =>
          (label === undefined && description === undefined) ||
          version_id !== undefined,
        "label and description require version_id",
      ),
      ["version_id"],
    ),
  ),
);

type SaveDocumentInput = v.InferOutput<typeof saveDocumentArgsSchema>;

type DeliverySource =
  | {
      status: "ok";
      bytes: ArrayBuffer | Uint8Array;
      contentType: string;
      fileName: string;
      /** The chat file the bytes are; null for a tool's temporary delivery. */
      chatFileId: SafeId<"userFile"> | null;
    }
  | { status: "error"; response: InternalToolErrorResult };

const deliveryRefusal = (
  message: string,
  reason: (typeof AGENT_INPUT_REFUSAL_REASON)[keyof typeof AGENT_INPUT_REFUSAL_REASON],
): Extract<DeliverySource, { status: "error" }> => ({
  status: "error",
  response: structuredErrorResult({
    code: "validation_error",
    message,
    hint: "Request a fresh download from the file tool in this organization, then pass its downloadUrl.",
    issues: [{ path: "download_url", message, reason }],
  }),
});

/**
 * The chat a call of a run may name files of: the run's own. Every other
 * caller, and a run whose chat is gone, gets the refusal of an unusable
 * download.
 */
const readCallingRunChat = async (context: AuthorizedMcpRequestContext) => {
  const scope =
    context.credential?.type === "agent_run"
      ? await context.readRunChatScope?.()
      : undefined;
  if (scope !== undefined && Result.isError(scope)) {
    return {
      status: "error" as const,
      response: internalFailureResult(
        scope.error,
        "mcp.saveDocument.deliveryRead",
      ),
    };
  }
  return !scope?.value
    ? deliveryRefusal(
        "The file is not one this call can save.",
        AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      )
    : { status: "ok" as const, chat: scope.value };
};

const readDeliverySource = async ({
  context,
  signal,
  url,
}: {
  context: AuthorizedMcpRequestContext;
  signal: AbortSignal;
  url: string;
}): Promise<DeliverySource> => {
  const { organizationId, userId } = context;
  const chatFileId = chatFileIdFromAddress(url);
  if (chatFileId !== null) {
    const run = await readCallingRunChat(context);
    if (run.status === "error") {
      return run;
    }
    const read = await readChatFile({
      file: {
        id: chatFileId,
        threadId: run.chat.threadId,
        safeDb: run.chat.safeDb,
      },
      member: { organizationId, userId },
      signal,
    });
    return Result.isError(read)
      ? {
          status: "error",
          response: internalFailureResult(
            read.error,
            "mcp.saveDocument.deliveryRead",
          ),
        }
      : {
          status: "ok",
          bytes: read.value.bytes,
          contentType: read.value.mimeType,
          fileName: read.value.fileName,
          chatFileId,
        };
  }
  const source = await readOwnedFileDelivery({
    url,
    organizationId,
    userId,
    accessibleWorkspaceIds: context.accessibleWorkspaceIdSet,
    safeDb: context.safeDb,
    signal,
  });
  if (Result.isOk(source)) {
    const { bytes, contentType, fileName } = source.value;
    return { status: "ok", bytes, contentType, fileName, chatFileId: null };
  }
  if (FileDeliverySourceTooLarge.is(source.error)) {
    return deliveryRefusal(
      source.error.message,
      AGENT_INPUT_REFUSAL_REASON.outOfRange,
    );
  }
  return FileDeliverySourceUnavailable.is(source.error)
    ? deliveryRefusal(
        source.error.message,
        AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      )
    : {
        status: "error",
        response: internalFailureResult(
          source.error,
          "mcp.saveDocument.deliveryRead",
        ),
      };
};

/**
 * A delivered file the caller was issued, read, scanned and opened, ready to
 * be stored: the same steps whether it becomes a document or a version.
 */
const readDeliveredFile = async ({
  context,
  url,
  name,
}: {
  context: AuthorizedMcpRequestContext;
  url: string;
  name: string | undefined;
}): Promise<
  | {
      status: "ok";
      bytes: ScannedFile["bytes"];
      fileName: string;
      mimeType: string;
      encryption: NonNullable<ReturnType<typeof uploadFileEncryption>>;
      scanWarnings: string[] | undefined;
      chatFileId: SafeId<"userFile"> | null;
    }
  | { status: "error"; response: InternalToolErrorResult }
> => {
  const signal = context.request?.signal ?? AbortSignal.any([]);
  const source = await readDeliverySource({ context, signal, url });
  if (source.status === "error") {
    return source;
  }
  const { bytes, chatFileId, contentType, fileName } = source;
  const safeName = sanitizeFilenamePreservingExtension(name ?? fileName);
  const scanned = await scanUploadForHandler({
    bytes,
    declaredMimeType: contentType,
    fileName: safeName,
  });
  if (Result.isError(scanned)) {
    return {
      status: "error",
      response: internalFailureResult(scanned.error, "mcp.saveDocument.scan"),
    };
  }
  const encryption = uploadFileEncryption(
    await detectFileEncryption({
      mimeType: contentType,
      scanned: scanned.value,
    }),
    handlerErrorContext("mcp.saveDocument.detectEncryption", {
      mimeType: contentType,
    }),
  );
  if (encryption === null) {
    return {
      status: "error",
      response: errorResult("The delivered file could not be opened."),
    };
  }
  if (signal.aborted) {
    return {
      status: "error",
      response: errorResult("Request cancelled before saving the document."),
    };
  }
  return {
    status: "ok",
    bytes: scanned.value.bytes,
    fileName: safeName,
    mimeType: contentType,
    encryption,
    scanWarnings: scanned.value.scanWarnings ?? undefined,
    chatFileId,
  };
};

const SAVE_AS_NEW_DOCUMENT_HINT =
  "Save the file as a new document with matter_id instead.";
const RETRY_HINT = "Retry the call; the document changed meanwhile.";

/** Why the version boundary refused a delivered file, as the caller reads it. */
const DELIVERED_VERSION_REFUSALS = {
  "entity-not-found": {
    code: "not_found",
    message: "Document not found or not accessible.",
  },
  "entity-read-only": {
    code: "conflict",
    message: "The document is read-only.",
    hint: SAVE_AS_NEW_DOCUMENT_HINT,
  },
  "missing-file-field": {
    code: "validation_error",
    message: "The document holds no file to version.",
    hint: SAVE_AS_NEW_DOCUMENT_HINT,
    issues: [
      {
        path: "document_id",
        message: "The document holds no file to version.",
        reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      },
    ],
  },
  "current-version-not-found": {
    code: "validation_error",
    message: "The document has no current version to replace.",
    hint: SAVE_AS_NEW_DOCUMENT_HINT,
    issues: [
      {
        path: "document_id",
        message: "The document has no current version to replace.",
        reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      },
    ],
  },
  "current-version-changed": {
    code: "conflict",
    message: "The document changed while the version was saved.",
    hint: RETRY_HINT,
    retryable: true,
  },
  "target-file-not-found": {
    code: "conflict",
    message: "The document's file changed while the version was saved.",
    hint: RETRY_HINT,
    retryable: true,
  },
  "source-version-not-found": {
    code: "conflict",
    message: "The version this one derives from no longer exists.",
    hint: RETRY_HINT,
    retryable: true,
  },
  "document-too-large": {
    code: "validation_error",
    message: "The file exceeds the document size limit.",
    issues: [
      {
        path: "download_url",
        message: "The file exceeds the document size limit.",
        reason: AGENT_INPUT_REFUSAL_REASON.outOfRange,
      },
    ],
  },
  "external-link-changed": {
    code: "conflict",
    message:
      "The document's SharePoint link changed while the version was saved.",
    hint: RETRY_HINT,
    retryable: true,
  },
  "edit-session-open": {
    code: "conflict",
    message: "The document is open for editing.",
    hint: "Save and close it where it is open, wait two minutes, then save the version again.",
    retryable: true,
  },
  "unsaved-shared-edit": {
    code: "conflict",
    message: "The shared edit of the document has unsaved changes.",
    hint: "Ask the user to open it and save it as a version; save the version again when they ask.",
  },
  "workspace-not-active": {
    code: "validation_error",
    message: "The document's matter is archived or unavailable.",
    issues: [
      {
        path: "document_id",
        message: "The document's matter is archived or unavailable.",
        reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      },
    ],
  },
} as const satisfies Record<
  EntityVersionTargetErrorCode,
  Parameters<typeof structuredErrorResult>[0]
>;

/**
 * A delivered file saved as a new version of document_id, under the same
 * authority as any other version upload: entity update, the document's matter
 * accessible and active.
 */
const fileDeliveredVersion = async ({
  context,
  documentId,
  url,
}: {
  context: AuthorizedMcpRequestContext;
  documentId: string;
  url: string;
}): Promise<
  InternalToolResult<v.InferInput<typeof SAVE_DOCUMENT_PROJECTION>>
> => {
  const target = await resolveDocumentWriteTarget({
    context,
    entityId: documentId,
  });
  if (target.status === "error") {
    return target.response;
  }
  const delivered = await readDeliveredFile({ context, url, name: undefined });
  if (delivered.status === "error") {
    return delivered.response;
  }
  const written = await createEntityVersionFromBuffer({
    authority: CALLER_AUTHORIZED,
    safeDb: context.safeDb,
    organizationId: context.organizationId,
    workspaceId: target.workspaceId,
    entityId: target.entityId,
    userId: context.userId,
    recordAuditEvent: bindWorkspaceRecorder(context, target.workspaceId),
    buffer: delivered.bytes,
    fileName: delivered.fileName,
    mimeType: delivered.mimeType,
    encryption: delivered.encryption,
    scanWarnings: delivered.scanWarnings,
    source: null,
    writePolicy: {
      type: "replace-current-file",
      // A chat's file keeps its address, so a run can ask for it again.
      sameBytes: delivered.chatFileId === null ? "new-version" : "keep-current",
    },
    // No link to the chat's file: a later version may hold other bytes. While
    // this one is current, saving the file finds the document by its bytes.
    provenance:
      delivered.chatFileId === null
        ? undefined
        : { type: "chat_file", sourceFileId: delivered.chatFileId },
  });
  if (Result.isError(written)) {
    return written.error instanceof OrganizationFileUsageError
      ? internalFailureResult(written.error, "mcp.saveDocument.deliveryVersion")
      : structuredErrorResult(DELIVERED_VERSION_REFUSALS[written.error.code]);
  }
  return toolDataResult(
    projectionPayload(SAVE_DOCUMENT_VERSION_PROJECTION, {
      versionId: written.value.entityVersionId,
      versionNumber: written.value.versionNumber,
    }),
  );
};

const alreadySavedResult = (entityId: SafeId<"entity">) =>
  structuredErrorResult({
    code: "conflict",
    message: `The file is already saved in this matter as document ${entityId}. The requested name and parent were not applied.`,
    hint: "Use the existing document or move or rename it explicitly.",
  });

/** A file of the calling run's chat saved as a new document, once per matter. */
const fileChatFileAsDocument = async ({
  chatFileId,
  context,
  input,
  workspaceId,
}: {
  chatFileId: SafeId<"userFile">;
  context: AuthorizedMcpRequestContext;
  input: SaveDocumentInput;
  workspaceId: SafeId<"workspace">;
}): Promise<
  InternalToolResult<v.InferInput<typeof SAVE_DOCUMENT_PROJECTION>>
> => {
  const run = await readCallingRunChat(context);
  if (run.status === "error") {
    return run.response;
  }
  const status = context.accessibleWorkspaceStatusById.get(workspaceId);
  const saved = await saveChatFileToMatter({
    member: {
      organizationId: context.organizationId,
      userId: context.userId,
      role: mcpMemberAuthority(context),
    },
    file: {
      id: chatFileId,
      threadId: run.chat.threadId,
      safeDb: run.chat.safeDb,
    },
    destination: {
      workspaceId,
      workspace: status === undefined ? null : { id: workspaceId, status },
      parentId:
        input.parent_id === undefined
          ? null
          : brandPersistedEntityId(input.parent_id),
      name: input.name,
      scopedDb: context.scopedDb,
      safeDb: context.safeDb,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
    },
    signal: context.request?.signal ?? AbortSignal.any([]),
    createEntity: context.testDependencies?.createEntityFromBufferOnce,
  });
  if (Result.isError(saved)) {
    return internalFailureResult(
      saved.error,
      "mcp.saveDocument.deliveryCreate",
    );
  }
  return saved.value.outcome === "already-saved"
    ? alreadySavedResult(saved.value.entityId)
    : toolDataResult(
        projectionPayload(SAVE_DOCUMENT_CREATE_PROJECTION, {
          entityId: saved.value.entityId,
        }),
      );
};

const fileDeliveredDocument = async ({
  context,
  input,
  workspaceId,
  url,
}: {
  context: AuthorizedMcpRequestContext;
  input: SaveDocumentInput;
  workspaceId: SafeId<"workspace">;
  url: string;
}): Promise<
  InternalToolResult<v.InferInput<typeof SAVE_DOCUMENT_PROJECTION>>
> => {
  const { organizationId, userId } = context;
  const delivered = await readDeliveredFile({ context, url, name: input.name });
  if (delivered.status === "error") {
    return delivered.response;
  }
  const created = await (
    context.testDependencies?.createEntityFromBufferOnce ??
    createEntityFromBufferOnce
  )({
    authority: CALLER_AUTHORIZED,
    scopedDb: context.scopedDb,
    organizationId,
    workspaceId,
    userId,
    recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
    buffer: delivered.bytes,
    fileName: delivered.fileName,
    mimeType: delivered.mimeType,
    encryption: delivered.encryption,
    scanWarnings: delivered.scanWarnings,
    parentId:
      input.parent_id === undefined
        ? null
        : brandPersistedEntityId(input.parent_id),
  });
  if (Result.isError(created)) {
    return SameBytesFiledError.is(created.error)
      ? alreadySavedResult(created.error.entityId)
      : internalFailureResult(created.error, "mcp.saveDocument.deliveryCreate");
  }
  return toolDataResult(
    projectionPayload(SAVE_DOCUMENT_CREATE_PROJECTION, {
      entityId: created.value.entityId,
    }),
  );
};

// Create an empty document or folder, or file an owned temporary delivery.
const createDocumentEntity = async ({
  context,
  input,
}: {
  context: AuthorizedMcpRequestContext;
  input: SaveDocumentInput;
}): Promise<
  InternalToolResult<v.InferInput<typeof SAVE_DOCUMENT_PROJECTION>>
> => {
  if (!hasEffectiveAuthority(context, { entity: ["create"] })) {
    return errorResult("Forbidden");
  }

  const workspaceId = ensureActiveWorkspace({
    context,
    workspaceId: input.matter_id ?? "",
  });
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }
  if (input.download_url !== undefined) {
    const chatFileId = chatFileIdFromAddress(input.download_url);
    if (chatFileId !== null) {
      return await fileChatFileAsDocument({
        chatFileId,
        context,
        input,
        workspaceId,
      });
    }
    return await fileDeliveredDocument({
      context,
      input,
      workspaceId,
      url: input.download_url,
    });
  }

  const created = await Result.gen(() =>
    createEntitiesHandler({
      safeDb: context.safeDb,
      workspaceId,
      userId: context.userId,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      body: {
        kind: input.kind ?? "document",
        parentId:
          input.parent_id === undefined
            ? null
            : brandPersistedEntityId(input.parent_id),
        name: input.name ?? "",
      },
    }),
  );
  if (Result.isError(created)) {
    return internalFailureResult(
      created.error,
      "mcp.createDocumentEntity.created_error",
    );
  }

  return toolDataResult(
    projectionPayload(SAVE_DOCUMENT_CREATE_PROJECTION, {
      entityId: created.value.entityId,
    }),
  );
};

/** Preserve field-specific refusals before the write handlers recheck their targets. */
const validateUpdateDocumentTargets = async ({
  context,
  entityId,
  parentId,
  versionId,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  entityId: SafeId<"entity">;
  parentId: SafeId<"entity"> | undefined;
  versionId: SafeId<"entityVersion"> | undefined;
  workspaceId: SafeId<"workspace">;
}): Promise<ReturnType<typeof errorResult> | null> => {
  if (parentId !== undefined) {
    const parent = await context.scopedDb((tx) =>
      tx.query.entities.findFirst({
        where: {
          id: { eq: parentId },
          workspaceId: { eq: workspaceId },
        },
        columns: { kind: true },
      }),
    );
    if (!parent) {
      return notFoundResult("Target folder not found or not accessible");
    }
    if (parent.kind !== "folder") {
      return errorResult("parent_id must be a folder entity");
    }
  }
  if (versionId !== undefined) {
    const version = await context.scopedDb((tx) =>
      tx.query.entityVersions.findFirst({
        where: {
          id: { eq: versionId },
          entityId: { eq: entityId },
          workspaceId: { eq: workspaceId },
          deletedAt: { isNull: true },
        },
        columns: { id: true },
      }),
    );
    if (!version) {
      return notFoundResult("Version not found");
    }
  }
  return null;
};

// Update branch of save_document: rename/move/annotate an existing document.
// Reused from the former update_document tool; the caller guarantees document_id
// is present.
const updateDocumentEntity = async ({
  context,
  input,
}: {
  context: AuthorizedMcpRequestContext;
  input: SaveDocumentInput;
}): Promise<
  InternalToolResult<v.InferInput<typeof SAVE_DOCUMENT_PROJECTION>>
> => {
  if (!hasEffectiveAuthority(context, { entity: ["update"] })) {
    return errorResult("Forbidden");
  }

  // Cross-field shape rules (at least one change, parent_id/move_to_root
  // exclusivity, label/description require version_id) are enforced by
  // saveDocumentArgsSchema above; only DB-dependent target validation remains.
  const wantsMove =
    input.parent_id !== undefined || input.move_to_root === true;

  const entityId = brandPersistedEntityId(input.document_id ?? "");
  const owner = await resolveEntityWorkspace({ context, entityId });
  if (owner.status !== "ok") {
    return documentEntityNotAvailable(owner);
  }
  const { workspaceId } = owner;
  // Documents in an archived matter are read-only, matching the HTTP entity
  // routes behind the active-only workspace group.
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);

  const parentId =
    input.parent_id === undefined
      ? undefined
      : brandPersistedEntityId(input.parent_id);
  const versionId =
    input.version_id === undefined
      ? undefined
      : brandPersistedEntityVersionId(input.version_id);

  const targetError = await validateUpdateDocumentTargets({
    context,
    entityId,
    parentId,
    versionId,
    workspaceId,
  });
  if (targetError) {
    return targetError;
  }

  const { name, label, description } = input;
  const saved = await resultTx(context.safeDb, async (tx) => {
    const write = {
      safeDb: safeDbFromScoped(async (run) => await run(tx)),
      workspaceId,
      recordAuditEvent,
    };
    // Moving takes the lifecycle and tree locks before any entity row lock.
    if (wantsMove) {
      const moved = await Result.gen(() =>
        moveEntityHandler({
          ...write,
          body: { entityId, parentId: parentId ?? null },
        }),
      );
      if (moved.isErr()) {
        return moved;
      }
    }
    if (name !== undefined) {
      const renamed = await Result.gen(() =>
        renameEntityHandler({ ...write, body: { entityId, name } }),
      );
      if (renamed.isErr()) {
        return renamed;
      }
    }
    if (versionId !== undefined) {
      const target = { ...write, entityId, versionId };
      if (label !== undefined) {
        const labelled = await Result.gen(() =>
          updateVersionLabelHandler({ ...target, label }),
        );
        if (labelled.isErr()) {
          return labelled;
        }
      }
      if (description !== undefined) {
        return await Result.gen(() =>
          updateVersionDescriptionHandler({ ...target, description }),
        );
      }
    }
    return Result.ok(undefined);
  });
  if (saved.isErr()) {
    return internalFailureResult(
      saved.error,
      "mcp.updateDocumentEntity.updated_error",
    );
  }

  return toolDataResult(
    projectionPayload(SAVE_DOCUMENT_UPDATE_PROJECTION, {
      updated: true,
    }),
  );
};

const handleSaveDocumentTool: TypedMcpToolHandler<
  v.InferInput<typeof SAVE_DOCUMENT_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(saveDocumentArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  // Omit document_id to create; pass it to update, or with download_url to
  // save a new version.
  if (input.document_id === undefined) {
    return await createDocumentEntity({ context, input });
  }
  if (input.download_url !== undefined) {
    return await fileDeliveredVersion({
      context,
      documentId: input.document_id,
      url: input.download_url,
    });
  }
  return await updateDocumentEntity({ context, input });
};

const handleUploadDocumentVersionTool: TypedMcpToolHandler<
  v.InferInput<typeof UPLOAD_DOCUMENT_VERSION_OUTPUT_SCHEMA>
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    UPLOAD_DOCUMENT_VERSION_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const target = await resolveDocumentWriteTarget({
    context,
    entityId: parsed.output.document_id,
  });
  if (target.status === "error") {
    return target.response;
  }

  return await uploadRemoteDocumentVersion({
    context,
    entityId: target.entityId,
    file: parsed.output.file,
    workspaceId: target.workspaceId,
  });
};

const handleOpenDocumentVersionUploadTool: TypedMcpToolHandler<
  v.InferInput<typeof OPEN_DOCUMENT_VERSION_UPLOAD_OUTPUT_SCHEMA>
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    OPEN_DOCUMENT_VERSION_UPLOAD_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const target = await resolveDocumentWriteTarget({
    context,
    entityId: parsed.output.document_id,
  });
  if (target.status === "error") {
    return target.response;
  }

  return toolDataResult({
    documentId: target.entityId,
    matterId: target.workspaceId,
    nextStep:
      "Have the user choose a file in the upload panel; the panel uploads " +
      "it as the document's new version.",
  });
};

const deleteDocumentArgsSchema = nullAsAbsent(
  v.strictObject({
    document_id: uuidInputSchema("Document ID to delete"),
    version_id: v.optional(
      uuidInputSchema("Delete only this version instead of the whole document"),
    ),
    confirm: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Must be true to run this irreversible operation. Set it only after a " +
            "human user has explicitly approved the deletion.",
        ),
      ),
    ),
    confirmed_unsaved_text: confirmedUnsavedTextSchema,
  }),
);

const handleDeleteDocumentTool: TypedMcpToolHandler<
  v.InferInput<typeof DELETED_TRUE_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(deleteDocumentArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const entityId = brandPersistedEntityId(parsed.output.document_id);
  const owner = await resolveEntityWorkspace({ context, entityId });
  if (owner.status !== "ok") {
    return documentEntityNotAvailable(owner);
  }
  const { workspaceId } = owner;
  // A document in an archived matter is read-only, matching the HTTP entity
  // routes behind the active-only workspace group.
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);

  const { confirmed_unsaved_text: confirmedUnsavedText } = parsed.output;

  // Deleting a single version is an entity update; deleting the whole document
  // needs the stronger delete permission.
  if (parsed.output.version_id !== undefined) {
    if (!hasEffectiveAuthority(context, { entity: ["update"] })) {
      return errorResult("Forbidden");
    }
    const versionId = brandPersistedEntityVersionId(parsed.output.version_id);
    const deleted = await Result.gen(() =>
      deleteEntityVersionHandler({
        safeDb: context.safeDb,
        workspaceId,
        entityId,
        versionId,
        deletedByUserId: context.userId,
        confirmedUnsavedText,
        recordAuditEvent,
      }),
    );
    if (Result.isError(deleted)) {
      return internalFailureResult(deleted.error, "mcp.deleteDocumentVersion");
    }
    return toolDataResult(
      projectionPayload(DELETED_TRUE_PROJECTION, {
        deleted: true,
      }),
    );
  }

  if (!hasEffectiveAuthority(context, { entity: ["delete"] })) {
    return errorResult("Forbidden");
  }
  const deleted = await Result.gen(() =>
    deleteEntitiesHandler({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      workspaceId,
      deletedByUserId: context.userId,
      recordAuditEvent,
      body: { entityIds: [entityId], confirmedUnsavedText },
    }),
  );
  if (Result.isError(deleted)) {
    return internalFailureResult(deleted.error, "mcp.deleteDocument");
  }
  return toolDataResult(
    projectionPayload(DELETED_TRUE_PROJECTION, {
      deleted: true,
    }),
  );
};

const listPropertiesArgsSchema = nullAsAbsent(
  v.strictObject({
    matter_id: uuidInputSchema("Matter ID to list properties for."),
    limit: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpListPageSizeMin),
        v.maxValue(MAX_LIST_LIMIT),
        v.description("Max properties to return"),
      ),
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous page",
    }),
  }),
);

const propertyPageCursorCodec = createTimestampIdCursorCodec({
  column: properties.createdAt,
  brandId: brandPersistedPropertyId,
});

const handleListPropertiesTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_PROPERTIES_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(context, {
    workspace: ["read"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(listPropertiesArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: parsed.output.matter_id,
  });
  if (!workspaceId) {
    return notFoundResult("Matter not found or not accessible");
  }

  let boundary: ReturnType<typeof propertyPageCursorCodec.decode> = null;
  if (parsed.output.cursor !== undefined) {
    boundary = propertyPageCursorCodec.decode(parsed.output.cursor);
    if (boundary === null) {
      return invalidCursorResult({ cursor: parsed.output.cursor });
    }
  }
  const limit = normalizeTenantPageLimit(
    parsed.output.limit ?? DEFAULT_LIST_LIMIT,
  );

  const boundaryCondition = boundary
    ? propertyPageCursorCodec.keysetAfter({
        cursor: boundary,
        direction: "ascending",
        idColumn: properties.id,
      })
    : undefined;

  const rows = await context.scopedDb((tx) =>
    tx
      .select({
        createdAt: propertyPageCursorCodec.cursorValue.as("created_at_cursor"),
        updatedAt: properties.updatedAt,
        id: properties.id,
        name: properties.name,
        content: properties.content,
        status: properties.status,
      })
      .from(properties)
      .where(and(eq(properties.workspaceId, workspaceId), boundaryCondition))
      .orderBy(asc(properties.createdAt), asc(properties.id))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) =>
      propertyPageCursorCodec.encode(item.createdAt, item.id),
  });

  const propertyList = page.items.map((property) => ({
    id: property.id,
    name: property.name,
    valueType: property.content.type,
    status: property.status,
    updatedAt: property.updatedAt.toISOString(),
    writeMethod: PROPERTY_WRITE_METHODS[property.content.type],
  }));

  const payload = projectionPayload(LIST_PROPERTIES_PROJECTION, {
    properties: propertyList,
    nextCursor: page.nextCursor,
  });
  const textFields = runTextFieldSpecs(
    propertyListTextFieldSpecs(workspaceId),
    payload,
  );

  return structuredEgressPlan({ payload, textFields });
};

const SET_FIELD_VALUE_TYPE_DESCRIPTION =
  "Value type; must match the property's value type";
const SET_FIELD_VALUE_VALUE_DESCRIPTION =
  "The value: string for text, string or null for single-select, string " +
  "array for multi-select, YYYY-MM-DD or null for date, integer for " +
  "int. Null or empty clears the cell.";

const setFieldValueContentSchema = v.variant("type", [
  v.strictObject({
    type: v.pipe(
      v.literal("text"),
      v.description(SET_FIELD_VALUE_TYPE_DESCRIPTION),
    ),
    value: v.pipe(v.string(), v.description(SET_FIELD_VALUE_VALUE_DESCRIPTION)),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("single-select"),
      v.description(SET_FIELD_VALUE_TYPE_DESCRIPTION),
    ),
    value: v.pipe(
      v.nullable(v.string()),
      v.description(SET_FIELD_VALUE_VALUE_DESCRIPTION),
    ),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("multi-select"),
      v.description(SET_FIELD_VALUE_TYPE_DESCRIPTION),
    ),
    value: v.pipe(
      v.array(v.pipe(v.string(), v.minLength(LIMITS.mcpNonEmptyMin))),
      v.description(SET_FIELD_VALUE_VALUE_DESCRIPTION),
    ),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("date"),
      v.description(SET_FIELD_VALUE_TYPE_DESCRIPTION),
    ),
    value: v.pipe(
      v.nullable(apiDateSchema),
      v.description(SET_FIELD_VALUE_VALUE_DESCRIPTION),
    ),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal("int"),
      v.description(SET_FIELD_VALUE_TYPE_DESCRIPTION),
    ),
    value: v.pipe(
      v.nullable(v.pipe(v.number(), v.integer())),
      v.description(SET_FIELD_VALUE_VALUE_DESCRIPTION),
    ),
    currency: v.optional(
      v.pipe(
        v.nullable(v.pipe(v.string(), v.length(3))),
        v.description(
          "For int values only: 3-letter ISO currency code, or null",
        ),
      ),
    ),
  }),
]);

const setFieldValueArgsSchema = nullAsAbsent(
  v.strictObject({
    document_id: uuidInputSchema("Document ID whose cell to set"),
    expected_field_id: v.optional(
      v.pipe(
        v.union([v.pipe(v.string(), v.uuid()), v.literal("empty")]),
        v.description(
          "Field ID from read_document or 'empty' for an unset cell.",
        ),
      ),
    ),
    property_id: uuidInputSchema("Property ID, as returned by list_properties"),
    content: v.pipe(
      setFieldValueContentSchema,
      v.description("The value to set; 'type' must match the property."),
    ),
  }),
);

type SetFieldValueContent = v.InferOutput<typeof setFieldValueContentSchema>;

const toFieldContent = (
  content: SetFieldValueContent,
): FieldWriteContent | null => {
  if (content.type === "int") {
    // An int has no empty value, so a null value clears the cell.
    if (content.value === null) {
      return null;
    }
    return {
      version: 1,
      type: "int",
      value: content.value,
      currency: content.currency ?? null,
    };
  }
  if (content.type === "multi-select") {
    return { version: 1, type: "multi-select", value: content.value };
  }
  if (content.type === "single-select") {
    return { version: 1, type: "single-select", value: content.value };
  }
  if (content.type === "date") {
    return { version: 1, type: "date", value: content.value };
  }
  return { version: 1, type: "text", value: content.value };
};

const handleSetFieldValueTool: TypedMcpToolHandler<
  v.InferInput<typeof SET_FIELD_VALUE_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(
    context,
    FIELD_VALUE_WRITE_PERMISSIONS,
  );
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const rawContent = args["content"];
  if (
    typeof rawContent === "object" &&
    rawContent !== null &&
    "type" in rawContent &&
    rawContent.type === "file"
  ) {
    return structuredErrorResult({
      code: "validation_error",
      message: "File properties cannot be targeted by set_field_value",
      issues: [
        {
          path: "content.type",
          message: "Arbitrary file-property cells are not writable",
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
      hint: "To replace the document's primary file, call open_document_version_upload or upload_document_version. These tools do not target an arbitrary property_id.",
    });
  }

  const parsed = v.safeParse(setFieldValueArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const expectedFieldId = parsed.output.expected_field_id;
  if (expectedFieldId === undefined) {
    return structuredErrorResult({
      code: "validation_error",
      message: "Pass expected_field_id from the version you read.",
      hint: "Call read_document and copy the field id as expected_field_id, or pass 'empty' if there is no cell for this property.",
      issues: [
        {
          path: "expected_field_id",
          message: "Missing expected_field_id",
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
    });
  }

  const entityId = brandPersistedEntityId(parsed.output.document_id);
  const owner = await resolveEntityWorkspace({ context, entityId });
  if (owner.status !== "ok") {
    return documentEntityNotAvailable(owner);
  }
  const { workspaceId } = owner;
  // Setting a cell in an archived matter is a write, so it is rejected the same
  // way the HTTP field routes behind the active-only workspace group are.
  const active = ensureActiveWorkspace({ context, workspaceId });
  if (typeof active !== "string") {
    return active;
  }

  const result = await Result.gen(() =>
    writeFieldValue({
      safeDb: context.safeDb,
      authority: mcpMemberAuthority(context),
      workspaceId,
      userId: context.userId,
      recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
      entityId,
      propertyId: brandPersistedPropertyId(parsed.output.property_id),
      expectedFieldId:
        expectedFieldId === "empty"
          ? "empty"
          : brandPersistedFieldId(expectedFieldId),
      content: toFieldContent(parsed.output.content),
      // A null int clear still names its type, so it must match the property.
      expectedType: parsed.output.content.type,
    }),
  );
  if (Result.isError(result)) {
    return internalFailureResult(
      result.error,
      "mcp.handleSetFieldValueTool.result_error",
    );
  }

  return toolDataResult(projectionPayload(SET_FIELD_VALUE_PROJECTION, {}));
};

export const DOCUMENT_TOOL_DEFINITIONS = [
  READ_FILE_DELIVERY_TEXT_TOOL_DEFINITION,
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List documents",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List the documents and folders in a matter. Use 'flat' mode to " +
      "enumerate every document and folder in the matter, or 'children' " +
      "mode to walk the folder tree one level at a time (pass parent_id to " +
      "list a folder's direct children, or omit it for the matter root). " +
      "Returns each entity's id, name, kind (document or folder), and " +
      "parentId. Read a " +
      "document's metadata, fields, or versions with read_document.",
    inputSchema: listDocumentsArgsSchema,
    // Left out, mode follows parent_id, so it means no single value.
    inputAbsence: {
      mode: AGENT_INPUT_ABSENCE.derived,
    },
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The mode/parent_id dependency remains authoritative in the runtime schema.",
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [DOCUMENT_LIST_TEXT_FIELD_PATH],
    },
    name: "list_documents",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read document",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read a document's metadata and property values by document_id. By default " +
      "returns the current version's name, kind, and property values. " +
      "When recognized, citations lists up to 100 legal references in reading order with UTF-16 offsets, resolution and reader paths; pass citations_cursor with nextCitationsCursor for more. " +
      "The default response also reports contentState and searchIndexState, " +
      "including missing pages and an actionable remediation or escalation " +
      "requirement when document text processing is required. " +
      "Pass version_id to inspect a specific version instead. Pass version_id " +
      "and compare_with_version_id to get a plain-text line diff between two " +
      "versions. Pass include_versions to also return the version history. To " +
      "read the document's extracted text content, use read_content_across_matters.",
    inputSchema: readDocumentArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The compare_with_version_id/version_id dependency remains authoritative in the runtime schema.",
    },
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: READ_DOCUMENT_TEXT_FIELD_PATHS,
    },
    name: "read_document",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Create a document or folder, or update one. Omit document_id " +
      "to create: pass matter_id and name, optionally a parent_id folder " +
      "and kind ('document' by default, or 'folder'). To save a tool's delivered " +
      "file, pass its downloadUrl as download_url: with matter_id it files a new " +
      "document (named after the file unless name is set), with document_id alone " +
      "it becomes that document's new version. Pass document_id to update: name " +
      "renames; parent_id moves it into a folder, move_to_root to the matter root; " +
      "version_id with label and/or description annotates a version. Creating " +
      "returns entityId, a version versionId, an update updated.",
    inputSchema: saveDocumentArgsSchema,
    jsonSchemaProjectionWaiver: {
      ignoreActions: ["partial_check"],
      reason:
        "The create/update field dependencies remain authoritative in the runtime schema.",
    },
    annotations: {
      title: "Save document",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: {
      type: "any",
      alternatives: [{ entity: ["create"] }, { entity: ["update"] }],
      reason:
        "document_id selects rename, move, version metadata or a new version from download_url; without it the call creates.",
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "save_document",
    scope: "stella:documents_write",
  }),
  UPLOAD_DOCUMENT_VERSION_TOOL_DEFINITION,
  OPEN_DOCUMENT_VERSION_UPLOAD_TOOL_DEFINITION,
  COMPARE_DOCUMENTS_TOOL_DEFINITION,
  COMPARE_DOCUMENTS_DOWNLOAD_TOOL_DEFINITION,
  PREPARE_FILE_COMPARISON_TOOL_DEFINITION,
  PREPARE_FILE_COMPARISON_FROM_LINKS_TOOL_DEFINITION,
  OPEN_FILE_COMPARISON_TOOL_DEFINITION,
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Delete document",
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: false,
    },
    description:
      "Delete a document and all its versions, or delete a single version when " +
      "version_id is provided (the current version is promoted to the next " +
      "latest; the only remaining version cannot be deleted). This is " +
      "irreversible.",
    inputSchema: deleteDocumentArgsSchema,
    access: "write",
    accountAccess: "sandbox",
    permissions: selectOperationByPresence("version_id", {
      present: {
        operation: "delete_version",
        permissions: { entity: ["update"] },
      },
      absent: { operation: "delete", permissions: { entity: ["delete"] } },
    }),
    anonymized: { exposure: "excluded", reason: "write" },
    destructiveBehavior: { type: "always" },
    name: "delete_document",
    scope: "stella:documents_write",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List properties",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List the property (column) definitions of a matter. Returns each " +
      "property's id, name, value type (text, single-select, multi-select, " +
      "date, int, or file), status, and writeMethod. Use set_field_value for " +
      "scalar properties. Arbitrary file-property cells are not writable; document " +
      "upload/version tools replace only a document's primary file.",
    inputSchema: listPropertiesArgsSchema,
    access: "read",
    permissions: { type: "all", permissions: { workspace: ["read"] } },
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [PROPERTY_LIST_TEXT_FIELD_PATH],
    },
    name: "list_properties",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Set a document property with expected_field_id. Empty content clears the cell.",
    inputSchema: setFieldValueArgsSchema,
    // Not idempotent: writeFieldValue unconditionally deletes/reinserts and
    // reindexes the cell and records a fresh audit event + updatedAt bump on
    // every call, so a repeat with identical args has an observable additional
    // effect (a duplicate audit entry) in this compliance context.
    annotations: {
      title: "Set field value",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "sandbox",
    permissions: { type: "all", permissions: FIELD_VALUE_WRITE_PERMISSIONS },
    anonymized: { exposure: "excluded", reason: "write" },
    name: "set_field_value",
    scope: "stella:documents_write",
  }),
] as const satisfies readonly McpToolDefinition[];

export const DOCUMENT_TOOL_HANDLERS = {
  compare_documents: handleCompareDocumentsTool,
  compare_documents_download: handleCompareDocumentsDownloadTool,
  prepare_file_comparison: handlePrepareFileComparisonTool,
  prepare_file_comparison_from_links: handlePrepareFileComparisonFromLinksTool,
  open_file_comparison: handleOpenFileComparisonTool,
  delete_document: handleDeleteDocumentTool,
  list_documents: handleListDocumentsTool,
  list_properties: handleListPropertiesTool,
  [DOCUMENT_VERSION_UPLOAD_TRANSPORT.pickerToolName]:
    handleOpenDocumentVersionUploadTool,
  read_document: handleReadDocumentTool,
  read_file_delivery_text: handleReadFileDeliveryText,
  save_document: handleSaveDocumentTool,
  [DOCUMENT_VERSION_UPLOAD_TRANSPORT.toolName]: handleUploadDocumentVersionTool,
  set_field_value: handleSetFieldValueTool,
} satisfies Record<
  (typeof DOCUMENT_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const DOCUMENT_TOOL_SET = defineMcpToolSet(
  DOCUMENT_TOOL_DEFINITIONS,
  DOCUMENT_TOOL_HANDLERS,
  {
    compare_documents: COMPARE_DOCUMENTS_OUTPUT_CONTRACT,
    compare_documents_download: COMPARE_DOCUMENTS_DOWNLOAD_OUTPUT_CONTRACT,
    prepare_file_comparison: PREPARE_FILE_COMPARISON_OUTPUT_CONTRACT,
    prepare_file_comparison_from_links:
      PREPARE_FILE_COMPARISON_FROM_LINKS_OUTPUT_CONTRACT,
    open_file_comparison: OPEN_FILE_COMPARISON_OUTPUT_CONTRACT,
    delete_document: defineChatProjectionMcpToolOutput(DELETED_TRUE_PROJECTION),
    list_documents: defineChatProjectionMcpToolOutput(
      LIST_DOCUMENTS_PROJECTION,
    ),
    list_properties: defineChatProjectionMcpToolOutput(
      LIST_PROPERTIES_PROJECTION,
    ),
    [DOCUMENT_VERSION_UPLOAD_TRANSPORT.pickerToolName]: defineMcpToolOutput(
      OPEN_DOCUMENT_VERSION_UPLOAD_OUTPUT_SCHEMA,
    ),
    read_document: defineChatProjectionMcpToolOutput(READ_DOCUMENT_PROJECTION),
    read_file_delivery_text: READ_FILE_DELIVERY_TEXT_OUTPUT_CONTRACT,
    save_document: defineChatProjectionMcpToolOutput(SAVE_DOCUMENT_PROJECTION),
    [DOCUMENT_VERSION_UPLOAD_TRANSPORT.toolName]: defineMcpToolOutput(
      UPLOAD_DOCUMENT_VERSION_OUTPUT_SCHEMA,
    ),
    set_field_value: defineChatProjectionMcpToolOutput(
      SET_FIELD_VALUE_PROJECTION,
    ),
  },
);
