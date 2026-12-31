/**
 * Prepare a bilingual translation: read the rows of a bilingual document,
 * decide what each row needs (translate, keep, inline) with rule prefilters
 * plus one model pass over the manifest, and propose a glossary for the
 * defined terms. The reviewer edits both before starting the run.
 */

import { Result } from "better-result";

import { prepareBilingualTranslationBodySchema } from "@/api/handlers/bilingual-translations/schemas";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { captureError } from "@/api/lib/analytics/capture";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { decideDispositions, proposeGlossary } from "@/api/lib/bilingual/ai";
import type { BilingualAIDocumentContext } from "@/api/lib/bilingual/ai";
import { BILINGUAL_LIMITS } from "@/api/lib/bilingual/contract";
import {
  detectGlossaryCandidates,
  flattenBilingualRows,
} from "@/api/lib/bilingual/rows";
import { workspaceParams } from "@/api/lib/custom-schema";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readScannedBilingualDocx } from "@/api/lib/file-scan/document-parsers";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

const PREPARE_TIMEOUT_MS = 150_000;

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "bilingual.prepare" },
  contentDelivery: {
    type: "none",
    reason:
      "Returns translation preparation metadata rather than stored-file bytes.",
  },
  description:
    "Read the rows of a bilingual (two-column) document and propose, for review, what to do with each row and which glossary renderings to use.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "document_processing" },
  params: workspaceParams({}),
  body: prepareBilingualTranslationBodySchema,
  requiresUsage: { actionType: "doc_review", modelTask: "chat" },
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies WorkspaceHandlerConfig;

const prepareBilingualTranslation = createSafeHandler(
  config,
  async function* ({
    modelAdmission,
    body,
    request,
    safeDb,
    session,
    user,
    workspaceId,
    getOrgAISettings,
  }) {
    const {
      managedAIResidency,
      orgAIConfig,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = await getOrgAISettings();
    if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
      return Result.err(storedAIConfigUnreadableError());
    }

    if (body.sourceLang.toLowerCase() === body.targetLang.toLowerCase()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Source and target language must differ",
        }),
      );
    }

    const loaded = yield* Result.await(
      loadEntityVersionDocxBuffer({
        safeDb,
        organizationId: session.activeOrganizationId,
        workspaceId,
        entityId: body.entityId,
        fileFieldId: body.fieldId,
      }),
    );

    const manifest = await Result.tryPromise({
      try: async () =>
        await readScannedBilingualDocx(loaded.scanned, "interactive"),
      catch: (cause) => cause,
    });
    if (Result.isError(manifest)) {
      const refusal = docxParserRefusalHandlerError(manifest.error);
      if (refusal !== null) {
        return Result.err(refusal);
      }
      captureError(
        manifest.error,
        handlerErrorContext(
          "bilingualtranslations.prepareBilingualTranslation.manifest_error",
          { source: "bilingual-prepare" },
        ),
      );
      return Result.err(
        new HandlerError({
          status: 422,
          message: "The document could not be read",
        }),
      );
    }
    const { units, dropped } = flattenBilingualRows(manifest.value);
    if (units.length === 0) {
      return Result.err(
        new HandlerError({
          status: 422,
          message:
            "This document has no bilingual table. Create a bilingual version first.",
        }),
      );
    }
    if (units.length > BILINGUAL_LIMITS.rowsMax) {
      return Result.err(
        new HandlerError({
          status: 422,
          message: `The document has ${units.length} rows; at most ${BILINGUAL_LIMITS.rowsMax} can be translated in one run.`,
        }),
      );
    }

    const organizationId = session.activeOrganizationId;
    const context: BilingualAIDocumentContext = {
      admission: configuredModelAdmission({ modelAdmission }),
      organizationId,
      workspaceId,
      orgAIConfig,
      managedAIResidency,
      promptCachingEnabled,
      abortSignal: AbortSignal.any([
        request.signal,
        AbortSignal.timeout(PREPARE_TIMEOUT_MS),
      ]),
      scopeKey: loaded.entityVersionId,
      sourceDocument: units,
      usageMetering: {
        actionType: "doc_review",
        organizationId,
        safeDb,
        serviceTier: "standard",
        userId: user.id,
        workspaceId,
      },
    };
    const languages = {
      type: "explicit-source",
      sourceLang: body.sourceLang,
      targetLang: body.targetLang,
    } as const;
    const texts = units.map((unit) => unit.sourceText);

    const prepared = await Result.tryPromise({
      try: async () => {
        const [rows, glossary] = await Promise.all([
          decideDispositions(units, languages, context),
          proposeGlossary(
            detectGlossaryCandidates(texts),
            texts,
            languages,
            context,
          ),
        ]);
        return { rows, glossary };
      },
      catch: (cause) => cause,
    });
    if (Result.isError(prepared)) {
      captureError(
        prepared.error,
        handlerErrorContext(
          "bilingualtranslations.prepareBilingualTranslation.prepared_error",
          { source: "bilingual-prepare" },
        ),
      );
      return Result.err(
        new HandlerError({
          status: 502,
          code: "internal_error",
          message: "The translation could not be prepared. Try again.",
        }),
      );
    }

    return Result.ok({
      entityVersionId: loaded.entityVersionId,
      rows: prepared.value.rows,
      glossary: prepared.value.glossary,
      droppedRows: dropped,
    });
  },
);

export default prepareBilingualTranslation;
