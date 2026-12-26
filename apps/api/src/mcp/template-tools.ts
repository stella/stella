import { panic, Result } from "better-result";
import { and, desc, eq, getColumns, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  AGENT_INPUT_REFUSAL_REASON,
  wordSchemaRefusal,
} from "@stll/agent-input";
import { isActionAdmissionCode } from "@stll/api-contract/action-admission";
import { displayNameSchema } from "@stll/api-contract/display-name";
import {
  mcpAliasConflictMessage,
  mcpItemAliasConflict,
} from "@stll/api-contract/mcp-deprecated-aliases";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { inlineBytesIgnoredWarning } from "@stll/docx-engine/template-warnings";
import { CLAUSE_RESOLUTIONS, type FieldMeta } from "@stll/docx-engine/types";

import {
  entities,
  templatePersistenceRequests,
  templates,
} from "@/api/db/schema";
import type {
  TemplatePersistenceDiagnostics,
  TemplatePersistenceResult,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { configureTemplateFields } from "@/api/handlers/templates/configure-template-fields-service";
import {
  decodeTemplateListCursor,
  encodeTemplateListCursor,
  templateCursorCreatedAt,
  templateListCursorCondition,
} from "@/api/handlers/templates/list-cursor";
import { resolveCaching } from "@/api/lib/ai-config";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  loadManagedAIResidency,
  loadOrgAIConfig,
} from "@/api/lib/ai-config-loader";
import { captureError } from "@/api/lib/analytics/capture";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { authorizeHandlerUsage } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CONFIGURE_TEMPLATE_FIELDS_PROJECTION,
  CREATE_TEMPLATE_PROJECTION,
  LIST_TEMPLATES_PROJECTION,
  TEMPLATE_DESCRIBE_PROJECTION,
} from "@/api/lib/chat/projections";
import { clauseDirectiveWarningSchema } from "@/api/lib/clauses/clause-directives";
import { columnWidth } from "@/api/lib/db/column-width";
import { CONDITION_DECISION_ID } from "@/api/lib/docx/ai-condition-question";
import {
  buildAiConditionDecider,
  buildAiFieldGenerator,
  buildAiOccurrenceAdapter,
} from "@/api/lib/docx/ai-field-generator";
import { extractTextForPreview } from "@/api/lib/docx/extract-text";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import type { DocxValidationFailure } from "@/api/lib/entity-versions/validate-docx-buffer";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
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
import {
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import { observeScanFailures } from "@/api/lib/file-scan/scan-upload-handler";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { createCursorPage } from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";
import { snapshotOperationInput } from "@/api/lib/proofs/checked-transaction";
import {
  type AdmittedModelAction,
  createModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";
import {
  brandPersistedEntityId,
  brandPersistedTemplateId,
} from "@/api/lib/safe-id-boundaries";
import { DOCX_EXT_RE, sanitizeFilename } from "@/api/lib/sanitize-filename";
import { hasTanStackInstanceProvider } from "@/api/lib/tanstack-ai-models";
import type { FieldConfigurationIssue } from "@/api/lib/templates/configure-field-input";
import {
  conditionReferencesOnlySelf,
  fieldConfigurationIssuePath,
} from "@/api/lib/templates/configure-field-input";
import { createStoredTemplate } from "@/api/lib/templates/create-template";
import {
  libraryUseOperationKey,
  recordLibraryUses,
  recordLibraryUsesAfterCommit,
  templateUse,
} from "@/api/lib/templates/library-usage/record";
import {
  recordTemplateExecution,
  recordTemplateFill,
} from "@/api/lib/templates/record-use";
import { renameStoredTemplate } from "@/api/lib/templates/rename-template";
import { containsNull } from "@/api/lib/templates/template-data";
import {
  decideTemplateConditions,
  templateConditionPreviewSchema,
  templateDecideConditionsLogic,
} from "@/api/lib/templates/template-decide-conditions";
import type {
  FillDiagnosticKind,
  FillDiagnostics,
  FillDiagnosticSources,
  TemplateFillCompletionMode,
} from "@/api/lib/templates/template-fill-completion";
import {
  decideTemplateFillCompletion,
  describeFillShortfall,
  fillDiagnosticsOf,
  fillShortfallIssues,
  templateFillCompletionModeSchema,
} from "@/api/lib/templates/template-fill-completion";
import type {
  AiFillAdmission,
  AiFillCollaborators,
  FilledTemplateWithText,
  MissingRequiredField,
} from "@/api/lib/templates/template-fill-service";
import {
  describeStoredTemplate,
  fillStoredTemplateDocx,
  fillStoredTemplateWithText,
  fillStoredTemplateWithTextStrict,
} from "@/api/lib/templates/template-fill-service";
import { runAdmittedAiFill } from "@/api/lib/templates/template-fill-usage";
import { writeStoredTemplate } from "@/api/lib/templates/write-template";
import { isRecord } from "@/api/lib/type-guards";
import { withTimeout } from "@/api/lib/with-timeout";
import { withEarlierInputNames } from "@/api/mcp/deprecated-aliases";
import { OPENAI_FILE_REFERENCE_SCHEMA } from "@/api/mcp/document-file-upload";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import { projectMcpRefusal, refusalIssues } from "@/api/mcp/error-codes";
import {
  cursorInput,
  nullAsAbsent,
  plainRecord,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import {
  fullReadPage,
  listDetailInput,
  listIdsInput,
  resolveListSelection,
} from "@/api/mcp/list-selection";
import {
  handleReformatIntoTemplateDownloadTool,
  handleReformatIntoTemplateTool,
  REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_CONTRACT,
  REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION,
  REFORMAT_INTO_TEMPLATE_OUTPUT_CONTRACT,
  REFORMAT_INTO_TEMPLATE_TOOL_DEFINITION,
} from "@/api/mcp/reformat-into-template-tool";
import {
  TEMPLATE_CONDITION_DECISION_OUTPUT_SCHEMA,
  TEMPLATE_UNDECIDED_CONDITION_OUTPUT_SCHEMA,
  toFillConditionDecision,
  toPreviewConditionDecision,
  toUndecidedConditionOutput,
} from "@/api/mcp/template-condition-decisions";
import {
  MAX_DOCX_MEGABYTES,
  MAX_INLINE_DOCX_BASE64_LENGTH,
  MAX_INLINE_DOCX_BYTES,
} from "@/api/mcp/template-docx-limits";
import {
  templateFieldInputSchema,
  toFieldMetaToolInput,
} from "@/api/mcp/template-field-input";
import { TEMPLATE_FIELD_REFERENCE_URI } from "@/api/mcp/template-field-reference";
import { TEMPLATE_MARKER_REFERENCE_URI } from "@/api/mcp/template-marker-reference";
import {
  claimTemplatePersistenceRequest,
  fingerprintTemplatePersistenceRequest,
  persistFilledTemplateDocument,
  persistFilledTemplateVersion,
  recordTemplatePersistenceReceipt,
  releaseTemplatePersistenceClaim,
} from "@/api/mcp/template-persistence";
import {
  deriveTextFieldPaths,
  runTextFieldSpecs,
} from "@/api/mcp/text-field-spec";
import type {
  InternalToolErrorResult,
  InternalToolSuccess,
  InternalToolUnwordedValidationResult,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
  TypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  ensureActiveWorkspace,
  ensureWorkspaceAccess,
  errorResult,
  extractValibotIssues,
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
  buildPreviewConditionsTextFieldSpecs,
  buildTemplateListTextFieldSpecs,
  type TemplateDetailPayload,
  templatePageDetailTextFieldSpecs,
  toTemplateDetailPayload,
} from "./template-tools-text-fields";
/** Max assembled-text length returned inline; full bytes ride along as base64. */
const TEMPLATE_FILL_TEXT_MAX_CHARS = 16_000;
const SAVE_FILLED_TEMPLATE_RENDER_TIMEOUT_MS = 300_000;
const PREVIEW_TEMPLATE_CONDITIONS_TIMEOUT_MS = 10_000;

/**
 * What `fill_template` sends back. `text` is the rendered preview a caller
 * reads; `docx` adds the base64 archive, which for a short document runs to
 * ~100k characters and is worth spending only when the caller keeps the bytes.
 */
const TEMPLATE_FILL_OUTPUT_MODES = ["text", "docx"] as const;
const DEFAULT_TEMPLATE_FILL_OUTPUT_MODE =
  "text" satisfies (typeof TEMPLATE_FILL_OUTPUT_MODES)[number];

/**
 * `create_template`: a document, and either a name for a new template or the
 * id of one to publish over. Creation never carries a field overlay;
 * `configure_template_fields` owns that half, so neither tool advertises
 * properties the other ignores.
 *
 * `template_id` makes the call an upsert, which is what a retrying agent
 * needs: resending the same document under the same id publishes one more
 * version instead of accumulating near-duplicate templates. A template is
 * never matched by name, because two templates may share one.
 *
 * A call carrying BOTH document sources is accepted, not refused: the host's
 * `file` is stored and the inline bytes are ignored, with a warning saying
 * so. A host fills `file` from its own transport while `docx_base64` is typed
 * by the caller, so the transported bytes are the trustworthy ones; and
 * refusing taught nothing, because two models sent both on every attempt of
 * every task and never dropped one on retry.
 */
const createTemplateArgsSchema = nullAsAbsent(
  v.pipe(
    v.strictObject({
      template_id: v.optional(
        uuidInputSchema(
          "Omit to create a new template. Set it ONLY to a template id a previous call returned, to publish a new version over that template or rename it",
        ),
      ),
      name: v.optional(
        v.pipe(
          displayNameSchema(),
          v.description(
            "Display name; required when creating, optional when it renames an existing template",
          ),
        ),
      ),
      docx_base64: v.optional(
        v.pipe(
          v.string(),
          v.minLength(LIMITS.mcpNonEmptyMin),
          v.maxLength(MAX_INLINE_DOCX_BASE64_LENGTH),
          v.description(
            "Original .docx bytes, base64-encoded verbatim; for a host that " +
              "cannot supply 'file'. Sent beside 'file', it is ignored in " +
              "favour of the attached file. Never strip parts out of the " +
              "file to shrink it.",
          ),
        ),
      ),
      file: v.optional(OPENAI_FILE_REFERENCE_SCHEMA),
    }),
    v.forward(
      v.partialCheck(
        [["template_id"], ["docx_base64"], ["file"]],
        ({ template_id, docx_base64, file }) =>
          template_id !== undefined ||
          docx_base64 !== undefined ||
          file !== undefined,
        "Provide a document source: file, or docx_base64",
      ),
      ["docx_base64"],
    ),
    v.forward(
      v.partialCheck(
        [["template_id"], ["name"]],
        ({ template_id, name }) =>
          template_id !== undefined || name !== undefined,
        "name is required to create a template",
      ),
      ["name"],
    ),
    v.forward(
      v.partialCheck(
        [["template_id"], ["name"], ["docx_base64"], ["file"]],
        ({ template_id, name, docx_base64, file }) =>
          template_id === undefined ||
          name !== undefined ||
          docx_base64 !== undefined ||
          file !== undefined,
        "With template_id, pass a document to publish a new version, a name to rename it, or both",
      ),
      ["template_id"],
    ),
  ),
);

/**
 * `configure_template_fields`: the template plus the field entries to apply.
 * Exported so `template-field-input.test.ts` exercises the entries through the
 * schema the tool actually parses rather than a second assembly of it.
 */
export const configureTemplateFieldsArgsSchema = nullAsAbsent(
  v.strictObject({
    template_id: uuidInputSchema(
      "Template id from create_template or list_templates",
    ),
    fields: v.pipe(
      v.array(templateFieldInputSchema),
      v.description(
        `Field configuration entries; see ${TEMPLATE_FIELD_REFERENCE_URI}`,
      ),
    ),
  }),
);

export const CREATE_TEMPLATE_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  _meta: {
    "openai/fileParams": ["file"],
  },
  description:
    "Create a template from a DOCX, or publish a new version of one. To " +
    "create, pass a name and the document. To publish over an existing " +
    "template, pass its template_id with the document; template_id with only " +
    "a name renames it. A name never matches an existing template. For the " +
    "document, pass file (preferred, " +
    `up to ${MAX_DOCX_MEGABYTES} MB) or the original bytes as docx_base64 ` +
    `(max ${MAX_INLINE_DOCX_BYTES} decoded bytes); never retype the ` +
    `file or strip parts out to fit. Read ${TEMPLATE_MARKER_REFERENCE_URI} ` +
    "before authoring: markers are the docxtpl dialect of Jinja, and a value " +
    "marker's filters ARE its field's configuration. Returns the template " +
    "id, its fields, arrays, conditions, computed values and warnings; " +
    "configure_template_fields writes those filters.",
  inputSchema: createTemplateArgsSchema,
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["partial_check"],
    reason: "The one-document-source check remains runtime-only.",
  },
  annotations: {
    title: "Create template",
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
    readOnlyHint: false,
  },
  access: "write",
  accountAccess: "sandbox",
  permissions: selectOperationByPresence("template_id", {
    present: { operation: "update", permissions: { template: ["update"] } },
    absent: { operation: "create", permissions: { template: ["create"] } },
  }),
  anonymized: { exposure: "excluded", reason: "write" },
  name: "create_template",
  scope: "stella:templates",
});

