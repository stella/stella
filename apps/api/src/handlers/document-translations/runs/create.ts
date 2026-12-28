import { Result } from "better-result";
import type * as v from "valibot";

import { isDocumentTranslationDeepLSupportedMimeType } from "@stll/api-contract/document-translation";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { documentTranslationRuns } from "@/api/db/schema";
import { createDocumentTranslationRunBodySchema } from "@/api/handlers/document-translations/schemas";
import { memberAIAccessError } from "@/api/lib/ai-config-response";
import { captureError, detached } from "@/api/lib/analytics/capture";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerUsage,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { workspaceParams } from "@/api/lib/custom-schema";
import {
  DOCUMENT_TRANSLATION_ENGINE,
  DOCUMENT_TRANSLATION_OUTPUT,
  isExecutableTranslationCombination,
} from "@/api/lib/document-translation/contract";
import { inspectDocxComments } from "@/api/lib/document-translation/docx-review";
import { handoffCommittedDocumentTranslationRun } from "@/api/lib/document-translation/handoff";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import type { EntityVersionFile } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  // The run is queued here; its worker takes a background slot.
  actionAdmission: {
    type: "handler",
    actionKind: "document-translation.start",
  },
  contentDelivery: {
    type: "none",
    reason: "Prepares translation inputs without returning stored-file bytes.",
  },
  description:
    "Start a background document translation and save only the completed output as a new document.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  idempotency: { type: "replay" },
  aggregateMutation: {
    type: "independent",
    reason:
      "Creates a translation run. Only the worker creates the output document.",
  },
  realtime: noResourceSetUpdates(
    "Translation clients poll the run. The worker creates the output document after translation completes.",
  ),
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  params: workspaceParams({}),
  body: createDocumentTranslationRunBodySchema,
} satisfies WorkspaceHandlerConfig;

type CreateDocumentTranslationRunResult =
  | { type: "commentPolicyRequired" }
  | { type: "started"; runId: SafeId<"documentTranslationRun"> };

const validateTranslationSource = (
  body: v.InferOutput<typeof createDocumentTranslationRunBodySchema>,
  source: EntityVersionFile,
) => {
  if (
    body.engine === DOCUMENT_TRANSLATION_ENGINE.AI &&
    body.entityVersionId !== source.entityVersionId
  ) {
    return Result.err(
      new HandlerError({
        status: 409,
        message:
          "The document changed after translation was prepared. Reopen the translation dialog.",
      }),
    );
  }
  if (
    body.engine === DOCUMENT_TRANSLATION_ENGINE.AI &&
    source.mimeType !== DOCX_MIME_TYPE
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "Stella AI translation currently supports DOCX files only",
      }),
    );
  }
  if (
    body.engine === DOCUMENT_TRANSLATION_ENGINE.DEEPL &&
    !isDocumentTranslationDeepLSupportedMimeType(source.mimeType)
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: `DeepL does not support ${source.mimeType}`,
      }),
    );
  }
  if (
    body.output === DOCUMENT_TRANSLATION_OUTPUT.BILINGUAL &&
    source.mimeType !== DOCX_MIME_TYPE
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "Bilingual output requires a DOCX file",
      }),
    );
  }
  if (body.commentPolicy !== undefined && source.mimeType !== DOCX_MIME_TYPE) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "Comment translation policy requires a DOCX file",
      }),
    );
  }
  return Result.ok(undefined);
};

