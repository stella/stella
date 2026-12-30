/**
 * Reformat a stored document using one of the organisation's templates.
 * The rules and verification belong to `reformatDocxOntoTemplate`;
 * this tool owns the agent-facing contract: which document and version, which
 * template (named, or chosen from the templates tagged as a house style),
 * the result, and the refusal a person can act on.
 *
 * Saving a delivered document into a matter is a separate save_document call.
 * The legacy tool still saves the result in the source matter.
 */

import { panic, Result } from "better-result";
import { and, arrayContains, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_REFUSAL_REASON,
} from "@stll/agent-input";
import { TRACKED_CHANGE_DISPOSITIONS } from "@stll/api-contract/document-review";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { templates } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import {
  REFORMAT_INTO_TEMPLATE_DOWNLOAD_PROJECTION,
  REFORMAT_INTO_TEMPLATE_PROJECTION,
} from "@/api/lib/chat/projections";
import {
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { readEntityVersionFile } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { versionForRead } from "@/api/lib/entity-versions/shown-version";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import {
  fileDeliverySchema,
  fileDeliveryTextInput,
} from "@/api/lib/file-delivery/delivery";
import {
  FILE_DELIVERY_LEGACY_PATHS,
  fileDeliveryOutputAliases,
} from "@/api/lib/file-delivery/output-aliases";
import {
  FileDeliveryCapacityError,
  storeFileDelivery,
} from "@/api/lib/file-delivery/store";
import { scanFile } from "@/api/lib/file-scan/scan";
import { getScanWarnings } from "@/api/lib/file-scan/warnings";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { LIMITS } from "@/api/lib/limits";
import { projectionPayload } from "@/api/lib/projection-totality";
import {
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
  brandPersistedPropertyId,
  brandPersistedTemplateId,
  brandPersistedUserFileId,
} from "@/api/lib/safe-id-boundaries";
import {
  DOCX_EXT_RE,
  sanitizeFilenamePreservingExtension,
} from "@/api/lib/sanitize-filename";
import type { TemplatePlanEngine } from "@/api/lib/templates/house-style/folio-contract";
import { folioTemplatePlanEngine } from "@/api/lib/templates/house-style/folio-engine";
import {
  libraryUseOperationKey,
  recordLibraryUses,
  templateUse,
} from "@/api/lib/templates/library-usage/record";
import {
  CHANGES_NOT_KEEPABLE_REASON,
  reformatDocxOntoTemplate,
  selectHouseStyleTemplate,
} from "@/api/lib/templates/reformat-into-template";
import type { TemplateSelection } from "@/api/lib/templates/reformat-into-template";
import {
  HOUSE_STYLE_TEMPLATE_TAG,
  REFORMAT_NUMBERING_MODES,
  REFORMAT_PARAGRAPH_ROLES,
} from "@/api/lib/templates/reformat-into-template-contract";
import { loadStoredTemplateSource } from "@/api/lib/templates/template-fill-service";
import { withTimeout } from "@/api/lib/with-timeout";
import {
  documentEntityNotAvailable,
  resolveEntityWorkspace,
} from "@/api/mcp/document-entity-access";
import { shownVersionGoneResult } from "@/api/mcp/document-version-text";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import { refusalIssues } from "@/api/mcp/error-codes";
import { nullAsAbsent, uuidInputSchema } from "@/api/mcp/input-schemas";
import type {
  InternalToolErrorResult,
  TypedMcpToolHandler,
  TypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  ensureActiveWorkspace,
  ensureWorkspaceAccess,
  errorResult,
  internalFailureResult,
  notFoundResult,
  structuredErrorResult,
  toolDataResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

/** Applying the template, retries included; well inside the tool budget. */
const REFORMAT_INTO_TEMPLATE_TIMEOUT_MS = 60_000;

/** What the caller does next about a refusal. A document with tracked
 *  changes is refused for a choice, or because they cannot all be kept. */
const refusalHint = (
  code: string,
  details: readonly { reason: string }[],
): string => {
  if (code !== "tracked_changes") {
    return "Tell the user why the document could not be reformatted.";
  }
  return details.some(({ reason }) => reason === CHANGES_NOT_KEEPABLE_REASON)
    ? "Ask the user whether to accept or reject the tracked changes instead, then call again with tracked_changes set to accept or reject."
    : "Ask the user whether to keep the tracked changes as tracked changes, accept them or reject them, then call again with tracked_changes set to keep, accept or reject.";
};

const reformatIntoTemplateInput = {
  document_id: uuidInputSchema("Document ID to reformat"),
  version_id: v.optional(uuidInputSchema("Version ID (default current)")),
  template_id: v.optional(
    uuidInputSchema(
      `ID from list_templates. Default is the matching "${HOUSE_STYLE_TEMPLATE_TAG}" template`,
    ),
  ),
  numbering: v.optional(
    v.pipe(
      v.picklist(REFORMAT_NUMBERING_MODES),
      v.description("Keep visible numbering or renumber per template"),
    ),
    "keep_source",
  ),
  accept_suggested_decisions: v.optional(
    v.pipe(
      v.boolean(),
      v.description("Link clearly preferred cross-reference targets"),
    ),
    false,
  ),
  ask_role_questions: v.optional(
    v.pipe(
      v.boolean(),
      v.description("Return uncertain paragraphs and possible roles"),
    ),
  ),
  role_decisions: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          block_id: v.pipe(
            v.string(),
            v.maxLength(LIMITS.reformatRoleBlockIdMaxLength),
            v.description("blockId of a role question"),
          ),
          role: v.pipe(
            v.picklist(REFORMAT_PARAGRAPH_ROLES),
            v.description("An offered role"),
          ),
        }),
      ),
      v.maxLength(LIMITS.reformatRoleDecisionsMax),
      v.description("Only answers to prior role questions apply"),
    ),
  ),
  tracked_changes: v.optional(
    v.pipe(
      v.picklist(TRACKED_CHANGE_DISPOSITIONS),
      v.description(
        "Required for tracked changes. Ask the user whether to preserve, accept all or reject all.",
      ),
    ),
  ),
};