/**
 * `preview_template_conditions`: the template plus the values to ask about.
 * No document is produced and nothing is written, so the values are whatever
 * the caller has so far.
 */
const previewTemplateConditionsArgsSchema = nullAsAbsent(
  v.strictObject({
    template_id: uuidInputSchema(
      "Template whose AI-decided conditions to ask about, as returned by list_templates",
    ),
    values: v.pipe(
      plainRecord(v.unknown()),
      v.description(
        "Map of field path to value. It is the same map fill_template takes. Partial is fine: the model decides on what it is given.",
      ),
    ),
  }),
);

const PREVIEW_TEMPLATE_CONDITIONS_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  description:
    "Ask what current values decide without filling. Returns every AI " +
    'condition with `path`, `label`, and either `state: "decided"`, its ' +
    "`value`, `decidedBy` (`user`, `decision_model`, or `generative_model`), and `probability` " +
    'for model answers; or `state: "undecided"` and `reason` ' +
    "(`failed` or `refusal`). The decision model uses the generative model " +
    "when it cannot settle a question. Consumes AI usage. A boolean in " +
    "`values` wins. Nothing is written.",
  inputSchema: previewTemplateConditionsArgsSchema,
  annotations: {
    title: "Preview template conditions",
    destructiveHint: false,
    readOnlyHint: true,
    openWorldHint: false,
  },
  access: "read",
  permissions: { type: "all", permissions: { template: ["use"] } },
  readClass: "tenant",
  anonymized: {
    exposure: "anonymize",
    // Placeholder org id: derivation only ever reads `.path`, see the
    // builders' doc comment above.
    textFields: deriveTextFieldPaths(buildPreviewConditionsTextFieldSpecs("")),
  },
  name: "preview_template_conditions",
  scope: "stella:templates",
});

export const CONFIGURE_TEMPLATE_FIELDS_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  description:
    "Configure template_id's field owner, input control, options and " +
    "validation. Rewrites its field markers and affected {% if %} or " +
    "registry markers, then publishes. Entries name existing field paths; " +
    "omitted keys are unchanged. " +
    `Read ${TEMPLATE_FIELD_REFERENCE_URI} first. Returns the configuration ` +
    "and unapplied entries.",
  inputSchema: configureTemplateFieldsArgsSchema,
  inputNormalization: {
    "fields[].date_format": {
      kind: "date-format",
      invalidValueDisposition: "handler-owned",
    },
  },
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["check", "finite"],
    reason:
      "Field compatibility checks remain runtime-only; JSON numbers are finite on the wire.",
  },
  annotations: {
    title: "Configure template fields",
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
    readOnlyHint: false,
  },
  access: "write",
  accountAccess: "sandbox",
  permissions: { type: "all", permissions: { template: ["update"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  name: "configure_template_fields",
  scope: "stella:templates",
});

/** The whole advertised list_templates surface, so the branch dispatch below
 * reads arguments a strict client's nulls have already been dropped from
 * rather than the raw ones. */
const listTemplatesArgsSchema = nullAsAbsent(
  v.strictObject({
    ids: listIdsInput(),
    detail: listDetailInput(),
    limit: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpListPageSizeMin),
        v.maxValue(MAX_LIST_LIMIT),
        v.description("Page size"),
      ),
    ),
    cursor: cursorInput({
      description: "Next-page cursor from list_templates",
    }),
  }),
);

const LIST_TEMPLATES_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: false,
  annotations: {
    title: "List templates",
    destructiveHint: false,
    readOnlyHint: true,
    openWorldHint: false,
  },
  description:
    "List the organization's document templates (NDAs, powers of attorney, " +
    "leases). Use one whose whenToUse matches the request; skip any whose " +
    'whenNotToUse applies. detail "full" adds the ' +
    "template's full field configuration, named conditions and formula " +
    "fields, in the shape configure_template_fields " +
    `accepts (see ${TEMPLATE_FIELD_REFERENCE_URI}), and the response carries ` +
    "that call to make next. " +
    "`arrays` marks {% for %} fields as arrays of objects, not dotted keys.",
  inputSchema: listTemplatesArgsSchema,
  access: "read",
  permissions: { type: "all", permissions: { workspace: ["read"] } },
  readClass: "tenant",
  anonymized: {
    exposure: "anonymize",
    // Placeholder org id: derivation only ever reads `.path`, see the
    // builders' doc comment above.
    textFields: [
      ...deriveTextFieldPaths(buildTemplateListTextFieldSpecs("")),
      ...deriveTextFieldPaths(templatePageDetailTextFieldSpecs("")),
    ],
  },
  name: "list_templates",
  scope: "stella:templates",
});

const fillTemplateArgsSchema = nullAsAbsent(
  v.strictObject({
    template_id: uuidInputSchema("Template id, as returned by list_templates"),
    values: v.pipe(
      plainRecord(v.unknown()),
      v.description("Map of field path to value."),
    ),
    allow_unused_values: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          "Allow value keys that do not match template fields. Defaults to false so misspelled field paths fail loudly.",
        ),
      ),
    ),
    completion_mode: templateFillCompletionModeSchema,
    include_text: fileDeliveryTextInput.include_text,
    output_mode: v.optional(
      v.pipe(
        v.picklist(TEMPLATE_FILL_OUTPUT_MODES),
        v.description(
          "text returns the rendered paragraphs and cells. docx returns an expiring download.",
        ),
      ),
      DEFAULT_TEMPLATE_FILL_OUTPUT_MODE,
    ),
  }),
);

const FILL_TEMPLATE_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  description:
    "Fill a template and return the rendered text; pass output_mode='docx' " +
    "for an expiring download. Call list_templates first, then pass its field paths " +
    "in values. Registry, composite, formula, and AI fields resolve " +
    "automatically. Unknown keys fail unless allow_unused_values is true. " +
    "Missing required values always fail. Unfilled placeholders or failed AI " +
    "drafts fail unless completion_mode is allow_partial. Errors name exact " +
    "paths; never guess required values. Use read_file_delivery_text for more text pages. To file the DOCX, pass download.downloadUrl as download_url to save_document.",
  inputSchema: fillTemplateArgsSchema,
  // openWorldHint: true because a manifest with a registry-lookup field
  // (see lookup-fields.ts) sends the fill through the shared business-
  // registry dispatch (ARES, KRS, ORSR, ...) before rendering, the same
  // external interaction matter-tools.ts's company lookup declares open-
  // world for; the hint is static per tool, so it must cover that case even
  // though most fills touch no lookup field.
  annotations: {
    title: "Fill template",
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
    readOnlyHint: false,
  },
  annotationReasons: {
    readOnlyHint:
      "Records template execution, fill history, and usage before returning the rendered output.",
    destructiveHint:
      "Renders a transient result without overwriting or deleting an existing document.",
    openWorldHint:
      "Registry fields query external business registries; AI fields and conditions can call model providers.",
  },
  access: "write",
  accountAccess: "standard",
  permissions: { type: "all", permissions: { template: ["use"] } },
  anonymized: { exposure: "excluded", reason: "write" },
  name: "fill_template",
  scope: "stella:templates",
});

const saveFilledTemplateArgsSchema = nullAsAbsent(
  v.strictObject({
    action: v.pipe(
      v.picklist(["create_document", "create_version"]),
      v.description("Persistence destination"),
    ),
    template_id: uuidInputSchema("Template id, as returned by list_templates"),
    matter_id: uuidInputSchema("Matter receiving the filled DOCX."),
    document_id: v.optional(
      uuidInputSchema("Existing document id; required only for create_version"),
    ),
    parent_id: v.optional(
      uuidInputSchema(
        "Folder entity id for a new document; valid only for create_document",
      ),
    ),
    name: v.optional(
      v.pipe(
        v.string(),
        v.minLength(LIMITS.mcpNonEmptyMin),
        v.maxLength(LIMITS.entityNameMaxLength),
        v.description(
          "Optional DOCX file name; defaults to the template file name",
        ),
      ),
    ),
    idempotency_key: v.pipe(
      v.string(),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(
        columnWidth(
          getColumns(templatePersistenceRequests).idempotencyKey.length,
        ),
      ),
      v.description(
        "Unique retry key for this save operation; reuse it only to recover the same timed-out request",
      ),
    ),
    values: v.pipe(
      plainRecord(v.unknown()),
      v.description("Map of template field path to value"),
    ),
    completion_mode: templateFillCompletionModeSchema,
  }),
);

const SAVE_FILLED_TEMPLATE_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  description:
    "Fill a template from values and save the DOCX to a matter in one call; " +
    "it takes values, not a fill_template result. Use " +
    "create_document (optionally with parent_id) or create_version with " +
    "document_id. Call list_templates for field paths; never guess required " +
    "values. Missing required values always fail. Unfilled placeholders or " +
    "failed AI drafts stop writes unless completion_mode is allow_partial. " +
    "Returns document/version ids and fill diagnostics. Deprecated. Use " +
    "fill_template with output_mode docx, then " +
    `${FILE_DELIVERY_LEGACY_PATHS.saveFilledTemplate.replacement} with download_url from download.downloadUrl.`,
  inputSchema: saveFilledTemplateArgsSchema,
  annotations: {
    title: "Save filled template",
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    readOnlyHint: false,
  },
  access: "write",
  accountAccess: "standard",
  permissions: {
    type: "any",
    alternatives: [
      { template: ["use"], entity: ["create"] },
      { template: ["use"], entity: ["update"] },
    ],
    reason:
      "action selects saving into a new document or a new version of an existing one.",
  },
  additionalScopes: ["stella:templates"],
  anonymized: { exposure: "excluded", reason: "write" },
  name: "save_filled_template",
  scope: "stella:documents_write",
});

const TEMPLATE_TOOL_DEFINITIONS = [
  LIST_TEMPLATES_TOOL_DEFINITION,
  FILL_TEMPLATE_TOOL_DEFINITION,
  SAVE_FILLED_TEMPLATE_TOOL_DEFINITION,
  CREATE_TEMPLATE_TOOL_DEFINITION,
  CONFIGURE_TEMPLATE_FIELDS_TOOL_DEFINITION,
  PREVIEW_TEMPLATE_CONDITIONS_TOOL_DEFINITION,
  REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION,
  REFORMAT_INTO_TEMPLATE_TOOL_DEFINITION,
] as const satisfies readonly McpToolDefinition[];

const handleListTemplatesTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_TEMPLATES_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(context, {
    workspace: ["read"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const routed = v.safeParse(listTemplatesArgsSchema, args);
  if (!routed.success) {
    return validationErrorResult(routed.issues);
  }
  const { cursor: requestedCursor } = routed.output;
  const selection = resolveListSelection(routed.output);
  if (!selection.ok) {
    return selection.refusal;
  }

  // A full read adds one template's field configuration to its row.
  let detail: TemplateDetailPayload | undefined;
  if (selection.full !== undefined) {
    const described = await describeTemplateForAgent({
      context,
      templateId: brandPersistedTemplateId(selection.full),
    });
    if (isToolErrorResult(described)) {
      return described;
    }
    detail = described;
  }

  let boundary:
    NonNullable<ReturnType<typeof decodeTemplateListCursor>> | undefined;
  if (requestedCursor !== undefined) {
    const decoded = decodeTemplateListCursor(requestedCursor);
    if (decoded === null) {
      return invalidCursorResult({
        cursor: requestedCursor,
        tool: "list_templates",
      });
    }
    boundary = decoded;
  }

  const limit = routed.output.limit ?? LIMITS.templatesCount;
  const rows = await context.scopedDb((tx) =>
    tx
      .select({
        id: templates.id,
        cursorCreatedAt: templateCursorCreatedAt,
        name: templates.name,
        fieldCount: templates.fieldCount,
        tags: templates.tags,
        whenToUse: templates.whenToUse,
        whenNotToUse: templates.whenNotToUse,
      })
      .from(templates)
      .where(
        and(
          eq(templates.organizationId, context.organizationId),
          selection.ids === undefined
            ? undefined
            : inArray(
                templates.id,
                selection.ids.map((id) => brandPersistedTemplateId(id)),
              ),
          boundary === undefined
            ? undefined
            : templateListCursorCondition(boundary),
        ),
      )
      .orderBy(desc(templates.createdAt), desc(templates.id))
      .limit(limit + 1),
  );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: encodeTemplateListCursor,
  });

  // Templates are organization-scoped, so the org id is the anonymization
  // scope. Only the org-authored free text (name, usage guidance, tags) is
  // redacted; ids and field counts pass through.
  let listed: ListedTemplate[] = page.items.map(
    ({ cursorCreatedAt: _cursorCreatedAt, ...item }) => item,
  );
  if (selection.full !== undefined) {
    // A full read answers the one template it names, or says it is not there.
    const found = fullReadPage(listed, selection.full);
    if (found === undefined || detail === undefined) {
      return notFoundResult("Template not found");
    }
    found[0].detail = detail;
    listed = found;
  }
  const payload = projectionPayload(LIST_TEMPLATES_PROJECTION, {
    templates: listed,
    nextCursor: page.nextCursor,
  });
  // In `detail`: every word the author wrote (names, paths, prompts, options,
  // expressions) is redacted; input types and formats pass through.
  const textFields = [
    ...runTextFieldSpecs(
      buildTemplateListTextFieldSpecs(context.organizationId),
      payload,
    ),
    // Collected from the very object the page's one record carries.
    ...runTextFieldSpecs(
      templatePageDetailTextFieldSpecs(context.organizationId),
      { templates: detail === undefined ? [] : [{ detail }] },
    ),
  ];

  return structuredEgressPlan({ payload, textFields });
};

