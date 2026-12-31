import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import type { InferErr, InferOk } from "better-result";
import * as v from "valibot";

import { DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS } from "@stll/api-contract/chat-docx-suggestions";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import {
  createReviewerBridge,
  executeFolioToolCall,
  getFolioToolDefinitions,
  parseSuggestChangesInput,
} from "@stll/folio-agents";
import type {
  FolioAgentToolOptions,
  FolioSuggestChangesOptions,
} from "@stll/folio-agents";
import type { FolioAgentToolInputByName } from "@stll/folio-agents/tool-contract";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  DOCX_EDIT_REPRESENTATION,
  type DocxEditRepresentation,
} from "@/api/handlers/chat/chat-schema";
import {
  HARD_PAGE_BREAK_RULE,
  providerSafeFolioInputSchema,
  requireFolioToolDefinition,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/api/handlers/chat/tools/folio-agent-tools";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { clearLinkedAgentWrite } from "@/api/handlers/sharepoint/sync/agent-write";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  checkDocxEditRevisions,
  DOCX_EDIT_REVISION_FAILURES,
  type DocxEditRevisionFailure,
} from "@/api/lib/docx-authoring/check-edit-revisions";
import {
  authorizeDocumentWrite,
  documentWriteRefusalChatToolError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import type {
  DocumentWriteAccess,
  NewDocumentVersionOperation,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type {
  CreateEntityVersionFromBufferResult,
  EntityVersionTargetErrorCode,
} from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import {
  AGENT_WRITE_REFUSAL_CODES,
  LINKED_WRITE_CLEARANCE,
  type LinkedWriteClearance,
  LinkedWriteRefusedError,
} from "@/api/lib/entity-versions/linked-write";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { resolveDocxEditAuthorName } from "@/api/lib/entity-versions/resolve-docx-edit-author-name";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import { ChatToolError, HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  ChatToolErrorKind,
  HandlerErrorStatusCode,
} from "@/api/lib/errors/tagged-errors";
import { openScannedDocxReviewer } from "@/api/lib/file-scan/document-parsers";
import { scanFile } from "@/api/lib/file-scan/scan";
import { getScanWarnings } from "@/api/lib/file-scan/warnings";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import {
  OrganizationFileUsageError,
  organizationFileUsageHandlerError,
} from "@/api/lib/files/organization-file-usage";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/**
 * `suggest_changes` in automatic apply mode: the same folio-agents tool the
 * file overlay queues for review in manual mode, executed here on the server
 * against a headless `FolioDocxReviewer` and saved as a new entity version.
 * `chat-tools.ts` registers exactly one of the two variants per turn
 * (`editApplyMode`), never both.
 *
 * Everything model-facing is folio's: the provider-safe JSON Schema is
 * projected from `getFolioToolDefinitions`, the lenient parser comes from
 * `executeFolioToolCall`, and the batch-level `documentVersion` pin comes from
 * `FolioSuggestChangesOptions`. This module only adds what the host owns:
 * author resolution, the document load, the tracked-change check, and the
 * version write.
 */

/**
 * Stable discriminator for the "acting user has no configured author
 * name" outcome. Unlike the failures that throw `ChatToolError` (missing
 * document, all operations skipped, write failure -- all of which become
 * opaque model-facing text), this one has a concrete UI remedy: the chat client detects this exact `code` and opens
 * a "set your name" modal inline, then retries the same tool call, instead
 * of just reporting a generic error to the model.
 */
const resolveAuthorForChatTool = async (
  safeDb: Parameters<typeof resolveDocxEditAuthorName>[0]["safeDb"],
  userId: Parameters<typeof resolveDocxEditAuthorName>[0]["userId"],
): Promise<Result<string | null, ChatToolError>> => {
  const authorResult = await resolveDocxEditAuthorName({ safeDb, userId });
  return Result.isError(authorResult)
    ? Result.err(
        new ChatToolError({
          kind: "server-defect",
          message: "Could not read your profile name for document edits",
          cause: authorResult.error,
        }),
      )
    : Result.ok(authorResult.value);
};

const SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE = "author_name_required";

/**
 * How the model should treat a refused edit: an engine output that breaks
 * attribution cannot be fixed by retrying the same call, while a placement
 * refusal asks for a different target.
 */
const REVISION_FAILURE_TOOL_ERROR_KIND = {
  [DOCX_EDIT_REVISION_FAILURES.foreignRevisionChanged]: "server-defect",
  [DOCX_EDIT_REVISION_FAILURES.insertionInForeignRemoval]: "invalid-input",
  [DOCX_EDIT_REVISION_FAILURES.insertionInForeignDeletedParagraph]:
    "invalid-input",
  [DOCX_EDIT_REVISION_FAILURES.unreadableDocument]: "server-defect",
} as const satisfies Record<DocxEditRevisionFailure, ChatToolErrorKind>;

const REVISION_CHECK_FAILED_SINK = failureSink({
  event: "chat.auto_apply_suggest_changes.revision_check_failed",
  expected: [],
});

type CheckEditedDocxOptions = {
  source: Parameters<typeof checkDocxEditRevisions>[0]["source"];
  edited: Parameters<typeof checkDocxEditRevisions>[0]["output"];
  actingAuthor: string | null;
  representation: DocxEditRepresentation;
  checkRevisions: typeof checkDocxEditRevisions;
};

/**
 * Refuses an edited DOCX that is not a valid document or breaks a
 * tracked-change invariant against its source, before anything is written.
 */
const checkEditedDocx = async ({
  source,
  edited,
  actingAuthor,
  representation,
  checkRevisions,
}: CheckEditedDocxOptions): Promise<Result<void, ChatToolError>> => {
  const validation = await validateDocxBuffer(edited);
  if (!validation.valid) {
    return Result.err(
      new ChatToolError({
        kind: "invalid-input",
        message: `The edited document failed validation: ${validation.error}`,
      }),
    );
  }
  const revisionCheck = await checkRevisions({
    source,
    output: edited,
    actingAuthor,
  });
  if (Result.isError(revisionCheck)) {
    const { error, location } = revisionCheck.error;
    observeFailure(error, {
      sink: REVISION_CHECK_FAILED_SINK,
      ctx: { tool: SUGGEST_CHANGES_TOOL_NAME, mode: representation },
    });
    return Result.err(
      new ChatToolError({
        kind: REVISION_FAILURE_TOOL_ERROR_KIND[error.reason],
        message:
          location === null
            ? error.message
            : `${error.message} Location: ${location}.`,
        cause: error,
      }),
    );
  }
  return Result.ok();
};

const operationIdSchema = v.strictObject({ id: v.string() });

const skippedOperationSchema = v.strictObject({
  id: v.string(),
  reason: v.string(),
});

const normalizationSchema = v.strictObject({
  path: v.string(),
  message: v.string(),
});

// ---------------------------------------------------------------------------
// Output schema: minimal facts only -- no DOCX bytes/base64, no raw entity id.
// ---------------------------------------------------------------------------

const autoApplySuggestChangesSuccessSchema = v.strictObject({
  success: v.literal(true),
  versionId: v.pipe(
    v.string(),
    v.description("Id of the new document version this tool just wrote."),
  ),
  versionNumber: v.number(),
  fieldId: v.pipe(
    v.string(),
    v.description("Field id of the newly written document version."),
  ),
  replacedFieldId: v.pipe(
    v.string(),
    v.description(
      "Field id this version replaced. The client uses this to keep the " +
        "open document tab and file-chat thread attached to the new version.",
    ),
  ),
  representation: v.picklist(Object.values(DOCX_EDIT_REPRESENTATION)),
  applied: v.pipe(
    v.array(operationIdSchema),
    v.description(
      "Operations written to the new document version. The document has " +
        "already changed for every id listed here.",
    ),
  ),
  skipped: v.pipe(
    v.array(skippedOperationSchema),
    v.description(
      "Operations that were NOT applied, with why. Tell the user plainly " +
        "what could not be changed; do not retry these operations.",
    ),
  ),
  normalizations: v.pipe(
    v.array(normalizationSchema),
    v.description(
      "Input shapes that were tolerated and read as something else. Send " +
        "the documented shape next time.",
    ),
  ),
});

const autoApplySuggestChangesAuthorNameRequiredSchema = v.strictObject({
  success: v.literal(false),
  code: v.literal(SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE),
  message: v.string(),
  retryable: v.literal(true),
});

/**
 * The document is kept up to date with a SharePoint file that refused the
 * edit. Nothing was written on either side; the agent reports this instead
 * of the edits it made.
 */
const autoApplySuggestChangesSharepointRefusalSchema = v.strictObject({
  success: v.literal(false),
  code: v.picklist(AGENT_WRITE_REFUSAL_CODES),
  message: v.string(),
  hint: v.string(),
});

const outputSchema = v.variant("success", [
  autoApplySuggestChangesSuccessSchema,
  v.variant("code", [
    autoApplySuggestChangesAuthorNameRequiredSchema,
    autoApplySuggestChangesSharepointRefusalSchema,
  ]),
]);

export type AutoApplySuggestChangesOutput = v.InferOutput<typeof outputSchema>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether an incoming assistant message answers an approval request on
 * `suggest_changes`. Only the apply variant ever requests approval, so such
 * a turn must run in `auto` mode whatever the composer currently selects:
 * under the queue registration the approved call would wait for a client
 * result that never comes.
 */
export const hasSuggestChangesApprovalResponse = (
  parts: readonly unknown[],
): boolean =>
  parts.some(
    (part) =>
      isPlainObject(part) &&
      part["type"] === "tool-call" &&
      part["name"] === SUGGEST_CHANGES_TOOL_NAME &&
      part["state"] === "approval-responded",
  );

type SuggestChangesArgs =
  FolioAgentToolInputByName[typeof SUGGEST_CHANGES_TOOL_NAME];

type SuggestChangesInputSchema = StandardJSONSchemaV1<
  SuggestChangesArgs,
  SuggestChangesArgs
> &
  StandardSchemaV1<SuggestChangesArgs, SuggestChangesArgs>;

const isSuggestChangesArgs = (
  value: unknown,
  options: FolioSuggestChangesOptions,
): value is SuggestChangesArgs => parseSuggestChangesInput(value, options).ok;

const suggestChangesInputError = (
  value: unknown,
  options: FolioSuggestChangesOptions,
): string => {
  const parsed = parseSuggestChangesInput(value, options);
  return parsed.ok
    ? panic("suggest_changes input rejected and accepted by the same parser")
    : parsed.error;
};

/**
 * Folio's raw JSON Schema carried as a Standard Schema whose validator is
 * folio's own lenient parser, so TanStack types the server handler's input
 * as folio's argument contract. The `validate` member is load-bearing:
 * TanStack's approval interrupt serialises `inputSchema` through a boundary
 * that accepts a Standard Schema validator or a raw JSON Schema and throws
 * on a Standard JSON Schema that carries no validator.
 */
const toSuggestChangesInputSchema = (
  jsonSchema: Record<string, unknown>,
  options: FolioSuggestChangesOptions,
): SuggestChangesInputSchema => ({
  "~standard": {
    version: 1,
    vendor: "stella",
    validate: (value) =>
      isSuggestChangesArgs(value, options)
        ? { value }
        : { issues: [{ message: suggestChangesInputError(value, options) }] },
    jsonSchema: {
      input: () => jsonSchema,
      output: () => jsonSchema,
    },
  },
});

/** The auto-apply surface's options with the request's version pin attached. */
const buildAutoApplyOptions = (
  expectedCurrentVersionId: SafeId<"entityVersion">,
): FolioSuggestChangesOptions => ({
  ...DOCX_SUGGEST_CHANGES_AUTO_APPLY_OPTIONS,
  documentVersion: { current: expectedCurrentVersionId },
});

export const AUTO_APPLY_DESCRIPTION_SUFFIX =
  ` ${HARD_PAGE_BREAK_RULE}` +
  " In this session the operations are applied directly and saved as a new " +
  "document version: there is no review step after your call. The " +
  "representation (tracked changes or direct rewrite) is fixed by the " +
  "user's chat setting, not chosen per call. Write document prose, not " +
  "markdown: no `#` headings, list dashes, or backticks. For a bold heading " +
  "set `styleId` (e.g. ClauseHeading1). Inserted block `text` may use " +
  "`**bold**` / `***bold italic***` for inline emphasis. When the document " +
  "is kept up to date with a SharePoint file, the edit is saved to " +
  "SharePoint first; if SharePoint refuses it, nothing is saved and the " +
  "result's `code`, `message` and `hint` say why: report that to the user, " +
  "not the edits.";

/**
 * Whether the batch needs a real author before it may be written: every
 * tracked change is attributed to one, and so is every comment even in
 * direct mode. Parsed with folio's own lenient decoder so the check sees
 * exactly the operations the executor will see.
 */
const requiresAuthor = (
  input: unknown,
  representation: DocxEditRepresentation,
  options: FolioSuggestChangesOptions,
): boolean => {
  if (representation === DOCX_EDIT_REPRESENTATION.trackedChanges) {
    return true;
  }
  const parsed = parseSuggestChangesInput(input, options);
  // A shape the parser rejects never reaches the document; the executor
  // reports that failure to the model without needing an author.
  // The operation union has no "carries a comment" discriminator: the field
  // is optional on the edit variants and required on the comment variants.
  return (
    parsed.ok && parsed.operations.some((operation) => "comment" in operation)
  );
};

/**
 * How the model should treat each refusal of the version write. None is a
 * defect: each names document state the model can report or work around, so
 * none may trip the turn's no-retry memo for server defects.
 */
const VERSION_WRITE_REFUSAL_KINDS = {
  "current-version-changed": "invalid-input",
  "current-version-not-found": "invalid-input",
  "document-too-large": "limit",
  "edit-session-open": "unavailable",
  "entity-not-found": "not-found",
  "entity-read-only": "invalid-input",
  "external-link-changed": "invalid-input",
  "missing-file-field": "invalid-input",
  "source-version-not-found": "invalid-input",
  "target-file-not-found": "invalid-input",
  "unsaved-shared-edit": "unavailable",
  "workspace-not-active": "unavailable",
} as const satisfies Record<EntityVersionTargetErrorCode, ChatToolErrorKind>;

const versionWriteChatToolError = (
  error: InferErr<CreateEntityVersionFromBufferResult>,
): ChatToolError => {
  if (error instanceof OrganizationFileUsageError) {
    const mapped = organizationFileUsageHandlerError(error);
    return new ChatToolError({
      kind: mapped.status === 503 ? "server-defect" : "limit",
      message: mapped.message,
      cause: error,
    });
  }
  return new ChatToolError({
    kind: VERSION_WRITE_REFUSAL_KINDS[error.code],
    message: error.message,
    cause: error,
  });
};

/** Loading a pinned file can fail before the writer checks the same target. */
const DOCUMENT_LOAD_FAILURE_KINDS = {
  400: "invalid-input",
  401: "unavailable",
  402: "limit",
  403: "unavailable",
  404: "not-found",
  409: "invalid-input",
  413: "limit",
  422: "unavailable",
  426: "unavailable",
  428: "invalid-input",
  429: "transient",
  500: "server-defect",
  502: "transient",
  503: "transient",
} as const satisfies Record<HandlerErrorStatusCode, ChatToolErrorKind>;

// SharePoint clearance has its own refusal vocabulary. A missing remote
// target means the link is unavailable, not that the local file is gone.
const SHAREPOINT_FAILURE_KINDS = {
  ...DOCUMENT_LOAD_FAILURE_KINDS,
  400: "server-defect",
  404: "unavailable",
} as const satisfies Record<HandlerErrorStatusCode, ChatToolErrorKind>;

/** A failure to clear the write that is no refusal: Graph, the deployment or the database. */
const sharepointFailureChatToolError = (
  error: HandlerError | SafeDbError,
): ChatToolError => {
  if (!HandlerError.is(error)) {
    return new ChatToolError({
      kind: "server-defect",
      message: "The document's SharePoint link could not be read",
      cause: error,
    });
  }
  return new ChatToolError({
    kind: SHAREPOINT_FAILURE_KINDS[error.status],
    message: error.message,
    cause: error,
  });
};

/**
 * SharePoint holds an edit the document could not take: the next check
 * pulls it in, so a retry would only find the file changed.
 */
const afterUploadChatToolError = (
  clearance: LinkedWriteClearance,
  failure: ChatToolError,
): ChatToolError =>
  clearance.type === LINKED_WRITE_CLEARANCE.uploaded
    ? new ChatToolError({
        kind: "unavailable",
        // Not the version writer's own message: its advice (retry, close the
        // edit session) assumes nothing reached SharePoint.
        message:
          "SharePoint took the edit, but saving it here failed. The next SharePoint check brings the edit into the document; do not retry.",
        cause: failure,
      })
    : failure;

/**
 * A write that was not cleared: SharePoint's refusal is the tool's answer,
 * for the model to report; anything else fails the call.
 */
const unclearedWriteOutcome = (
  error: InferErr<Awaited<ReturnType<typeof clearLinkedAgentWrite>>>,
): Result<AutoApplySuggestChangesOutput, ChatToolError> => {
  if (!LinkedWriteRefusedError.is(error)) {
    return Result.err(sharepointFailureChatToolError(error));
  }
  const { refusal } = error;
  switch (refusal.type) {
    case "sharepoint":
      return Result.ok({
        success: false,
        code: refusal.code,
        message: refusal.message,
        hint: refusal.hint,
      });
    case "document":
      return Result.err(
        new ChatToolError({
          kind: VERSION_WRITE_REFUSAL_KINDS[refusal.code],
          message: refusal.message,
        }),
      );
    default:
      refusal satisfies never;
      return panic("Unhandled linked write refusal");
  }
};

type VersionInput = Parameters<typeof createEntityVersionFromBuffer>[0];

type SaveEditedDocumentOptions = {
  writer: Parameters<typeof clearLinkedAgentWrite>[0]["writer"];
  createVersion: typeof createEntityVersionFromBuffer;
  entityId: SafeId<"entity">;
  expectedCurrentVersionId: SafeId<"entityVersion">;
  fileFieldId: SafeId<"field">;
  loaded: { fileName: string; filePropertyId: SafeId<"property"> };
  edited: VersionInput["buffer"];
  scanWarnings: VersionInput["scanWarnings"];
};

type SavedEdit =
  | { type: "written"; version: InferOk<CreateEntityVersionFromBufferResult> }
  /** SharePoint refused the edit: the tool answers with the refusal. */
  | { type: "refused"; output: AutoApplySuggestChangesOutput };

/**
 * Saves the edited document as a new version, writing it to the document's
 * SharePoint file first when its link is synced. One writer acts on both
 * sides.
 */
const saveEditedDocument = async ({
  writer,
  createVersion,
  entityId,
  expectedCurrentVersionId,
  fileFieldId,
  loaded,
  edited,
  scanWarnings,
}: SaveEditedDocumentOptions): Promise<Result<SavedEdit, ChatToolError>> => {
  const cleared = await clearLinkedAgentWrite({
    writer,
    entityId,
    expectedCurrentVersionId,
    filePropertyId: loaded.filePropertyId,
    bytes: new Uint8Array(edited),
    now: new Date(),
  });
  if (Result.isError(cleared)) {
    return unclearedWriteOutcome(cleared.error).map(
      (output) => ({ type: "refused", output }) satisfies SavedEdit,
    );
  }
  const linkedWrite = cleared.value;
  const attempt = await Result.tryPromise({
    try: async () =>
      await createVersion({
        ...writer,
        entityId,
        buffer: edited,
        fileName: loaded.fileName,
        mimeType: DOCX_MIME_TYPE,
        encryption: serverBuiltFileEncryption(),
        source: null,
        writePolicy: {
          type: "automatic-docx-edit",
          expectedCurrentVersionId,
          filePropertyId: loaded.filePropertyId,
          replacedFileFieldId: fileFieldId,
          linkedWrite,
        },
        scanWarnings,
      }),
    catch: (cause) =>
      new ChatToolError({
        kind: "server-defect",
        message: "The edited document could not be persisted",
        cause,
      }),
  });
  return attempt
    .andThen((written) => written.mapError(versionWriteChatToolError))
    .map((version) => ({ type: "written", version }) satisfies SavedEdit)
    .mapError((error) => afterUploadChatToolError(linkedWrite, error));
};

export type CreateAutoApplySuggestChangesToolsProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  access: DocumentWriteAccess<NewDocumentVersionOperation>;
  fileFieldId: SafeId<"field">;
  recordAuditEvent: AuditRecorder;
  docxEditRepresentation: DocxEditRepresentation;
  expectedCurrentVersionId: SafeId<"entityVersion">;
  createEntityVersionFromBuffer?: typeof createEntityVersionFromBuffer;
  getScanWarnings?: typeof getScanWarnings;
  scanFile?: typeof scanFile;
  checkDocxEditRevisions?: typeof checkDocxEditRevisions;
};

/**
 * Server-executed `suggest_changes` for the `auto` review mode. Applies the
 * batch through folio's reviewer bridge (`createReviewerBridge` over
 * `FolioDocxReviewer`), then validates, checks its tracked changes against
 * the loaded document, scans, and writes the result as a
 * new entity version -- no browser review panel, no per-suggestion accept
 * step.
 *
 * A mutation (writes a new document version), so it is classified
 * `CHAT_TOOL_POLICY_KIND.mutation` (needs per-call approval). The batch is
 * pinned to `expectedCurrentVersionId` through folio's `documentVersion`
 * precondition: the model must echo it, and the bridge reports the loaded
 * version at apply time, so an approval that lands after the document moved
 * on skips as a whole instead of writing on top of a version the model never
 * saw. The version write re-checks the same id transactionally.
 *
 * The target document comes from `access`, minted by
 * `authorizeDocumentWriteAccess` for the request's server-validated active
 * file, never from tool input. Each call re-runs `authorizeDocumentWrite`
 * before loading the document, so a document that became read-only after
 * registration refuses the call before any edit is applied.
 * `docxEditRepresentation` is threaded from the chat session's setting
 * (`chat-schema.ts`), never a model argument.
 */
export const createAutoApplySuggestChangesTools = ({
  safeDb,
  organizationId,
  userId,
  access,
  fileFieldId,
  recordAuditEvent,
  docxEditRepresentation,
  expectedCurrentVersionId,
  createEntityVersionFromBuffer: createVersion = createEntityVersionFromBuffer,
  getScanWarnings: getWarnings = getScanWarnings,
  scanFile: scan = scanFile,
  checkDocxEditRevisions: checkRevisions = checkDocxEditRevisions,
}: CreateAutoApplySuggestChangesToolsProps) => {
  const suggestChanges = buildAutoApplyOptions(expectedCurrentVersionId);
  const toolOptions: FolioAgentToolOptions = { suggestChanges };
  const definition = requireFolioToolDefinition(
    getFolioToolDefinitions(toolOptions),
    SUGGEST_CHANGES_TOOL_NAME,
  );

  return {
    [SUGGEST_CHANGES_TOOL_NAME]: toolDefinition({
      name: definition.name,
      description: `${definition.description}${AUTO_APPLY_DESCRIPTION_SUFFIX}`,
      inputSchema: toSuggestChangesInputSchema(
        providerSafeFolioInputSchema(definition),
        suggestChanges,
      ),
      outputSchema: toTanStackToolSchema(outputSchema),
    }).server(async (input): Promise<AutoApplySuggestChangesOutput> => {
      // A plain async function rather than `Result.gen`: the generator would
      // re-raise a rejected await as a `Panic` instead of its own error.
      const applied = await (async (): Promise<
        Result<AutoApplySuggestChangesOutput, ChatToolError>
      > => {
        const authorized = await authorizeDocumentWrite({ access, safeDb });
        if (Result.isError(authorized)) {
          return Result.err(
            DocumentWriteRefusedError.is(authorized.error)
              ? documentWriteRefusalChatToolError(authorized.error)
              : new ChatToolError({
                  kind: "server-defect",
                  message: "The document edit could not be authorized",
                  cause: authorized.error,
                }),
          );
        }
        const { workspaceId, entityId } = authorized.value.operation;

        const authorResult = await resolveAuthorForChatTool(safeDb, userId);
        if (Result.isError(authorResult)) {
          return authorResult;
        }
        const authorName = authorResult.value;
        if (
          !authorName &&
          requiresAuthor(input, docxEditRepresentation, suggestChanges)
        ) {
          // Structured, client-branchable outcome (not a ChatToolError): the
          // chat client detects `code` and opens a "set your name" modal
          // inline, then retries this same call. No version is written.
          return Result.ok({
            success: false,
            code: SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE,
            message:
              "Set a preferred name in your account settings before using " +
              "automatic document edits: tracked changes and comments must be " +
              "attributed to you, never to a placeholder author.",
            retryable: true,
          } satisfies AutoApplySuggestChangesOutput);
        }

        const loadedResult = await loadEntityVersionDocxBuffer({
          safeDb,
          organizationId,
          workspaceId,
          entityId,
          fileFieldId,
          expectedCurrentVersionId,
        }).then((result) =>
          result.mapError(
            (error) =>
              new ChatToolError({
                kind: DOCUMENT_LOAD_FAILURE_KINDS[error.status],
                message: error.message,
                cause: error,
              }),
          ),
        );
        if (Result.isError(loadedResult)) {
          return Result.err(loadedResult.error);
        }
        const loaded = loadedResult.value;

        if (!(await canEditDocxShapes(loaded.scanned.bytes))) {
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message: "This Word document can only be opened for reading.",
            }),
          );
        }
        const reviewer = await openScannedDocxReviewer(loaded.scanned, {
          author: authorName ?? "",
        });
        // A fresh bridge owns one batch. Folio captures the version reader
        // at construction and checks it again immediately before applying.
        const bridge = createReviewerBridge(reviewer, {
          mode: docxEditRepresentation,
          getDocumentVersion: () => loaded.entityVersionId,
        });
        const executed = executeFolioToolCall(
          SUGGEST_CHANGES_TOOL_NAME,
          input,
          bridge,
          toolOptions,
        );
        if (!executed.ok) {
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message: executed.error,
            }),
          );
        }
        const summary = executed.result;
        if (summary.applied.length === 0) {
          const skippedSummary = summary.skipped
            .map((skip) => `${skip.id}: ${skip.reason}`)
            .join("; ");
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message: `No operations could be applied in "${docxEditRepresentation}" mode. Skipped: ${skippedSummary}`,
            }),
          );
        }

        const edited = await reviewer.toBuffer();
        const checked = await checkEditedDocx({
          source: loaded.scanned.bytes,
          edited,
          actingAuthor: authorName,
          representation: docxEditRepresentation,
          checkRevisions,
        });
        if (Result.isError(checked)) {
          return Result.err(checked.error);
        }

        const scannedResult = await scan({
          buffer: new Uint8Array(edited),
          declaredMimeType: DOCX_MIME_TYPE,
          fileName: loaded.fileName,
        }).then((result) =>
          result.mapError(
            (cause) =>
              new ChatToolError({
                kind: "server-defect",
                message: "The edited document security scan failed",
                cause,
              }),
          ),
        );
        if (Result.isError(scannedResult)) {
          return Result.err(scannedResult.error);
        }
        const scanned = scannedResult.value;
        if (scanned.verdict === "reject") {
          const reasons = scanned.findings.flatMap((finding) =>
            finding.severity === "reject" ? [finding.message] : [],
          );
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message: `The edited document was rejected: ${reasons.join("; ")}`,
            }),
          );
        }
        const scanWarnings = getWarnings(scanned) ?? undefined;

        const saved = await saveEditedDocument({
          writer: {
            safeDb,
            authority: CALLER_AUTHORIZED,
            organizationId,
            workspaceId,
            userId,
            recordAuditEvent,
          },
          createVersion,
          entityId,
          expectedCurrentVersionId,
          fileFieldId,
          loaded,
          edited,
          scanWarnings,
        });
        if (Result.isError(saved)) {
          return Result.err(saved.error);
        }
        if (saved.value.type === "refused") {
          return Result.ok(saved.value.output);
        }
        const written = saved.value.version;

        return Result.ok({
          success: true,
          versionId: written.entityVersionId,
          versionNumber: written.versionNumber,
          fieldId: written.fieldId,
          replacedFieldId: fileFieldId,
          representation: docxEditRepresentation,
          applied: summary.applied.map(({ id }) => ({ id })),
          skipped: summary.skipped.map(({ id, reason }) => ({ id, reason })),
          normalizations: summary.normalizations.map(({ path, message }) => ({
            path,
            message,
          })),
        } satisfies AutoApplySuggestChangesOutput);
      })();
      // TanStack AI reports a tool failure by the error its server function
      // throws.
      if (Result.isError(applied)) {
        throw applied.error;
      }
      return applied.value;
    }),
  };
};
