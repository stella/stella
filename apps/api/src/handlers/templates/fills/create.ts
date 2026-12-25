import { panic, Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  matterAccessLostError,
  type MemberCallsDeps,
  memberRoleInsufficientError,
} from "@/api/lib/ai-execution/member-action";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { clauseBodySchema } from "@/api/lib/clauses/body-schema";
import {
  jsonObjectSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import {
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { snapshotOperationInput } from "@/api/lib/proofs/checked-transaction";
import {
  DOCX_EXT_RE,
  type SanitizedFileName,
  sanitizeFilename,
} from "@/api/lib/sanitize-filename";
import {
  filledDocumentAuthority,
  lostDocumentAuthority,
} from "@/api/lib/templates/filled-document-authority";
import {
  libraryUseOperationKey,
  recordLibraryUses,
} from "@/api/lib/templates/library-usage/record";
import { recordTemplateFill } from "@/api/lib/templates/record-use";
import { containsNull } from "@/api/lib/templates/template-data";
import {
  type FillDiagnostics,
  fillDiagnosticsOf,
  templateFillStatus,
} from "@/api/lib/templates/template-fill-completion";
import {
  type FilledDocx,
  fillTemplateDocx,
  loadStoredTemplateSource,
} from "@/api/lib/templates/template-fill-service";
import {
  buildTemplateFillAiWiring,
  webFillSignal,
} from "@/api/lib/templates/template-fill-usage";

const fillToWorkspaceParamsSchema = workspaceParams({
  templateId: resourceIdSchema("template"),
});

const fillToWorkspaceBodySchema = v.object({
  values: jsonObjectSchema,
  applyLetterhead: v.exactOptional(v.boolean()),
  clauseOverrides: v.optional(
    v.pipe(v.record(v.string(), clauseBodySchema), v.maxEntries(200)),
  ),
  name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(255))),
  parentId: v.optional(resourceIdSchema("entity")),
});

/** The created document's file name: the caller's sanitized name (extension
 *  ensured) or the template's own file name. */
const resolveDocumentFileName = (
  requestedName: SanitizedFileName | null,
  templateFileName: string,
): string => {
  if (requestedName === null) {
    return templateFileName;
  }
  return DOCX_EXT_RE.test(requestedName)
    ? requestedName
    : `${requestedName}.docx`;
};

type FillOutcome = Awaited<ReturnType<typeof fillTemplateDocx<HandlerError>>>;

/** The filled document, or why there is none as the route answers it. */
const filledOrRefusal = (
  outcome: FillOutcome,
): Result<FilledDocx, HandlerError> => {
  if ("usageRejection" in outcome) {
    // The preflight rejected the AI fill (over quota / no entitlement, or
    // a member not admitted to AI work); surface the framework's exact
    // 402/403/500 error body unchanged.
    return Result.err(outcome.usageRejection);
  }
  if ("error" in outcome) {
    return Result.err(
      outcome.storedTemplateError ??
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: outcome.error,
        }),
    );
  }
  if ("requiredFieldsRejection" in outcome) {
    const names = outcome.requiredFieldsRejection.map(
      (field) => field.label ?? field.path,
    );
    return Result.err(
      new HandlerError({
        status: 400,
        code: "validation_error",
        message: `Missing required template values: ${names.join(", ")}`,
        // The message alone loses each field's input type/options; carry
        // the full rejection so a client can render the right control per
        // field and retry with all of them at once.
        requiredFields: outcome.requiredFieldsRejection,
      }),
    );
  }
  return Result.ok(outcome);
};

type RecordFillIntoMatterOptions = {
  scopedDb: ScopedDb;
  templateId: SafeId<"template">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The handler's own workspace, which its recorder is bound to. */
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  diagnostics: FillDiagnostics;
  recordAuditEvent: AuditRecorder;
};

const recordFillIntoMatter = async ({
  scopedDb,
  ...fill
}: RecordFillIntoMatterOptions) =>
  await Result.tryPromise({
    try: async () =>
      await scopedDb(async (tx) => {
        await recordTemplateFill({ ...fill, tx, format: "docx" });
        // The stored document names the operation: a replay of this
        // bookkeeping counts it once.
        await recordLibraryUses({
          tx,
          organizationId: fill.organizationId,
          userId: fill.userId,
          uses: [
            {
              item: { kind: "template", id: fill.templateId },
              operationKey: libraryUseOperationKey("entity", fill.entityId),
            },
          ],
        });
      }),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Template fill audit failed",
        cause,
      }),
  });