type ListedTemplate = v.InferInput<
  typeof LIST_TEMPLATES_PROJECTION
>["templates"][number];

/** One line describing a missing required field for the issues list: its
 *  label (falling back to the path) plus enough shape (input type, options)
 *  for an agent to ask the user the right question without another
 *  describe_template round trip. */
const describeMissingRequiredField = (field: MissingRequiredField): string => {
  const name = field.label ?? field.path;
  const options =
    field.options && field.options.length > 0
      ? ` (options: ${field.options.join(", ")})`
      : "";
  return `${name} [${field.inputType}]${options} is required and was not provided.`;
};

/** Shared structured-rejection envelope for a fill blocked on missing
 *  required fields: `fillTemplateDocxWithPolicy` returns this before any
 *  clause/AI/lookup work runs, so this is the only place either tool renders
 *  it. */
const requiredFieldsRejectionResult = (
  missingFields: MissingRequiredField[],
): ReturnType<typeof structuredErrorResult> => {
  // The preview keeps the summary `message` short; `issues` (below) still
  // carries every missing field in full — an agent must be able to supply
  // all of them in one retry, not just the first ten.
  const preview = missingFields.slice(0, 10);
  const omitted = missingFields.length - preview.length;
  const suffix = omitted > 0 ? ` (${omitted} more omitted)` : "";
  return structuredErrorResult({
    code: "validation_error",
    message: `Missing required template values: ${preview
      .map((field) => field.label ?? field.path)
      .join(", ")}${suffix}`,
    issues: refusalIssues(
      missingFields.map((field) => ({
        path: `values.${field.path}`,
        message: describeMissingRequiredField(field),
        reason: AGENT_INPUT_REFUSAL_REASON.missing,
      })),
    ),
    hint: "Ask the user for these values (they are required and not AI-fillable), then retry with them added to 'values'.",
  });
};

type TemplateFillCompletionGate =
  | { type: "allowed"; completionStatus: "complete" | "partial" }
  | { type: "rejected"; result: ReturnType<typeof structuredErrorResult> };

const TEMPLATE_AI_FIELD_ERROR_OUTPUT_SCHEMA = v.strictObject({
  field: v.string(),
  reason: v.string(),
  message: v.string(),
});

const TEMPLATE_STRUCTURE_ERROR_OUTPUT_SCHEMA = v.strictObject({
  directive: v.string(),
  message: v.string(),
  paragraphIndex: v.pipe(v.number(), v.integer()),
  source: v.optional(v.unknown()),
  // Set when the error sits in a clause body the fill rendered: the slot, and
  // which stored clause version resolved into it.
  clause: v.optional(
    v.strictObject({
      slotKey: v.string(),
      resolution: v.optional(v.picklist(CLAUSE_RESOLUTIONS)),
      version: v.optional(v.pipe(v.number(), v.integer())),
      id: v.optional(v.string()),
      name: v.optional(v.string()),
    }),
  ),
});

const FILL_TEMPLATE_OUTPUT_SCHEMA = v.union([
  v.strictObject({
    completionStatus: v.picklist(["complete", "partial"]),
    templateName: v.string(),
    download: fileDeliverySchema,
    ...fileDeliveryOutputAliases.filledDocx.entries,
    unmatchedPlaceholders: v.array(v.string()),
    unusedValues: v.array(v.string()),
    clauseWarnings: v.array(clauseDirectiveWarningSchema),
    structureErrors: v.array(TEMPLATE_STRUCTURE_ERROR_OUTPUT_SCHEMA),
    aiFieldErrors: v.array(TEMPLATE_AI_FIELD_ERROR_OUTPUT_SCHEMA),
    decisions: v.array(TEMPLATE_CONDITION_DECISION_OUTPUT_SCHEMA),
  }),
  v.strictObject({
    completionStatus: v.picklist(["complete", "partial"]),
    templateName: v.string(),
    fileName: v.string(),
    paragraphs: v.array(v.string()),
    charCount: v.pipe(v.number(), v.integer()),
    truncated: v.boolean(),
    unmatchedPlaceholders: v.array(v.string()),
    unusedValues: v.array(v.string()),
    clauseWarnings: v.array(clauseDirectiveWarningSchema),
    structureErrors: v.array(TEMPLATE_STRUCTURE_ERROR_OUTPUT_SCHEMA),
    aiFieldErrors: v.array(TEMPLATE_AI_FIELD_ERROR_OUTPUT_SCHEMA),
    decisions: v.array(TEMPLATE_CONDITION_DECISION_OUTPUT_SCHEMA),
  }),
]);

/** What the decision-model dry run reports: one entry per AI-decided
 *  condition, in the shape `fill_template` reports its own decisions in, plus
 *  the versioned model that answered (null when none could). */
const PREVIEW_TEMPLATE_CONDITIONS_OUTPUT_SCHEMA = v.strictObject({
  preview: v.optional(templateConditionPreviewSchema),
  conditions: v.array(TEMPLATE_CONDITION_DECISION_OUTPUT_SCHEMA),
  model: v.nullable(v.string()),
});

/** The diagnostics a receipt carries, optional where receipts persisted
 *  before that kind was recorded lack it. */
const SAVE_FILLED_TEMPLATE_DIAGNOSTIC_OUTPUT_ENTRIES = {
  completionStatus: v.optional(v.picklist(["complete", "partial"])),
  clauseWarnings: v.optional(v.array(clauseDirectiveWarningSchema)),
  aiFieldErrors: v.optional(v.array(TEMPLATE_AI_FIELD_ERROR_OUTPUT_SCHEMA)),
  undecidedConditions: v.optional(
    v.array(TEMPLATE_UNDECIDED_CONDITION_OUTPUT_SCHEMA),
  ),
  structureErrors: v.optional(v.array(TEMPLATE_STRUCTURE_ERROR_OUTPUT_SCHEMA)),
  unrestoredFields: v.optional(v.array(v.string())),
};

const SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA = v.variant("action", [
  v.strictObject({
    action: v.literal("create_document"),
    documentId: v.string(),
    versionId: v.string(),
    fileName: v.string(),
    unmatchedPlaceholders: v.array(v.string()),
    unusedValues: v.array(v.string()),
    ...SAVE_FILLED_TEMPLATE_DIAGNOSTIC_OUTPUT_ENTRIES,
  }),
  v.strictObject({
    action: v.literal("create_version"),
    documentId: v.string(),
    versionId: v.string(),
    fileName: v.string(),
    unmatchedPlaceholders: v.array(v.string()),
    unusedValues: v.array(v.string()),
    ...SAVE_FILLED_TEMPLATE_DIAGNOSTIC_OUTPUT_ENTRIES,
    versionNumber: v.pipe(v.number(), v.integer()),
  }),
]);

/**
 * A stored receipt as the tool returns it. The receipt keeps the storage
 * names it was written under; the output names each id as inputs take it.
 */
const savedFillOutput = (
  receipt: TemplatePersistenceResult,
): v.InferInput<typeof SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA> => {
  switch (receipt.action) {
    case "create_document": {
      const { entityId, entityVersionId, ...saved } = receipt;
      return { ...saved, documentId: entityId, versionId: entityVersionId };
    }
    case "create_version": {
      const { entityId, entityVersionId, ...saved } = receipt;
      return { ...saved, documentId: entityId, versionId: entityVersionId };
    }
    default: {
      receipt satisfies never;
      return panic("A saved fill names an action this tool does not take");
    }
  }
};

/**
 * The completion gate both fill tools run over renderer diagnostics. Owning it
 * here is what keeps the transient tool and the persisting one on one policy:
 * a live `{{ placeholder }}`, a failed AI draft or an undecided AI condition is
 * an error under the default mode whether the document is handed back or
 * written into a matter. It reads only the completion decision over the
 * fill's whole diagnostics record.
 */
const gateTemplateFillCompletion = ({
  mode,
  filled,
}: {
  mode: TemplateFillCompletionMode;
  filled: FillDiagnosticSources;
}): TemplateFillCompletionGate => {
  const completion = decideTemplateFillCompletion({
    mode,
    diagnostics: fillDiagnosticsOf(filled),
  });
  if (completion.type !== "rejected_partial") {
    return {
      type: "allowed",
      completionStatus: completion.type === "complete" ? "complete" : "partial",
    };
  }

  // The summary `message` stays short; the full set of blocking entries
  // always travels in `issues` so one retry can address every item.
  return {
    type: "rejected",
    result: structuredErrorResult({
      code: "validation_error",
      message: `Template fill incomplete; ${describeFillShortfall(completion.blocking)}`,
      issues: refusalIssues(
        fillShortfallIssues(completion.blocking).map(({ path, message }) => ({
          path,
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.missing,
        })),
      ),
      hint: "Call list_templates with ids and detail 'full' (CLI: template list --ids ID --detail full) and provide the missing values yourself (an undecided AI condition takes true or false under its path), or set completion_mode to allow_partial when an incomplete document is intentional.",
    }),
  };
};

/** Every diagnostic kind, as a receipt keeps it. Total over the kinds: a
 *  kind the receipt type does not name fails the `Pick`, and one this record
 *  does not fill fails its return type. */
type PersistedFillDiagnostics = Required<
  Pick<TemplatePersistenceDiagnostics, FillDiagnosticKind>
>;

/** The whole diagnostics record of a persisted fill, in the shape
 *  save_filled_template returns and its receipt replays. */
const persistedFillDiagnostics = (
  diagnostics: FillDiagnostics,
): PersistedFillDiagnostics => ({
  unmatchedPlaceholders: [...diagnostics.unmatchedPlaceholders],
  aiFieldErrors: diagnostics.aiFieldErrors.map((error) => ({
    field: error.valuePath,
    reason: error.reason,
    message: error.message,
  })),
  undecidedConditions: diagnostics.undecidedConditions.map(
    toUndecidedConditionOutput,
  ),
  clauseWarnings: [...diagnostics.clauseWarnings],
  structureErrors: diagnostics.structureErrors.map(
    ({ directive, message, paragraphIndex }) => ({
      directive,
      message,
      paragraphIndex,
    }),
  ),
  unusedValues: [...diagnostics.unusedValues],
  unrestoredFields: [...diagnostics.unrestoredFields],
});

type OrgAIConfigRead = Awaited<ReturnType<typeof loadOrgAIConfig>>;

/**
 * Read the org AI config at most once, and only when the fill service actually
 * asks for a usage preflight or AI collaborators. A deterministic template
 * declares no AI field, so it must not pay for that read.
 */
const deferOrgAIConfig = (context: AuthorizedMcpRequestContext) => {
  let pending: Promise<OrgAIConfigRead> | undefined;
  return async (): Promise<OrgAIConfigRead> => {
    const reader = {
      organizationId: context.organizationId,
      userId: context.userId,
    };
    pending ??= (
      context.testDependencies?.loadOrgAIConfig?.(reader) ??
      context.scopedDb(async (tx) => await loadOrgAIConfig(tx, reader))
    ).then((result) => result.map((config) => snapshotOperationInput(config)));
    return await pending;
  };
};

/**
 * The config an AI collaborator builder runs on. The fill service builds
 * collaborators only after the preflight passed, and the preflight returns
 * this same refusal, so an error here is a broken call order.
 */
const readConfigPastPreflight = async (
  readOrgAIConfig: () => Promise<OrgAIConfigRead>,
): Promise<OrgAIConfig | null> => {
  const config = await readOrgAIConfig();
  if (Result.isError(config)) {
    return panic("template fill AI collaborators built past a refusal");
  }
  return config.value;
};

/**
 * Usage preflight for a template fill, invoked by the fill service only once
 * the manifest is known to declare an AI field, before any model call, so a
 * deterministic fill never spends quota. Skips only when no provider could run
 * a model at all: with an instance provider but no org BYOK the fill still
 * calls the fast model (the metering layer prices it at the non-BYOK rate), so
 * the quota check must still apply.
 */