const reformatIntoTemplateArgsSchema = nullAsAbsent(
  v.strictObject(reformatIntoTemplateInput),
);
const reformatIntoTemplateDownloadArgsSchema = nullAsAbsent(
  v.strictObject({
    ...reformatIntoTemplateInput,
    include_text: fileDeliveryTextInput.include_text,
  }),
);

export const REFORMAT_INTO_TEMPLATE_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  description:
    "Apply the house style, numbering, headers and footers to a stored DOCX. Save a separate document and return it with formatting notes. Preserves source and text, links definite cross-references and refuses text changes. Ask about tracked_changes. " +
    `Deprecated. Use ${FILE_DELIVERY_LEGACY_PATHS.reformat.replacement} then save_document.`,
  inputSchema: reformatIntoTemplateArgsSchema,
  annotations: {
    title: "Reformat into template",
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
    readOnlyHint: false,
  },
  access: "write",
  accountAccess: "standard",
  permissions: {
    type: "all",
    permissions: {
      template: ["use"],
      entity: ["create"],
      workspace: ["read"],
    },
  },
  nonDestructiveReason:
    "The output is saved as a new document; the source and its versions are only read.",
  // The note quotes the source, so reading it takes the read grant too.
  additionalScopes: ["stella:templates", "stella:read"],
  anonymized: { exposure: "excluded", reason: "write" },
  name: FILE_DELIVERY_LEGACY_PATHS.reformat.tool,
  scope: "stella:documents_write",
});

export const REFORMAT_INTO_TEMPLATE_OUTPUT_CONTRACT =
  defineChatProjectionMcpToolOutput(REFORMAT_INTO_TEMPLATE_PROJECTION);

type ReformatIntoTemplateOutput = v.InferInput<
  typeof REFORMAT_INTO_TEMPLATE_PROJECTION
>;

export const REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION =
  defineValibotMcpTool({
    consumesServices: true,
    description:
      "Apply the house style, numbering, headers and footers to a stored DOCX. Preserve text, link definite cross-references and refuse text changes. Ask about tracked_changes. Returns a DOCX download and formatting notes. Use read_file_delivery_text for more pages. To file in a matter pass download.downloadUrl as download_url to save_document. Use fill_template for field values.",
    inputSchema: reformatIntoTemplateDownloadArgsSchema,
    inputAbsence: {
      version_id: AGENT_INPUT_ABSENCE.derived,
      template_id: AGENT_INPUT_ABSENCE.derived,
    },
    annotations: {
      title: "Download reformatted document",
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: true,
    },
    access: "read",
    readClass: "tenant",
    permissions: {
      type: "all",
      permissions: {
        template: ["use"],
        workspace: ["read"],
      },
    },
    additionalScopes: ["stella:templates"],
    anonymized: { exposure: "excluded", reason: "dynamic_tenant_payload" },
    name: FILE_DELIVERY_LEGACY_PATHS.reformat.replacement,
    scope: "stella:read",
  });