/** What the caller learns about where the document differs from the ask. */
const reportOfFill = (filled: FilledDocx, diagnostics: FillDiagnostics) => {
  const fillStatus = templateFillStatus(diagnostics);
  return {
    // The completion decision over every diagnostic: `partial` when any below
    // is blocking (a failed AI draft, an undecided AI condition or an
    // unresolved clause as much as an unmatched placeholder), so the client
    // reports the document as incomplete instead of as created.
    completionStatus:
      fillStatus === "success" ? ("complete" as const) : ("partial" as const),
    unmatchedPlaceholders: filled.unmatchedPlaceholders,
    unusedValues: filled.unusedValues,
    clauseWarnings: filled.clauseWarnings,
    // Fields whose AI draft failed: unfilled in the saved document, so the
    // person who filled the template has to write them.
    aiFieldErrors: filled.aiFieldErrors,
    // AI-decided conditions nothing settled: their blocks were rendered as
    // if false, so the person who filled the template has to decide them.
    undecidedConditions: diagnostics.undecidedConditions.map(
      ({ path, label, reason }) => ({ path, label, reason }),
    ),
    // Directives the renderer could not apply: the saved document renders
    // them wrong, so the person who filled the template has to fix them.
    structureErrors: diagnostics.structureErrors.map(
      ({ directive, message, paragraphIndex }) => ({
        directive,
        message,
        paragraphIndex,
      }),
    ),
  };
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Fill a stored template and save the result as a new document in a " +
    "matter rather than returning bytes. Same values and clauseOverrides " +
    "contract as templates.fills.download, plus an optional document name (the " +
    ".docx extension is appended when missing) and a parent folder; the " +
    "created entity is returned.",
  permissions: { template: ["use"], entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityFileRealtimeUpdates,
  access: "write",
  mcp: { type: "covered", by: "save_filled_template" },
  params: fillToWorkspaceParamsSchema,
  body: fillToWorkspaceBodySchema,
} satisfies WorkspaceHandlerConfig;

/**
 * Fill a stored template and persist the result as a DOCX document entity in
 * the target matter (instead of streaming the bytes back like the fill
 * route). Workspace access is validated by the route macro; the template is
 * scoped to the caller's organization via RLS.
 */
export const createFillTemplateToWorkspace = (
  completionDeps?: (safeDb: SafeDb) => MemberCallsDeps,
) =>
  createSafeHandler(config, async function* (context) {
    const {
      safeDb,
      scopedDb,
      session,
      user,
      workspaceId,
      params,
      body,
      getOrgAISettings,
      recordAuditEvent,
      request,
    } = snapshotOperationInput(context);
    const organizationId = session.activeOrganizationId;
    const { templateId } = params;
    const operationSignal = webFillSignal(request);

    if (Object.values(body.values).some(containsNull)) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: "'values' must not contain null values.",
        }),
      );
    }

    // Validate the target folder before any fill work happens, so a bad
    // parent rejects fast instead of after the model calls.
    const parentId = body.parentId ?? null;
    if (parentId !== null) {
      const parent = yield* Result.await(
        safeDb((tx) =>
          tx.query.entities.findFirst({
            where: {
              id: { eq: parentId },
              workspaceId: { eq: workspaceId },
            },
            columns: { kind: true },
          }),
        ),
      );
      if (!parent || parent.kind !== "folder") {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "validation_error",
            message: "Target folder not found in this workspace",
          }),
        );
      }
    }

    // A missing template is a 404, and a stored file the scan refuses (or a
    // scanner outage) answers as it would for an upload: 422 or 503.
    const source = yield* Result.await(
      loadStoredTemplateSource({ templateId, organizationId, scopedDb }),
    );

    const { aiFill, ranOn } = buildTemplateFillAiWiring({
      organizationId,
      userId: user.id,
      safeDb,
      scopedDb,
      workspaceId,
      feature: "templates.fill",
      operationSignal,
      getOrgAISettings,
      completionDeps,
    });
    const outcome = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await fillTemplateDocx({
            source,
            values: body.values,
            applyLetterhead: body.applyLetterhead,
            scopedDb,
            organizationId,
            thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
            workspaceId,
            requiredFields: "enforce",
            clauseOverrides: body.clauseOverrides,
            aiFill,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Template fill failed",
            cause,
          }),
      }),
    );

    const filled = yield* filledOrRefusal(outcome);

    // Nobody would learn of the document, and asking again would store another.
    if (request.signal.aborted) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "conflict",
          message: "The request ended before the document was stored.",
        }),
      );
    }

    const requestedName = body.name?.trim() ?? "";
    const fileName = resolveDocumentFileName(
      requestedName === "" ? null : sanitizeFilename(requestedName),
      filled.fileName,
    );

    const created = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await createEntityFromBuffer({
            authority: filledDocumentAuthority({
              organizationId,
              userId: user.id,
              workspaceId,
              writes: "create",
            }),
            scopedDb,
            organizationId,
            workspaceId,
            userId: user.id,
            recordAuditEvent,
            buffer: filled.file.bytes,
            fileName,
            mimeType: DOCX_MIME_TYPE,
            encryption: serverBuiltFileEncryption(),
            parentId,
          }),
        catch: (cause) => {
          const lost = lostDocumentAuthority(cause);
          switch (lost) {
            case "matter":
              return matterAccessLostError();
            case "role":
              return memberRoleInsufficientError();
            case null:
              return new HandlerError({
                status: 500,
                message: "Failed to store the filled document",
                cause,
              });
            default:
              lost satisfies never;
              return panic("Unknown loss of a member's authority");
          }
        },
      }),
    );

    if (Result.isError(created)) {
      return Result.err(
        DocumentWriteRefusedError.is(created.error)
          ? documentWriteRefusalHandlerError(created.error)
          : new HandlerError({
              status: 400,
              code: "validation_error",
              message: created.error.message,
            }),
      );
    }

    const entityId = created.value.entityId;

    const diagnostics = fillDiagnosticsOf(filled);

    yield* Result.await(
      recordFillIntoMatter({
        scopedDb,
        templateId,
        organizationId,
        userId: user.id,
        workspaceId,
        entityId,
        diagnostics,
        recordAuditEvent,
      }),
    );

    return Result.ok({
      entityId,
      fieldId: created.value.fieldId,
      fileName: created.value.fileName,
      ...reportOfFill(filled, diagnostics),
      ranOn: ranOn(),
    });
  });

export default createFillTemplateToWorkspace();