const assertTemplateFillUsage = async ({
  context,
  readOrgAIConfig,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  readOrgAIConfig: () => Promise<OrgAIConfigRead>;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  const config = await readOrgAIConfig();
  if (Result.isError(config)) {
    return config.error;
  }
  const orgAIConfig = config.value;
  if (!orgAIConfig && !hasTanStackInstanceProvider()) {
    return null;
  }
  const authorization = await authorizeHandlerUsage({
    metering: { actionType: "chat", modelTask: "short-text" },
    organizationId: context.organizationId,
    orgAIConfig,
    workspaceId,
    userId: context.userId,
    safeDb: context.safeDb,
  });
  if (Result.isError(authorization)) {
    return authorization.error;
  }
  return await authorization.value.execute(() => null);
};

/**
 * A fill's AI admission: the usage preflight, then the fill inside one
 * admitted action held until its last model call settles. The fill service
 * runs it only for a manifest with AI fields. Inside the tool call's own
 * admission it joins that action rather than drawing another.
 */
const admitTemplateFillAi = ({
  context,
  readOrgAIConfig,
  workspaceId,
  collaborators,
}: {
  context: AuthorizedMcpRequestContext;
  readOrgAIConfig: () => Promise<OrgAIConfigRead>;
  workspaceId: SafeId<"workspace"> | null;
  collaborators: (
    admitted: AdmittedModelAction,
  ) => Promise<AiFillCollaborators>;
}): AiFillAdmission<
  | NonNullable<Awaited<ReturnType<typeof assertTemplateFillUsage>>>
  | HandlerError<403 | 429 | 503>
> => {
  const admitModelAction = createModelActionAdmitter({
    organizationId: context.organizationId,
    userId: context.userId,
    organizationStateDb: context.scopedDb,
    actionKind: "templates.fill",
  });
  return async (fill) =>
    await runAdmittedAiFill({
      admitModelAction,
      preflight: async () =>
        await assertTemplateFillUsage({
          context,
          readOrgAIConfig,
          workspaceId,
        }),
      collaborators,
      fill,
    });
};

const deliverFilledTemplateDocx = async ({
  context,
  templateId,
  filled,
  completionStatus,
  includeText,
}: {
  context: AuthorizedMcpRequestContext;
  templateId: SafeId<"template">;
  filled: FilledTemplateWithText;
  completionStatus: "complete" | "partial";
  includeText: boolean | undefined;
}): Promise<
  | InternalToolErrorResult
  | InternalToolSuccess<
      v.InferInput<(typeof FILL_TEMPLATE_OUTPUT_SCHEMA.options)[0]>
    >
> => {
  const stored = await (
    context.testDependencies?.storeFileDelivery ?? storeFileDelivery
  )({
    bytes: new Uint8Array(filled.file.bytes),
    contentType: DOCX_MIME_TYPE,
    fileName: filled.fileName,
    kind: "delivery",
    organizationId: context.organizationId,
    readSessionAuthority: ownerSyntheticSessionAuthorityReader,
    scopedDb: context.scopedDb,
    signal: context.request?.signal ?? AbortSignal.any([]),
    source: { kind: "background", reason: "MCP template fill" },
    userId: context.userId,
    includeText,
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
      "mcp.handleFillTemplateTool.storeFileDelivery",
    );
  }
  // A DOCX delivered to the agent is the template's use, named by its
  // delivery; a text preview is a draft and is not counted.
  await recordLibraryUsesAfterCommit({
    safeDb: context.safeDb,
    organizationId: context.organizationId,
    userId: context.userId,
    uses: [
      templateUse(
        templateId,
        libraryUseOperationKey("download", stored.value.uploadId),
      ),
    ],
  });
  return toolDataResult(
    projectionPayload(FILL_TEMPLATE_OUTPUT_SCHEMA.options[0], {
      completionStatus,
      templateName: filled.templateName,
      download: stored.value.delivery,
      ...fileDeliveryOutputAliases.filledDocx.project({
        file: stored.value.delivery,
        bytes: filled.file.bytes,
        text: filled.text,
        maxChars: TEMPLATE_FILL_TEXT_MAX_CHARS,
      }),
      unmatchedPlaceholders: filled.unmatchedPlaceholders,
      unusedValues: filled.unusedValues,
      clauseWarnings: filled.clauseWarnings,
      structureErrors: filled.structureErrors,
      aiFieldErrors: filled.aiFieldErrors.map((error) => ({
        field: error.valuePath,
        reason: error.reason,
        message: error.message,
      })),
      decisions: filled.conditionDecisions.map(toFillConditionDecision),
    }),
  );
};

const handleFillTemplateTool: McpToolHandler<
  v.InferInput<typeof FILL_TEMPLATE_OUTPUT_SCHEMA>
> = async (options) => {
  const { args, context } = snapshotOperationInput(options);
  const hasPermission = hasEffectiveAuthority(context, {
    template: ["use"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(fillTemplateArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  // The org's AI config makes AI-fillable / aiAdapt fields behave exactly as
  // they do in the chat tools and web fill routes; a missing config simply
  // leaves those fields unfilled rather than erroring. Read lazily: the fill
  // service asks for it only when the manifest declares an AI field.
  const readOrgAIConfig = deferOrgAIConfig(context);
  // Built only when the manifest declares an AI field, so a deterministic fill
  // opens no metered trace. fill_template is org-scoped (no matter binding),
  // so there is no workspace id to redact tenant ids against.
  const aiCollaborators = async ({
    signal,
    admission,
  }: AdmittedModelAction) => {
    const orgAIConfig = await readConfigPastPreflight(readOrgAIConfig);
    const shared = {
      admission,
      operationSignal: signal,
      orgAIConfig,
      managedAIResidency:
        await (context.testDependencies?.loadManagedAIResidency?.(
          context.organizationId,
        ) ??
          context.scopedDb(
            async (tx) =>
              await loadManagedAIResidency(tx, context.organizationId),
          )),
      organizationId: context.organizationId,
      aiAnalytics: createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId: context.organizationId,
          safeDb: context.safeDb,
          serviceTier: "standard",
          userId: context.userId,
          workspaceId: null,
        },
        feature: "templates.fill",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: admission.modelTier,
        properties: { organization_id: context.organizationId },
        traceId: Bun.randomUUIDv7(),
      }),
      tenantWorkspaceIds: [],
    };
    return {
      generateAiValue: buildAiFieldGenerator(shared),
      decideAiCondition: buildAiConditionDecider(shared),
      adaptAiValue: buildAiOccurrenceAdapter(shared),
    };
  };

  const aiFill = admitTemplateFillAi({
    context,
    readOrgAIConfig,
    workspaceId: null,
    collaborators: aiCollaborators,
  });

  const fillStoredTemplate =
    parsed.output.allow_unused_values === true
      ? (context.testDependencies?.fillStoredTemplateWithText ??
        fillStoredTemplateWithText)
      : (context.testDependencies?.fillStoredTemplateWithTextStrict ??
        fillStoredTemplateWithTextStrict);
  const filled = await fillStoredTemplate({
    templateId: brandPersistedTemplateId(parsed.output.template_id),
    values: parsed.output.values,
    scopedDb: context.scopedDb,
    organizationId: context.organizationId,
    thirdPartyOutboundPermit: context.thirdPartyOutboundPermit,
    requiredFields: "enforce",
    aiFill,
  });
  if ("usageRejection" in filled) {
    return errorResult(filled.usageRejection.message);
  }
  if ("error" in filled) {
    return filled.storedTemplateError === undefined
      ? errorResult(filled.error)
      : templateFailureResult(filled.storedTemplateError);
  }
  if ("requiredFieldsRejection" in filled) {
    return requiredFieldsRejectionResult(filled.requiredFieldsRejection);
  }
  if ("inputRejection" in filled) {
    const preview = filled.inputRejection.keys.slice(0, 10);
    const omitted = filled.inputRejection.keys.length - preview.length;
    const suffix = omitted > 0 ? ` (${omitted} more omitted)` : "";
    return structuredErrorResult({
      code: "validation_error",
      message: `Unused template value keys: ${preview.join(", ")}${suffix}`,
      issues: refusalIssues(
        filled.inputRejection.keys.map((key) => ({
          path: `values.${key}`,
          message: "Value key does not match a template field",
          reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
        })),
      ),
      hint: "Call list_templates with ids and detail 'full' (CLI: template list --ids ID --detail full) and correct the value keys, or set allow_unused_values to true when the extra keys are intentional.",
    });
  }

  // The rendered text reaches the agent only once the fill is recorded (fill
  // row, EXECUTE audit); a recording failure fails the call.
  const recorded = await recordTemplateExecution({
    scopedDb: context.scopedDb,
    recordFill:
      context.testDependencies?.recordTemplateFill ?? recordTemplateFill,
    templateId: brandPersistedTemplateId(parsed.output.template_id),
    organizationId: context.organizationId,
    userId: context.userId,
    format: "docx",
    diagnostics: fillDiagnosticsOf(filled),
    recordAuditEvent: context.recordAuditEvent,
  });
  if (Result.isError(recorded)) {
    return internalFailureResult(
      recorded.error,
      "mcp.handleFillTemplateTool.recorded_error",
    );
  }

  const completion = gateTemplateFillCompletion({
    mode: parsed.output.completion_mode,
    filled,
  });
  if (completion.type === "rejected") {
    return completion.result;
  }

  if (parsed.output.output_mode === "docx") {
    return await deliverFilledTemplateDocx({
      context,
      templateId: brandPersistedTemplateId(parsed.output.template_id),
      filled,
      completionStatus: completion.completionStatus,
      includeText: parsed.output.include_text,
    });
  }

  // The shared preview reader the template preview routes use: it flattens
  // table cells into their own entries, so an agent reading the result sees
  // the same text a human reviewing the preview does.
  const { paragraphs, charCount } = await extractTextForPreview(filled.file);
  const rendered: string[] = [];
  let renderedChars = 0;
  let truncated = false;
  for (const paragraph of paragraphs) {
    const remaining = TEMPLATE_FILL_TEXT_MAX_CHARS - renderedChars;
    if (paragraph.text.length > remaining) {
      // Spend the remaining budget on this paragraph's prefix rather than
      // dropping it whole: one oversized paragraph (or a document that is a
      // single long one) must not render the preview empty.
      if (remaining > 0) {
        rendered.push(paragraph.text.slice(0, remaining));
      }
      truncated = true;
      break;
    }
    rendered.push(paragraph.text);
    renderedChars += paragraph.text.length;
  }

  return toolDataResult(
    projectionPayload(FILL_TEMPLATE_OUTPUT_SCHEMA.options[1], {
      completionStatus: completion.completionStatus,
      templateName: filled.templateName,
      fileName: filled.fileName,
      paragraphs: rendered,
      charCount,
      truncated,
      unmatchedPlaceholders: filled.unmatchedPlaceholders,
      unusedValues: filled.unusedValues,
      clauseWarnings: filled.clauseWarnings,
      structureErrors: filled.structureErrors,
      // Fields whose AI draft failed: they are unfilled in the document above,
      // so an agent must supply them itself rather than treat the fill as done.
      aiFieldErrors: filled.aiFieldErrors.map((error) => ({
        field: error.valuePath,
        reason: error.reason,
        message: error.message,
      })),
      // What each AI-decided condition was settled on: an agent reading the
      // paragraphs cannot tell an excluded block from one the template never
      // carried, nor a decided `false` from a condition nothing could settle.
      decisions: filled.conditionDecisions.map(toFillConditionDecision),
    }),
  );
};

const resolveFilledDocxName = ({
  requested,
  fallback,
}: {
  requested: string | undefined;
  fallback: string;
}): string => {
  const sanitized = sanitizeFilename((requested ?? fallback).trim());
  return DOCX_EXT_RE.test(sanitized) ? sanitized : `${sanitized}.docx`;
};

const validateFilledTemplateDestination = async ({
  action,
  context,
  entityId,
  parentId,
  workspaceId,
}: {
  action: "create_document" | "create_version";
  context: AuthorizedMcpRequestContext;
  entityId?: string | undefined;
  parentId?: string | undefined;
  workspaceId: AuthorizedMcpRequestContext["accessibleWorkspaceIds"][number];
}): Promise<string | null> => {
  if (action === "create_document") {
    const destinationResult = await context.safeDb(async (tx) => {
      // Non-authoritative fast-fail: avoid template rendering, AI metering and
      // fill writes when the workspace is already full. The shared buffer
      // writer retains the authoritative locked check against concurrent creates.
      const entityCount = await tx.$count(
        entities,
        eq(entities.workspaceId, workspaceId),
      );
      if (entityCount >= LIMITS.entitiesCount) {
        return "Entities limit reached";
      }
      if (parentId === undefined) {
        return null;
      }

      const parent = await tx.query.entities.findFirst({
        where: {
          id: { eq: brandPersistedEntityId(parentId) },
          workspaceId: { eq: workspaceId },
        },
        columns: { kind: true },
      });
      if (!parent) {
        return "Parent entity not found in this matter";
      }
      return parent.kind === "folder" ? null : "Parent entity must be a folder";
    });
    if (Result.isError(destinationResult)) {
      throw destinationResult.error;
    }
    return destinationResult.value;
  }

  const entityResult = await context.safeDb((tx) =>
    tx.query.entities.findFirst({
      where: {
        id: {
          eq: brandPersistedEntityId(
            entityId ?? panic("create_version preflight requires document_id"),
          ),
        },
        workspaceId: { eq: workspaceId },
      },
      columns: { currentVersionId: true, readOnly: true },
      with: {
        currentVersion: {
          columns: {},
          with: {
            fields: { columns: { content: true } },
          },
        },
      },
    }),
  );
  if (Result.isError(entityResult)) {
    throw entityResult.error;
  }
  const entity = entityResult.value;
  if (!entity?.currentVersionId || !entity.currentVersion) {
    return "Entity not found";
  }
  if (entity.readOnly) {
    return "Entity is read-only";
  }
  if (
    !entity.currentVersion.fields.some((field) => field.content.type === "file")
  ) {
    return "Entity has no file field";
  }
  return null;
};

const handleSaveFilledTemplateTool: McpToolHandler<
  v.InferInput<typeof SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA>
> = async (options) => {
  const { args, context } = snapshotOperationInput(options);
  const parsed = v.safeParse(saveFilledTemplateArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;

  if (
    (input.action === "create_version" && input.document_id === undefined) ||
    (input.action === "create_document" && input.document_id !== undefined) ||
    (input.action === "create_version" && input.parent_id !== undefined)
  ) {
    let invalidPath = "document_id";
    if (input.action === "create_version" && input.document_id !== undefined) {
      invalidPath = "parent_id";
    }
    return structuredErrorResult({
      code: "validation_error",
      message:
        input.action === "create_version"
          ? "create_version requires document_id and does not accept parent_id"
          : "create_document does not accept document_id",
      issues: [
        {
          path: invalidPath,
          message: "Field is not valid for the selected action",
          reason: AGENT_INPUT_REFUSAL_REASON.conflict,
        },
      ],
    });
  }
  if (Object.values(input.values).some(containsNull)) {
    return structuredErrorResult({
      code: "validation_error",
      message: "values must not contain null values",
      issues: [
        {
          path: "values",
          message: "Null values are not allowed",
          reason: AGENT_INPUT_REFUSAL_REASON.wrongType,
        },
      ],
    });
  }

  const templatePermission = hasEffectiveAuthority(context, {
    template: ["use"],
  });
  const entityPermission = hasEffectiveAuthority(context, {
    entity: [input.action === "create_document" ? "create" : "update"],
  });
  if (!templatePermission || !entityPermission) {
    return errorResult("Forbidden");
  }

  const workspaceId = ensureWorkspaceAccess({
    context,
    workspaceId: input.matter_id,
  });
  if (workspaceId === null) {
    return notFoundResult("Matter not found or not accessible");
  }
  const recordAuditEvent = bindWorkspaceRecorder(context, workspaceId);
  const templateId = brandPersistedTemplateId(input.template_id);

  // Everything the caller sent except the key itself identifies the request,
  // so a rest spread keeps the fingerprint total: a future argument joins it
  // without anyone remembering to, and a key replayed under different
  // arguments (a different completion_mode included) reports a conflict
  // instead of replaying a receipt that answered a different question.
  const { idempotency_key: _idempotencyKey, ...fingerprintedInput } = input;
  const fingerprint =
    context.testDependencies?.fingerprintTemplatePersistenceRequest ??
    fingerprintTemplatePersistenceRequest;
  const requestFingerprint = fingerprint({
    ...fingerprintedInput,
    workspaceId,
  });
  // A receipt stored before an input was renamed was fingerprinted under the
  // earlier name, so a retry of that request is recognised under both.
  const earlierInput = withEarlierInputNames(
    SAVE_FILLED_TEMPLATE_TOOL_DEFINITION.name,
    fingerprintedInput,
  );
  const earlierRequestFingerprints =
    earlierInput === null
      ? []
      : [fingerprint({ ...earlierInput, workspaceId })];
  const claim = await (
    context.testDependencies?.claimTemplatePersistenceRequest ??
    claimTemplatePersistenceRequest
  )({
    safeDb: context.safeDb,
    organizationId: context.organizationId,
    workspaceId,
    userId: context.userId,
    idempotencyKey: input.idempotency_key,
    requestFingerprint,
    earlierRequestFingerprints,
  });
  if (Result.isError(claim)) {
    return internalFailureResult(
      claim.error,
      "mcp.handleSaveFilledTemplateTool.claim_error",
    );
  }
  const claimToken = (():
    | string
    | TypedMcpToolResponse<
        v.InferInput<typeof SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA>
      > => {
    switch (claim.value.status) {
      case "claimed":
        return claim.value.claimToken;
      case "completed":
        return toolDataResult(
          projectionPayload(
            SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA,
            savedFillOutput(claim.value.result),
          ),
        );
      case "conflict":
        return structuredErrorResult({
          code: "validation_error",
          message: "idempotency_key was already used for different input",
          issues: [
            {
              path: "idempotency_key",
              message: "Reuse a key only for the same save operation",
              reason: AGENT_INPUT_REFUSAL_REASON.conflict,
            },
          ],
        });
      case "pending":
        return errorResult(
          "A save with this idempotency_key is still in progress; retry shortly",
        );
      default: {
        claim.value satisfies never;
        return panic(`Unhandled value: ${String(claim.value)}`);
      }
    }
  })();
  if (typeof claimToken !== "string") {
    return claimToken;
  }
  const releaseClaim = async (): Promise<void> => {
    const released = await (
      context.testDependencies?.releaseTemplatePersistenceClaim ??
      releaseTemplatePersistenceClaim
    )({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      userId: context.userId,
      idempotencyKey: input.idempotency_key,
      claimToken,
    });
    if (Result.isError(released)) {
      captureError(
        released.error,
        handlerErrorContext("mcp.releaseClaim.released_error"),
      );
    }
  };

  const activeWorkspaceId = ensureActiveWorkspace({
    context,
    workspaceId: input.matter_id,
  });
  if (typeof activeWorkspaceId !== "string") {
    await releaseClaim();
    return activeWorkspaceId;
  }

  const destinationError = await validateFilledTemplateDestination({
    action: input.action,
    context,
    entityId: input.document_id,
    parentId: input.parent_id,
    workspaceId,
  });
  if (destinationError !== null) {
    await releaseClaim();
    return errorResult(destinationError);
  }

  const readOrgAIConfig = deferOrgAIConfig(context);

  const renderDeadline = AbortSignal.timeout(
    SAVE_FILLED_TEMPLATE_RENDER_TIMEOUT_MS,
  );
  const operationSignal =
    context.request === undefined
      ? renderDeadline
      : AbortSignal.any([context.request.signal, renderDeadline]);
  // Built only when the manifest declares an AI field: the fill service defers
  // this, so a deterministic fill opens no metered trace.
  const aiCollaborators = async ({
    signal,
    admission,
  }: AdmittedModelAction) => {
    const orgAIConfig = await readConfigPastPreflight(readOrgAIConfig);
    const shared = {
      admission,
      orgAIConfig,
      managedAIResidency:
        await (context.testDependencies?.loadManagedAIResidency?.(
          context.organizationId,
        ) ??
          context.scopedDb(
            async (tx) =>
              await loadManagedAIResidency(tx, context.organizationId),
          )),
      organizationId: context.organizationId,
      skillContext: {
        organizationId: context.organizationId,
        safeDb: context.safeDb,
        userId: context.userId,
      },
      aiAnalytics: createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId: context.organizationId,
          safeDb: context.safeDb,
          serviceTier: "standard",
          userId: context.userId,
          workspaceId,
        },
        feature: "templates.fill",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: admission.modelTier,
        properties: { organization_id: context.organizationId },
        traceId: Bun.randomUUIDv7(),
      }),
      operationSignal: AbortSignal.any([operationSignal, signal]),
      tenantWorkspaceIds: [workspaceId],
    };
    return {
      generateAiValue: buildAiFieldGenerator(shared),
      decideAiCondition: buildAiConditionDecider(shared),
      adaptAiValue: buildAiOccurrenceAdapter(shared),
    };
  };
  const filledResult = await Result.tryPromise(
    async () =>
      await withTimeout(
        async () =>
          await (
            context.testDependencies?.fillStoredTemplateDocx ??
            fillStoredTemplateDocx
          )({
            templateId,
            values: input.values,
            scopedDb: context.scopedDb,
            organizationId: context.organizationId,
            thirdPartyOutboundPermit: context.thirdPartyOutboundPermit,
            workspaceId,
            requiredFields: "enforce",
            aiFill: admitTemplateFillAi({
              context,
              readOrgAIConfig,
              workspaceId,
              collaborators: aiCollaborators,
            }),
          }),
        {
          label: "save filled template render",
          timeoutMs: SAVE_FILLED_TEMPLATE_RENDER_TIMEOUT_MS,
        },
      ),
  );
  if (Result.isError(filledResult)) {
    await releaseClaim();
    return internalFailureResult(
      filledResult.error,
      "mcp.handleSaveFilledTemplateTool.filledResult_error",
    );
  }
  const filled = filledResult.value;
  if ("usageRejection" in filled) {
    await releaseClaim();
    return errorResult(filled.usageRejection.message);
  }
  if ("error" in filled) {
    await releaseClaim();
    return filled.storedTemplateError === undefined
      ? errorResult(filled.error)
      : templateFailureResult(filled.storedTemplateError);
  }
  if ("requiredFieldsRejection" in filled) {
    await releaseClaim();
    return requiredFieldsRejectionResult(filled.requiredFieldsRejection);
  }
  // A live `{{ placeholder }}` or an undecided AI condition is rejected before
  // the document reaches the matter, not reported afterwards: this tool
  // persists, so it cannot be laxer than the transient fill_template.
  const completion = gateTemplateFillCompletion({
    mode: input.completion_mode,
    filled,
  });
  if (completion.type === "rejected") {
    await releaseClaim();
    return completion.result;
  }
  // Never cross the non-idempotent persistence boundary after either the
  // caller disconnects or the server-owned render deadline expires, even if
  // the abandoned fill operation settles later.
  if (operationSignal.aborted) {
    await releaseClaim();
    return errorResult("Request cancelled before document persistence");
  }

  const diagnostics = fillDiagnosticsOf(filled);
  const receiptDiagnostics = {
    completionStatus: completion.completionStatus,
    ...persistedFillDiagnostics(diagnostics),
  };
  const fileName = resolveFilledDocxName({
    requested: input.name,
    fallback: filled.fileName,
  });
  const recordPersistedFill = async (
    tx: Transaction,
    result: TemplatePersistenceResult,
  ): Promise<void> => {
    await (context.testDependencies?.recordTemplateFill ?? recordTemplateFill)({
      tx,
      templateId,
      organizationId: context.organizationId,
      userId: context.userId,
      format: "docx",
      diagnostics,
      workspaceId,
      entityId: result.entityId,
      entityVersionId: result.entityVersionId,
      recordAuditEvent,
    });
    await (
      context.testDependencies?.recordTemplatePersistenceReceipt ??
      recordTemplatePersistenceReceipt
    )({
      tx,
      organizationId: context.organizationId,
      workspaceId,
      userId: context.userId,
      idempotencyKey: input.idempotency_key,
      requestFingerprint,
      claimToken,
      result,
    });
    // The written version names the operation, so a replay under the same
    // idempotency key, which returns the stored receipt, counts nothing new.
    await recordLibraryUses({
      tx,
      organizationId: context.organizationId,
      userId: context.userId,
      uses: [
        templateUse(
          templateId,
          libraryUseOperationKey("entity-version", result.entityVersionId),
        ),
      ],
    });
  };
  const persistence = await Result.tryPromise({
    try: async (): Promise<
      | { status: "ok"; value: TemplatePersistenceResult }
      | { status: "error"; message: string }
    > => {
      if (input.action === "create_document") {
        let result: TemplatePersistenceResult | undefined;
        const created = await (
          context.testDependencies?.persistFilledTemplateDocument ??
          persistFilledTemplateDocument
        )({
          authority: CALLER_AUTHORIZED,
          scopedDb: context.scopedDb,
          organizationId: context.organizationId,
          workspaceId,
          userId: context.userId,
          recordAuditEvent,
          buffer: filled.file.bytes,
          fileName,
          mimeType: DOCX_MIME_TYPE,
          encryption: serverBuiltFileEncryption(),
          parentId:
            input.parent_id === undefined
              ? undefined
              : brandPersistedEntityId(input.parent_id),
          afterCreate: async (tx, persisted) => {
            result = {
              action: "create_document",
              entityId: persisted.entityId,
              entityVersionId: persisted.entityVersionId,
              fileName: persisted.fileName,
              ...receiptDiagnostics,
            };
            await recordPersistedFill(tx, result);
          },
        });
        return Result.isError(created)
          ? { status: "error", message: created.error.message }
          : {
              status: "ok",
              value:
                result ??
                panic("Document persisted without an idempotency receipt"),
            };
      }
      const entityId = brandPersistedEntityId(
        input.document_id ??
          panic("create_version reached without an document_id"),
      );
      let result: TemplatePersistenceResult | undefined;
      const created = await (
        context.testDependencies?.persistFilledTemplateVersion ??
        persistFilledTemplateVersion
      )({
        authority: CALLER_AUTHORIZED,
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        workspaceId,
        entityId,
        userId: context.userId,
        recordAuditEvent,
        buffer: filled.file.bytes,
        fileName,
        mimeType: DOCX_MIME_TYPE,
        encryption: serverBuiltFileEncryption(),
        source: null,
        writePolicy: { type: "replace-current-file" },
        afterWrite: async (tx, persisted) => {
          result = {
            action: "create_version",
            entityId,
            entityVersionId: persisted.entityVersionId,
            fileName: persisted.fileName,
            ...receiptDiagnostics,
            versionNumber: persisted.versionNumber,
          };
          await recordPersistedFill(tx, result);
        },
      });
      return Result.isError(created)
        ? { status: "error", message: created.error.message }
        : {
            status: "ok",
            value:
              result ??
              panic("Version persisted without an idempotency receipt"),
          };
    },
    catch: (cause) => cause,
  });
  if (Result.isError(persistence)) {
    await releaseClaim();
    return internalFailureResult(
      persistence.error,
      "mcp.handleSaveFilledTemplateTool.persistence_error",
    );
  }
  if (persistence.value.status === "error") {
    await releaseClaim();
    return errorResult(persistence.value.message);
  }
  return toolDataResult(
    projectionPayload(
      SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA,
      savedFillOutput(persistence.value.value),
    ),
  );
};