/**
 * The chat reads the delivery through its own projection; a client is handed
 * the file as every other file tool hands it.
 */
const REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_SCHEMA = v.strictObject({
  ...REFORMAT_INTO_TEMPLATE_DOWNLOAD_PROJECTION.entries,
  download: fileDeliverySchema,
});

export const REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_CONTRACT =
  defineChatProjectionMcpToolOutput(
    REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_SCHEMA,
  );

type ReformatIntoTemplateDownloadOutput = v.InferInput<
  typeof REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_SCHEMA
>;

/** The version a reformat reads, with its one DOCX file. */
type SourceDocument = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  parentId: SafeId<"entity"> | null;
  versionId: SafeId<"entityVersion">;
  fileName: string;
  bytes: Uint8Array;
};

type SourceLoad =
  | { status: "ok"; source: SourceDocument }
  | { status: "version_not_found" }
  | { status: "error"; response: InternalToolErrorResult };

/**
 * The document's current version, or the one named, and the DOCX it holds.
 * A version with several DOCX files is refused rather than guessed: a
 * document can carry an agreement and its exhibit side by side.
 */
const loadSourceDocument = async ({
  context,
  entityId,
  versionId,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  entityId: SafeId<"entity">;
  versionId: string | undefined;
  workspaceId: SafeId<"workspace">;
}): Promise<SourceLoad> => {
  const entity = await context.scopedDb((tx) =>
    tx.query.entities.findFirst({
      where: { id: { eq: entityId }, workspaceId: { eq: workspaceId } },
      columns: { currentVersionId: true, parentId: true },
    }),
  );
  const readVersionId =
    versionId === undefined
      ? entity?.currentVersionId
      : brandPersistedEntityVersionId(versionId);
  if (
    entity === undefined ||
    readVersionId === undefined ||
    readVersionId === null
  ) {
    return {
      status: "error",
      response: notFoundResult("Document not found or not accessible"),
    };
  }
  const version = await context.scopedDb((tx) =>
    tx.query.entityVersions.findFirst({
      where: {
        id: { eq: readVersionId },
        entityId: { eq: entityId },
        workspaceId: { eq: workspaceId },
        deletedAt: { isNull: true },
      },
      columns: { id: true, versionNumber: true },
      with: {
        // SAFETY: one version's fields, bounded by LIMITS.propertiesCount via
        // the unique (propertyId, entityVersionId) index.
        fields: {
          columns: { content: true, propertyId: true },
          orderBy: { id: "asc" },
          limit: LIMITS.propertiesCount,
        },
      },
    }),
  );
  if (version === undefined) {
    return { status: "version_not_found" };
  }
  if (versionId === undefined) {
    context.onCurrentVersionRead?.({
      entityId,
      versionId: version.id,
      versionNumber: version.versionNumber,
    });
  }
  // Counted before the encryption check: with an encrypted agreement beside
  // a readable exhibit, the exhibit is not the document to reformat.
  const docxFields = version.fields.flatMap(({ content, propertyId }) =>
    content.type === "file" && content.mimeType === DOCX_MIME_TYPE
      ? [{ content, propertyId }]
      : [],
  );
  const [first] = docxFields;
  const only = first?.content.encrypted === false ? first : undefined;
  const several = docxFields.length > 1;
  if (only === undefined || several) {
    return {
      status: "error",
      response: structuredErrorResult({
        code: "validation_error",
        message: several
          ? "This version holds several DOCX files"
          : "This version holds no readable DOCX file",
        issues: [
          {
            path: versionId === undefined ? "document_id" : "version_id",
            message:
              "Reformat a document version that holds exactly one unencrypted .docx file",
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
      }),
    };
  }
  const read = await readEntityVersionFile(
    {
      entityId,
      workspaceId,
      entityVersionId: version.id,
      fileId: brandPersistedUserFileId(only.content.id),
      fileName: only.content.fileName,
      mimeType: only.content.mimeType,
      sizeBytes: only.content.sizeBytes,
      filePropertyId: brandPersistedPropertyId(only.propertyId),
    },
    context.organizationId,
    context.request?.signal,
  );
  if (Result.isError(read)) {
    return {
      status: "error",
      response: internalFailureResult(
        read.error,
        "mcp.handleReformatIntoTemplateTool.read_source_error",
      ),
    };
  }
  return {
    status: "ok",
    source: {
      entityId,
      workspaceId,
      parentId: entity.parentId,
      versionId: version.id,
      fileName: only.content.fileName,
      bytes: new Uint8Array(read.value.bytes),
    },
  };
};

type HouseStyleCandidate = {
  id: SafeId<"template">;
  name: string;
  tags: string[] | null;
  whenToUse: string | null;
  whenNotToUse: string | null;
};

/** The organisation's document templates tagged as a house style. */
const listHouseStyleTemplates = async (
  context: AuthorizedMcpRequestContext,
): Promise<HouseStyleCandidate[]> =>
  await context.scopedDb((tx) =>
    tx
      .select({
        id: templates.id,
        name: templates.name,
        tags: templates.tags,
        whenToUse: templates.whenToUse,
        whenNotToUse: templates.whenNotToUse,
      })
      .from(templates)
      .where(
        and(
          eq(templates.organizationId, context.organizationId),
          eq(templates.kind, "document"),
          arrayContains(templates.tags, [HOUSE_STYLE_TEMPLATE_TAG]),
        ),
      )
      .orderBy(desc(templates.createdAt), desc(templates.id))
      .limit(LIMITS.templatesCount),
  );

export type ReformatIntoTemplateDependencies = {
  engine: TemplatePlanEngine;
  createEntityFromBuffer: typeof createEntityFromBuffer;
  loadSourceDocument: typeof loadSourceDocument;
  listHouseStyleTemplates: typeof listHouseStyleTemplates;
  loadStoredTemplateSource: typeof loadStoredTemplateSource;
  scanFile: typeof scanFile;
  storeFileDelivery: typeof storeFileDelivery;
};

const DEFAULT_REFORMAT_INTO_TEMPLATE_DEPENDENCIES: ReformatIntoTemplateDependencies =
  {
    engine: folioTemplatePlanEngine,
    createEntityFromBuffer,
    loadSourceDocument,
    listHouseStyleTemplates,
    loadStoredTemplateSource,
    scanFile,
    storeFileDelivery,
  };

/** The output's name: the source's, followed by the template's. */
const outputFileName = (sourceFileName: string, templateName: string) =>
  `${sourceFileName.replace(DOCX_EXT_RE, "")} (${templateName}).docx`;

const templateChoiceResult = (
  selection: TemplateSelection<HouseStyleCandidate>,
  toolName: "reformat_into_template" | "reformat_into_template_download",
): InternalToolErrorResult | HouseStyleCandidate => {
  switch (selection.status) {
    case "selected":
      return selection.template;
    case "none":
      return notFoundResult(
        `No document template tagged "${HOUSE_STYLE_TEMPLATE_TAG}" fits this document`,
        `Pass template_id from list_templates, or tag the organisation's house-style template "${HOUSE_STYLE_TEMPLATE_TAG}".`,
      );
    case "ambiguous":
      return structuredErrorResult({
        code: "validation_error",
        message: "Several house-style templates fit this document",
        hint: `Ask which template to use, then call ${toolName} again with template_id.`,
        issues: refusalIssues(
          selection.candidates.map(({ id, name }) => ({
            path: "template_id",
            message: `${id} is the "${name}" template`,
            reason: AGENT_INPUT_REFUSAL_REASON.ambiguous,
          })),
        ),
      });
    default: {
      selection satisfies never;
      return panic("Unhandled template selection");
    }
  }
};

type SavedDocument =
  | {
      status: "ok";
      entityId: SafeId<"entity">;
      entityVersionId: SafeId<"entityVersion">;
      fileName: string;
    }
  | { status: "error"; response: InternalToolErrorResult };

/**
 * Persists the legacy tool's checked output beside the source, recording
 * the template's use and an audit
 * event naming both documents in the same transaction.
 */
const saveReformattedDocument = async ({
  context,
  dependencies,
  docx,
  fileName,
  numbering,
  source,
  templateId,
  scanWarnings,
}: {
  context: AuthorizedMcpRequestContext;
  dependencies: ReformatIntoTemplateDependencies;
  docx: Uint8Array;
  fileName: string;
  numbering: (typeof REFORMAT_NUMBERING_MODES)[number];
  source: SourceDocument;
  templateId: SafeId<"template">;
  scanWarnings: ReturnType<typeof getScanWarnings>;
}): Promise<SavedDocument> => {
  const { workspaceId } = source;
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);
  const created = await dependencies.createEntityFromBuffer({
    authority: CALLER_AUTHORIZED,
    scopedDb: context.scopedDb,
    organizationId: context.organizationId,
    workspaceId,
    userId: context.userId,
    recordAuditEvent,
    buffer: docx,
    fileName,
    mimeType: DOCX_MIME_TYPE,
    encryption: serverBuiltFileEncryption(),
    parentId: source.parentId,
    scanWarnings: scanWarnings ?? undefined,
    afterCreate: async (tx, persisted) => {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.EXECUTE,
        resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
        resourceId: templateId,
        workspaceId,
        metadata: {
          operation: "reformat",
          numbering,
          sourceEntityId: source.entityId,
          sourceVersionId: source.versionId,
          entityId: persisted.entityId,
          entityVersionId: persisted.entityVersionId,
        },
      });
      await recordLibraryUses({
        tx,
        organizationId: context.organizationId,
        userId: context.userId,
        uses: [
          templateUse(
            templateId,
            libraryUseOperationKey("entity-version", persisted.entityVersionId),
          ),
        ],
      });
    },
  });
  if (Result.isError(created)) {
    return {
      status: "error",
      response: internalFailureResult(
        DocumentWriteRefusedError.is(created.error)
          ? documentWriteRefusalHandlerError(created.error)
          : created.error,
        "mcp.handleReformatIntoTemplateTool.create_error",
      ),
    };
  }
  const { entityId, entityVersionId } = created.value;
  return {
    status: "ok",
    entityId,
    entityVersionId,
    fileName: created.value.fileName,
  };
};

