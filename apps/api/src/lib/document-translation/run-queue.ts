import { panic, Result } from "better-result";
import { DelayedError } from "bullmq";
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import type { PermissionInput } from "@stll/permissions";
import { Temporal } from "@stll/time";

import type { rootDb, Transaction } from "@/api/db/root";
import {
  documentTranslationRuns,
  documentTranslationUnits,
} from "@/api/db/schema";
import { loadOrgAISettings } from "@/api/lib/ai-config-loader";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { createAuditRecorder } from "@/api/lib/audit-log";
import {
  decideDispositions,
  proposeGlossary,
  translateFormattedBatch,
} from "@/api/lib/bilingual/ai";
import type {
  BilingualAIContext,
  TranslationContextRow,
  TranslationLanguages,
} from "@/api/lib/bilingual/ai";
import { applyBilingualEdits } from "@/api/lib/bilingual/apply-edits";
import {
  BILINGUAL_LIMITS,
  BILINGUAL_ROW_DISPOSITION,
  BILINGUAL_TABLE_LAYOUT,
} from "@/api/lib/bilingual/contract";
import {
  applyFormattedBilingualTranslations,
  extractFormattedBilingualUnits,
} from "@/api/lib/bilingual/formatting";
import type {
  BilingualFormattedTranslation,
  FormattedBilingualUnit,
} from "@/api/lib/bilingual/formatting";
import type { StoredRow } from "@/api/lib/bilingual/operations";
import {
  detectGlossaryCandidates,
  flattenBilingualRows,
} from "@/api/lib/bilingual/rows";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { BullMqWorker, createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import { requeueDeterministicJob } from "@/api/lib/bullmq-requeue";
import type { RequeueableQueue } from "@/api/lib/bullmq-requeue";
import {
  hasCurrentActiveWorkspaceMemberPermission,
  requireCurrentActiveWorkspaceMemberPermission,
} from "@/api/lib/db/member-authority";
import { translateDocument, translateTextBatches } from "@/api/lib/deepl/deepl";
import { translateTaggedSegments } from "@/api/lib/document-translation/ai";
import { runBilingualTranslationBatches } from "@/api/lib/document-translation/bilingual-batch-runner";
import {
  commentTaggedText,
  unwrapCommentTranslation,
} from "@/api/lib/document-translation/comment-markers";
import {
  DOCUMENT_TRANSLATION_COMMENT_POLICY,
  DOCUMENT_TRANSLATION_ENGINE,
  DOCUMENT_TRANSLATION_LIMITS,
  DOCUMENT_TRANSLATION_OUTPUT,
  DOCUMENT_TRANSLATION_RUN_ACTIVE_STATUSES,
} from "@/api/lib/document-translation/contract";
import type {
  DocumentTranslationCommentPolicy,
  DocumentTranslationEngine,
  DocumentTranslationOutput,
  DocumentTranslationRunErrorCode,
  DocumentTranslationRunStatus,
} from "@/api/lib/document-translation/contract";
import { mapDeepLCommentTranslations } from "@/api/lib/document-translation/deepl-comments";
import { readDeepLCredential } from "@/api/lib/document-translation/deepl-credential";
import {
  applyDocxCommentPolicy,
  type DocxCommentTranslationUnit,
  DocxReviewError,
  readDocxCommentTranslationUnits,
  resolveDocxToFinal,
} from "@/api/lib/document-translation/docx-review";
import {
  buildBilingualFileName,
  resolveTranslatedOutput,
} from "@/api/lib/document-translation/output";
import { documentTranslationProviderErrorCode } from "@/api/lib/document-translation/provider-error";
import {
  applyDocxTranslationSegments,
  DocxTranslationError,
  extractDocxTranslationSegments,
} from "@/api/lib/document-translation/segments";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { validateDocxBuffer } from "@/api/lib/entity-versions/validate-docx-buffer";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import {
  createBilingualDocxFromScanned,
  readScannedBilingualDocx,
} from "@/api/lib/file-scan/document-parsers";
import { isTransientDocxParserError } from "@/api/lib/file-scan/docx-parser-errors";
import { scanUpload } from "@/api/lib/file-scan/scan-upload";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  detectFileEncryption,
  uploadFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { WorkRefusal } from "@/api/lib/load/work-admission";
import { startNonOverlappingInterval } from "@/api/lib/non-overlapping-interval";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { runBackgroundJob } from "@/api/lib/rate-limit/queued-action-admission";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import {
  brandPersistedDocumentTranslationRunId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

const QUEUE_NAME = "document-translation-runs";
const JOB_NAME = "run-document-translation";
const WORKER_CONCURRENCY = 2;
const JOB_ATTEMPTS = 1;
const BUSY_RETRY_DELAYS_MS = [15_000, 60_000, 300_000] as const;
const TIMEOUT_RETRY_DELAYS_MS = [15_000, 15_000, 15_000] as const;
const QUEUE_OPERATION_TIMEOUT_MS = 2000;
const RUN_TIMEOUT_MS = 45 * 60 * 1000;
const ORPHAN_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const STUCK_RUNNING_MS = 60 * 60 * 1000;
const RECONCILE_BATCH_MAX = 100;

type DocumentTranslationRunJobData = {
  runId: string;
  workspaceId: string;
  organizationId: string;
  userId: string;
  parserRetries?: number | undefined;
};

export type EnqueueDocumentTranslationRunArgs = {
  runId: SafeId<"documentTranslationRun">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const getQueue = createLazyBullMqQueue<DocumentTranslationRunJobData>({
  name: QUEUE_NAME,
  connectionOptions: {
    connectionTimeout: QUEUE_OPERATION_TIMEOUT_MS,
    enableOfflineQueue: false,
  },
  defaultJobOptions: {
    attempts: JOB_ATTEMPTS,
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

const runJob = ({
  runId,
  workspaceId,
  organizationId,
  userId,
}: EnqueueDocumentTranslationRunArgs) => ({
  name: JOB_NAME,
  data: { runId, workspaceId, organizationId, userId },
  opts: { jobId: createBullMqJobId(workspaceId, runId) },
});

export const enqueueDocumentTranslationRun = async (
  args: EnqueueDocumentTranslationRunArgs,
): Promise<void> => {
  await enqueueDocumentTranslationRunJob({ args, queue: getQueue() });
};

export const enqueueDocumentTranslationRunJob = async ({
  args,
  queue,
}: {
  args: EnqueueDocumentTranslationRunArgs;
  queue: RequeueableQueue<DocumentTranslationRunJobData>;
}): Promise<void> => {
  const { name, data, opts } = runJob(args);
  await requeueDeterministicJob({ data, jobId: opts.jobId, name, queue });
};

const enqueueDocumentTranslationRuns = async (
  runs: readonly EnqueueDocumentTranslationRunArgs[],
): Promise<number> => {
  const outcomes = await Promise.all(
    runs.map(
      async (run) =>
        await Result.tryPromise({
          try: async () => await enqueueDocumentTranslationRun(run),
          catch: (cause) => cause,
        }),
    ),
  );
  let handedOff = 0;
  for (const [index, outcome] of outcomes.entries()) {
    if (Result.isError(outcome)) {
      captureError(
        outcome.error,
        handlerErrorContext(
          "documenttranslation.enqueueDocumentTranslationRuns.outcome_error",
          { runId: runs.at(index)?.runId ?? "" },
        ),
      );
      continue;
    }
    handedOff += 1;
  }
  return handedOff;
};

type RunActor = RootRunActor<"documentTranslationRun">;

const DOCUMENT_TRANSLATION_RUN_PERMISSIONS = {
  entity: ["create"],
} as const satisfies PermissionInput;

const requireRunAuthority = async (
  actor: RunActor,
  tx: Transaction,
): Promise<void> => {
  await requireCurrentActiveWorkspaceMemberPermission({
    db: tx,
    organizationId: actor.organizationId,
    userId: actor.userId,
    workspaceId: actor.workspaceId,
    permissions: DOCUMENT_TRANSLATION_RUN_PERMISSIONS,
  });
};

const authorizedWrite = async <T>(
  actor: RunActor,
  write: (tx: Transaction) => T | Promise<T>,
): Promise<T> =>
  await actor.writeDb(async (tx) => {
    await requireRunAuthority(actor, tx);
    return await write(tx);
  });

const authorizeModelDispatch = async (actor: RunActor): Promise<void> => {
  await authorizedWrite(actor, () => undefined);
};

const brandActor = (data: DocumentTranslationRunJobData): RunActor =>
  createRootRunActor(data, brandPersistedDocumentTranslationRunId);

type ClaimedRun = {
  entityId: SafeId<"entity">;
  fileFieldId: SafeId<"field">;
  entityVersionId: SafeId<"entityVersion">;
  sourceFileId: SafeId<"userFile">;
  sourceFileName: string;
  sourceMimeType: string;
  output: DocumentTranslationOutput;
  engine: DocumentTranslationEngine;
  commentPolicy: DocumentTranslationCommentPolicy | null;
  sourceLang: string;
  targetLang: string;
};

const RUN_AUTHORITY_REVOKED = "authority_revoked" as const;

const translationLanguagesForRun = (
  run: Pick<ClaimedRun, "sourceLang" | "targetLang">,
): TranslationLanguages =>
  // Runs created before source inference became the default retain their
  // explicit instruction while every new run takes the target-only branch.
  run.sourceLang === "auto"
    ? { type: "automatic-source", targetLang: run.targetLang }
    : {
        type: "explicit-source",
        sourceLang: run.sourceLang,
        targetLang: run.targetLang,
      };

const claimRun = async (
  actor: RunActor,
): Promise<ClaimedRun | typeof RUN_AUTHORITY_REVOKED | null> => {
  const claimed = await actor.writeDb(async (tx) => {
    // audit: skip — lifecycle bookkeeping on the run audited at create.
    const rows = await tx
      .update(documentTranslationRuns)
      .set({ status: "preparing", startedAt: new Date() })
      .where(
        and(
          eq(documentTranslationRuns.id, actor.runId),
          eq(documentTranslationRuns.workspaceId, actor.workspaceId),
          eq(documentTranslationRuns.status, "queued"),
        ),
      )
      .returning({
        entityId: documentTranslationRuns.entityId,
        fileFieldId: documentTranslationRuns.fileFieldId,
        entityVersionId: documentTranslationRuns.entityVersionId,
        sourceFileId: documentTranslationRuns.sourceFileId,
        sourceFileName: documentTranslationRuns.sourceFileName,
        sourceMimeType: documentTranslationRuns.sourceMimeType,
        output: documentTranslationRuns.output,
        engine: documentTranslationRuns.engine,
        commentPolicy: documentTranslationRuns.commentPolicy,
        sourceLang: documentTranslationRuns.sourceLang,
        targetLang: documentTranslationRuns.targetLang,
      });
    const row = rows.at(0);
    if (!row) {
      return null;
    }
    const authorized = await hasCurrentActiveWorkspaceMemberPermission({
      db: tx,
      organizationId: actor.organizationId,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      permissions: DOCUMENT_TRANSLATION_RUN_PERMISSIONS,
    });
    if (authorized) {
      return row;
    }
    return RUN_AUTHORITY_REVOKED;
  });
  if (claimed === RUN_AUTHORITY_REVOKED) {
    return RUN_AUTHORITY_REVOKED;
  }
  if (!claimed) {
    return null;
  }
  return { ...claimed, sourceLang: claimed.sourceLang ?? "auto" };
};

type ActiveRunStage = Extract<
  DocumentTranslationRunStatus,
  "preparing" | "translating" | "assembling" | "validating"
>;

const transitionStage = async (
  actor: RunActor,
  from: ActiveRunStage,
  to: ActiveRunStage,
): Promise<boolean> =>
  await authorizedWrite(actor, async (tx) => {
    // audit: skip — lifecycle bookkeeping on the run audited at create.
    const transitioned = await tx
      .update(documentTranslationRuns)
      .set({ status: to })
      .where(
        and(
          eq(documentTranslationRuns.id, actor.runId),
          eq(documentTranslationRuns.status, from),
        ),
      )
      .returning({ id: documentTranslationRuns.id });
    return transitioned.length === 1;
  });

const failRedeliveredRun = async (actor: RunActor): Promise<boolean> =>
  await actor.writeDb(async (tx) => {
    // A stalled BullMQ delivery means the previous worker lost its lease. AI
    // calls are intentionally one-shot, so fail the durable run immediately
    // rather than resuming it and double-spending metered work. Every later
    // stage transition is compare-and-set, fencing the stale worker before it
    // can publish an output.
    const failed = await tx
      .update(documentTranslationRuns)
      .set({ status: "failed", errorCode: "internal", finishedAt: new Date() })
      .where(
        and(
          eq(documentTranslationRuns.id, actor.runId),
          eq(documentTranslationRuns.workspaceId, actor.workspaceId),
          inArray(documentTranslationRuns.status, [
            "preparing",
            "translating",
            "assembling",
            "validating",
          ]),
        ),
      )
      .returning({ id: documentTranslationRuns.id });
    return failed.length === 1;
  });

const setRunFailed = async (
  actor: RunActor,
  errorCode: DocumentTranslationRunErrorCode,
): Promise<void> => {
  await actor.writeDb(async (tx) => {
    // audit: skip — lifecycle bookkeeping on the run audited at create.
    await tx
      .update(documentTranslationRuns)
      .set({ status: "failed", errorCode, finishedAt: new Date() })
      .where(
        and(
          eq(documentTranslationRuns.id, actor.runId),
          inArray(documentTranslationRuns.status, [
            ...DOCUMENT_TRANSLATION_RUN_ACTIVE_STATUSES,
          ]),
        ),
      );
  });
};

/**
 * The run pinned the version, the file, and its type when it was created;
 * a source that drifted on any of them is a different document, and the
 * run fails rather than translating what the user did not ask for.
 */
const loadPinnedSource = async (
  actor: RunActor,
  run: ClaimedRun,
): Promise<Result<ScannedFile, DocumentTranslationRunErrorCode>> => {
  const file = await resolveEntityVersionFile({
    safeDb: actor.inputSafeDb,
    workspaceId: actor.workspaceId,
    entityId: run.entityId,
    fileFieldId: run.fileFieldId,
    allowReadOnly: true,
  });
  if (Result.isError(file)) {
    return Result.err("document_unresolved");
  }
  if (
    file.value.entityVersionId !== run.entityVersionId ||
    file.value.fileId !== run.sourceFileId ||
    file.value.mimeType !== run.sourceMimeType
  ) {
    return Result.err("document_changed");
  }
  const bytes = await readEntityVersionFile(file.value, actor.organizationId);
  return Result.isError(bytes)
    ? Result.err("document_unresolved")
    : Result.ok(bytes.value);
};

const createAIContext = async ({
  actor,
  admission,
  run,
}: {
  actor: RunActor;
  admission: ModelDispatchAdmission;
  run: ClaimedRun;
}): Promise<Result<BilingualAIContext, HandlerError>> => {
  const settings = await authorizedWrite(
    actor,
    async (tx) => await loadOrgAISettings(tx, actor),
  );
  if (Result.isError(settings)) {
    return Result.err(settings.error);
  }
  const { orgAIConfig, managedAIResidency, promptCachingEnabled } =
    settings.value;
  return Result.ok({
    admission,
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    orgAIConfig,
    managedAIResidency,
    promptCachingEnabled,
    abortSignal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    scopeKey: run.entityVersionId,
    usageMetering: {
      actionType: "doc_review",
      organizationId: actor.organizationId,
      safeDb: actor.writeSafeDb,
      serviceTier: "standard",
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    },
  });
};

const setTotal = async (actor: RunActor, total: number): Promise<void> => {
  await authorizedWrite(actor, async (tx) => {
    // audit: skip — progress bookkeeping on the run audited at create.
    await tx
      .update(documentTranslationRuns)
      .set({ total, completed: 0 })
      .where(eq(documentTranslationRuns.id, actor.runId));
  });
};

const updateTranslatedUnits = async (
  actor: RunActor,
  updates: readonly { unitKey: string; targetText: string }[],
): Promise<void> => {
  if (updates.length === 0) {
    return;
  }
  await authorizedWrite(actor, async (tx) => {
    // audit: skip — unit and progress bookkeeping inside the audited run.
    const updatesPayload = JSON.stringify(
      updates.map((update) => ({
        unit_key: update.unitKey,
        target_text: update.targetText,
      })),
    );
    await tx.execute(sql`
      UPDATE ${documentTranslationUnits} AS u
      SET status = 'translated', target_text = v.target_text, updated_at = now()
      FROM jsonb_to_recordset(${updatesPayload}::text::jsonb) AS v(unit_key text, target_text text)
      WHERE u.run_id = ${actor.runId}
        AND u.workspace_id = ${actor.workspaceId}
        AND u.unit_key = v.unit_key
    `);
    await tx
      .update(documentTranslationRuns)
      .set({
        completed: sql`LEAST(${documentTranslationRuns.total}, ${documentTranslationRuns.completed} + ${updates.length})`,
      })
      .where(eq(documentTranslationRuns.id, actor.runId));
  });
};

type TranslationOutput = {
  buffer: ArrayBuffer | Uint8Array;
  fileName: string;
  mimeType: string;
  warnings: string[];
};

const loadDeepLApiKey = async (
  actor: RunActor,
): Promise<Result<string, "provider_unavailable">> => {
  await authorizeModelDispatch(actor);
  const settings = await actor.writeSafeDb((tx) =>
    tx.query.organizationSettings.findFirst({
      where: { organizationId: { eq: actor.organizationId } },
      columns: { deeplApiKeyEncrypted: true, deeplApiKeyIv: true },
    }),
  );
  if (Result.isError(settings)) {
    return Result.err("provider_unavailable");
  }
  const decrypted = await readDeepLCredential(
    actor.organizationId,
    settings.value,
  );
  if (Result.isError(decrypted)) {
    captureError(
      decrypted.error,
      handlerErrorContext(
        "documenttranslation.loadDeepLApiKey.decrypted_error",
        { runId: actor.runId },
      ),
    );
    return Result.err("provider_unavailable");
  }
  return decrypted.value === null
    ? Result.err("provider_unavailable")
    : Result.ok(decrypted.value);
};

const translateCommentsWithAI = async (
  actor: RunActor,
  comments: readonly DocxCommentTranslationUnit[],
  run: ClaimedRun,
  context: BilingualAIContext,
): Promise<Result<Map<number, string>, DocumentTranslationRunErrorCode>> => {
  const translated = new Map<number, string>();
  for (const comment of comments) {
    if (comment.text === "") {
      translated.set(comment.id, "");
    }
  }
  const pending = comments.filter((comment) => comment.text !== "");
  const itemBatches = chunkItems(
    pending,
    DOCUMENT_TRANSLATION_LIMITS.batchSize,
  )[Symbol.iterator]();
  const translateNextBatch = async (): Promise<
    Result<void, DocumentTranslationRunErrorCode>
  > => {
    const nextBatch = itemBatches.next();
    if (nextBatch.done) {
      return Result.ok();
    }
    const batch = nextBatch.value;
    const response = await Result.tryPromise({
      try: async () => {
        await authorizeModelDispatch(actor);
        return await translateTaggedSegments({
          segments: batch.map((comment) => ({
            id: `comment:${comment.id}`,
            taggedText: commentTaggedText(comment),
          })),
          preceding: [],
          languages: translationLanguagesForRun(run),
          context,
        });
      },
      catch: (cause) => cause,
    });
    if (Result.isError(response)) {
      captureError(
        response.error,
        handlerErrorContext(
          "documenttranslation.translateNextBatch.response_error",
          { runId: actor.runId },
        ),
      );
      return Result.err(documentTranslationProviderErrorCode(response.error));
    }
    for (const comment of batch) {
      const tagged = response.value.get(`comment:${comment.id}`);
      const text =
        tagged === undefined ? null : unwrapCommentTranslation(comment, tagged);
      if (text === null) {
        return Result.err("translation_failed");
      }
      translated.set(comment.id, text);
    }
    return await translateNextBatch();
  };
  const result = await translateNextBatch();
  return Result.isError(result) ? result : Result.ok(translated);
};

const translateCommentsWithDeepL = async (
  actor: RunActor,
  comments: readonly DocxCommentTranslationUnit[],
  run: ClaimedRun,
  apiKey: string,
): Promise<Result<Map<number, string>, DocumentTranslationRunErrorCode>> => {
  const pending = comments.filter((comment) => comment.text !== "");
  const response = await Result.tryPromise({
    try: async () => {
      await authorizeModelDispatch(actor);
      return await translateTextBatches({
        apiKey,
        texts: pending.map((comment) => comment.text),
        targetLang: run.targetLang,
        sourceLang: run.sourceLang === "auto" ? undefined : run.sourceLang,
        formality: "prefer_more",
      });
    },
    catch: (cause) => cause,
  });
  if (Result.isError(response)) {
    captureError(
      response.error,
      handlerErrorContext(
        "documenttranslation.translateCommentsWithDeepL.response_error",
        { runId: actor.runId },
      ),
    );
    return Result.err(documentTranslationProviderErrorCode(response.error));
  }
  return mapDeepLCommentTranslations(comments, response.value);
};

const translateWithDeepL = async (
  actor: RunActor,
  run: ClaimedRun,
  source: ArrayBuffer,
  apiKey: string,
): Promise<Result<TranslationOutput, DocumentTranslationRunErrorCode>> => {
  const translated = await Result.tryPromise({
    try: async () => {
      await authorizeModelDispatch(actor);
      return await translateDocument({
        apiKey,
        file: new Uint8Array(source),
        fileName: run.sourceFileName,
        mimeType: run.sourceMimeType,
        targetLang: run.targetLang,
        sourceLang: run.sourceLang === "auto" ? undefined : run.sourceLang,
        formality: "prefer_more",
      });
    },
    catch: (cause) => cause,
  });
  if (Result.isError(translated)) {
    captureError(
      translated.error,
      handlerErrorContext(
        "documenttranslation.translateWithDeepL.translated_error",
        { runId: actor.runId },
      ),
    );
    return Result.err(documentTranslationProviderErrorCode(translated.error));
  }
  const output = resolveTranslatedOutput({
    sourceFileName: run.sourceFileName,
    sourceMimeType: run.sourceMimeType,
    targetLang: run.targetLang,
  });
  await setTotal(actor, 1);
  await authorizedWrite(actor, async (tx) => {
    await tx
      .update(documentTranslationRuns)
      .set({ completed: 1 })
      .where(eq(documentTranslationRuns.id, actor.runId));
  });
  return Result.ok({
    buffer: translated.value.bytes,
    fileName: output.fileName,
    mimeType: output.mimeType,
    warnings: [],
  });
};

const translateDocxWithAI = async (
  actor: RunActor,
  run: ClaimedRun,
  source: ArrayBuffer,
  context: BilingualAIContext,
): Promise<Result<TranslationOutput, DocumentTranslationRunErrorCode>> => {
  const extracted = (
    await Result.tryPromise({
      try: async () => await extractDocxTranslationSegments(source),
      catch: (cause) => cause,
    })
  ).andThen((document) => document);
  if (Result.isError(extracted)) {
    return Result.err(
      DocxTranslationError.is(extracted.error) &&
        extracted.error.reason === "unsupported-review-markup"
        ? "unsupported_review_markup"
        : "unsupported_format",
    );
  }
  const allSegments = extracted.value.segments;
  const segments = allSegments.filter((segment) => segment.text.trim() !== "");
  if (
    segments.length === 0 ||
    segments.length > DOCUMENT_TRANSLATION_LIMITS.unitsMax ||
    segments.some(
      (segment) =>
        segment.taggedText.length > DOCUMENT_TRANSLATION_LIMITS.unitTextMax,
    )
  ) {
    return Result.err("unsupported_format");
  }
  await authorizedWrite(actor, async (tx) => {
    await tx.insert(documentTranslationUnits).values(
      segments.map((segment, ordinal) => ({
        id: createSafeId<"documentTranslationUnit">(),
        organizationId: actor.organizationId,
        workspaceId: actor.workspaceId,
        runId: actor.runId,
        unitKey: segment.segmentId,
        ordinal,
        sourceText: segment.text,
        application: {
          type: "docxSegment" as const,
          segmentId: segment.segmentId,
          taggedSourceText: segment.taggedText,
        },
      })),
    );
  });
  await setTotal(actor, segments.length);

  const translated = new Map<string, string>();
  const itemBatches = chunkItems(
    segments,
    DOCUMENT_TRANSLATION_LIMITS.batchSize,
  )[Symbol.iterator]();
  const translateNextBatch = async (
    index: number,
  ): Promise<Result<void, DocumentTranslationRunErrorCode>> => {
    const nextBatch = itemBatches.next();
    if (nextBatch.done) {
      return Result.ok();
    }
    const batch = nextBatch.value;
    const preceding = segments
      .slice(0, index)
      .slice(-DOCUMENT_TRANSLATION_LIMITS.contextUnits);
    const result = await Result.tryPromise({
      try: async () => {
        await authorizeModelDispatch(actor);
        return await translateTaggedSegments({
          segments: batch.map((segment) => ({
            id: segment.segmentId,
            taggedText: segment.taggedText,
          })),
          preceding: preceding.map((segment) => ({
            id: segment.segmentId,
            taggedText: translated.get(segment.segmentId) ?? segment.taggedText,
          })),
          languages: translationLanguagesForRun(run),
          context,
        });
      },
      catch: (cause) => cause,
    });
    if (Result.isError(result)) {
      captureError(
        result.error,
        handlerErrorContext(
          "documenttranslation.translateNextBatch.result_error",
          { runId: actor.runId },
        ),
      );
      return Result.err(documentTranslationProviderErrorCode(result.error));
    }
    const updates: { unitKey: string; targetText: string }[] = [];
    for (const segment of batch) {
      const targetText = result.value.get(segment.segmentId);
      if (targetText === undefined) {
        return Result.err("translation_failed");
      }
      translated.set(segment.segmentId, targetText);
      updates.push({ unitKey: segment.segmentId, targetText });
    }
    await updateTranslatedUnits(actor, updates);
    return await translateNextBatch(
      index + DOCUMENT_TRANSLATION_LIMITS.batchSize,
    );
  };
  const translation = await translateNextBatch(0);
  if (Result.isError(translation)) {
    return translation;
  }

  if (!(await transitionStage(actor, "translating", "assembling"))) {
    return Result.err("internal");
  }
  const applied = (
    await Result.tryPromise({
      try: async () =>
        await applyDocxTranslationSegments(
          source,
          allSegments.map((segment) => ({
            segmentId: segment.segmentId,
            taggedText: translated.get(segment.segmentId) ?? segment.taggedText,
          })),
        ),
      catch: (cause) => cause,
    })
  ).andThen((patched) => patched);
  if (Result.isError(applied)) {
    captureError(
      applied.error,
      handlerErrorContext(
        "documenttranslation.translateDocxWithAI.applied_error",
        { runId: actor.runId },
      ),
    );
    return Result.err("format_validation_failed");
  }
  const output = resolveTranslatedOutput({
    sourceFileName: run.sourceFileName,
    sourceMimeType: DOCX_MIME_TYPE,
    targetLang: run.targetLang,
  });
  return Result.ok({
    buffer: applied.value,
    fileName: output.fileName,
    mimeType: output.mimeType,
    warnings: [],
  });
};

const translateBilingualWithAI = async (
  actor: RunActor,
  run: ClaimedRun,
  source: ScannedFile,
  context: BilingualAIContext,
): Promise<Result<TranslationOutput, DocumentTranslationRunErrorCode>> => {
  const conversion = await Result.tryPromise({
    try: async () =>
      await createBilingualDocxFromScanned(source, {
        targetStyleSuffix: run.targetLang,
        borders: "none",
        tableLayout: BILINGUAL_TABLE_LAYOUT,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(conversion)) {
    return Result.err("unsupported_format");
  }
  const manifest = await Result.tryPromise({
    try: async () =>
      await readScannedBilingualDocx(conversion.value.file, "background"),
    catch: (cause) => cause,
  });
  if (Result.isError(manifest)) {
    if (isTransientDocxParserError(manifest.error)) {
      throw manifest.error;
    }
    return Result.err("unsupported_format");
  }
  const { units, dropped } = flattenBilingualRows(manifest.value);
  if (
    units.length === 0 ||
    units.length > BILINGUAL_LIMITS.rowsMax ||
    dropped > 0
  ) {
    return Result.err("unsupported_format");
  }
  const formatted = await Result.tryPromise({
    try: async () =>
      await extractFormattedBilingualUnits(conversion.value.buffer, units),
    catch: (cause) => cause,
  });
  if (Result.isError(formatted)) {
    return Result.err("unsupported_format");
  }
  const documentContext = {
    ...context,
    sourceDocument: formatted.value,
  };
  const languages = translationLanguagesForRun(run);
  const texts = formatted.value.map((unit) => unit.sourceText);
  const prepared = await Result.tryPromise({
    try: async () => {
      const [rows, glossary] = await Promise.all([
        authorizeModelDispatch(actor).then(
          async () =>
            await decideDispositions(
              formatted.value,
              languages,
              documentContext,
            ),
        ),
        authorizeModelDispatch(actor).then(
          async () =>
            await proposeGlossary(
              detectGlossaryCandidates(texts),
              texts,
              languages,
              documentContext,
            ),
        ),
      ]);
      return { rows, glossary };
    },
    catch: (cause) => cause,
  });
  if (Result.isError(prepared)) {
    return Result.err(documentTranslationProviderErrorCode(prepared.error));
  }
  const rows: StoredRow[] = prepared.value.rows.map((row) => ({
    ...row,
    status: "pending",
    targetText: null,
  }));
  const pending = rows.filter(
    (row) => row.disposition !== BILINGUAL_ROW_DISPOSITION.KEEP,
  );
  if (pending.length === 0) {
    return Result.err("translation_failed");
  }
  await authorizedWrite(actor, async (tx) => {
    await tx.insert(documentTranslationUnits).values(
      rows.map((row) => ({
        id: createSafeId<"documentTranslationUnit">(),
        organizationId: actor.organizationId,
        workspaceId: actor.workspaceId,
        runId: actor.runId,
        unitKey: row.rowId,
        ordinal: row.ordinal,
        sourceText: row.sourceText,
        application: {
          type: "bilingualRow" as const,
          rowId: row.rowId,
          kind: row.kind,
          inTable: row.inTable,
          disposition: row.disposition,
          sourceParaId: row.sourceParaId,
        },
      })),
    );
  });
  await setTotal(actor, pending.length);

  const translated = new Map<string, string>();
  const formattedTranslations = new Map<
    string,
    BilingualFormattedTranslation
  >();
  const formattedByRowId = new Map(
    formatted.value.map((unit) => [unit.rowId, unit]),
  );
  const translateBatch = async (
    batch: readonly StoredRow[],
  ): Promise<Result<void, DocumentTranslationRunErrorCode>> => {
    const first = batch.at(0);
    if (!first) {
      return Result.ok();
    }
    const preceding: TranslationContextRow[] = rows
      .filter(
        (row) =>
          row.ordinal < first.ordinal &&
          row.disposition !== BILINGUAL_ROW_DISPOSITION.KEEP,
      )
      .slice(-BILINGUAL_LIMITS.contextRows)
      .map((row) => ({
        sourceText: row.sourceText,
        targetText: translated.get(row.rowId) ?? null,
      }));
    const formattedBatch: FormattedBilingualUnit[] = [];
    for (const row of batch) {
      const formattedUnit = formattedByRowId.get(row.rowId);
      if (!formattedUnit) {
        return Result.err("translation_failed");
      }
      formattedBatch.push(formattedUnit);
    }
    const attempted = await Result.tryPromise({
      try: async () => {
        await authorizeModelDispatch(actor);
        return await translateFormattedBatch(
          {
            batch: formattedBatch,
            preceding,
            glossary: prepared.value.glossary,
          },
          languages,
          documentContext,
        );
      },
      catch: (cause) => cause,
    });
    if (Result.isError(attempted)) {
      return Result.err(documentTranslationProviderErrorCode(attempted.error));
    }
    if (Result.isError(attempted.value)) {
      return Result.err(
        documentTranslationProviderErrorCode(attempted.value.error),
      );
    }
    const updates: { unitKey: string; targetText: string }[] = [];
    for (const row of batch) {
      const formattedTranslation = attempted.value.value.get(row.ordinal);
      if (formattedTranslation === undefined) {
        return Result.err("translation_failed");
      }
      const targetText = formattedTranslation.text;
      translated.set(row.rowId, targetText);
      formattedTranslations.set(row.rowId, formattedTranslation);
      updates.push({ unitKey: row.rowId, targetText });
    }
    await updateTranslatedUnits(actor, updates);
    return Result.ok();
  };
  const translation = await runBilingualTranslationBatches({
    items: pending,
    translate: translateBatch,
  });
  if (Result.isError(translation)) {
    return translation;
  }

  if (!(await transitionStage(actor, "translating", "assembling"))) {
    return Result.err("internal");
  }
  const formattedBuffer = await Result.tryPromise({
    try: async () =>
      await applyFormattedBilingualTranslations(
        conversion.value.buffer,
        rows,
        formattedTranslations,
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(formattedBuffer)) {
    captureError(
      formattedBuffer.error,
      handlerErrorContext(
        "documenttranslation.translateBilingualWithAI.formattedBuffer_error",
        { runId: actor.runId },
      ),
    );
    return Result.err("format_validation_failed");
  }
  // The formatting pass rewrote the package outside folio, so its output is
  // scanned before folio parses it again.
  const scannedFormatted = await scanUpload({
    bytes: formattedBuffer.value,
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: run.sourceFileName,
  });
  if (Result.isError(scannedFormatted)) {
    captureError(
      scannedFormatted.error,
      handlerErrorContext(
        "documenttranslation.translateBilingualWithAI.scannedFormatted_error",
        { runId: actor.runId },
      ),
    );
    return Result.err("format_validation_failed");
  }
  const applied = await applyBilingualEdits(scannedFormatted.value, rows, {
    type: "formatted",
    translatedRowIds: new Set(formattedTranslations.keys()),
  });
  if (Result.isError(applied)) {
    captureError(
      applied.error,
      handlerErrorContext(
        "documenttranslation.translateBilingualWithAI.applied_error",
        { runId: actor.runId },
      ),
    );
    return Result.err("format_validation_failed");
  }
  if (applied.value.skipped.length > 0) {
    logger.warn("document_translation.operations_skipped", {
      count: String(applied.value.skipped.length),
      reasons: [
        ...new Set(applied.value.skipped.map(({ reason }) => reason)),
      ].join(","),
      runId: actor.runId,
      workspaceId: actor.workspaceId,
    });
    return Result.err("format_validation_failed");
  }
  return Result.ok({
    buffer: applied.value.buffer,
    fileName: buildBilingualFileName(
      run.sourceLang === "auto"
        ? {
            type: "automatic-source",
            sourceFileName: run.sourceFileName,
            targetLang: run.targetLang,
          }
        : {
            type: "explicit-source",
            sourceFileName: run.sourceFileName,
            sourceLang: run.sourceLang,
            targetLang: run.targetLang,
          },
    ),
    mimeType: DOCX_MIME_TYPE,
    warnings: conversion.value.warnings.slice(
      0,
      DOCUMENT_TRANSLATION_LIMITS.warningsMax,
    ),
  });
};

const executeRun = async ({
  actor,
  admission,
  run,
}: {
  actor: RunActor;
  admission: ModelDispatchAdmission;
  run: ClaimedRun;
}): Promise<DocumentTranslationRunErrorCode | null> => {
  const loaded = await loadPinnedSource(actor, run);
  if (Result.isError(loaded)) {
    return loaded.error;
  }
  let sourceFile = loaded.value;
  let comments: DocxCommentTranslationUnit[] = [];
  if (run.sourceMimeType === DOCX_MIME_TYPE) {
    const prepared = (
      await Result.tryPromise({
        try: async () => await resolveDocxToFinal(sourceFile),
        catch: (cause) => cause,
      })
    ).andThen((resolved) => resolved);
    if (Result.isError(prepared)) {
      captureError(
        prepared.error,
        handlerErrorContext("documenttranslation.executeRun.prepared_error", {
          runId: actor.runId,
        }),
      );
      return DocxReviewError.is(prepared.error)
        ? "unsupported_review_markup"
        : "unsupported_format";
    }
    sourceFile = prepared.value;
    const readComments = (
      await Result.tryPromise({
        try: async () => await readDocxCommentTranslationUnits(sourceFile),
        catch: (cause) => cause,
      })
    ).andThen((units) => units);
    if (Result.isError(readComments)) {
      captureError(
        readComments.error,
        handlerErrorContext(
          "documenttranslation.executeRun.readComments_error",
          { runId: actor.runId },
        ),
      );
      return "unsupported_format";
    }
    comments = readComments.value;
    if (
      comments.length > DOCUMENT_TRANSLATION_LIMITS.unitsMax ||
      comments.some(
        (comment) =>
          comment.text.length > DOCUMENT_TRANSLATION_LIMITS.unitTextMax,
      )
    ) {
      return "unsupported_format";
    }
  }
  // Runs queued before comment-policy support preserve source comments. New
  // requests cannot omit the choice when the pinned DOCX contains comments.
  const commentPolicy =
    run.commentPolicy ?? DOCUMENT_TRANSLATION_COMMENT_POLICY.ORIGINAL;
  if (!(await transitionStage(actor, "preparing", "translating"))) {
    return "internal";
  }

  let output: Result<TranslationOutput, DocumentTranslationRunErrorCode>;
  let commentTranslations = new Map<number, string>();
  if (run.engine === DOCUMENT_TRANSLATION_ENGINE.DEEPL) {
    const apiKey = await loadDeepLApiKey(actor);
    if (Result.isError(apiKey)) {
      return apiKey.error;
    }
    if (comments.length > 0 && commentPolicy !== "original") {
      const translatedComments = await translateCommentsWithDeepL(
        actor,
        comments,
        run,
        apiKey.value,
      );
      if (Result.isError(translatedComments)) {
        return translatedComments.error;
      }
      commentTranslations = translatedComments.value;
    }
    output = await translateWithDeepL(
      actor,
      run,
      sourceFile.bytes,
      apiKey.value,
    );
  } else {
    const context = Result.flatten(
      await Result.tryPromise({
        try: async () => await createAIContext({ actor, admission, run }),
        catch: (cause) => cause,
      }),
    );
    if (Result.isError(context)) {
      return "provider_unavailable";
    }
    if (comments.length > 0 && commentPolicy !== "original") {
      const translatedComments = await translateCommentsWithAI(
        actor,
        comments,
        run,
        context.value,
      );
      if (Result.isError(translatedComments)) {
        return translatedComments.error;
      }
      commentTranslations = translatedComments.value;
    }
    if (run.output === DOCUMENT_TRANSLATION_OUTPUT.TRANSLATED) {
      output = await translateDocxWithAI(
        actor,
        run,
        sourceFile.bytes,
        context.value,
      );
    } else {
      output = await translateBilingualWithAI(
        actor,
        run,
        sourceFile,
        context.value,
      );
    }
  }
  if (Result.isError(output)) {
    return output.error;
  }
  let completedOutput = output.value;
  if (comments.length > 0) {
    // The comment policy parses the translated document; DeepL returns it
    // from a third party, so it is scanned like an upload first.
    const scannedOutput = await scanUpload({
      bytes: completedOutput.buffer,
      declaredMimeType: completedOutput.mimeType,
      fileName: completedOutput.fileName,
    });
    if (Result.isError(scannedOutput)) {
      return "format_validation_failed";
    }
    const withComments = (
      await Result.tryPromise({
        try: async () =>
          await applyDocxCommentPolicy({
            source: sourceFile,
            output: scannedOutput.value,
            policy: commentPolicy,
            translations: commentTranslations,
          }),
        catch: (cause) => cause,
      })
    ).andThen((patched) => patched);
    if (Result.isError(withComments)) {
      captureError(
        withComments.error,
        handlerErrorContext(
          "documenttranslation.executeRun.withComments_error",
          { runId: actor.runId },
        ),
      );
      return "format_validation_failed";
    }
    completedOutput = { ...completedOutput, buffer: withComments.value };
  }

  const outputStage =
    run.engine === DOCUMENT_TRANSLATION_ENGINE.DEEPL
      ? "translating"
      : "assembling";
  if (!(await transitionStage(actor, outputStage, "validating"))) {
    return "internal";
  }
  if (completedOutput.mimeType === DOCX_MIME_TYPE) {
    const validation = await validateDocxBuffer(completedOutput.buffer);
    if (!validation.valid) {
      return "format_validation_failed";
    }
  }
  const scanned = await scanUpload({
    bytes: completedOutput.buffer,
    declaredMimeType: completedOutput.mimeType,
    fileName: completedOutput.fileName,
  });
  if (Result.isError(scanned)) {
    return "format_validation_failed";
  }
  // A provider's output: its bytes decide the attribute, as an upload's do.
  const encryption = uploadFileEncryption(
    await detectFileEncryption({
      mimeType: completedOutput.mimeType,
      scanned: scanned.value,
    }),
    handlerErrorContext("documentTranslation.detectEncryption", {
      mimeType: completedOutput.mimeType,
      runId: actor.runId,
    }),
  );
  if (encryption === null) {
    return "format_validation_failed";
  }

  await authorizeModelDispatch(actor);
  const created = await createEntityFromBuffer({
    scopedDb: actor.writeDb,
    organizationId: actor.organizationId,
    workspaceId: actor.workspaceId,
    userId: actor.userId,
    recordAuditEvent: createAuditRecorder({
      execution: {
        performer: {
          type: "service",
          id: `document-translation:${actor.runId}`,
          name: "Document translation",
        },
        trigger: {
          type: "user_dispatch",
          userId: actor.userId,
          source: "action",
        },
        runId: actor.runId,
      },
      organizationId: actor.organizationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      request: new Request("http://document-translation.internal/"),
      server: null,
    }),
    buffer: completedOutput.buffer,
    fileName: completedOutput.fileName,
    mimeType: completedOutput.mimeType,
    encryption,
    scanWarnings: scanned.value.scanWarnings ?? undefined,
    authority: {
      type: "current-member",
      authorize: async (tx) => {
        await requireRunAuthority(actor, tx);
      },
    },
    afterCreate: async (tx, createdOutput) => {
      // audit: skip — lifecycle bookkeeping committed atomically with the
      // audited output entity, preventing a completed file with a stuck run.
      const completed = await tx
        .update(documentTranslationRuns)
        .set({
          status: "completed",
          errorCode: null,
          finishedAt: new Date(),
          warnings: completedOutput.warnings,
          outputEntityId: createdOutput.entityId,
          outputFieldId: createdOutput.fieldId,
          outputFileName: createdOutput.fileName,
        })
        .where(
          and(
            eq(documentTranslationRuns.id, actor.runId),
            eq(documentTranslationRuns.status, "validating"),
          ),
        )
        .returning({ id: documentTranslationRuns.id });
      if (!completed.at(0)) {
        panic("Document translation completion returned no run");
      }
    },
  });
  if (Result.isError(created)) {
    captureError(
      created.error,
      handlerErrorContext("documenttranslation.executeRun.created_error", {
        runId: actor.runId,
      }),
    );
    return "internal";
  }
  return null;
};

export type ProcessDocumentTranslationRunOptions = {
  readonly parserRetries?: number | undefined;
  readonly delayJob?:
    | ((params: {
        readonly nextAttempt: number;
        readonly delayMs: number;
      }) => Promise<never>)
    | undefined;
};

export const handleTransientParserFailure = async ({
  actor,
  error,
  parserRetries = 0,
  delayJob,
}: {
  readonly actor: Pick<RunActor, "runId" | "writeDb">;
  readonly error: unknown;
  readonly parserRetries?: number | undefined;
  readonly delayJob?:
    | ((params: {
        readonly nextAttempt: number;
        readonly delayMs: number;
      }) => Promise<never>)
    | undefined;
}): Promise<void> => {
  const isBusy = WorkRefusal.is(error);
  const delays = isBusy ? BUSY_RETRY_DELAYS_MS : TIMEOUT_RETRY_DELAYS_MS;
  const delayMs = delays[parserRetries];
  if (delayMs !== undefined && delayJob !== undefined) {
    await actor.writeDb(async (tx) => {
      // audit: skip — lifecycle bookkeeping on the run audited at create.
      await tx
        .update(documentTranslationRuns)
        .set({ status: "queued" })
        .where(
          and(
            eq(documentTranslationRuns.id, actor.runId),
            inArray(documentTranslationRuns.status, [
              ...DOCUMENT_TRANSLATION_RUN_ACTIVE_STATUSES,
            ]),
          ),
        );
    });
    // Move THIS SAME job (keeping the single deterministic jobId) to
    // delayed via BullMQ moveToDelayed + DelayedError so worker.on("failed")
    // does not fire and the reconciler sees a queue-owned delayed job.
    await delayJob({
      nextAttempt: parserRetries + 1,
      delayMs,
    });
    return;
  }
  await actor.writeDb(async (tx) => {
    // audit: skip — lifecycle bookkeeping on the run audited at create.
    await tx
      .update(documentTranslationRuns)
      .set({
        status: "failed",
        errorCode: isBusy ? "internal" : "unsupported_format",
        finishedAt: new Date(),
      })
      .where(
        and(
          eq(documentTranslationRuns.id, actor.runId),
          inArray(documentTranslationRuns.status, [
            ...DOCUMENT_TRANSLATION_RUN_ACTIVE_STATUSES,
          ]),
        ),
      );
  });
};

export const processDocumentTranslationRun = async (
  actor: RunActor,
  admission: ModelDispatchAdmission,
  options?: ProcessDocumentTranslationRunOptions,
): Promise<void> => {
  const run = await claimRun(actor);
  if (run === RUN_AUTHORITY_REVOKED) {
    await setRunFailed(actor, "internal");
    return;
  }
  if (run === null) {
    if (await failRedeliveredRun(actor)) {
      logger.warn("document_translation.redelivery_failed_run", {
        runId: actor.runId,
        workspaceId: actor.workspaceId,
      });
    }
    return;
  }
  const result = await Result.tryPromise({
    try: async () => await executeRun({ actor, admission, run }),
    catch: (cause) => cause,
  });
  if (Result.isError(result)) {
    if (isTransientDocxParserError(result.error)) {
      await handleTransientParserFailure({
        actor,
        error: result.error,
        parserRetries: options?.parserRetries,
        delayJob: options?.delayJob,
      });
      return;
    }
    captureError(
      result.error,
      handlerErrorContext(
        "documenttranslation.processDocumentTranslationRun.result_error",
        { runId: actor.runId },
      ),
    );
    await setRunFailed(actor, "internal");
    return;
  }
  if (result.value !== null) {
    await setRunFailed(actor, result.value);
  }
};

type ReconcileDocumentTranslationRunsResult = {
  cancelled: number;
  failed: number;
  handedOff: number;
};

const reconcileDocumentTranslationRuns = async (
  db: Pick<typeof rootDb, "select" | "update">,
): Promise<ReconcileDocumentTranslationRunsResult> => {
  const runningCutoff = new Date(
    Temporal.Now.instant().epochMilliseconds - STUCK_RUNNING_MS,
  );
  const cancelled = await db
    .update(documentTranslationRuns)
    .set({ status: "cancelled", errorCode: null, finishedAt: new Date() })
    .where(
      and(
        inArray(documentTranslationRuns.status, [
          ...DOCUMENT_TRANSLATION_RUN_ACTIVE_STATUSES,
        ]),
        isNull(documentTranslationRuns.requestedBy),
      ),
    )
    .returning({ id: documentTranslationRuns.id });
  const queued = await db
    .select({
      id: documentTranslationRuns.id,
      organizationId: documentTranslationRuns.organizationId,
      requestedBy: documentTranslationRuns.requestedBy,
      workspaceId: documentTranslationRuns.workspaceId,
    })
    .from(documentTranslationRuns)
    .where(eq(documentTranslationRuns.status, "queued"))
    .orderBy(
      asc(documentTranslationRuns.createdAt),
      asc(documentTranslationRuns.id),
    )
    .limit(RECONCILE_BATCH_MAX);
  const handedOff = await enqueueDocumentTranslationRuns(
    queued.flatMap((run) =>
      run.requestedBy === null
        ? []
        : [
            {
              runId: run.id,
              organizationId: run.organizationId,
              workspaceId: run.workspaceId,
              userId: brandPersistedUserId(run.requestedBy),
            },
          ],
    ),
  );
  const recovered = await db
    .update(documentTranslationRuns)
    .set({ status: "failed", errorCode: "internal", finishedAt: new Date() })
    .where(
      and(
        inArray(documentTranslationRuns.status, [
          "preparing",
          "translating",
          "assembling",
          "validating",
        ]),
        lt(documentTranslationRuns.startedAt, runningCutoff),
      ),
    )
    .returning({ id: documentTranslationRuns.id });
  return { cancelled: cancelled.length, failed: recovered.length, handedOff };
};

export const initDocumentTranslationRunWorker = ({
  db,
}: BullMqWorkerContext) => {
  const worker = new BullMqWorker<DocumentTranslationRunJobData>(
    QUEUE_NAME,
    async (job, token) => {
      const actor = brandActor(job.data);
      // The run's period action was drawn when it was queued; the job takes
      // a background slot. The run bounds its own time.
      await runBackgroundJob({
        actionKind: "document-translation.background",
        organizationId: actor.organizationId,
        userId: actor.userId,
        organizationStateDb: actor.writeDb,
        job,
        signal: new AbortController().signal,
        run: async (_signal, admission) =>
          await processDocumentTranslationRun(actor, admission, {
            parserRetries: job.data.parserRetries,
            delayJob: async ({ nextAttempt, delayMs }) => {
              await job.updateData({
                ...job.data,
                parserRetries: nextAttempt,
              });
              await job.moveToDelayed(
                Temporal.Now.instant().epochMilliseconds + delayMs,
                token,
              );
              throw new DelayedError();
            },
          }),
      });
    },
    {
      errorLog: { event: "document_translation.worker_error" },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: WORKER_CONCURRENCY,
    },
  );
  worker.on("failed", (job, error) => {
    if (job) {
      detached(
        async () =>
          setRunFailed(brandActor(job.data), "internal").catch(
            (markError: unknown) =>
              captureError(
                markError,
                handlerErrorContext(
                  "documenttranslation.initDocumentTranslationRunWorker.markError",
                  { runId: job.data.runId },
                ),
              ),
          ),
        "document-translation.set-run-failed",
      );
    }
    captureError(
      error,
      handlerErrorContext(
        "documenttranslation.initDocumentTranslationRunWorker",
        { runId: job?.data.runId ?? "" },
      ),
    );
  });

  const closeReconcile = startNonOverlappingInterval({
    intervalMs: ORPHAN_RECONCILE_INTERVAL_MS,
    run: async () => {
      const result = await reconcileDocumentTranslationRuns(db);
      if (result.cancelled > 0 || result.failed > 0 || result.handedOff > 0) {
        logger.info("document_translation.reconciled", {
          cancelled: String(result.cancelled),
          failed: String(result.failed),
          handedOff: String(result.handedOff),
        });
      }
    },
    onError: (error) => {
      logger.error("document_translation.reconcile_failed", {
        "error.type": errorTag(error),
      });
    },
  });

  return {
    queues: [QUEUE_NAME] as const,
    close: async () => {
      await closeReconcile();
      await worker.close();
    },
  };
};