/**
 * What to tell the caller for each structural DOCX failure on the base64 path.
 *
 * `unreadable-archive` is the failure a model-driven client actually hits on
 * this path: a client whose host cannot supply a file reference emits the whole
 * archive as base64 token by token, and a payload that drifted by one character
 * decodes to bytes that are no longer a readable ZIP. The generic "make sure it
 * is a valid .docx" advice invites the agent to shrink the file until it fits,
 * which destroys the document, so name the real cause instead.
 *
 * Total over the failure union: a new structural check has to decide what the
 * caller should do about it.
 */
const DOCX_BASE64_FAILURE_HINT = {
  "unreadable-archive":
    "The base64 does not decode to the original archive. Do not retype or " +
    "truncate the file, and do not strip parts out of it (styles.xml, " +
    "numbering.xml, theme1.xml, settings.xml, rsids) to make it smaller: " +
    "that destroys the document's formatting and still leaves an unreadable " +
    "archive. Re-encode the original .docx bytes verbatim, or have the file " +
    "attached through the host's file transport instead of inlining it.",
  "archive-limit-exceeded":
    "The archive opened, but it is outside the bounds stella will unpack " +
    "(entry count or decompressed size). Re-sending the same bytes will not " +
    "change that. Ask the user for a smaller .docx rather than repackaging " +
    "this one.",
  "missing-document-xml":
    "The archive decoded but has no 'word/document.xml'. Send the original " +
    ".docx unmodified; do not rebuild or repackage it.",
  "malformed-document-xml":
    "The archive decoded but 'word/document.xml' is not well-formed XML. " +
    "Send the original .docx unmodified; do not edit its XML by hand.",
} as const satisfies Record<DocxValidationFailure, string>;