type ReformatInput = v.InferOutput<
  typeof reformatIntoTemplateDownloadArgsSchema
>;

/** The version the call names, else the one on screen, else the current one. */
const loadAskedVersion = async ({
  context,
  dependencies,
  input,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  dependencies: ReformatIntoTemplateDependencies;
  input: ReformatInput;
  workspaceId: SafeId<"workspace">;
}): Promise<Exclude<SourceLoad, { status: "version_not_found" }>> => {
  const asked = versionForRead({
    entityId: input.document_id,
    namedVersionId: input.version_id,
    shownVersion: context.shownVersion,
  });
  const shown = asked.type === "shown" ? asked.version : undefined;
  if (shown?.type === "unavailable") {
    return { status: "error", response: shownVersionGoneResult() };
  }
  const loaded = await dependencies.loadSourceDocument({
    context,
    entityId: brandPersistedEntityId(input.document_id),
    versionId: shown?.versionId ?? input.version_id,
    workspaceId,
  });
  if (loaded.status !== "version_not_found") {
    return loaded;
  }
  return {
    status: "error",
    response:
      shown === undefined
        ? notFoundResult(
            "Version not found on this document",
            "Omit version_id to reformat the current version, or call read_document with include_versions for the document's version ids.",
          )
        : shownVersionGoneResult(),
  };
};