export const createDocumentTranslationRunHandler = ({
  authorizeUsage = authorizeHandlerUsage,
  handoff = handoffCommittedDocumentTranslationRun,
}: {
  authorizeUsage?: typeof authorizeHandlerUsage;
  handoff?: typeof handoffCommittedDocumentTranslationRun;
} = {}) =>
  createSafeHandler<typeof config, CreateDocumentTranslationRunResult>(
    config,
    async function* ({
      body,
      recordAuditEvent,
      safeDb,
      session,
      user,
      workspaceId,
      getOrgAISettings,
    }) {
      if (!isExecutableTranslationCombination(body.output, body.engine)) {
        return Result.err(
          new HandlerError({
            status: 422,
            message: "Bilingual output is available with the AI engine only",
          }),
        );
      }
      // The translation derives a new document, so a read-only source is fine.
      const source = yield* Result.await(
        resolveEntityVersionFile({
          safeDb,
          workspaceId,
          entityId: body.entityId,
          fileFieldId: body.fieldId,
          allowReadOnly: true,
        }),
      );
      yield* validateTranslationSource(body, source);

      const organizationId = session.activeOrganizationId;
      if (
        source.mimeType === DOCX_MIME_TYPE &&
        body.commentPolicy === undefined
      ) {
        const buffer = await readEntityVersionFile(source, organizationId);
        const inspection = Result.isError(buffer)
          ? buffer
          : (
              await Result.tryPromise({
                try: async () => await inspectDocxComments(buffer.value),
                catch: (cause) => cause,
              })
            ).andThen((inspected) => inspected);
        if (Result.isError(inspection)) {
          captureError(
            inspection.error,
            handlerErrorContext(
              "runs.createDocumentTranslationRunHandler.inspection_error",
              { entityId: body.entityId },
            ),
          );
          return Result.err(
            new HandlerError({
              status: 422,
              message: "The DOCX file could not be inspected for comments",
            }),
          );
        }
        if (inspection.value.hasComments) {
          return Result.ok({ type: "commentPolicyRequired" as const });
        }
      }

      const settings =
        body.engine === DOCUMENT_TRANSLATION_ENGINE.AI
          ? await getOrgAISettings()
          : null;
      if (settings !== null) {
        const accessError = memberAIAccessError(settings.orgAIConfigStatus);
        if (accessError) {
          return Result.err(accessError);
        }
      }
      const authorization = await authorizeUsage({
        metering:
          settings !== null
            ? { actionType: "doc_review", modelTask: "chat" }
            : null,
        organizationId,
        orgAIConfig: settings?.orgAIConfig ?? null,
        workspaceId,
        userId: user.id,
        safeDb,
        body,
        source,
        recordAuditEvent,
        handoff,
      });
      if (Result.isError(authorization)) {
        return Result.err(authorization.error);
      }
      return await authorization.value.execute(
        async ({ proof }) =>
          await Result.gen(async function* () {
            const checked = proof.input.value;
            const runId = createSafeId<"documentTranslationRun">();
            const inserted = yield* Result.await(
              checked.safeDb(async (tx) => {
                const created = await tx
                  .insert(documentTranslationRuns)
                  .values({
                    id: runId,
                    organizationId: checked.organizationId,
                    workspaceId: checked.workspaceId,
                    entityId: checked.body.entityId,
                    fileFieldId: checked.body.fieldId,
                    entityVersionId: checked.source.entityVersionId,
                    sourceFileId: checked.source.fileId,
                    sourceFileName: checked.source.fileName,
                    sourceMimeType: checked.source.mimeType,
                    output: checked.body.output,
                    engine: checked.body.engine,
                    commentPolicy: checked.body.commentPolicy,
                    // The worker sends no source hint when this discriminator is set.
                    sourceLang: "auto",
                    targetLang: checked.body.targetLang,
                    requestedBy: checked.userId,
                  })
                  .onConflictDoNothing()
                  .returning({ id: documentTranslationRuns.id });
                if (!created.at(0)) {
                  return false;
                }
                await checked.recordAuditEvent(tx, {
                  action: AUDIT_ACTION.EXECUTE,
                  resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TRANSLATION_RUN,
                  resourceId: runId,
                  metadata: {
                    entityId: checked.body.entityId,
                    output: checked.body.output,
                    engine: checked.body.engine,
                    targetLang: checked.body.targetLang,
                    commentPolicy: checked.body.commentPolicy ?? null,
                  },
                });
                return true;
              }),
            );
            if (!inserted) {
              return Result.err(
                new HandlerError({
                  status: 409,
                  message:
                    "A translation of this document is already in progress",
                }),
              );
            }

            afterCommit(() => {
              // loss-ok: every five minutes the translation worker queues each
              // run still marked as queued
              detached(
                async () =>
                  await checked.handoff({
                    runId,
                    organizationId: checked.organizationId,
                    workspaceId: checked.workspaceId,
                    userId: checked.userId,
                  }),
                "document-translation.handoff",
              );
            });
            return Result.ok({ type: "started" as const, runId });
          }),
      );
    },
  );

export default createDocumentTranslationRunHandler();