/**
 * What to tell the caller for each structural DOCX failure on the host-file
 * path. The bytes were never retyped here, so the archive is broken at the
 * source: point at the attachment, not at the encoding.
 */
const DOCX_FILE_FAILURE_HINT = {
  "unreadable-archive":
    "The attached file is not a readable .docx archive. Attach the original " +
    "document rather than a renamed or re-exported copy.",
  "archive-limit-exceeded":
    "The attached archive exceeds the entry-count or decompressed-size limit. " +
    "Ask the user for a smaller .docx; reattaching the same file will not help.",
  "missing-document-xml":
    "The attached archive has no 'word/document.xml'. Attach the original " +
    ".docx unmodified; do not rebuild or repackage it.",
  "malformed-document-xml":
    "The attached archive's 'word/document.xml' is not well-formed XML. " +
    "Attach the original .docx unmodified.",
} as const satisfies Record<DocxValidationFailure, string>;

/** How the caller supplied the DOCX bytes for the create branch. */
type TemplateDocxSource =
  | { type: "base64"; docxBase64: string }
  | { type: "file"; file: v.InferOutput<typeof OPENAI_FILE_REFERENCE_SCHEMA> };

/** The input field each source's validation issues point back at. */
const DOCX_SOURCE_ISSUE_PATH = {
  base64: "docx_base64",
  file: "file",
} as const satisfies Record<TemplateDocxSource["type"], string>;

const DOCX_SOURCE_FAILURE_HINT = {
  base64: DOCX_BASE64_FAILURE_HINT,
  file: DOCX_FILE_FAILURE_HINT,
} as const satisfies Record<
  TemplateDocxSource["type"],
  Record<DocxValidationFailure, string>
>;

const HOST_FILE_DOWNLOAD_TIMEOUT_MS = 60_000;

type ResolvedTemplateDocx =
  | { status: "ok"; buffer: Buffer }
  | { status: "error"; result: InternalToolErrorResult };

const decodeBase64Docx = (docxBase64: string): ResolvedTemplateDocx => {
  const buffer = Buffer.from(docxBase64, "base64");
  // base64 silently drops invalid characters; an empty decode means the input
  // was not valid base64 at all.
  if (buffer.byteLength === 0) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: "Invalid input: docx_base64 is not valid base64",
        issues: [
          {
            path: "docx_base64",
            message: "docx_base64 is not valid base64",
            reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
          },
        ],
        hint: "Base64-encode the raw DOCX bytes and pass the result as 'docx_base64'.",
      }),
    };
  }
  return { status: "ok", buffer };
};

/**
 * Pull the bytes behind a host file reference. The same SSRF-vetted outbound
 * fetch and byte ceiling `upload_document_version` uses: the reference is
 * caller-supplied, so the URL is resolved and pinned before any connection and
 * the body is cut off at the document size limit.
 */
const downloadHostFileDocx = async ({
  context,
  file,
}: {
  context: AuthorizedMcpRequestContext;
  file: v.InferOutput<typeof OPENAI_FILE_REFERENCE_SCHEMA>;
}): Promise<ResolvedTemplateDocx> => {
  const permit = context.thirdPartyOutboundPermit;
  if (permit === undefined) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "permission_denied",
        message:
          "This tool reaches a third-party service and runs only as a direct tool call",
        hint: "Call the tool directly instead of from a script.",
      }),
    };
  }

  const downloaded = await (
    context.testDependencies?.safeOutboundFetchBytes ?? safeOutboundFetchBytes
  )({
    maxBytes: FILE_SIZE_LIMIT_BYTES.document,
    permit,
    timeoutMs: HOST_FILE_DOWNLOAD_TIMEOUT_MS,
    url: file.download_url,
  });
  if (Result.isError(downloaded) || !downloaded.value.ok) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: "The attached file could not be downloaded",
        issues: [
          {
            path: "file",
            message: "The attached file could not be downloaded",
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
        hint:
          `Attach a .docx no larger than ${MAX_DOCX_MEGABYTES} MB and retry ` +
          "before its temporary download URL expires.",
      }),
    };
  }
  if (downloaded.value.body.byteLength === 0) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: "The attached file is empty",
        issues: [
          {
            path: "file",
            message: "The attached file is empty",
            reason: AGENT_INPUT_REFUSAL_REASON.outOfRange,
          },
        ],
      }),
    };
  }
  return { status: "ok", buffer: Buffer.from(downloaded.value.body) };
};

const resolveTemplateDocx = async ({
  context,
  source,
}: {
  context: AuthorizedMcpRequestContext;
  source: TemplateDocxSource;
}): Promise<ResolvedTemplateDocx> => {
  switch (source.type) {
    case "base64":
      return decodeBase64Docx(source.docxBase64);
    case "file":
      return await downloadHostFileDocx({ context, file: source.file });
    default: {
      source satisfies never;
      return panic(`Unhandled template DOCX source: ${String(source)}`);
    }
  }
};

/** The validated, scanned DOCX a create or upsert call carries, or the
 *  failure that stopped it from being read. */
type CreateTemplateDocx =
  | { status: "ok"; file: ScannedFile }
  | { status: "error"; result: InternalToolErrorResult };

const readCreateTemplateDocx = async ({
  context,
  source,
}: {
  context: AuthorizedMcpRequestContext;
  source: TemplateDocxSource;
}): Promise<CreateTemplateDocx> => {
  const resolved = await resolveTemplateDocx({ context, source });
  if (resolved.status === "error") {
    return resolved;
  }
  const { buffer } = resolved;
  const issuePath = DOCX_SOURCE_ISSUE_PATH[source.type];

  if (buffer.byteLength > FILE_SIZE_LIMIT_BYTES.document) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: "DOCX exceeds the maximum allowed size",
        issues: [
          {
            path: issuePath,
            message: "DOCX exceeds the maximum allowed size",
            reason: AGENT_INPUT_REFUSAL_REASON.tooLong,
          },
        ],
        hint: `Upload a DOCX no larger than ${FILE_SIZE_LIMIT_BYTES.document} bytes.`,
      }),
    };
  }

  const validation = await validateDocxBuffer(buffer);
  if (!validation.valid) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: `Invalid DOCX file: ${validation.error}`,
        issues: [
          {
            path: issuePath,
            message: validation.error,
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
        hint: DOCX_SOURCE_FAILURE_HINT[source.type][validation.reason],
      }),
    };
  }

  // Scanned before anything parses or stores it, like every other upload.
  const scanned = await scanUpload({
    bytes: buffer,
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: "template.docx",
  });
  if (Result.isError(scanned)) {
    const scanError = scanned.error;
    observeScanFailures(scanError);
    if (!FileScanRejectedError.is(scanError)) {
      return {
        status: "error",
        result: structuredErrorResult({
          code: "internal_error",
          message: "The DOCX could not be scanned",
          hint: "Retry the call; if it repeats, try again later.",
          retryable: true,
        }),
      };
    }
    const { rejection } = scanError;
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: rejection.message,
        hint: rejection.hint,
        issues: refusalIssues(
          rejection.issues.map(({ code, message }) => ({
            path: issuePath,
            message: `${code}: ${message}`,
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          })),
        ),
      }),
    };
  }
  return { status: "ok", file: scanned.value };
};

/**
 * How the caller supplied the DOCX, or that they supplied none (which is only
 * legal for a rename). A host reference wins over inline bytes when both are
 * present: the host transported the file, while the base64 was typed by the
 * caller. The inline bytes are then never decoded.
 */
const createTemplateDocxSource = (input: {
  docx_base64?: string | undefined;
  file?: v.InferOutput<typeof OPENAI_FILE_REFERENCE_SCHEMA> | undefined;
}): TemplateDocxSource | null => {
  if (input.file !== undefined) {
    return { type: "file", file: input.file };
  }
  if (input.docx_base64 !== undefined) {
    return { type: "base64", docxBase64: input.docx_base64 };
  }
  return null;
};

/**
 * `create_template` with a `template_id`: publish the document as the
 * template's next version, rename it, or both. The bytes go to S3 through
 * `writeStoredTemplate`, which owns that write and keeps it outside the
 * transaction.
 */
const upsertStoredTemplate = async ({
  file,
  context,
  name,
  templateId,
}: {
  file: ScannedFile | null;
  context: AuthorizedMcpRequestContext;
  name: string | undefined;
  templateId: SafeId<"template">;
}): Promise<InternalToolErrorResult | { fieldCount: number }> => {
  if (file === null) {
    const renamed = await Result.gen(() =>
      (context.testDependencies?.renameStoredTemplate ?? renameStoredTemplate)({
        safeDb: context.safeDb,
        organizationId: context.organizationId,
        templateId,
        name: name ?? panic("rename branch reached without a name"),
        editorId: context.userId,
        recordAuditEvent: context.recordAuditEvent,
      }),
    );
    return Result.isError(renamed)
      ? internalFailureResult(
          renamed.error,
          "mcp.upsertStoredTemplate.renamed_error",
        )
      : { fieldCount: renamed.value.fieldCount };
  }

  const written = await Result.gen(() =>
    (context.testDependencies?.writeStoredTemplate ?? writeStoredTemplate)({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      templateId,
      mode: { type: "new-version" },
      editorId: context.userId,
      ...(name === undefined ? {} : { metadata: { name } }),
      recordAuditEvent: context.recordAuditEvent,
      // The new document decides everything: the fields it carries are the
      // ones its markers declare.
      prepare: () => Result.ok({ file }),
    }),
  );
  return Result.isError(written)
    ? internalFailureResult(
        written.error,
        "mcp.upsertStoredTemplate.written_error",
      )
    : { fieldCount: written.value.row.fieldCount };
};

/**
 * `create_template`: a new template from an uploaded DOCX, a new version of an
 * existing one, or a rename. The response is the describe payload the template
 * now serves, so the agent reads the discovered fields, arrays and warnings
 * from the same producer `list_templates` uses.
 */
