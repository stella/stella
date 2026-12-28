/**
 * The review launcher's first screen: which side the reviewer acts for, read
 * from the target document alone, before any reference is chosen and before
 * any proposal pass runs.
 *
 * The answer is deterministic for a document version's content, so it is
 * cached per `entityVersionId` (see `document_review_parties`): the first
 * explicit detection request for a version detects it; cached requests only
 * read the row and never dispatch model work.
 */

import { panic, Result } from "better-result";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  documentReviewParties,
  entityVersions,
  workspaces,
} from "@/api/db/schema";
import { resolveReviewSelection } from "@/api/handlers/document-reviews/review-selection";
import { documentReviewTargetSchema } from "@/api/handlers/document-reviews/schemas";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { aiHandlerError } from "@/api/lib/ai-error";
import {
  ACCOUNT_ACCESS,
  admitFiniteAction,
  authorizeHandlerUsage,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ReviewParty } from "@/api/lib/document-review/contract";
import {
  detectReviewParties,
  type DetectReviewPartiesArgs,
  REVIEW_PARTIES_PROMPT_VERSION,
} from "@/api/lib/document-review/parties";
import { fetchAndPrepareReviewFiles } from "@/api/lib/document-review/prepare-review-files";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createRequestBudget,
  type RequestBudget,
} from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { cloneOperationInput } from "@/api/lib/proofs/checked-transaction";
import { requireTanStackAIAvailableForTask } from "@/api/lib/tanstack-ai-models";

const TIMEOUT_MS = REQUEST_WORK_LIMIT_MS;

/** What a read answers: cached parties, or (cached mode only) none yet. */
type ReviewPartiesAnswer =
  | {
      type: "cached";
      entityVersionId: SafeId<"entityVersion">;
      parties: ReviewParty[];
    }
  | { type: "not-detected"; entityVersionId: SafeId<"entityVersion"> };

const cachedPartiesAnswer = (
  entityVersionId: SafeId<"entityVersion">,
  parties: ReviewParty[],
): ReviewPartiesAnswer => ({ type: "cached", entityVersionId, parties });

const notDetectedAnswer = (
  entityVersionId: SafeId<"entityVersion">,
): ReviewPartiesAnswer => ({ type: "not-detected", entityVersionId });

const documentReviewPartiesBodySchema = v.object({
  target: documentReviewTargetSchema,
  mode: v.picklist(["cached", "detect"]),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Read cached document parties, or explicitly detect them for the review launcher. Cached mode never runs detection.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(TIMEOUT_MS),
  access: "read",
  mcp: { type: "internal", reason: "document_processing" },
  body: documentReviewPartiesBodySchema,
} satisfies WorkspaceHandlerConfig;

type DetectAdmittedPartiesOptions = {
  budget: RequestBudget;
  ctx: Parameters<typeof admitFiniteAction>[0]["ctx"];
  detectParties: typeof detectReviewParties;
  request: Omit<
    DetectReviewPartiesArgs,
    "abortSignal" | "admission" | "deadlineMs"
  >;
};

/** Only a cache miss calls the model, so only a cache miss draws an action. */
const detectAdmittedParties = async ({
  budget,
  ctx,
  detectParties,
  request,
}: DetectAdmittedPartiesOptions) =>
  await Result.gen(() =>
    admitFiniteAction({
      actionKind: "document-reviews.parties",
      ctx,
      async *handler({ actionSignal, modelAdmission }) {
        const deadlineMs = yield* budget.remaining();
        const detected = yield* Result.await(
          detectParties({
            ...request,
            admission: modelAdmission,
            abortSignal: actionSignal,
            deadlineMs,
          }).then((result) =>
            // `WorkflowIntegrationError.cause` carries the provider's own
            // failure: classify against that so an exhausted quota or a
            // rejected key answers with the status that names it instead of
            // an opaque 500.
            Result.mapError(result, (error) =>
              aiHandlerError(error.cause, {
                status: 502,
                message: "Party detection failed",
              }),
            ),
          ),
        );
        return Result.ok({ parties: detected });
      },
    }),
  );

type PersistDetectedPartiesOptions = Pick<
  typeof documentReviewParties.$inferInsert,
  "organizationId" | "workspaceId" | "entityId" | "entityVersionId" | "parties"
> & { safeDb: SafeDb };

const persistDetectedParties = async ({
  safeDb,
  organizationId,
  workspaceId,
  entityId,
  entityVersionId,
  parties,
}: PersistDetectedPartiesOptions) =>
  await safeDb(async (tx) => {
    // Model work runs outside the transaction. Fence its final write
    // against matter deletion and version tombstoning, in that order.
    const owners = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.organizationId, organizationId),
          ne(workspaces.status, "deleting"),
        ),
      )
      .for("share");
    if (owners.length === 0) {
      return false;
    }
    const versions = await tx
      .select({ id: entityVersions.id })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.id, entityVersionId),
          eq(entityVersions.entityId, entityId),
          eq(entityVersions.workspaceId, workspaceId),
          isNull(entityVersions.deletedAt),
        ),
      )
      .for("share");
    if (versions.length === 0) {
      return false;
    }
    // audit: skip — derived AI cache keyed by entity version;
    // recomputable from the document's current content, never surfaces
    // as an audited mutation on its own.
    await tx
      .insert(documentReviewParties)
      .values({
        id: createSafeId<"documentReviewParty">(),
        organizationId,
        workspaceId,
        entityId,
        entityVersionId,
        promptVersion: REVIEW_PARTIES_PROMPT_VERSION,
        parties,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: documentReviewParties.entityVersionId,
        set: {
          promptVersion: sql`excluded.prompt_version`,
          parties: sql`excluded.parties`,
          createdAt: sql`excluded.created_at`,
        },
      });
    return true;
  });