const renderReformat = async ({
  input,
  context,
  mode,
  dependencies,
}: {
  input: ReformatInput;
  context: AuthorizedMcpRequestContext;
  mode: "persist" | "download";
  dependencies: ReformatIntoTemplateDependencies;
}) => {
  const permissions =
    mode === "persist"
      ? REFORMAT_INTO_TEMPLATE_TOOL_DEFINITION.permissions.permissions
      : REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION.permissions.permissions;
  if (!hasEffectiveAuthority(context, permissions)) {
    return errorResult("Forbidden");
  }
  const owner = await resolveEntityWorkspace({
    context,
    entityId: brandPersistedEntityId(input.document_id),
  });
  if (owner.status !== "ok") {
    return documentEntityNotAvailable(owner);
  }
  if (owner.kind !== "document") {
    return errorResult("Not a document entity");
  }
  const workspaceId =
    mode === "persist"
      ? ensureActiveWorkspace({ context, workspaceId: owner.workspaceId })
      : (ensureWorkspaceAccess({ context, workspaceId: owner.workspaceId }) ??
        notFoundResult("Matter not found or not accessible"));
  if (typeof workspaceId !== "string") {
    return workspaceId;
  }

  const loaded = await loadAskedVersion({
    context,
    dependencies,
    input,
    workspaceId,
  });
  if (loaded.status === "error") {
    return loaded.response;
  }
  const { source } = loaded;

  let chosen: { id: SafeId<"template">; selection: "given" | "automatic" };
  if (input.template_id === undefined) {
    const picked = templateChoiceResult(
      selectHouseStyleTemplate({
        candidates: await dependencies.listHouseStyleTemplates(context),
        // The extension is no word of the name: it would match a template
        // that happens to say "docx".
        documentName: `${owner.name} ${source.fileName.replace(DOCX_EXT_RE, "")}`,
      }),
      mode === "persist"
        ? REFORMAT_INTO_TEMPLATE_TOOL_DEFINITION.name
        : REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION.name,
    );
    if ("status" in picked) {
      return picked;
    }
    chosen = { id: picked.id, selection: "automatic" };
  } else {
    chosen = {
      id: brandPersistedTemplateId(input.template_id),
      selection: "given",
    };
  }
  const template = await dependencies.loadStoredTemplateSource({
    templateId: chosen.id,
    organizationId: context.organizationId,
    scopedDb: context.scopedDb,
  });
  if (Result.isError(template)) {
    return internalFailureResult(
      template.error,
      "mcp.handleReformatIntoTemplateTool.template_error",
    );
  }

  const { numbering } = input;
  const reformatted = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () =>
          await reformatDocxOntoTemplate({
            engine: dependencies.engine,
            source: source.bytes,
            template: new Uint8Array(template.value.file.bytes),
            numbering,
            acceptSuggestedDecisions: input.accept_suggested_decisions,
            askRoleQuestions: input.ask_role_questions ?? false,
            ...(input.role_decisions === undefined
              ? {}
              : {
                  roleDecisions: input.role_decisions.map(
                    ({ block_id, role }) => ({ blockId: block_id, role }),
                  ),
                }),
            ...(input.tracked_changes === undefined
              ? {}
              : { trackedChanges: input.tracked_changes }),
          }),
        {
          label: "reformat-into-template",
          signal: context.request?.signal ?? AbortSignal.any([]),
          timeoutMs: REFORMAT_INTO_TEMPLATE_TIMEOUT_MS,
        },
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(reformatted)) {
    return internalFailureResult(
      reformatted.error,
      "mcp.handleReformatIntoTemplateTool.reformat_error",
    );
  }
  if (Result.isError(reformatted.value)) {
    const { reason: code, message, details } = reformatted.value.error;
    return structuredErrorResult({
      code: "validation_error",
      message,
      hint: refusalHint(code, details),
      issues: [
        {
          path: "",
          code,
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
        ...details.map(({ blockId, text, reason }) => ({
          path: "",
          code: reason,
          message:
            [blockId, text === undefined ? undefined : `"${text}"`]
              .filter((part) => part !== undefined)
              .join(" ") || reason,
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        })),
      ],
    });
  }
  const { docx, note } = reformatted.value.value;

  const fileName = outputFileName(source.fileName, template.value.name);
  const validation = await validateDocxBuffer(docx);
  if (!validation.valid) {
    return internalFailureResult(
      new Error(validation.error),
      "mcp.handleReformatIntoTemplateTool.validation_error",
    );
  }
  const scanned = await dependencies.scanFile({
    buffer: docx,
    declaredMimeType: DOCX_MIME_TYPE,
    fileName,
  });
  if (Result.isError(scanned)) {
    return internalFailureResult(
      scanned.error,
      "mcp.handleReformatIntoTemplateTool.scan_error",
    );
  }
  if (scanned.value.verdict === "reject") {
    return structuredErrorResult({
      code: "validation_error",
      message: "The reformatted document did not pass the security scan",
      issues: [
        {
          path: "",
          message: "The reformatted document did not pass the security scan",
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
    });
  }

  return {
    status: "rendered" as const,
    source,
    docx,
    fileName,
    template: {
      templateId: chosen.id,
      name: template.value.name,
      selection: chosen.selection,
    },
    numbering,
    note,
    scanWarnings: getScanWarnings(scanned.value),
  };
};

export const handleReformatIntoTemplateTool = async (
  {
    args,
    context,
  }: { args: Record<string, unknown>; context: AuthorizedMcpRequestContext },
  dependencies: ReformatIntoTemplateDependencies = DEFAULT_REFORMAT_INTO_TEMPLATE_DEPENDENCIES,
): Promise<TypedMcpToolResponse<ReformatIntoTemplateOutput>> => {
  const parsed = v.safeParse(reformatIntoTemplateArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const rendered = await renderReformat({
    context,
    input: parsed.output,
    mode: "persist",
    dependencies,
  });
  if (rendered.status !== "rendered") {
    return rendered;
  }
  const saved = await saveReformattedDocument({
    context,
    dependencies,
    docx: rendered.docx,
    fileName: rendered.fileName,
    numbering: rendered.numbering,
    source: rendered.source,
    templateId: rendered.template.templateId,
    scanWarnings: rendered.scanWarnings,
  });
  if (saved.status === "error") {
    return saved.response;
  }
  return toolDataResult(
    projectionPayload(REFORMAT_INTO_TEMPLATE_PROJECTION, {
      documentId: saved.entityId,
      versionId: saved.entityVersionId,
      fileName: saved.fileName,
      template: rendered.template,
      note: rendered.note,
    }),
  );
};

export const handleReformatIntoTemplateDownloadTool = async (
  {
    args,
    context,
  }: { args: Record<string, unknown>; context: AuthorizedMcpRequestContext },
  dependencies: ReformatIntoTemplateDependencies = context.testDependencies
    ?.reformatIntoTemplateDownload ??
    DEFAULT_REFORMAT_INTO_TEMPLATE_DEPENDENCIES,
): Promise<TypedMcpToolResponse<ReformatIntoTemplateDownloadOutput>> => {
  const parsed = v.safeParse(reformatIntoTemplateDownloadArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  const rendered = await renderReformat({
    context,
    input,
    mode: "download",
    dependencies,
  });
  if (rendered.status !== "rendered") {
    return rendered;
  }
  const { source, template, note, numbering } = rendered;
  const { workspaceId } = source;
  const stored = await dependencies.storeFileDelivery({
    bytes: rendered.docx,
    contentType: DOCX_MIME_TYPE,
    fileName: sanitizeFilenamePreservingExtension(rendered.fileName),
    kind: "delivery",
    organizationId: context.organizationId,
    readSessionAuthority: ownerSyntheticSessionAuthorityReader,
    scopedDb: context.scopedDb,
    signal: context.request?.signal ?? AbortSignal.any([]),
    source: { kind: "background", reason: "MCP template reformat" },
    sourceWorkspaceId: workspaceId,
    userId: context.userId,
    includeText: input.include_text,
  });
  if (Result.isError(stored)) {
    if (stored.error.cause instanceof FileDeliveryCapacityError) {
      return structuredErrorResult({
        code: "rate_limited",
        message: stored.error.cause.message,
        hint: "Wait for an earlier download to expire, then try again.",
        retryable: true,
      });
    }
    return internalFailureResult(
      stored.error.cause,
      "mcp.handleReformatIntoTemplateTool.delivery_error",
    );
  }
  const recorded = await Result.tryPromise(
    async () =>
      await context.scopedDb(async (tx) => {
        await context.recordAuditEvent(tx, {
          action: AUDIT_ACTION.EXECUTE,
          resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
          resourceId: template.templateId,
          workspaceId,
          metadata: {
            operation: "reformat",
            numbering,
            sourceEntityId: source.entityId,
            sourceVersionId: source.versionId,
          },
        });
        // The delivered DOCX is the template's use, named by its delivery so
        // a replayed record of the same download counts once.
        await recordLibraryUses({
          tx,
          organizationId: context.organizationId,
          userId: context.userId,
          uses: [
            templateUse(
              template.templateId,
              libraryUseOperationKey("download", stored.value.uploadId),
            ),
          ],
        });
      }),
  );
  if (Result.isError(recorded)) {
    return internalFailureResult(
      recorded.error,
      "mcp.handleReformatIntoTemplateTool.audit_error",
    );
  }

  return toolDataResult(
    projectionPayload(REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_SCHEMA, {
      download: stored.value.delivery,
      ...fileDeliveryOutputAliases.fileName.project(stored.value.delivery),
      template,
      note,
    }),
  );
};

/** The handler's extra dependency argument is optional, so it still is one. */
handleReformatIntoTemplateTool satisfies TypedMcpToolHandler<ReformatIntoTemplateOutput>;
handleReformatIntoTemplateDownloadTool satisfies TypedMcpToolHandler<ReformatIntoTemplateDownloadOutput>;