const handleCreateTemplateTool: TypedMcpToolHandler<
  v.InferInput<typeof CREATE_TEMPLATE_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    CREATE_TEMPLATE_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const input = parsed.output;
  // Creating a template and publishing over one the organization already has
  // are different permissions, and the tool checks the one the call needs.
  const hasPermission = hasEffectiveAuthority(context, {
    template: [input.template_id === undefined ? "create" : "update"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const source = createTemplateDocxSource(input);
  let file: ScannedFile | null = null;
  if (source !== null) {
    const read = await readCreateTemplateDocx({ context, source });
    if (read.status === "error") {
      return read.result;
    }
    file = read.file;
  }
  // Reported with the template rather than refused, so a caller that sent
  // both learns which document was stored without losing the call.
  const sourceWarnings =
    source?.type === "file" && input.docx_base64 !== undefined
      ? [inlineBytesIgnoredWarning()]
      : [];

  if (input.template_id !== undefined) {
    const templateId = brandPersistedTemplateId(input.template_id);
    const upserted = await upsertStoredTemplate({
      file,
      context,
      name: input.name,
      templateId,
    });
    if (isToolErrorResult(upserted)) {
      return upserted;
    }
    const described = await describeTemplateForAgent({ context, templateId });
    if (isToolErrorResult(described)) {
      return described;
    }
    return toolDataResult(
      projectionPayload(CREATE_TEMPLATE_PROJECTION, {
        templateId,
        fieldCount: upserted.fieldCount,
        ...described,
        warnings: [...sourceWarnings, ...described.warnings],
      }),
    );
  }

  // The schema guarantees both on this branch: a create carries a name and a
  // document, and only an upsert may omit either.
  const name = input.name ?? panic("create branch reached without a name");
  const created = await Result.gen(() =>
    (context.testDependencies?.createStoredTemplate ?? createStoredTemplate)({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      userId: context.userId,
      file: file ?? panic("create branch reached without a DOCX"),
      name,
      fileName: `${name}.docx`,
      recordAuditEvent: context.recordAuditEvent,
    }),
  );
  if (Result.isError(created)) {
    return internalFailureResult(
      created.error,
      "mcp.handleCreateTemplateTool.created_error",
    );
  }

  const described = await describeTemplateForAgent({
    context,
    templateId: created.value.id,
  });
  if (isToolErrorResult(described)) {
    // The template exists: only reading it back failed. Returning the create
    // error bare would leave the caller with no id, and a retry would create a
    // second template, so the id and the way to reach it travel with the
    // failure.
    return structuredErrorResult({
      code: "internal_error",
      message: `Template ${created.value.id} was created, but reading its fields back failed`,
      hint: `Do not create it again. Read it with list_templates, ids ['${created.value.id}'] and detail "full", then configure its fields.`,
      retryable: true,
    });
  }

  return toolDataResult(
    projectionPayload(CREATE_TEMPLATE_PROJECTION, {
      templateId: created.value.id,
      fieldCount: created.value.fieldCount,
      ...described,
      warnings: [...sourceWarnings, ...described.warnings],
    }),
  );
};

/** The describe payload both `create_template` and `configure_template_fields`
 *  hand back, read through the same producer `list_templates` detail mode
 *  uses so the three surfaces cannot drift. */
const describeTemplateForAgent = async ({
  context,
  templateId,
}: {
  context: AuthorizedMcpRequestContext;
  templateId: SafeId<"template">;
}): Promise<InternalToolErrorResult | TemplateDetailPayload> => {
  const described = await (
    context.testDependencies?.describeStoredTemplate ?? describeStoredTemplate
  )({
    templateId,
    organizationId: context.organizationId,
    scopedDb: context.scopedDb,
  });
  if ("error" in described) {
    return described.storedTemplateError === undefined
      ? errorResult(described.error)
      : templateFailureResult(described.storedTemplateError);
  }
  const payload = toTemplateDetailPayload(templateId, described);
  return projectionPayload(TEMPLATE_DESCRIBE_PROJECTION, payload);
};

/** `configure_template_fields`: overlay field configuration onto an existing
 *  template. The stored document bytes keep their markers; only the
 *  manifest changes. */
/**
 * The position of the `fields` entry a validation issue belongs to, or null
 * when the issue is about the request rather than one entry. `fields.2.path`
 * belongs to entry 2; `template_id` and a `fields` that is not an array
 * belong to the request.
 */
const entryIndexOfIssue = (issue: v.BaseIssue<unknown>): number | null => {
  const path = issue.path;
  // An issue with no path at all is about the request, not about one entry.
  if (path === undefined) {
    return null;
  }
  const [root, position] = path;
  if (root.key !== "fields" || position === undefined) {
    return null;
  }
  return typeof position.key === "number" ? position.key : null;
};

type TemplateFieldProperty = keyof v.InferInput<
  typeof templateFieldInputSchema
>;

/**
 * The properties that decide WHO fills a field. Dropping one would silently
 * turn a derived field into a question for the person filling, so an entry
 * that gets one wrong is reported whole and applied not at all. Typed against
 * the entry's own keys, so renaming one is a compile error here.
 */
const DECISION_PROPERTIES = [
  "source",
] as const satisfies readonly TemplateFieldProperty[];

/** Every property the entry schema declares, so an undeclared key is reported
 *  as one rather than as a value the schema rejected. */
const DECLARED_ENTRY_PROPERTIES: ReadonlySet<string> = new Set(
  Object.keys(templateFieldInputSchema.entries),
);

/** What to do with an entry the schema refused: drop the one property the
 *  issue is about — named by its key path from the entry down — and keep the
 *  rest, or reject the entry whole. */
type EntryRepair =
  | { type: "drop-property"; path: readonly string[]; message: string }
  | { type: "reject-entry" };

const ENTRY_REJECTED: EntryRepair = { type: "reject-entry" };

const isUnknownArray = (value: unknown): value is readonly unknown[] =>
  Array.isArray(value);

const isEntryRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The keys, from the entry down, of the smallest value an issue can cost.
 * The walk follows the issue's own path as far as the entry can be rebuilt
 * without it: through plain objects, while each key is a string the value
 * carries. It stops at the nearest object property when the path turns into
 * an array element or into something that is not an object, because removing
 * one item out of a list the caller sent would silently renumber the rest.
 */
const droppablePath = (
  issue: v.BaseIssue<unknown>,
  entry: unknown,
): string[] => {
  const keys: string[] = [];
  let value = entry;
  for (const segment of arrayOrEmpty(issue.path).slice(2)) {
    if (
      typeof segment.key !== "string" ||
      !isEntryRecord(value) ||
      !Object.hasOwn(value, segment.key)
    ) {
      break;
    }
    keys.push(segment.key);
    value = value[segment.key];
  }
  return keys;
};

/**
 * How one issue is answered. A property costs itself: a strict-schema client
 * fills every property it can see, so a key this surface retired, a caller
 * misspelled, or a constraint it wrote as a placeholder must cost that key
 * and not the field it configures — and not its siblings either, so a refused
 * `validation.max_items` leaves the `validation.pattern` beside it standing.
 * The issue names the key it cost, so a misspelled `lable` does not vanish
 * silently.
 *
 * The entry as a whole goes only when it cannot be read: an unusable `path`,
 * a shape that is not an entry, or a property that decides WHO fills the
 * field — dropping that would silently turn a derived field into a question
 * for the person filling.
 */
const fieldEntryJsonSchema = (): Record<string, unknown> => {
  const def = TEMPLATE_TOOL_DEFINITIONS.find(
    (tool) => tool.name === "configure_template_fields",
  );
  const fieldsProp = def?.inputSchema.properties?.["fields"];
  return isRecord(fieldsProp) && isRecord(fieldsProp["items"])
    ? fieldsProp["items"]
    : {};
};

const wordFieldEntryIssue = (issue: v.BaseIssue<unknown>): string => {
  const worded = wordSchemaRefusal(
    fieldEntryJsonSchema(),
    extractValibotIssues([issue]),
  );
  return worded.issues[0].message;
};

const repairForIssue = (
  issue: v.BaseIssue<unknown>,
  entry: unknown,
): EntryRepair => {
  const path = droppablePath(issue, entry);
  const property = path.at(0);
  if (property === undefined || property === "path") {
    return ENTRY_REJECTED;
  }
  if (!DECLARED_ENTRY_PROPERTIES.has(property)) {
    return {
      type: "drop-property",
      path: [property],
      message: `\`${property}\` is not a property of a field entry.`,
    };
  }
  return DECISION_PROPERTIES.some((decision) => decision === property)
    ? ENTRY_REJECTED
    : {
        type: "drop-property",
        path,
        message: `\`${path.at(-1) ?? property}\` was dropped: ${wordFieldEntryIssue(issue)}`,
      };
};

/** One entry with the value at `path` removed, rebuilding the objects above
 *  it. `null` when the path is not there to remove. */
const withoutPath = (
  entry: unknown,
  path: readonly string[],
): Record<string, unknown> | null => {
  const [head, ...rest] = path;
  if (
    head === undefined ||
    !isEntryRecord(entry) ||
    !Object.hasOwn(entry, head)
  ) {
    return null;
  }
  if (rest.length === 0) {
    const { [head]: _dropped, ...remaining } = entry;
    return remaining;
  }
  const inner = withoutPath(entry[head], rest);
  return inner === null ? null : { ...entry, [head]: inner };
};

/**
 * The one `source` shape that is read before the entry is parsed at all: a
 * condition on the field's own value.
 *
 * `{ "type": "condition", "expression": "expenses_reimbursed" }` on
 * `expenses_reimbursed` says "ask this when the answer is yes", which no one
 * can ever answer. The entry means the plain question, so the condition is
 * dropped and the rest of the entry applies — a decision property normally
 * costs the whole entry, and this one is not a decision, it is a shape with
 * no meaning. `null` when the entry is not that shape.
 */
const withoutCircularCondition = (
  entry: unknown,
): Record<string, unknown> | null => {
  if (!isEntryRecord(entry)) {
    return null;
  }
  const { path, source } = entry;
  if (
    typeof path !== "string" ||
    !isEntryRecord(source) ||
    source["type"] !== "condition"
  ) {
    return null;
  }
  const expression = source["expression"];
  return typeof expression === "string" &&
    conditionReferencesOnlySelf(path, expression)
    ? withoutPath(entry, ["source"])
    : null;
};

export type ConfigureEntries =
  | {
      type: "rejected";
      result: InternalToolErrorResult | InternalToolUnwordedValidationResult;
    }
  | {
      type: "parsed";
      templateId: string;
      fields: FieldMeta[];
      /** Where each applied entry sat in the `fields` array the caller sent,
       *  in the order the entries were applied. The service that validates
       *  them against the document counts positions in THIS list, so its
       *  issues are translated back through it. */
      applied: number[];
      /** Indices, into the `fields` array the caller sent, of the entries the
       *  schema refused, with what to do about each. */
      issues: FieldConfigurationIssue[];
      /** The condition each applied entry states it sits under, by the
       *  position it was sent at. The document decides a condition, so an
       *  entry stating another one is not applied. */
      conditions: StatedCondition[];
    };

type StatedCondition = {
  position: number;
  path: string;
  visibleWhen: string | null;
};

/**
 * Read the request one property at a time. The schema is the tool's own,
 * applied to a `fields` array that is repaired between attempts: a value it
 * refuses — an invalid constraint, or a key the entry does not declare — is
 * dropped from its entry at the exact key the issue names, and reported on
 * its own; only an entry whose `path` (or whose shape as a whole) is
 * unreadable drops out. A caller that got one property wrong still configures
 * everything else it sent, including the rest of that entry and the siblings
 * of the key that went. Anything the schema objects to outside `fields` is
 * about the request, and fails it.
 *
 * The loop terminates: every pass either removes one key from an entry or
 * drops an entry, and an entry carries finitely many keys.
 */
export const parseConfigureEntries = (
  args: Record<string, unknown>,
): ConfigureEntries => {
  const schema = CONFIGURE_TEMPLATE_FIELDS_TOOL_DEFINITION.inputSchemaSource;
  const sentFields: unknown = args["fields"];
  const sent: unknown[] | null = isUnknownArray(sentFields)
    ? [...sentFields]
    : null;
  const issues: FieldConfigurationIssue[] = [];
  // An entry that states one key under both its names with two values is
  // refused whole before any key is dropped: dropping the name the schema
  // does not declare would apply the other value as if it were the meant one.
  const disputed = new Set<number>();
  if (sent !== null) {
    for (let position = 0; position < sent.length; position += 1) {
      const entry = sent[position];
      const conflict = mcpItemAliasConflict(
        CONFIGURE_TEMPLATE_FIELDS_TOOL_DEFINITION.name,
        entry,
      );
      if (conflict === undefined) {
        continue;
      }
      disputed.add(position);
      issues.push({
        path: fieldConfigurationIssuePath(position, conflict.old),
        index: position,
        message: mcpAliasConflictMessage(conflict),
        hint: `Send the entry again with \`${conflict.new}\` only; the other entries were applied.`,
      });
    }
    for (let position = 0; position < sent.length; position += 1) {
      if (disputed.has(position)) {
        continue;
      }
      const entry = sent[position];
      const dropped = withoutCircularCondition(entry);
      if (dropped === null) {
        continue;
      }
      sent[position] = dropped;
      issues.push({
        path: fieldConfigurationIssuePath(position, "source"),
        index: position,
        message:
          "`source` was dropped: a condition that reads only the field's own " +
          "value cannot decide whether to ask for it.",
        hint: `The rest of the entry was applied and the field stays a question the person answers. A condition names the OTHER field it depends on; see ${TEMPLATE_FIELD_REFERENCE_URI}.`,
      });
    }
  }
  let positions =
    sent === null
      ? []
      : sent
          .map((_entry, index) => index)
          .filter((position) => !disputed.has(position));
  for (;;) {
    const candidate =
      sent === null
        ? args
        : { ...args, fields: positions.map((position) => sent[position]) };
    const parsed = v.safeParse(schema, candidate);
    if (parsed.success) {
      const applied = positions;
      return {
        type: "parsed",
        templateId: parsed.output.template_id,
        fields: parsed.output.fields.map(toFieldMetaToolInput),
        applied,
        issues,
        conditions: parsed.output.fields.flatMap((field, local) =>
          field.visible_when === undefined
            ? []
            : [
                {
                  position:
                    applied[local] ??
                    panic(`parsed entry ${String(local)} has no position`),
                  path: field.path,
                  visibleWhen: field.visible_when,
                },
              ],
        ),
      };
    }
    const rejected = new Set<number>();
    const repaired = new Set<number>();
    for (const issue of parsed.issues) {
      const local = entryIndexOfIssue(issue);
      if (local === null || sent === null) {
        return {
          type: "rejected",
          result: validationErrorResult(parsed.issues),
        };
      }
      const position =
        positions[local] ??
        panic(`entry issue names position ${String(local)}`);
      if (rejected.has(position) || repaired.has(position)) {
        continue;
      }
      const repair = repairForIssue(issue, sent[position]);
      const without =
        repair.type === "reject-entry"
          ? null
          : withoutPath(sent[position], repair.path);
      if (repair.type === "drop-property" && without !== null) {
        repaired.add(position);
        sent[position] = without;
        issues.push({
          path: fieldConfigurationIssuePath(position, repair.path.join(".")),
          index: position,
          message: repair.message,
          hint: `The rest of the entry was applied. Check that property against ${TEMPLATE_FIELD_REFERENCE_URI} and send it again if the field needs it.`,
        });
        continue;
      }
      rejected.add(position);
      issues.push({
        path: fieldConfigurationIssuePath(position),
        index: position,
        message: wordFieldEntryIssue(issue),
        hint: `Fix this entry against ${TEMPLATE_FIELD_REFERENCE_URI} and send it again; the other entries were applied.`,
      });
    }
    positions = positions.filter((position) => !rejected.has(position));
  }
};

/**
 * The entries that state a condition other than the one the document puts
 * their field under. A condition is the `{% if %}` around a marker, so an
 * entry cannot change it: an entry stating the document's condition (or
 * `null` for a field under none) is read as it stands, and any other is
 * reported and not applied.
 */
const conditionsTheDocumentDoesNotState = async ({
  context,
  templateId,
  conditions,
}: {
  context: AuthorizedMcpRequestContext;
  templateId: SafeId<"template">;
  conditions: readonly StatedCondition[];
}): Promise<InternalToolErrorResult | FieldConfigurationIssue[]> => {
  if (conditions.length === 0) {
    return [];
  }
  const described = await describeTemplateForAgent({ context, templateId });
  if (isToolErrorResult(described)) {
    return described;
  }
  const documented = new Map(
    described.fields.map((field) => [field.path, field.visible_when]),
  );
  return conditions.flatMap(({ position, path, visibleWhen }) => {
    const condition = documented.get(path);
    // A path the description does not list (a mistyped one, a loop item's)
    // is the configuration's to report, so its condition is not compared.
    return condition === undefined || visibleWhen === condition
      ? []
      : [
          {
            path: fieldConfigurationIssuePath(position, "visible_when"),
            index: position,
            message:
              condition === null
                ? "The entry was not applied: the document puts this field under no condition."
                : `The entry was not applied: the document puts this field under \`${condition}\`.`,
            hint: "A field's condition is the `{% if %}` around its marker: edit it in the template document. To configure the rest of the entry, send the described condition.",
          },
        ];
  });
};

const handleConfigureTemplateFieldsTool: TypedMcpToolHandler<
  v.InferInput<typeof CONFIGURE_TEMPLATE_FIELDS_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(context, {
    template: ["update"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const parsed = parseConfigureEntries(args);
  if (parsed.type === "rejected") {
    return parsed.result;
  }
  const templateId = brandPersistedTemplateId(parsed.templateId);
  const conditionIssues = await conditionsTheDocumentDoesNotState({
    context,
    templateId,
    conditions: parsed.conditions,
  });
  if (!Array.isArray(conditionIssues)) {
    return conditionIssues;
  }
  const notApplied = new Set(conditionIssues.map(({ index }) => index));
  const kept = parsed.applied.flatMap((position, local) =>
    notApplied.has(position) ? [] : [local],
  );
  const applied = kept.map(
    (local) => parsed.applied[local] ?? panic("kept entry has no position"),
  );
  const fields = kept.map(
    (local) => parsed.fields[local] ?? panic("kept entry has no field"),
  );

  const configured = await Result.gen(() =>
    (
      context.testDependencies?.configureTemplateFields ??
      configureTemplateFields
    )({
      safeDb: context.safeDb,
      organizationId: context.organizationId,
      templateId,
      fields,
      editorId: context.userId,
      recordAuditEvent: context.recordAuditEvent,
    }),
  );
  if (Result.isError(configured)) {
    return internalFailureResult(
      configured.error,
      "mcp.handleConfigureTemplateFieldsTool.configured_error",
    );
  }
  // The service only saw the entries the schema accepted, so it counts
  // positions in THAT list. The caller counts positions in the list it sent,
  // and repairs the entry an issue names, so the service's positions are
  // translated back before the two lists are merged.
  const serviceIssues = configured.value.issues.map((issue) => {
    const index =
      applied.at(issue.index) ??
      panic(`configure issue names applied entry ${String(issue.index)}`);
    return {
      path: fieldConfigurationIssuePath(index, issue.property),
      index,
      message: issue.message,
      hint: issue.hint,
    };
  });

  // Echo the field list in the same shape list_templates' detail mode returns,
  // so the agent sees exactly what is now configured, beside every entry that
  // was not applied and why.
  const described = await describeTemplateForAgent({ context, templateId });
  if (isToolErrorResult(described)) {
    return described;
  }
  return toolDataResult(
    projectionPayload(CONFIGURE_TEMPLATE_FIELDS_PROJECTION, {
      ...described,
      issues: [...parsed.issues, ...conditionIssues, ...serviceIssues].toSorted(
        (left, right) => left.index - right.index,
      ),
    }),
  );
};

/** Curated template failures and expected usage or admission refusals. */
const templateFailureResult = (
  error: HandlerError<402 | 403 | 404 | 422 | 428 | 429 | 500 | 503>,
): InternalToolErrorResult => {
  switch (error.status) {
    case 428:
      // A register nobody configured: its own code and setup hint.
      return structuredErrorResult(projectMcpRefusal(error));
    case 404:
      return notFoundResult(
        error.message,
        "Call list_templates to find a template id in this organization.",
      );
    case 422:
      return structuredErrorResult(
        projectMcpRefusal({
          status: error.status,
          message: error.message,
          hint: error.hint,
          issues: error.issues,
          retryable: error.retryable,
        }),
      );
    case 503:
      return structuredErrorResult({
        code: "internal_error",
        message: error.message,
        hint: error.hint,
        retryable: true,
      });
    case 402:
    case 403:
    case 429:
    case 500:
      return internalFailureResult(error, "mcp.templateFailureResult.error");
    default:
      error.status satisfies never;
      return panic(
        `Unhandled stored template failure status: ${String(error.status)}`,
      );
  }
};

/**
 * `preview_template_conditions`: the decision model's answer for every
 * AI-decided condition of one template, over the values as they stand. Shares
 * `templateDecideConditionsLogic` with the REST route the fill form calls, so
 * the two cannot report different answers to the same question; only the wire
 * shape differs, and that mapping has one owner.
 */
const handlePreviewTemplateConditionsTool: TypedMcpToolHandler<
  v.InferInput<typeof PREVIEW_TEMPLATE_CONDITIONS_OUTPUT_SCHEMA>
> = async ({ args, context }) => {
  if (!hasEffectiveAuthority(context, { template: ["use"] })) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(previewTemplateConditionsArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const decideConditions =
    context.testDependencies?.templateDecideConditionsLogic ??
    templateDecideConditionsLogic;
  const decided = await decideConditions({
    scopedDb: context.scopedDb,
    organizationId: context.organizationId,
    templateId: brandPersistedTemplateId(parsed.output.template_id),
    body: { values: parsed.output.values },
    abortSignal: context.request?.signal ?? new AbortController().signal,
    runDecisions: async ({ fields, values, abortSignal }) => {
      const readOrgAIConfig = deferOrgAIConfig(context);
      const config = await readOrgAIConfig();
      if (Result.isError(config)) {
        return Result.err(config.error);
      }
      const orgAIConfig = config.value;
      const usageError = await assertTemplateFillUsage({
        context,
        readOrgAIConfig,
        workspaceId: null,
      });
      if (usageError !== null) {
        return Result.err(usageError);
      }
      const admitModelAction = createModelActionAdmitter({
        organizationId: context.organizationId,
        userId: context.userId,
        organizationStateDb: context.scopedDb,
        actionKind: "templates.fill",
      });
      const admitted = await admitModelAction(async ({ signal, admission }) => {
        const usageMetering = {
          actionType: "chat" as const,
          organizationId: context.organizationId,
          safeDb: context.safeDb,
          serviceTier: "standard" as const,
          userId: context.userId,
          workspaceId: null,
        };
        return await (
          context.testDependencies?.decideTemplateConditions ??
          decideTemplateConditions
        )({
          fields,
          values,
          orgAIConfig,
          skillContext: {
            organizationId: context.organizationId,
            userId: context.userId,
            safeDb: context.safeDb,
          },
          abortSignal: AbortSignal.any([
            signal,
            abortSignal,
            AbortSignal.timeout(PREVIEW_TEMPLATE_CONDITIONS_TIMEOUT_MS),
          ]),
          usageMetering: { ...usageMetering, callId: Bun.randomUUIDv7() },
          generation: {
            completion: CONDITION_DECISION_ID,
            dataClass: "customer",
            userId: context.userId,
            managedAIResidency:
              await (context.testDependencies?.loadManagedAIResidency?.(
                context.organizationId,
              ) ??
                context.scopedDb(
                  async (tx) =>
                    await loadManagedAIResidency(tx, context.organizationId),
                )),
            orgAIConfig,
            organizationId: context.organizationId,
            admission,
            tenantWorkspaceIds: [],
            task: "classify",
            serviceTier: "standard",
            caching: resolveCaching({
              promptCachingEnabled: false,
              task: "classify",
              scopeKey: parsed.output.template_id,
            }),
            prompt: "Decide the template conditions from the supplied values.",
            analytics: createTanStackAIAnalyticsCallbacks({
              dataClass: "customer",
              feature: "templates.preview-conditions",
              modelTask: "classify",
              orgAIConfig,
              modelTier: admission.modelTier,
              organizationId: context.organizationId,
              traceId: Bun.randomUUIDv7(),
              usageMetering,
            }),
          },
        });
      });
      return Result.isError(admitted)
        ? Result.err(modelActionRefusal(admitted.error))
        : Result.ok(admitted.value);
    },
  });
  if (Result.isError(decided)) {
    if (isActionAdmissionCode(decided.error.code)) {
      return structuredErrorResult(projectMcpRefusal(decided.error));
    }
    return decided.error.status === 404 || decided.error.status === 422
      ? templateFailureResult(decided.error)
      : internalFailureResult(
          decided.error,
          "mcp.handlePreviewTemplateConditionsTool.decided_error",
        );
  }

  // Each condition's path and label are the author's words; its probability and
  // answer are structural. Templates are organization-scoped, so the org id is
  // the anonymization scope.
  const payload = {
    conditions: decided.value.conditions.map(toPreviewConditionDecision),
    model: decided.value.model,
    preview: decided.value.preview,
  };
  const textFields = runTextFieldSpecs(
    buildPreviewConditionsTextFieldSpecs(context.organizationId),
    payload,
  );

  return structuredEgressPlan({
    payload: projectionPayload(
      PREVIEW_TEMPLATE_CONDITIONS_OUTPUT_SCHEMA,
      payload,
    ),
    textFields,
  });
};

export const TEMPLATE_TOOL_HANDLERS = {
  configure_template_fields: handleConfigureTemplateFieldsTool,
  create_template: handleCreateTemplateTool,
  fill_template: handleFillTemplateTool,
  list_templates: handleListTemplatesTool,
  preview_template_conditions: handlePreviewTemplateConditionsTool,
  reformat_into_template: handleReformatIntoTemplateTool,
  reformat_into_template_download: handleReformatIntoTemplateDownloadTool,
  save_filled_template: handleSaveFilledTemplateTool,
} satisfies Record<
  (typeof TEMPLATE_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const TEMPLATE_TOOL_SET = defineMcpToolSet(
  TEMPLATE_TOOL_DEFINITIONS,
  TEMPLATE_TOOL_HANDLERS,
  {
    configure_template_fields: defineChatProjectionMcpToolOutput(
      CONFIGURE_TEMPLATE_FIELDS_PROJECTION,
    ),
    create_template: defineChatProjectionMcpToolOutput(
      CREATE_TEMPLATE_PROJECTION,
    ),
    fill_template: defineMcpToolOutput(FILL_TEMPLATE_OUTPUT_SCHEMA),
    list_templates: defineChatProjectionMcpToolOutput(
      LIST_TEMPLATES_PROJECTION,
    ),
    preview_template_conditions: defineMcpToolOutput(
      PREVIEW_TEMPLATE_CONDITIONS_OUTPUT_SCHEMA,
    ),
    reformat_into_template: REFORMAT_INTO_TEMPLATE_OUTPUT_CONTRACT,
    reformat_into_template_download:
      REFORMAT_INTO_TEMPLATE_DOWNLOAD_OUTPUT_CONTRACT,
    save_filled_template: defineMcpToolOutput(
      SAVE_FILLED_TEMPLATE_OUTPUT_SCHEMA,
    ),
  },
);