export const createReviewParties = ({
  detectParties = detectReviewParties,
  prepareReviewFiles = fetchAndPrepareReviewFiles,
}: {
  /** External model-dispatch boundary; supplied by focused handler tests. */
  detectParties?: typeof detectReviewParties | undefined;
  /** External file-store boundary; supplied by focused handler tests. */
  prepareReviewFiles?: typeof fetchAndPrepareReviewFiles | undefined;
} = {}) =>
  createSafeHandler(config, async function* (ctx) {
    const { safeDb, workspaceId, body, session, getOrgAISettings, user } = ctx;
    const budget = createRequestBudget({
      workMs: TIMEOUT_MS,
      signal: ctx.request.signal,
    });
    const organizationId = session.activeOrganizationId;
    const targetRef = { ...body.target, workspaceId };

    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const loadedEntities = await tx.query.entities.findMany({
          where: { id: { in: [targetRef.entityId] } },
          columns: { id: true, workspaceId: true },
          limit: 1,
          with: {
            currentVersion: {
              columns: { id: true },
              with: {
                fields: { columns: { id: true, content: true } },
              },
            },
          },
        });
        const selection = resolveReviewSelection({
          target: targetRef,
          references: [],
          entities: loadedEntities,
        });
        if (Result.isError(selection)) {
          return {
            type: "selection-error" as const,
            error: selection.error,
          };
        }
        const { entityId, entityVersionId, file } = selection.value.target;
        const cached = await tx
          .select({ parties: documentReviewParties.parties })
          .from(documentReviewParties)
          .where(
            and(
              eq(documentReviewParties.workspaceId, workspaceId),
              eq(documentReviewParties.entityVersionId, entityVersionId),
              eq(
                documentReviewParties.promptVersion,
                REVIEW_PARTIES_PROMPT_VERSION,
              ),
            ),
          )
          .limit(1);
        return {
          type: "loaded" as const,
          entityId,
          entityVersionId,
          file,
          cachedRow: cached.at(0),
        };
      }),
    );
    if (loaded.type === "selection-error") {
      return Result.err(loaded.error);
    }
    const { entityId, entityVersionId, file, cachedRow } = loaded;
    if (cachedRow !== undefined) {
      return Result.ok(cachedPartiesAnswer(entityVersionId, cachedRow.parties));
    }

    if (body.mode === "cached") {
      return Result.ok(notDetectedAnswer(entityVersionId));
    }

    const {
      orgAIConfig,
      managedAIResidency,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = await getOrgAISettings();
    if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
      return Result.err(storedAIConfigUnreadableError());
    }

    yield* requireTanStackAIAvailableForTask({
      dataClass: "customer",
      configStatus: orgAIConfigStatus,
      orgConfig: orgAIConfig,
      task: "pdf",
    });

    const authorization = yield* Result.await(
      authorizeHandlerUsage({
        metering: { actionType: "chat", modelTask: "pdf" },
        organizationId,
        orgAIConfig,
        workspaceId,
        userId: user.id,
        safeDb,
        ctx,
        detectParties,
        prepareReviewFiles,
        file,
        entityId,
        entityVersionId,
        managedAIResidency,
        promptCachingEnabled,
      }),
    );
    return await authorization.execute(
      async ({ proof }) =>
        await Result.gen(async function* () {
          const checked = proof.input.value;
          const admittedContext = cloneOperationInput(checked.ctx);
          const preparedResult = await Result.tryPromise({
            try: async () =>
              await checked.prepareReviewFiles(
                [checked.file],
                checked.organizationId,
                budget.signal,
              ),
            catch: (cause) =>
              new HandlerError({
                status: 500,
                message: "Internal server error",
                cause,
              }),
          });
          if (Result.isError(preparedResult)) {
            return Result.err(budget.explain(preparedResult.error));
          }
          const target = preparedResult.value.at(0);
          if (target?.kind !== "docx") {
            return panic("DOCX review target was not prepared as DOCX blocks");
          }

          const serviceTier = "standard" as const;
          const { parties } = yield* Result.await(
            detectAdmittedParties({
              budget,
              ctx: admittedContext,
              detectParties: checked.detectParties,
              request: {
                target,
                targetEntityVersionId: checked.entityVersionId,
                organizationId: checked.organizationId,
                workspaceId: checked.workspaceId,
                orgAIConfig: checked.orgAIConfig,
                managedAIResidency: checked.managedAIResidency,
                promptCachingEnabled: checked.promptCachingEnabled,
                serviceTier,
                usageMetering: {
                  actionType: "chat",
                  organizationId: checked.organizationId,
                  safeDb: checked.safeDb,
                  serviceTier,
                  userId: checked.userId,
                  workspaceId: checked.workspaceId,
                },
              },
            }),
          );

          const persisted = yield* Result.await(
            budget.store(
              async () =>
                await persistDetectedParties({
                  safeDb: checked.safeDb,
                  organizationId: checked.organizationId,
                  workspaceId: checked.workspaceId,
                  entityId: checked.entityId,
                  entityVersionId: checked.entityVersionId,
                  parties,
                }),
            ),
          );

          if (!persisted) {
            return Result.err(
              new HandlerError({
                status: 404,
                message: "Document review target is no longer available",
              }),
            );
          }

          return Result.ok(
            cachedPartiesAnswer(checked.entityVersionId, parties),
          );
        }),
    );
  });

export default createReviewParties();
